import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ethers } from "ethers";
import {
  artifact, attacker, completion, contractArtifact, deployer, explorer, instance, outputDir,
  provider, readJson, waitAndRecord, writeJson,
} from "./sepolia-common.js";

const deploymentsPath = join(outputDir, "deployments.json");
const txPath = join(outputDir, "transactions.json");
const deployments = readJson(deploymentsPath, {});
const transactions = readJson(txPath, []);

async function deploy(name, args = []) {
  if (deployments[name]?.address) return instance(name, deployments[name].address);
  const art = contractArtifact(name);
  const factory = new ethers.ContractFactory(art.abi, art.bytecode, deployer);
  const contract = await factory.deploy(...args);
  const tx = contract.deploymentTransaction();
  const { receipt, block, row } = await waitAndRecord(`deploy:${name}`, tx, transactions, { kind: "deployment" });
  const code = await provider.getCode(contract.target);
  deployments[name] = {
    address: contract.target,
    deployment_tx_hash: receipt.hash,
    block_number: receipt.blockNumber,
    timestamp: Number(block.timestamp),
    gas_used: receipt.gasUsed.toString(),
    effective_gas_price: (receipt.gasPrice ?? 0n).toString(),
    deployed_bytecode_hash: ethers.keccak256(code),
    deployed_bytecode_size: (code.length - 2) / 2,
    eth_getCode_nonempty: code !== "0x",
    explorer_url: `${explorer}/address/${contract.target}`,
  };
  writeJson(deploymentsPath, deployments);
  return contract;
}

console.log(`deployer=${deployer.address}`);
console.log(`balance=${ethers.formatEther(await provider.getBalance(deployer.address))}`);

const governor = await deploy("MockGovernor");
const target = await deploy("TestTarget");
const targetB = await deploy("TestTargetB");
const core = await deploy("SieveVoting", [deployer.address, governor.target]);
const allUnknownCore = await deploy("AllUnknownSieveVotingHarness", [deployer.address, governor.target]);
const singleton = await deploy("Safe");
const safeFactory = await deploy("SafeProxyFactory");

let safe;
if (deployments.SafeProxy?.address) {
  safe = instance("Safe", deployments.SafeProxy.address);
} else {
  const initializer = singleton.interface.encodeFunctionData("setup", [
    [deployer.address], 1n, ethers.ZeroAddress, "0x", ethers.ZeroAddress,
    ethers.ZeroAddress, 0n, ethers.ZeroAddress,
  ]);
  const tx = await safeFactory.createProxyWithNonce(singleton.target, initializer, 20260906n);
  const { receipt, block } = await waitAndRecord("deploy:SafeProxy", tx, transactions, { kind: "deployment" });
  const event = receipt.logs.map((log) => { try { return safeFactory.interface.parseLog(log); } catch { return null; } })
    .find((log) => log?.name === "ProxyCreation");
  const address = event.args.proxy;
  const code = await provider.getCode(address);
  deployments.SafeProxy = {
    address,
    singleton: singleton.target,
    deployment_tx_hash: receipt.hash,
    block_number: receipt.blockNumber,
    timestamp: Number(block.timestamp),
    gas_used: receipt.gasUsed.toString(),
    effective_gas_price: (receipt.gasPrice ?? 0n).toString(),
    deployed_bytecode_hash: ethers.keccak256(code),
    deployed_bytecode_size: (code.length - 2) / 2,
    eth_getCode_nonempty: code !== "0x",
    explorer_url: `${explorer}/address/${address}`,
  };
  writeJson(deploymentsPath, deployments);
  safe = instance("Safe", address);
}

const sieveModule = await deploy("SieveVotingZodiacModule", [
  deployer.address, safe.target, safe.target, deployer.address, core.target,
]);
const baseline = await deploy("MatchedBaselineModule", [
  deployer.address, safe.target, safe.target, deployer.address,
]);

const ownerSignature = ethers.concat([
  ethers.zeroPadValue(deployer.address, 32), ethers.ZeroHash, "0x01",
]);
async function safeOwnerCall(label, data) {
  const tx = await safe.execTransaction(
    safe.target, 0n, data, 0, 0n, 0n, 0n,
    ethers.ZeroAddress, ethers.ZeroAddress, ownerSignature,
  );
  await waitAndRecord(label, tx, transactions, { kind: "configuration" });
}

if (!(await safe.isModuleEnabled(sieveModule.target))) {
  await safeOwnerCall("config:enable-sieve-module", safe.interface.encodeFunctionData("enableModule", [sieveModule.target]));
}
if (!(await safe.isModuleEnabled(baseline.target))) {
  await safeOwnerCall("config:enable-baseline-module", safe.interface.encodeFunctionData("enableModule", [baseline.target]));
}
if ((await core.executionController()) !== sieveModule.target) {
  await waitAndRecord("config:execution-controller", await core.setExecutionController(sieveModule.target), transactions, { kind: "configuration" });
}
if ((await allUnknownCore.executionController()) !== deployer.address) {
  await waitAndRecord("config:all-unknown-controller", await allUnknownCore.setExecutionController(deployer.address), transactions, { kind: "configuration" });
}

const delays = { 1: 0, 2: 0, 3: 2, 4: 2, 5: 2 };
for (const [severity, delay] of Object.entries(delays)) {
  if ((await core.requiredDelay(severity)) !== BigInt(delay)) {
    await waitAndRecord(`config:delay:${severity}`, await core.setDelay(severity, delay), transactions, { kind: "configuration" });
  }
}
for (const severity of [3, 4, 5]) {
  if (!(await core.requiresCompletion(severity)) || (await core.completionAuthority(severity)) !== completion.address) {
    await waitAndRecord(`config:completion:${severity}`,
      await core.setCompletionPolicy(severity, true, completion.address), transactions, { kind: "configuration" });
  }
}
const fastSelector = target.interface.getFunction("increment").selector;
if (!(await core.fastSelectors(target.target, fastSelector))) {
  await waitAndRecord("config:fast-selector", await core.setFastSelector(target.target, fastSelector, true), transactions, { kind: "configuration" });
}

for (const [role, wallet, amount] of [
  ["completion", completion, ethers.parseEther("0.002")],
  ["attacker", attacker, ethers.parseEther("0.004")],
]) {
  if ((await provider.getBalance(wallet.address)) < amount / 2n) {
    await waitAndRecord(`fund:${role}`, await deployer.sendTransaction({ to: wallet.address, value: amount }), transactions, { kind: "funding" });
  }
}

deployments.configuration = {
  TESTNET_ONLY_CONFIGURATION: true,
  delays_seconds: { FAST: 0, STANDARD: 0, TREASURY: 2, SECURITY: 2, CONSTITUTIONAL: 2 },
  completion_authority: completion.address,
  controller: deployer.address,
  core_execution_controller: sieveModule.target,
  fast_target: target.target,
  fast_selector: fastSelector,
};
writeJson(deploymentsPath, deployments);
console.log(JSON.stringify({ deployments, remaining_balance: ethers.formatEther(await provider.getBalance(deployer.address)) }, null, 2));
