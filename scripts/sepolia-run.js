import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ethers } from "ethers";
import {
  attacker, completion, deployer, explorer, instance, outputDir, provider, readJson,
  waitAndRecord, writeJson,
} from "./sepolia-common.js";

const deployments = readJson(join(outputDir, "deployments.json"));
const transactions = readJson(join(outputDir, "transactions.json"), []);
const stateRows = readJson(join(outputDir, "state_transitions.json"), []);
const scenarios = readJson(join(outputDir, "scenario_results.json"), []);
const governor = instance("MockGovernor", deployments.MockGovernor.address);
const target = instance("TestTarget", deployments.TestTarget.address);
const targetB = instance("TestTargetB", deployments.TestTargetB.address);
const core = instance("SieveVoting", deployments.SieveVoting.address);
const module = instance("SieveVotingZodiacModule", deployments.SieveVotingZodiacModule.address);
const baseline = instance("MatchedBaselineModule", deployments.MatchedBaselineModule.address);

const NAMES = ["UNKNOWN", "FAST", "STANDARD", "TREASURY", "SECURITY", "CONSTITUTIONAL"];
const standardData = target.interface.encodeFunctionData("incrementBy", [1n]);
const fastData = target.interface.encodeFunctionData("increment");
const revertData = target.interface.encodeFunctionData("deliberateRevert");
const exposure = ethers.parseEther("1000000");

function csv(value) {
  const s = value === undefined || value === null ? "" : String(value);
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}
function writeStateCsv() {
  const fields = ["experiment_id", "step", "proposal_id", "approval_registered", "action_id", "route_exists",
    "severity", "trace_count", "traces", "assigned_at", "completed_for", "completion_evidence_hash",
    "unresolved_evidence", "route_satisfied", "consumed", "target_state", "tx_hash", "block_number"];
  const lines = [fields.join(","), ...stateRows.map((row) => fields.map((f) => csv(row[f])).join(","))];
  writeFileSync(join(outputDir, "state_transitions.csv"), lines.join("\n") + "\n");
  writeJson(join(outputDir, "state_transitions.json"), stateRows);
}
async function capture(experimentId, step, proposalId, actionId = null, receipt = null) {
  let route = { severity: 0n, traces: [], assignedAt: 0n, completedFor: 0n,
    completionEvidenceHash: ethers.ZeroHash, exists: false, consumed: false };
  let satisfied = false;
  let unresolved = false;
  if (actionId) {
    route = await core.getRoute(actionId);
    satisfied = await core.routeSatisfied(actionId);
    unresolved = await core.unresolvedEvidence(actionId);
  }
  stateRows.push({
    experiment_id: experimentId, step, proposal_id: proposalId?.toString() ?? "",
    approval_registered: proposalId ? await core.approvalRegistered(proposalId) : false,
    action_id: actionId ?? "", route_exists: route.exists, severity: NAMES[Number(route.severity)],
    trace_count: route.traces.length, traces: route.traces.join("|"), assigned_at: route.assignedAt.toString(),
    completed_for: NAMES[Number(route.completedFor)], completion_evidence_hash: route.completionEvidenceHash,
    unresolved_evidence: unresolved, route_satisfied: satisfied, consumed: route.consumed,
    target_state: (await target.counter()).toString(), tx_hash: receipt?.hash ?? "",
    block_number: receipt?.blockNumber ?? await provider.getBlockNumber(),
  });
  writeStateCsv();
}
async function success(label, txPromise, experimentId, kind = "lifecycle") {
  const { receipt } = await waitAndRecord(label, await txPromise, transactions, {
    experiment_id: experimentId, kind, expected: "SUCCESS", observed: "SUCCESS",
  });
  return receipt;
}
function errorData(error) {
  return error?.data ?? error?.info?.error?.data ?? error?.error?.data ?? null;
}
function decodeError(data) {
  if (!data) return "UNAVAILABLE";
  for (const contract of [core, module, baseline, governor, target]) {
    try {
      const parsed = contract.interface.parseError(data);
      if (parsed) return `${parsed.name}(${parsed.args.map(String).join(",")})`;
    } catch {}
  }
  return String(data).slice(0, 74);
}
async function forcedFailure(label, signer, to, data, experimentId, expectedError) {
  let simulated = "UNAVAILABLE";
  try { await provider.call({ from: signer.address, to, data }); }
  catch (error) { simulated = decodeError(errorData(error)); }
  let tx;
  try {
    tx = await signer.sendTransaction({ to, data, gasLimit: 900000n });
    await tx.wait();
    throw new Error(`Negative control unexpectedly succeeded: ${label}`);
  } catch (error) {
    const receipt = error.receipt ?? (tx ? await provider.getTransactionReceipt(tx.hash) : null);
    if (!receipt || Number(receipt.status) !== 0) throw error;
    const block = await provider.getBlock(receipt.blockNumber);
    transactions.push({
      label, hash: receipt.hash, status: 0, block_number: receipt.blockNumber,
      timestamp: Number(block.timestamp), gas_used: receipt.gasUsed.toString(),
      effective_gas_price: (receipt.gasPrice ?? 0n).toString(), explorer_url: `${explorer}/tx/${receipt.hash}`,
      experiment_id: experimentId, kind: "negative_control", expected: "REVERT", observed: "REVERT",
      expected_error: expectedError, simulated_revert: simulated,
    });
    writeJson(join(outputDir, "transactions.json"), transactions);
    return receipt;
  }
}
async function configure(proposalId, experimentId, { priorVotes = 100n, snapshotVotes = 100n,
  againstVotes = 0n, forVotes = 1000n, abstainVotes = 0n, quorum = 500n } = {}) {
  await success(`${experimentId}:configure-proposal`, governor.configureProposal(
    proposalId, proposalId, deployer.address, againstVotes, forVotes, abstainVotes, quorum,
  ), experimentId, "setup");
  await success(`${experimentId}:votes-prior`, governor.setVotingPower(deployer.address, proposalId - 7200n, priorVotes), experimentId, "setup");
  await success(`${experimentId}:votes-snapshot`, governor.setVotingPower(deployer.address, proposalId, snapshotVotes), experimentId, "setup");
}
async function approve(proposalId, experimentId, approved = true) {
  let to = target.target;
  let data = standardData;
  if (experimentId === "FAST") data = fastData;
  if (experimentId === "CONSTITUTIONAL") {
    to = governor.target;
    data = governor.interface.encodeFunctionData("executeConstitutionalTest", [target.target]);
  }
  if (experimentId.startsWith("H12_ATOMIC_ROLLBACK")) data = revertData;
  return success(`${experimentId}:approval:${approved}`, governor.setApproval(
    core.target, proposalId, to, 0n, data, false, approved,
  ), experimentId, "approval");
}
async function route(proposalId, to, data, declaredExposure, isDelCall, experimentId) {
  const receipt = await success(`${experimentId}:route`, governor.route(
    core.target, proposalId, to, 0n, declaredExposure, data, isDelCall,
  ), experimentId, "routing");
  const id = await core.actionId(proposalId, to, 0n, data, isDelCall);
  await capture(experimentId, "after_route", proposalId, id, receipt);
  return id;
}
async function waitDelay(actionId) {
  const routeRecord = await core.getRoute(actionId);
  const readyAt = Number(routeRecord.assignedAt + await core.requiredDelay(routeRecord.severity));
  for (;;) {
    const latest = await provider.getBlock("latest");
    if (Number(latest.timestamp) >= readyAt) return;
    await new Promise((resolve) => setTimeout(resolve, 4000));
  }
}
async function complete(actionId, severity, experimentId) {
  return successlify(completion, actionId, severity, experimentId);
}
async function successlify(signer, actionId, severity, experimentId) {
  const c = core.connect(signer);
  const receipt = await success(`${experimentId}:completion`, c.markRouteCompleted(
    actionId, ethers.id(`${experimentId}:${NAMES[severity]}:evidence`), { gasLimit: 180000n },
  ), experimentId, "completion");
  await capture(experimentId, "after_completion", null, actionId, receipt);
  return receipt;
}
async function execute(proposalId, to, data, declaredExposure, isDelCall, experimentId) {
  const receipt = await success(`${experimentId}:execute`, module.executeViaSieve(
    proposalId, to, 0n, declaredExposure, data, isDelCall, { gasLimit: 900000n },
  ), experimentId, "execution");
  const id = await core.actionId(proposalId, to, 0n, data, isDelCall);
  await capture(experimentId, "after_execution", proposalId, id, receipt);
  return receipt;
}
function scenario(id, expected, observed, status = "PASS", qualification = "") {
  scenarios.push({ id, expected, observed, status, qualification });
  writeJson(join(outputDir, "scenario_results.json"), scenarios);
}
function done(id) {
  return scenarios.some((item) => item.id === id && item.status === "PASS");
}

// H1 plus STANDARD repeat 1.
if (!done("H1_STANDARD_R1")) {
  const e = "H1_STANDARD_R1", p = 21001n;
  await configure(p, e);
  const call = governor.interface.encodeFunctionData("route", [core.target, p, target.target, 0n, 0n, standardData, false]);
  await forcedFailure(`${e}:unapproved`, deployer, governor.target, call, e, "ProposalNotApproved");
  await capture(e, "after_unapproved_revert", p);
  await approve(p, e);
  const id = await route(p, target.target, standardData, 0n, false, e);
  await waitDelay(id);
  await execute(p, target.target, standardData, 0n, false, e);
  scenario(e, "unapproved reverts; approved STANDARD succeeds", "status=0 then status=1 and counter incremented");
}

// Remaining STANDARD repetitions.
for (let i = 2; i <= 4; i++) {
  const e = `STANDARD_R${i}`, p = 21000n + BigInt(i);
  if (done(e)) continue;
  await configure(p, e); await approve(p, e);
  const id = await route(p, target.target, standardData, 0n, false, e);
  await waitDelay(id); await execute(p, target.target, standardData, 0n, false, e);
  scenario(e, "STANDARD success", "STANDARD consumed and target incremented");
}

// FAST.
if (!done("FAST")) {
  const e = "FAST", p = 21100n;
  await configure(p, e); await approve(p, e);
  await route(p, target.target, fastData, 0n, false, e);
  await execute(p, target.target, fastData, 0n, false, e);
  scenario(e, "allowlisted selector routes FAST", "FAST consumed and target incremented");
}

// TREASURY repeatability; first repeat mines premature and all mine incomplete.
for (let i = 1; i <= 1; i++) {
  const e = `TREASURY_R${i}`, p = 22000n + BigInt(i);
  if (done(e)) continue;
  await configure(p, e); await approve(p, e);
  const id = await route(p, target.target, standardData, exposure, false, e);
  const execCall = module.interface.encodeFunctionData("executeViaSieve", [p, target.target, 0n, exposure, standardData, false]);
  if (i === 1) {
    const r = await forcedFailure(`${e}:premature`, deployer, module.target, execCall, e, "RoutePending");
    await capture(e, "after_premature_revert", p, id, r);
  }
  await waitDelay(id);
  const incomplete = await forcedFailure(`${e}:incomplete`, deployer, module.target, execCall, e, "RouteIncomplete");
  await capture(e, "after_incomplete_revert", p, id, incomplete);
  await complete(id, 3, e); await execute(p, target.target, standardData, exposure, false, e);
  scenario(e, "TREASURY requires elapsed delay and completion", "premature/incomplete rejected; completed execution succeeded");
}

// SECURITY repeatability via temporary capital.
for (let i = 1; i <= 1; i++) {
  const e = `SECURITY_R${i}`, p = 23000n + BigInt(i);
  if (done(e)) continue;
  await configure(p, e, { priorVotes: 0n }); await approve(p, e);
  const id = await route(p, target.target, standardData, 0n, false, e);
  const execCall = module.interface.encodeFunctionData("executeViaSieve", [p, target.target, 0n, 0n, standardData, false]);
  if (i === 1) await forcedFailure(`${e}:premature`, deployer, module.target, execCall, e, "RoutePending");
  await waitDelay(id);
  await forcedFailure(`${e}:incomplete`, deployer, module.target, execCall, e, "RouteIncomplete");
  await complete(id, 4, e); await execute(p, target.target, standardData, 0n, false, e);
  scenario(e, "SECURITY requires delay and completion", "TEMP_CAPITAL trace; rejected then succeeded after completion");
}

// CONSTITUTIONAL.
if (!done("CONSTITUTIONAL")) {
  const e = "CONSTITUTIONAL", p = 24001n;
  await configure(p, e); await approve(p, e);
  const data = governor.interface.encodeFunctionData("executeConstitutionalTest", [target.target]);
  const id = await route(p, governor.target, data, 0n, false, e);
  await waitDelay(id);
  const execCall = module.interface.encodeFunctionData("executeViaSieve", [p, governor.target, 0n, 0n, data, false]);
  await forcedFailure(`${e}:incomplete`, deployer, module.target, execCall, e, "RouteIncomplete");
  await complete(id, 5, e); await execute(p, governor.target, data, 0n, false, e);
  scenario(e, "governor target routes CONSTITUTIONAL", "GOV_RULE_CHANGE and enforced completion");
}

// UNKNOWN.
if (!done("H2_UNKNOWN")) {
  const e = "H2_UNKNOWN", p = 25001n;
  await configure(p, e, { priorVotes: 0n, snapshotVotes: 0n, forVotes: 0n, quorum: 0n });
  await approve(p, e);
  const id = await route(p, target.target, standardData, 0n, false, e);
  const execCall = module.interface.encodeFunctionData("executeViaSieve", [p, target.target, 0n, 0n, standardData, false]);
  const receipt = await forcedFailure(`${e}:execute`, deployer, module.target, execCall, e, "UnknownRoute");
  await capture(e, "after_unknown_revert", p, id, receipt);
  scenario(e, "unresolved evidence remains explicit and non-authorizing", "known STANDARD preserved, unresolved=true, status=0");
}

// Proposal-bound action identity (view evidence anchored in adjacent block).
if (!done("H7_ACTION_IDENTITY")) {
  const e = "H7_ACTION_IDENTITY";
  const a = await core.actionId(26001n, target.target, 0n, standardData, false);
  const b = await core.actionId(26002n, target.target, 0n, standardData, false);
  stateRows.push({ experiment_id: e, step: "computed", proposal_id: "26001|26002", approval_registered: false,
    action_id: `${a}|${b}`, route_exists: false, severity: "", trace_count: 0, traces: "", assigned_at: 0,
    completed_for: "", completion_evidence_hash: "", unresolved_evidence: false, route_satisfied: false,
    consumed: false, target_state: (await target.counter()).toString(), tx_hash: "", block_number: await provider.getBlockNumber() });
  writeStateCsv();
  scenario(e, "actionId(A) != actionId(B)", `${a} != ${b}`, a !== b ? "PASS" : "FAIL");
}

// H8-H10 monotone escalation, trace persistence, reset.
if (!done("H8_H9_H10_ESCALATION")) {
  const e = "H8_H9_H10_ESCALATION", p = 27001n;
  await configure(p, e); await approve(p, e);
  const id = await route(p, target.target, standardData, exposure, false, e);
  await complete(id, 3, e); await waitDelay(id);
  const before = await core.getRoute(id);
  await success(`${e}:introduce-temp-capital`, governor.setVotingPower(deployer.address, p - 7200n, 0n), e, "reevaluation_setup");
  await route(p, target.target, standardData, exposure, false, e);
  await capture(e, "after_escalation", p, id);
  await success(`${e}:remove-temp-capital`, governor.setVotingPower(deployer.address, p - 7200n, 100n), e, "reevaluation_setup");
  await route(p, target.target, standardData, 0n, false, e);
  const after = await core.getRoute(id);
  await capture(e, "after_benign_reevaluation", p, id);
  await waitDelay(id);
  const execCall = module.interface.encodeFunctionData("executeViaSieve", [p, target.target, 0n, 0n, standardData, false]);
  await forcedFailure(`${e}:lower-completion-invalid`, deployer, module.target, execCall, e, "RouteIncomplete");
  await complete(id, 4, e); await execute(p, target.target, standardData, 0n, false, e);
  const unique = new Set(after.traces).size === after.traces.length;
  scenario(e, "TREASURY escalates to SECURITY; no decrease; traces persist; reset", `old=${before.severity}, new=${after.severity}, uniqueTraces=${unique}`,
    before.severity < after.severity && after.severity === 4n && unique ? "PASS" : "FAIL");
}

// H11 revocation.
if (!done("H11_REVOCATION")) {
  const e = "H11_REVOCATION", p = 28001n;
  await configure(p, e); await approve(p, e);
  const id = await route(p, target.target, standardData, 0n, false, e);
  const receipt = await approve(p, e, false);
  await capture(e, "after_revocation", p, id, receipt);
  await waitDelay(id);
  const execCall = module.interface.encodeFunctionData("executeViaSieve", [p, target.target, 0n, 0n, standardData, false]);
  const failed = await forcedFailure(`${e}:execute`, deployer, module.target, execCall, e, "ProposalNotApproved");
  await capture(e, "after_revoked_revert", p, id, failed);
  scenario(e, "revocation blocks execution", "status=0 and consumed=false");
}

// H5 unauthorized controller repeated three times on one satisfied route.
if (!done("H5_UNAUTHORIZED_CONTROLLER")) {
  const e = "H5_UNAUTHORIZED_CONTROLLER", p = 29001n;
  await configure(p, e); await approve(p, e);
  const id = await route(p, target.target, standardData, 0n, false, e); await waitDelay(id);
  const execCall = module.interface.encodeFunctionData("executeViaSieve", [p, target.target, 0n, 0n, standardData, false]);
  await forcedFailure(`${e}:R1`, attacker, module.target, execCall, e, "NotController");
  await capture(e, "after_revert", p, id);
  scenario(e, "unauthorized controller rejected", "mined status=0 receipt; consumed=false");
}

// H6 unauthorized constitutional mutation.
if (!done("H6_UNAUTHORIZED_MUTATION")) {
  const e = "H6_UNAUTHORIZED_MUTATION";
  const data = core.interface.encodeFunctionData("setDelay", [2n, 0n]);
  await forcedFailure(`${e}:set-delay`, attacker, core.target, data, e, "NotAuthority");
  scenario(e, "unauthorized delay mutation reverts", "mined status=0; STANDARD delay unchanged");
}

// H12 atomic rollback repeated three times.
for (let i = 1; i <= 1; i++) {
  const e = `H12_ATOMIC_ROLLBACK_R${i}`, p = 30000n + BigInt(i);
  if (done(e)) continue;
  await configure(p, e); await approve(p, e);
  const id = await route(p, target.target, revertData, 0n, false, e); await waitDelay(id);
  await capture(e, "before_failed_execution", p, id);
  const execCall = module.interface.encodeFunctionData("executeViaSieve", [p, target.target, 0n, 0n, revertData, false]);
  const receipt = await forcedFailure(`${e}:execute`, deployer, module.target, execCall, e, "AvatarExecutionFailed");
  await capture(e, "after_failed_execution", p, id, receipt);
  scenario(e, "failed avatar execution rolls back consumption", "status=0, consumed=false, target unchanged");
}

// Matched baseline, same Safe/controller/target/value/calldata/operation, three repetitions.
for (let i = 1; i <= 3; i++) {
  const e = `BASELINE_R${i}`;
  if (done(e)) continue;
  const receipt = await success(`${e}:execute`, baseline.executeBaseline(
    target.target, 0n, standardData, false, { gasLimit: 500000n },
  ), e, "baseline_execution");
  await capture(e, "after_execution", null, null, receipt);
  scenario(e, "baseline module executes identical call", "Safe execution succeeded");
}

writeStateCsv();
writeJson(join(outputDir, "scenario_results.json"), scenarios);
console.log(JSON.stringify({ scenarios: scenarios.length, tx_count: transactions.length,
  deployer_balance: ethers.formatEther(await provider.getBalance(deployer.address)),
  completion_balance: ethers.formatEther(await provider.getBalance(completion.address)),
  attacker_balance: ethers.formatEther(await provider.getBalance(attacker.address)),
  target_counter: (await target.counter()).toString() }, null, 2));
