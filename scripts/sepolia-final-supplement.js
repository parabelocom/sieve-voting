import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ethers } from "ethers";
import {
  completion, deployer, explorer, instance, outputDir, provider, readJson,
  waitAndRecord, writeJson,
} from "./sepolia-common.js";

if (!process.env.SIEVE_OUTPUT_DIR?.endsWith("sepolia-final")) {
  throw new Error("Refusing to run outside outputs/sepolia-final");
}

const deployments = readJson(join(outputDir, "deployments.json"));
const transactions = readJson(join(outputDir, "transactions.json"), []);
const stateRows = readJson(join(outputDir, "state_transitions.json"), []);
const scenarios = readJson(join(outputDir, "scenario_results.json"), []);
const governor = instance("MockGovernor", deployments.MockGovernor.address);
const target = instance("TestTarget", deployments.TestTarget.address);
const targetB = instance("TestTargetB", deployments.TestTargetB.address);
const core = instance("SieveVoting", deployments.SieveVoting.address);
const allUnknown = instance("AllUnknownSieveVotingHarness", deployments.AllUnknownSieveVotingHarness.address);
const module = instance("SieveVotingZodiacModule", deployments.SieveVotingZodiacModule.address);
const names = ["UNKNOWN", "FAST", "STANDARD", "TREASURY", "SECURITY", "CONSTITUTIONAL"];
const increment = target.interface.encodeFunctionData("increment");
const incrementBy1 = target.interface.encodeFunctionData("incrementBy", [1n]);
const incrementBy2 = target.interface.encodeFunctionData("incrementBy", [2n]);
const treasuryExposure = ethers.parseEther("1000000");

function done(id) { return scenarios.some((x) => x.id === id && x.status === "PASS"); }
function recordScenario(id, expected, observed, status, evidence = {}) {
  scenarios.push({ id, expected, observed, status, evidence });
  writeJson(join(outputDir, "scenario_results.json"), scenarios);
}
async function ok(label, promise, id, kind = "setup") {
  return (await waitAndRecord(label, await promise, transactions, {
    experiment_id: id, kind, expected: "SUCCESS", observed: "SUCCESS",
  })).receipt;
}
function errorData(error) { return error?.data ?? error?.info?.error?.data ?? error?.error?.data; }
function decodeError(data, contracts = [core, allUnknown, module, governor]) {
  for (const contract of contracts) {
    try { const parsed = contract.interface.parseError(data); if (parsed) return parsed.name; } catch {}
  }
  return data ? String(data).slice(0, 74) : "UNAVAILABLE";
}
async function fail(label, signer, to, data, id, expectedError, contracts) {
  let simulated = "UNAVAILABLE";
  try { await provider.call({ from: signer.address, to, data }); }
  catch (error) { simulated = decodeError(errorData(error), contracts); }
  let tx;
  try {
    tx = await signer.sendTransaction({ to, data, gasLimit: 900000n });
    await tx.wait();
    throw new Error(`${label} unexpectedly succeeded`);
  } catch (error) {
    const receipt = error.receipt ?? (tx && await provider.getTransactionReceipt(tx.hash));
    if (!receipt || Number(receipt.status) !== 0) throw error;
    const block = await provider.getBlock(receipt.blockNumber);
    transactions.push({
      label, hash: receipt.hash, status: 0, block_number: receipt.blockNumber,
      transaction_index: receipt.index, timestamp: Number(block.timestamp),
      gas_used: receipt.gasUsed.toString(), effective_gas_price: (receipt.gasPrice ?? 0n).toString(),
      explorer_url: `${explorer}/tx/${receipt.hash}`, experiment_id: id,
      kind: "negative_control", expected: "REVERT", observed: "REVERT",
      expected_error: expectedError, simulated_revert: simulated,
    });
    writeJson(join(outputDir, "transactions.json"), transactions);
    return receipt;
  }
}
async function configure(p, id, { prior = 100n, snapshot = 100n, forVotes = 1000n, quorum = 500n } = {}) {
  await ok(`${id}:configure`, governor.configureProposal(p, p, deployer.address, 0n, forVotes, 0n, quorum), id);
  await ok(`${id}:prior`, governor.setVotingPower(deployer.address, p - 7200n, prior), id);
  await ok(`${id}:snapshot`, governor.setVotingPower(deployer.address, p, snapshot), id);
}
async function approve(contract, p, to, value, data, operation, id) {
  return ok(`${id}:approval`, governor.setApproval(contract.target, p, to, value, data, operation, true), id, "approval");
}
async function route(contract, p, to, value, exposure, data, operation, id) {
  const receipt = await ok(`${id}:route`, governor.route(contract.target, p, to, value, exposure, data, operation), id, "routing");
  const action = await contract.actionId(p, to, value, data, operation);
  return { receipt, action, route: await contract.getRoute(action) };
}
async function completeRoute(action, id) {
  return ok(`${id}:completion`, core.connect(completion).markRouteCompleted(action, ethers.id(`${id}:evidence`), { gasLimit: 180000n }), id, "completion");
}
async function execute(p, to, value, exposure, data, operation, id) {
  return ok(`${id}:execute`, module.executeViaSieve(p, to, value, exposure, data, operation, { gasLimit: 900000n }), id, "execution");
}
async function snapshot(id, step, p, action, contract = core, receipt = null) {
  const routeRecord = await contract.getRoute(action);
  const row = {
    experiment_id: id, step, proposal_id: p.toString(),
    approval_registered: await contract.approvalRegistered(p),
    approved_action_hash: await contract.approvedActionHash(p), action_id: action,
    route_exists: routeRecord.exists, severity: names[Number(routeRecord.severity)],
    trace_count: routeRecord.traces.length, traces: routeRecord.traces.join("|"),
    assigned_at: routeRecord.assignedAt.toString(), completed_for: names[Number(routeRecord.completedFor)],
    completion_evidence_hash: routeRecord.completionEvidenceHash,
    unresolved_evidence: await contract.unresolvedEvidence(action),
    route_satisfied: await contract.routeSatisfied(action), consumed: routeRecord.consumed,
    target_state: (await target.counter()).toString(), target_b_state: (await targetB.counter()).toString(),
    tx_hash: receipt?.hash ?? "", block_number: receipt?.blockNumber ?? await provider.getBlockNumber(),
  };
  stateRows.push(row); writeJson(join(outputDir, "state_transitions.json"), stateRows);
  return row;
}

// T2: the same selector is FAST only for the configured target A.
if (!done("T2_FAST_TARGET_SCOPE")) {
  const id = "T2_FAST_TARGET_SCOPE", p = 31002n;
  await configure(p, id); await approve(core, p, targetB.target, 0n, increment, false, id);
  const routed = await route(core, p, targetB.target, 0n, 0n, increment, false, id);
  await snapshot(id, "after_route", p, routed.action, core, routed.receipt);
  await execute(p, targetB.target, 0n, 0n, increment, false, id);
  const after = await snapshot(id, "after_execution", p, routed.action);
  recordScenario(id, "target B + allowlisted-on-A selector is not FAST", `severity=${after.severity}; targetB=${after.target_b_state}`, after.severity === "STANDARD" && after.consumed ? "PASS" : "FAIL", { action_id: routed.action });
}

// T3: one approval commits all four executable payload fields.
if (!done("T3_EXACT_PAYLOAD_BINDING")) {
  const id = "T3_EXACT_PAYLOAD_BINDING", p = 31003n;
  await configure(p, id); await approve(core, p, target.target, 0n, incrementBy1, false, id);
  const mutations = [
    ["target", targetB.target, 0n, incrementBy1, false],
    ["value", target.target, 1n, incrementBy1, false],
    ["calldata", target.target, 0n, incrementBy2, false],
    ["operation", target.target, 0n, incrementBy1, true],
  ];
  const receipts = [];
  for (const [field, to, value, data, operation] of mutations) {
    const call = governor.interface.encodeFunctionData("route", [core.target, p, to, value, 0n, data, operation]);
    receipts.push(await fail(`${id}:mutate-${field}`, deployer, governor.target, call, id, "PayloadNotApproved"));
  }
  const routed = await route(core, p, target.target, 0n, 0n, incrementBy1, false, id);
  await execute(p, target.target, 0n, 0n, incrementBy1, false, id);
  const after = await snapshot(id, "after_exact_execution", p, routed.action);
  recordScenario(id, "target/value/calldata/operation mutations each revert", "four mined status=0 PayloadNotApproved controls; exact payload succeeds", receipts.every((r) => Number(r.status) === 0) && after.consumed ? "PASS" : "FAIL", { action_id: routed.action, revert_tx: receipts.map((r) => r.hash) });
}

// T5: test-only harness forces every sieve output to UNKNOWN.
if (!done("T5_ALL_UNKNOWN")) {
  const id = "T5_ALL_UNKNOWN", p = 31005n;
  await configure(p, id); await approve(allUnknown, p, target.target, 0n, incrementBy1, false, id);
  const routed = await route(allUnknown, p, target.target, 0n, 0n, incrementBy1, false, id);
  const before = await snapshot(id, "after_route", p, routed.action, allUnknown, routed.receipt);
  const call = allUnknown.interface.encodeFunctionData("authorizeExecution", [p, target.target, 0n, 0n, incrementBy1, false]);
  const reverted = await fail(`${id}:authorize`, deployer, allUnknown.target, call, id, "UnknownRoute", [allUnknown]);
  const after = await snapshot(id, "after_revert", p, routed.action, allUnknown, reverted);
  recordScenario(id, "all UNKNOWN => UNKNOWN, unresolved and not satisfied", `severity=${after.severity}; unresolved=${after.unresolved_evidence}; satisfied=${after.route_satisfied}`, before.severity === "UNKNOWN" && after.unresolved_evidence && !after.route_satisfied && !after.consumed ? "PASS" : "FAIL", { action_id: routed.action, revert_tx: reverted.hash });
}

async function mixedUnknown(id, p, exposure, expectedSeverity, prior) {
  await configure(p, id, { prior, snapshot: 100n, forVotes: 0n, quorum: 0n });
  await approve(core, p, target.target, 0n, incrementBy1, false, id);
  const routed = await route(core, p, target.target, 0n, exposure, incrementBy1, false, id);
  const unresolved = await snapshot(id, "known_plus_unknown", p, routed.action, core, routed.receipt);
  const call = module.interface.encodeFunctionData("executeViaSieve", [p, target.target, 0n, exposure, incrementBy1, false]);
  const rejected = await fail(`${id}:unresolved-execute`, deployer, module.target, call, id, "UnknownRoute");
  await snapshot(id, "after_unresolved_revert", p, routed.action, core, rejected);
  await ok(`${id}:resolve-proposal`, governor.configureProposal(p, p, deployer.address, 0n, 1000n, 0n, 500n), id, "resolution");
  await ok(`${id}:resolve-snapshot`, governor.setVotingPower(deployer.address, p, 100n), id, "resolution");
  const refreshed = await route(core, p, target.target, 0n, exposure, incrementBy1, false, id);
  const resolved = await snapshot(id, "after_resolution", p, routed.action, core, refreshed.receipt);
  await completeRoute(routed.action, id);
  await execute(p, target.target, 0n, exposure, incrementBy1, false, id);
  const after = await snapshot(id, "after_execution", p, routed.action);
  const pass = unresolved.severity === expectedSeverity && unresolved.unresolved_evidence &&
    resolved.severity === expectedSeverity && !resolved.unresolved_evidence && after.consumed;
  recordScenario(id, `${expectedSeverity} remains known while UNKNOWN evidence blocks execution; resolution permits completion`, `before=${unresolved.severity}+UNKNOWN; after=${resolved.severity}, unresolved=false, consumed=${after.consumed}`, pass ? "PASS" : "FAIL", { action_id: routed.action, unresolved_revert_tx: rejected.hash });
}

if (!done("T6_SECURITY_PLUS_UNKNOWN")) await mixedUnknown("T6_SECURITY_PLUS_UNKNOWN", 31006n, 0n, "SECURITY", 0n);
if (!done("T7_TREASURY_PLUS_UNKNOWN")) await mixedUnknown("T7_TREASURY_PLUS_UNKNOWN", 31007n, treasuryExposure, "TREASURY", 100n);

writeJson(join(outputDir, "transactions.json"), transactions);
writeJson(join(outputDir, "state_transitions.json"), stateRows);
writeJson(join(outputDir, "scenario_results.json"), scenarios);
console.log(JSON.stringify({ scenarios: scenarios.length, transactions: transactions.length,
  balance: ethers.formatEther(await provider.getBalance(deployer.address)) }, null, 2));
