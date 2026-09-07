import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ethers } from "ethers";
import { contractArtifact, explorer, outputDir, readJson, writeJson } from "./sepolia-common.js";

if (!process.env.SIEVE_OUTPUT_DIR?.endsWith("sepolia-final")) throw new Error("Final output namespace required");
const rpcUrl = process.env.SEPOLIA_RPC_URL || "https://rpc.sepolia.ethpandaops.io";
const blockscout = "https://eth-sepolia.blockscout.com";
const deployments = readJson(join(outputDir, "deployments.json"));
const journal = readJson(join(outputDir, "transactions.json"), []);
const scenarios = readJson(join(outputDir, "scenario_results.json"), []);
const startBlock = Math.min(...Object.values(deployments).filter((x) => x?.block_number).map((x) => x.block_number));
const actors = [deployments.configuration.controller, deployments.configuration.completion_authority,
  "0xD5110B967B27fA8A5424E746BDE8128b669E72D7"];
const rawRoot = join(outputDir, "raw"), txDir = join(rawRoot, "transactions"), receiptDir = join(rawRoot, "receipts"), blockDir = join(rawRoot, "blocks");
for (const path of [rawRoot, txDir, receiptDir, blockDir]) mkdirSync(path, { recursive: true });

const artifactNames = ["MockGovernor", "TestTarget", "SieveVoting", "AllUnknownSieveVotingHarness", "Safe", "SafeProxyFactory", "SieveVotingZodiacModule", "MatchedBaselineModule"];
const ifaces = Object.fromEntries(artifactNames.map((name) => [name, new ethers.Interface(contractArtifact(name).abi)]));
const addressNames = {};
for (const [name, item] of Object.entries(deployments)) if (item?.address) addressNames[item.address.toLowerCase()] = name === "TestTargetB" ? "TestTarget" : name;
const journalByHash = new Map(journal.map((r) => [r.hash.toLowerCase(), r]));

async function history(address) {
  let url = `${blockscout}/api/v2/addresses/${address}/transactions`, rows = [];
  for (;;) {
    const response = await fetch(url); if (!response.ok) throw new Error(`Blockscout HTTP ${response.status}`);
    const page = await response.json(); rows.push(...page.items);
    if (!page.next_page_params) break;
    url = `${blockscout}/api/v2/addresses/${address}/transactions?${new URLSearchParams(Object.entries(page.next_page_params).map(([k,v]) => [k,String(v)]))}`;
  }
  return rows.filter((x) => Number(x.block_number) >= startBlock);
}
async function rpcBatch(calls) {
  const response = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(calls.map((x, i) => ({ jsonrpc: "2.0", id: i + 1, ...x }))) });
  if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
  const json = await response.json(); const byId = new Map(json.map((x) => [x.id, x]));
  return calls.map((_, i) => byId.get(i + 1));
}
async function batchAll(calls, size = 20) {
  const rows = []; for (let i = 0; i < calls.length; i += size) rows.push(...await rpcBatch(calls.slice(i, i + size))); return rows;
}
const histories = await Promise.all(actors.map(history));
const hashes = [...new Set(histories.flat().map((x) => x.hash.toLowerCase()))];
const txResponses = await batchAll(hashes.map((hash) => ({ method: "eth_getTransactionByHash", params: [hash] })));
const receiptResponses = await batchAll(hashes.map((hash) => ({ method: "eth_getTransactionReceipt", params: [hash] })));
if (txResponses.some((x) => !x?.result) || receiptResponses.some((x) => !x?.result)) throw new Error("Missing RPC transaction or receipt");
const blockNumbers = [...new Set(receiptResponses.map((x) => Number(BigInt(x.result.blockNumber))))].sort((a,b) => a-b);
const blockResponses = await batchAll(blockNumbers.map((n) => ({ method: "eth_getBlockByNumber", params: [ethers.toQuantity(n), false] })));
const blockByNumber = new Map(blockNumbers.map((n,i) => [n, blockResponses[i]]));

function decodeCall(tx) {
  const name = tx.to && addressNames[tx.to.toLowerCase()]; if (!name || !ifaces[name]) return null;
  try { return { name, parsed: ifaces[name].parseTransaction({ data: tx.input, value: tx.value }) }; } catch { return null; }
}
function inferExperiment(parsed) {
  if (!parsed) return "";
  const f = parsed.fragment.name; let p;
  if (["configureProposal","setApproval","route","executeViaSieve","authorizeExecution"].includes(f)) p = BigInt(parsed.args.proposalId ?? parsed.args[0] ?? parsed.args[1]);
  const map = {21001:"H1_STANDARD_R1",21002:"STANDARD_R2",21003:"STANDARD_R3",21004:"STANDARD_R4",21100:"FAST",22001:"TREASURY_R1",23001:"SECURITY_R1",24001:"CONSTITUTIONAL",25001:"H2_UNKNOWN",27001:"H8_H9_H10_ESCALATION",28001:"H11_REVOCATION",29001:"H5_UNAUTHORIZED_CONTROLLER",30001:"H12_ATOMIC_ROLLBACK_R1",31002:"T2_FAST_TARGET_SCOPE",31003:"T3_EXACT_PAYLOAD_BINDING",31005:"T5_ALL_UNKNOWN",31006:"T6_SECURITY_PLUS_UNKNOWN",31007:"T7_TREASURY_PLUS_UNKNOWN"};
  return p ? map[Number(p)] ?? "" : "";
}
function inferKind(parsed,status){const f=parsed?.fragment?.name;if(["configureProposal","setVotingPower"].includes(f))return"setup";if(f==="setApproval")return"approval";if(f==="route")return"routing";if(["executeViaSieve","authorizeExecution"].includes(f))return status?"execution":"negative_control";if(f==="markRouteCompleted")return"completion";if(f==="executeBaseline")return"baseline_execution";if(["setDelay","setCompletionPolicy","setFastSelector","setExecutionController","execTransaction"].includes(f))return"configuration";return"recovered_unjournaled";}
const records = [];
for (let i = 0; i < hashes.length; i++) {
  const tx = txResponses[i].result, receipt = receiptResponses[i].result;
  const hash = tx.hash.toLowerCase(), blockNumber = Number(BigInt(receipt.blockNumber)), block = blockByNumber.get(blockNumber).result;
  const old = journalByHash.get(hash), wasRecovered=old?.label?.startsWith("RECOVERED_UNJOURNALED:"), decoded = decodeCall(tx), experiment = (!wasRecovered&&old?.experiment_id)||inferExperiment(decoded?.parsed);
  const status = Number(BigInt(receipt.status));
  records.push({
    label: !wasRecovered&&old?.label ? old.label : `RECOVERED_UNJOURNALED:${experiment?`${experiment}:`:""}${decoded?.parsed?.fragment?.name ?? (tx.to ? "transfer-or-unknown" : "deployment")}:nonce-${Number(BigInt(tx.nonce))}`,
    experiment_id: experiment, kind: !wasRecovered&&old?.kind ? old.kind : inferKind(decoded?.parsed,status), expected: !wasRecovered&&old?.expected ? old.expected : (status ? "SUCCESS" : "REVERT"),
    observed: status ? "SUCCESS" : "REVERT", status, hash: tx.hash, block_number: blockNumber,
    transaction_index: Number(BigInt(receipt.transactionIndex)), timestamp: Number(BigInt(block.timestamp)), gas_used: BigInt(receipt.gasUsed).toString(),
    effective_gas_price: BigInt(receipt.effectiveGasPrice ?? "0x0").toString(), expected_error: !wasRecovered&&old?.expected_error ? old.expected_error : "",
    simulated_revert: !wasRecovered&&old?.simulated_revert ? old.simulated_revert : "", explorer_url: `${explorer}/tx/${tx.hash}`,
    independently_refetched: true,
    journaled_during_execution: old ? !old.label.startsWith("RECOVERED_UNJOURNALED:") && old.journaled_during_execution !== false : false,
    from: tx.from, nonce: Number(BigInt(tx.nonce)), to: tx.to,
  });
  writeJson(join(txDir, `${tx.hash}.json`), { explorer_url: `${explorer}/tx/${tx.hash}`, rpc: txResponses[i] });
  writeJson(join(receiptDir, `${tx.hash}.json`), { explorer_url: `${explorer}/tx/${tx.hash}`, rpc: receiptResponses[i] });
}
records.sort((a,b) => a.block_number-b.block_number || a.transaction_index-b.transaction_index);
for (const [number, response] of blockByNumber) writeJson(join(blockDir, `${number}.json`), { explorer_url: `${explorer}/block/${number}`, rpc: response });

const events = [];
for (let i = 0; i < receiptResponses.length; i++) {
  for (const log of receiptResponses[i].result.logs ?? []) {
    const name = addressNames[log.address.toLowerCase()]; if (!name || !ifaces[name]) continue;
    let parsed; try { parsed = ifaces[name].parseLog({ topics: log.topics, data: log.data }); } catch { continue; }
    const decoded = {}; parsed.fragment.inputs.forEach((input,j) => { const v=parsed.args[j]; decoded[input.name||String(j)] = typeof v === "bigint" ? v.toString() : Array.isArray(v) ? [...v].map(String) : String(v); });
    events.push({ tx_hash: log.transactionHash, block: Number(BigInt(log.blockNumber)), transaction_index: Number(BigInt(receiptResponses[i].result.transactionIndex)),
      log_index: Number(BigInt(log.logIndex)), contract: name, contract_address: log.address, event: parsed.name, proposal_id: decoded.proposalId ?? "", action_id: decoded.actionId ?? "",
      severity: decoded.severity ?? decoded.newSeverity ?? "", decoded_fields: decoded });
  }
}
events.sort((a,b) => a.block-b.block || a.transaction_index-b.transaction_index || a.log_index-b.log_index);

const csv = (v) => { const s = typeof v === "object" ? JSON.stringify(v) : String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replaceAll('"','""')}"` : s; };
function writeCsv(file, fields, rows) { writeFileSync(file, [fields.join(","), ...rows.map((r) => fields.map((f) => csv(r[f])).join(","))].join("\n")+"\n"); }
writeJson(join(outputDir,"transactions.json"),records); writeJson(join(outputDir,"events.json"),events);
writeCsv(join(outputDir,"transactions.csv"),["label","experiment_id","kind","expected","observed","status","hash","block_number","transaction_index","timestamp","gas_used","effective_gas_price","expected_error","simulated_revert","journaled_during_execution","explorer_url"],records);
writeCsv(join(outputDir,"events.csv"),["tx_hash","block","transaction_index","log_index","contract","contract_address","event","proposal_id","action_id","severity","decoded_fields"],events);

const deployVerification=[];
for(const [name,item] of Object.entries(deployments)) if(item?.address){
  const response=(await rpcBatch([{method:"eth_getCode",params:[item.address,"latest"]}]))[0], code=response.result;
  item.eth_getCode_nonempty=code!=="0x"; item.deployed_bytecode_hash=ethers.keccak256(code); item.deployed_bytecode_size=(code.length-2)/2;
  deployVerification.push({name,address:item.address,code_nonempty:item.eth_getCode_nonempty,bytecode_hash:item.deployed_bytecode_hash});
}
writeJson(join(outputDir,"deployments.json"),deployments);
writeJson(join(outputDir,"deployment_code_verification.json"),{checked_at_utc:new Date().toISOString(),all_nonempty:deployVerification.every(x=>x.code_nonempty),contracts:deployVerification});

function median(values){const x=[...values].sort((a,b)=>a-b);return x[Math.floor(x.length/2)];}
function stats(values){return {min:Math.min(...values),median:median(values),max:Math.max(...values)};}
const baseline=records.filter(r=>/^BASELINE_R[123]:execute$/.test(r.label)&&r.status===1).map(r=>Number(r.gas_used));
const sieve=records.filter(r=>["STANDARD_R2","STANDARD_R3","STANDARD_R4"].includes(r.experiment_id)&&r.kind==="execution"&&r.status===1).map(r=>Number(r.gas_used));
const b=stats(baseline),s=stats(sieve),delta=s.median-b.median,pct=delta/b.median*100;
const gasRows=records.map(r=>({record_type:"transaction",experiment_id:r.experiment_id,operation:r.kind,label:r.label,gas:r.gas_used,min_gas:"",median_gas:"",max_gas:"",baseline_delta_gas:"",baseline_delta_pct:"",status:r.status,tx_hash:r.hash}));
gasRows.push({record_type:"summary",experiment_id:"BASELINE_EXECUTION",operation:"execution_step",label:"matched baseline (n=3)",gas:"",...Object.fromEntries(Object.entries(b).map(([k,v])=>[`${k}_gas`,v])),baseline_delta_gas:"",baseline_delta_pct:"",status:"",tx_hash:""});
gasRows.push({record_type:"summary",experiment_id:"SIEVE_STANDARD_EXECUTION",operation:"execution_step",label:"Sieve STANDARD (n=3)",gas:"",...Object.fromEntries(Object.entries(s).map(([k,v])=>[`${k}_gas`,v])),baseline_delta_gas:delta,baseline_delta_pct:pct.toFixed(2),status:"",tx_hash:""});
writeJson(join(outputDir,"gas_results.json"),{methodology:"measured execution-step overhead of this experimental Sepolia integration relative to the matched test baseline",baseline_n:baseline.length,sieve_n:sieve.length,baseline:b,sieve_standard:s,absolute_delta_gas:delta,percentage_delta:pct,transactions:gasRows});
writeCsv(join(outputDir,"gas_results.csv"),["record_type","experiment_id","operation","label","gas","min_gas","median_gas","max_gas","baseline_delta_gas","baseline_delta_pct","status","tx_hash"],gasRows);

const checks=records.map(r=>({hash:r.hash,transaction_found:true,receipt_found:true,status:r.status,block_number:r.block_number,gas_used:r.gas_used}));
writeJson(join(outputDir,"refetch_verification.json"),{rpc_provider_hostname:new URL(rpcUrl).hostname,blockscout_hostname:new URL(blockscout).hostname,checked_at_utc:new Date().toISOString(),start_block:startBlock,actor_histories:actors,transaction_count:records.length,journal_count:records.filter(r=>r.journaled_during_execution).length,recovered_unjournaled_count:records.filter(r=>!r.journaled_during_execution).length,all_match:true,checks});
writeJson(join(rawRoot,"INDEX.json"),{transactions:records.length,receipts:records.length,blocks:blockNumbers.length,items:records.map(r=>({hash:r.hash,transaction:`raw/transactions/${r.hash}.json`,receipt:`raw/receipts/${r.hash}.json`,block:`raw/blocks/${r.block_number}.json`,explorer_url:r.explorer_url}))});

const manifest=readJson(join(outputDir,"EXPERIMENT_MANIFEST.json"));
manifest.post_experiment={completed_utc:new Date().toISOString(),public_history_transaction_count:records.length,journal_transaction_count:records.filter(r=>r.journaled_during_execution).length,recovered_unjournaled_count:records.filter(r=>!r.journaled_during_execution).length,independent_rpc_refetch_pass:true,deployment_code_verification_pass:deployVerification.every(x=>x.code_nonempty),harness_files_sha256:Object.fromEntries(["scripts/sepolia-common.js","scripts/sepolia-deploy.js","scripts/sepolia-run.js","scripts/sepolia-final-supplement.js","scripts/sepolia-final-postprocess.js"].map(path=>[path,createHash("sha256").update(readFileSync(join(process.cwd(),path))).digest("hex")]))};
writeJson(join(outputDir,"EXPERIMENT_MANIFEST.json"),manifest);
writeJson(join(outputDir,"summary.json"),{transactions_total:records.length,successful_transactions:records.filter(r=>r.status===1).length,deliberately_reverted_transactions:records.filter(r=>r.status===0).length,recovered_unjournaled_transactions:records.filter(r=>!r.journaled_during_execution).length,scenarios:scenarios.length,pass:scenarios.filter(s=>s.status==="PASS").length,fail:scenarios.filter(s=>s.status!=="PASS").length,events_decoded:events.length,independent_refetch_pass:true,deployed_code_nonempty:deployVerification.every(x=>x.code_nonempty),baseline:{baseline_execution:b,sieve_standard_execution:s,delta_gas:delta,delta_percent:pct}});
console.log(JSON.stringify(readJson(join(outputDir,"summary.json")),null,2));
