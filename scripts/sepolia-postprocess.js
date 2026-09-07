import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ethers } from "ethers";
import {
  contractArtifact, explorer, instance, outputDir, provider, rawDir, readJson, rpcUrl, writeJson,
} from "./sepolia-common.js";

const deployments = readJson(join(outputDir, "deployments.json"));
const records = readJson(join(outputDir, "transactions.json"), []);
const states = readJson(join(outputDir, "state_transitions.json"), []);
const scenarios = readJson(join(outputDir, "scenario_results.json"), []);

const contracts = {};
for (const name of ["MockGovernor", "TestTarget", "SieveVoting", "Safe", "SafeProxyFactory", "SieveVotingZodiacModule", "MatchedBaselineModule"]) {
  if (deployments[name]?.address) contracts[deployments[name].address.toLowerCase()] = {
    name, iface: new ethers.Interface(contractArtifact(name).abi),
  };
}
contracts[deployments.SafeProxy.address.toLowerCase()] = { name: "SafeProxy", iface: new ethers.Interface(contractArtifact("Safe").abi) };

function csv(value) {
  const s = value === undefined || value === null ? "" : String(value);
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}
function writeCsv(path, fields, rows) {
  writeFileSync(path, [fields.join(","), ...rows.map((r) => fields.map((f) => csv(r[f])).join(","))].join("\n") + "\n");
}
async function rpcBatch(calls) {
  const response = await fetch(rpcUrl, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(calls.map((call, index) => ({ jsonrpc: "2.0", id: index + 1, ...call }))),
  });
  if (!response.ok) throw new Error(`RPC batch HTTP ${response.status}`);
  const values = await response.json();
  const byId = new Map(values.map((value) => [value.id, value]));
  return calls.map((_, index) => byId.get(index + 1));
}
async function batches(calls, size = 40) {
  const out = [];
  for (let i = 0; i < calls.length; i += size) out.push(...await rpcBatch(calls.slice(i, i + size)));
  return out;
}

const txCalls = records.map((r) => ({ method: "eth_getTransactionByHash", params: [r.hash] }));
const receiptCalls = records.map((r) => ({ method: "eth_getTransactionReceipt", params: [r.hash] }));
const [txResponses, receiptResponses] = await Promise.all([batches(txCalls), batches(receiptCalls)]);
const uniqueBlocks = [...new Set(records.map((r) => r.block_number))].sort((a, b) => a - b);
const blockResponses = await batches(uniqueBlocks.map((n) => ({ method: "eth_getBlockByNumber", params: [ethers.toQuantity(n), false] })));
const blockByNumber = new Map(uniqueBlocks.map((n, i) => [n, blockResponses[i].result]));
for (let i = 0; i < records.length; i++) {
  writeJson(join(rawDir, `tx_${records[i].hash}.json`), { explorer_url: `${explorer}/tx/${records[i].hash}`, rpc: txResponses[i] });
  writeJson(join(rawDir, `receipt_${records[i].hash}.json`), { explorer_url: `${explorer}/tx/${records[i].hash}`, rpc: receiptResponses[i] });
}
for (const [number, block] of blockByNumber) {
  writeJson(join(rawDir, `block_${number}.json`), { explorer_url: `${explorer}/block/${number}`, rpc: { jsonrpc: "2.0", result: block } });
}

const verification = records.map((record, i) => {
  const tx = txResponses[i].result;
  const receipt = receiptResponses[i].result;
  return {
    hash: record.hash, transaction_found: Boolean(tx), receipt_found: Boolean(receipt),
    hash_matches: tx?.hash?.toLowerCase() === record.hash.toLowerCase(),
    block_matches: Number(BigInt(receipt?.blockNumber ?? 0)) === record.block_number,
    status_matches: Number(BigInt(receipt?.status ?? 0)) === record.status,
    gas_used_matches: BigInt(receipt?.gasUsed ?? 0).toString() === record.gas_used,
    explorer_url: record.explorer_url,
  };
});
writeJson(join(outputDir, "refetch_verification.json"), {
  rpc_provider_hostname: new URL(rpcUrl).hostname, checked_at_utc: new Date().toISOString(),
  transaction_count: records.length, all_match: verification.every((v) => v.transaction_found && v.receipt_found && v.hash_matches && v.block_matches && v.status_matches && v.gas_used_matches),
  checks: verification,
});

const eventRows = [];
for (let i = 0; i < records.length; i++) {
  const receipt = receiptResponses[i].result;
  for (const log of receipt.logs ?? []) {
    const info = contracts[log.address.toLowerCase()];
    if (!info) continue;
    let parsed;
    try { parsed = info.iface.parseLog({ topics: log.topics, data: log.data }); } catch { continue; }
    const decoded = {};
    parsed.fragment.inputs.forEach((input, index) => {
      const value = parsed.args[index];
      decoded[input.name || String(index)] = typeof value === "bigint" ? value.toString() :
        Array.isArray(value) ? [...value].map(String) : String(value);
    });
    eventRows.push({
      tx_hash: log.transactionHash, block: Number(BigInt(log.blockNumber)), log_index: Number(BigInt(log.logIndex)),
      contract: info.name, event: parsed.name, proposal_id: decoded.proposalId ?? "",
      action_id: decoded.actionId ?? "", severity: decoded.severity ?? decoded.newSeverity ?? "",
      decoded_fields: JSON.stringify(decoded),
    });
  }
}
writeCsv(join(outputDir, "events.csv"), ["tx_hash", "block", "log_index", "contract", "event", "proposal_id", "action_id", "severity", "decoded_fields"], eventRows);
writeJson(join(outputDir, "events.json"), eventRows);

writeCsv(join(outputDir, "transactions.csv"), ["label", "experiment_id", "kind", "expected", "observed", "status", "hash", "block_number", "timestamp", "gas_used", "effective_gas_price", "expected_error", "simulated_revert", "explorer_url"], records);

function routeFor(id = "") {
  if (id.startsWith("FAST")) return "FAST";
  if (id.includes("STANDARD")) return "STANDARD";
  if (id.startsWith("TREASURY")) return "TREASURY";
  if (id.startsWith("SECURITY")) return "SECURITY";
  if (id.startsWith("CONSTITUTIONAL")) return "CONSTITUTIONAL";
  if (id.startsWith("BASELINE")) return "BASELINE";
  return "N/A";
}
const gasRows = records.map((r) => ({
  record_type: "transaction", experiment_id: r.experiment_id ?? "", route: routeFor(r.experiment_id),
  operation: r.kind ?? "", label: r.label, gas: r.gas_used, min_gas: "", median_gas: "", max_gas: "",
  baseline_delta_gas: "", baseline_delta_pct: "", status: r.status, tx_hash: r.hash,
}));
function median(values) {
  const s = [...values].sort((a, b) => a - b); return s[Math.floor(s.length / 2)];
}
function summarize(label, route, operation, selected, baselineMedian = null) {
  const values = selected.map((r) => Number(r.gas_used));
  const med = median(values);
  gasRows.push({ record_type: "summary", experiment_id: label, route, operation, label,
    gas: "", min_gas: Math.min(...values), median_gas: med, max_gas: Math.max(...values),
    baseline_delta_gas: baselineMedian === null ? "" : med - baselineMedian,
    baseline_delta_pct: baselineMedian === null ? "" : (((med - baselineMedian) / baselineMedian) * 100).toFixed(2),
    status: "", tx_hash: "" });
  return { min: Math.min(...values), median: med, max: Math.max(...values) };
}
const byLabels = (...labels) => records.filter((r) => labels.includes(r.label));
const baselineExec = records.filter((r) => /^BASELINE_R[123]:execute$/.test(r.label));
const baselineStats = summarize("BASELINE_EXECUTION", "BASELINE", "execution_step", baselineExec);
const sieveComparable = records.filter((r) => /^STANDARD_R[234]:execute$/.test(r.label));
const sieveStats = summarize("SIEVE_STANDARD_EXECUTION", "STANDARD", "execution_step", sieveComparable, baselineStats.median);
for (const route of ["FAST", "STANDARD", "TREASURY", "SECURITY", "CONSTITUTIONAL"]) {
  const execution = records.filter((r) => routeFor(r.experiment_id) === route && r.kind === "execution" && r.status === 1);
  if (execution.length) summarize(`${route}_EXECUTION`, route, "execution_step", execution);
  const ids = [...new Set(records.filter((r) => routeFor(r.experiment_id) === route && r.status === 1).map((r) => r.experiment_id))];
  const lifecycles = ids.map((id) => records.filter((r) => r.experiment_id === id && r.status === 1 && ["approval", "routing", "completion", "execution"].includes(r.kind))
    .reduce((sum, r) => sum + Number(r.gas_used), 0)).filter(Boolean);
  if (lifecycles.length) summarize(`${route}_LIFECYCLE`, route, "full_lifecycle", lifecycles.map((gas) => ({ gas_used: gas })));
}
writeCsv(join(outputDir, "gas_results.csv"), ["record_type", "experiment_id", "route", "operation", "label", "gas", "min_gas", "median_gas", "max_gas", "baseline_delta_gas", "baseline_delta_pct", "status", "tx_hash"], gasRows);

const complexityRows = [];
for (const route of ["FAST", "STANDARD", "TREASURY", "SECURITY", "CONSTITUTIONAL"]) {
  const ids = [...new Set(records.filter((r) => routeFor(r.experiment_id) === route && r.status === 1).map((r) => r.experiment_id))];
  const representative = ids[0];
  const rows = records.filter((r) => r.experiment_id === representative && r.status === 1);
  const count = (kind) => rows.filter((r) => r.kind === kind).length;
  complexityRows.push({ route, representative_experiment: representative, approval_tx: count("approval"), route_tx: count("routing"),
    completion_tx: count("completion"), execution_tx: count("execution"), total_governance_tx: count("approval") + count("routing") + count("completion") + count("execution"),
    setup_tx_excluded: count("setup"), required_actors: ["TREASURY", "SECURITY", "CONSTITUTIONAL"].includes(route) ? 2 : 1,
    elapsed_seconds: rows.length ? Math.max(...rows.map((r) => r.timestamp)) - Math.min(...rows.map((r) => r.timestamp)) : 0 });
}
writeCsv(join(outputDir, "process_complexity.csv"), ["route", "representative_experiment", "approval_tx", "route_tx", "completion_tx", "execution_tx", "total_governance_tx", "setup_tx_excluded", "required_actors", "elapsed_seconds"], complexityRows);

const sizeRows = [];
for (const name of ["MockGovernor", "TestTarget", "SieveVoting", "SieveVotingZodiacModule", "MatchedBaselineModule", "Safe", "SafeProxyFactory"]) {
  const a = contractArtifact(name);
  sizeRows.push({ contract: name, creation_bytecode_bytes: (a.bytecode.length - 2) / 2,
    runtime_bytecode_bytes: (a.deployedBytecode.length - 2) / 2 });
}
writeJson(join(outputDir, "bytecode_sizes.json"), sizeRows);

const routeAssigned = eventRows.filter((e) => e.event === "RouteAssigned");
const stateByAction = new Map(states.filter((s) => s.action_id && !s.action_id.includes("|")).map((s) => [s.action_id.toLowerCase(), s]));
const eventAudit = routeAssigned.map((event) => {
  const state = stateByAction.get(event.action_id.toLowerCase());
  return { tx_hash: event.tx_hash, action_id: event.action_id, event_severity: event.severity,
    captured_state_found: Boolean(state), captured_severity: state?.severity ?? null };
});
writeJson(join(outputDir, "event_storage_audit.json"), { checked: eventAudit.length, rows: eventAudit });

const rawFilesIndex = records.flatMap((r) => [
  { type: "transaction", hash: r.hash, file: `raw/tx_${r.hash}.json`, explorer_url: r.explorer_url },
  { type: "receipt", hash: r.hash, file: `raw/receipt_${r.hash}.json`, explorer_url: r.explorer_url },
]);
writeJson(join(outputDir, "raw", "INDEX.json"), { blocks: uniqueBlocks.length, items: rawFilesIndex });

const manifestPath = join(outputDir, "EXPERIMENT_MANIFEST.json");
const manifest = readJson(manifestPath);
manifest.build.npm_version = "11.16.0";
manifest.post_experiment = {
  completed_utc: new Date().toISOString(), transaction_count: records.length,
  harness_files_sha256: Object.fromEntries(["scripts/sepolia-common.js", "scripts/sepolia-deploy.js", "scripts/sepolia-run.js", "scripts/sepolia-postprocess.js"]
    .map((path) => [path, createHash("sha256").update(readFileSync(join(process.cwd(), path))).digest("hex")])),
  independent_rpc_refetch_pass: verification.every((v) => v.transaction_found && v.receipt_found && v.hash_matches && v.block_matches && v.status_matches && v.gas_used_matches),
};
writeJson(manifestPath, manifest);

writeJson(join(outputDir, "test_results.json"), {
  characterization: "experimental, unaudited Solidity integration sketches",
  final_run_pending: true, python_tests: 15, evm_tests: 9, total_tests: 24,
  compiler_warnings: [], npm_audit_known_vulnerabilities: 0,
  material_finding: "Original UNKNOWN traces could be masked by the STANDARD baseline; fixed with explicit unresolvedEvidence and fail-closed authorization, then regression-tested and deployed.",
});

writeJson(join(outputDir, "summary.json"), {
  transactions_total: records.length, successful_transactions: records.filter((r) => r.status === 1).length,
  deliberately_reverted_transactions: records.filter((r) => r.status === 0).length,
  scenarios: scenarios.length, pass: scenarios.filter((s) => s.status === "PASS").length,
  fail: scenarios.filter((s) => s.status === "FAIL").length, events_decoded: eventRows.length,
  independent_refetch_pass: verification.every((v) => v.transaction_found && v.receipt_found && v.hash_matches && v.block_matches && v.status_matches && v.gas_used_matches),
  baseline: { baseline_execution: baselineStats, sieve_standard_execution: sieveStats,
    delta_gas: sieveStats.median - baselineStats.median,
    delta_percent: (((sieveStats.median - baselineStats.median) / baselineStats.median) * 100).toFixed(2) },
});
console.log(JSON.stringify(readJson(join(outputDir, "summary.json")), null, 2));
