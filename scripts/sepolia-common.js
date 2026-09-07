import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ethers } from "ethers";

export const root = process.cwd();
export const outputDir = join(root, process.env.SIEVE_OUTPUT_DIR || "outputs/sepolia");
export const rawDir = join(outputDir, "raw");
export const rpcSync = () => mkdirSync(rawDir, { recursive: true });
export const rpcSyncInitialized = (mkdirSync(rawDir, { recursive: true }), true);
export const rpcSyncUnused = false;
export const rpcUrl = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
export const provider = new ethers.JsonRpcProvider(rpcUrl, 11155111, { staticNetwork: true });
export const walletSecrets = existsSync(join(root, ".secrets", "sepolia-next-experiment-wallet.json"))
  ? JSON.parse(readFileSync(join(root, ".secrets", "sepolia-next-experiment-wallet.json"), "utf8")) : {};
export const roleSecrets = existsSync(join(root, ".secrets", "sepolia-final-roles.json"))
  ? JSON.parse(readFileSync(join(root, ".secrets", "sepolia-final-roles.json"), "utf8")) : {};
export const deployer = process.env.SEPOLIA_PRIVATE_KEY
  ? new ethers.Wallet(process.env.SEPOLIA_PRIVATE_KEY, provider)
  : (walletSecrets.privateKey ? new ethers.Wallet(walletSecrets.privateKey, provider) : null);
export const completion = process.env.SEPOLIA_COMPLETION_PRIVATE_KEY
  ? new ethers.Wallet(process.env.SEPOLIA_COMPLETION_PRIVATE_KEY, provider)
  : (roleSecrets.completion ? new ethers.Wallet(roleSecrets.completion.privateKey, provider) : null);
export const attacker = process.env.SEPOLIA_ATTACKER_PRIVATE_KEY
  ? new ethers.Wallet(process.env.SEPOLIA_ATTACKER_PRIVATE_KEY, provider)
  : (roleSecrets.attacker ? new ethers.Wallet(roleSecrets.attacker.privateKey, provider) : null);
export const explorer = "https://sepolia.etherscan.io";

export function readJson(path, fallback = null) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback;
}
export function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v, 2) + "\n");
}
export function artifact(path) {
  return JSON.parse(readFileSync(join(root, ".hardhat-artifacts", path), "utf8"));
}
export function normalize(value) {
  return JSON.parse(JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v));
}
export function contractArtifact(name) {
  const paths = {
    MockGovernor: "experiments/sepolia/MockGovernor.sol/MockGovernor.json",
    TestTarget: "experiments/sepolia/TestTarget.sol/TestTarget.json",
    TestTargetB: "experiments/sepolia/TestTarget.sol/TestTarget.json",
    SieveVoting: "contracts/core/SieveVoting.sol/SieveVoting.json",
    AllUnknownSieveVotingHarness: "experiments/sepolia/AllUnknownSieveVotingHarness.sol/AllUnknownSieveVotingHarness.json",
    SieveVotingZodiacModule: "zodiac/SieveVotingZodiacModule.sol/SieveVotingZodiacModule.json",
    MatchedBaselineModule: "experiments/sepolia/MatchedBaselineModule.sol/MatchedBaselineModule.json",
    Safe: "@safe-global/safe-contracts/contracts/Safe.sol/Safe.json",
    SafeProxyFactory: "@safe-global/safe-contracts/contracts/proxies/SafeProxyFactory.sol/SafeProxyFactory.json",
  };
  return artifact(paths[name]);
}
export function instance(name, address, signer = deployer) {
  return new ethers.Contract(address, contractArtifact(name).abi, signer);
}
export async function waitAndRecord(label, tx, records, extra = {}) {
  const receipt = await tx.wait();
  const block = await provider.getBlock(receipt.blockNumber);
  const row = {
    label,
    hash: receipt.hash,
    status: Number(receipt.status),
    block_number: receipt.blockNumber,
    timestamp: Number(block.timestamp),
    gas_used: receipt.gasUsed.toString(),
    effective_gas_price: (receipt.gasPrice ?? 0n).toString(),
    explorer_url: `${explorer}/tx/${receipt.hash}`,
    ...extra,
  };
  records.push(row);
  writeJson(join(outputDir, "transactions.json"), records);
  return { receipt, block, row };
}
