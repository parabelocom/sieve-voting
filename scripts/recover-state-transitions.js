import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ethers } from "ethers";

const root = process.cwd(), out = join(root, "outputs", "sepolia");
const txs = JSON.parse(readFileSync(join(out, "transactions.json")));
const events = JSON.parse(readFileSync(join(out, "events.json")));
const deployments = JSON.parse(readFileSync(join(out, "deployments.json")));
const coreArt = JSON.parse(readFileSync(join(root, ".hardhat-artifacts/contracts/core/SieveVoting.sol/SieveVoting.json")));
const targetArt = JSON.parse(readFileSync(join(root, ".hardhat-artifacts/experiments/sepolia/TestTarget.sol/TestTarget.json")));
const coreIface = new ethers.Interface(coreArt.abi);
const targetIface = new ethers.Interface(targetArt.abi);
const severityNames = ["UNKNOWN","FAST","STANDARD","TREASURY","SECURITY","CONSTITUTIONAL"];
const proposalByExperiment = {
  H1_STANDARD_R1:21001,STANDARD_R2:21002,STANDARD_R3:21003,STANDARD_R4:21004,FAST:21100,
  TREASURY_R1:22001,TREASURY_R2:22002,TREASURY_R3:22003,SECURITY_R1:23001,SECURITY_R2:23002,SECURITY_R3:23003,
  CONSTITUTIONAL:24001,H2_UNKNOWN:25001,H8_H9_H10_ESCALATION:27001,H11_REVOCATION:28001,H5_UNAUTHORIZED_CONTROLLER:29001,
  H12_ATOMIC_ROLLBACK_R1:30001,H12_ATOMIC_ROLLBACK_R2:30002,H12_ATOMIC_ROLLBACK_R3:30003,
};
const actionByProposal = new Map(events.filter((e) => e.event === "RouteAssigned").map((e) => [Number(e.proposal_id), e.action_id]));
async function callAt(iface, address, fn, args, blockTag) {
  const response = await fetch("https://1rpc.io/sepolia", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [
      { to: address, data: iface.encodeFunctionData(fn, args) }, ethers.toQuantity(blockTag),
    ] }),
  });
  const value = await response.json();
  if (value.error) throw new Error(`historical eth_call ${fn}: ${value.error.message}`);
  return iface.decodeFunctionResult(fn, value.result)[0];
}
async function state(experiment, step, proposalId, actionId, block, txHash = "") {
  const [approval, targetState] = await Promise.all([
    proposalId ? callAt(coreIface, deployments.SieveVoting.address, "approvalRegistered", [proposalId], block) : false,
    callAt(targetIface, deployments.TestTarget.address, "counter", [], block),
  ]);
  let route = { severity:0n,traces:[],assignedAt:0n,completedFor:0n,completionEvidenceHash:ethers.ZeroHash,exists:false,consumed:false };
  let unresolved = false, satisfied = false;
  if (actionId) {
    [route, unresolved, satisfied] = await Promise.all([
      callAt(coreIface, deployments.SieveVoting.address, "getRoute", [actionId], block),
      callAt(coreIface, deployments.SieveVoting.address, "unresolvedEvidence", [actionId], block),
      callAt(coreIface, deployments.SieveVoting.address, "routeSatisfied", [actionId], block),
    ]);
  }
  return { experiment_id:experiment,step,proposal_id:proposalId ?? "",approval_registered:approval,action_id:actionId ?? "",
    route_exists:route.exists,severity:severityNames[Number(route.severity)],trace_count:route.traces.length,traces:[...route.traces].join("|"),
    assigned_at:route.assignedAt.toString(),completed_for:severityNames[Number(route.completedFor)],completion_evidence_hash:route.completionEvidenceHash,
    unresolved_evidence:unresolved,route_satisfied:satisfied,consumed:route.consumed,target_state:targetState.toString(),tx_hash:txHash,block_number:block };
}
const rows = [];
const relevantKinds = new Set(["approval","routing","completion","execution","negative_control","baseline_execution"]);
for (const [experiment, proposalId] of Object.entries(proposalByExperiment)) {
  const relevant = txs.filter((t) => t.experiment_id === experiment && relevantKinds.has(t.kind)).sort((a,b)=>a.block_number-b.block_number);
  if (!relevant.length) continue;
  const action = actionByProposal.get(proposalId) ?? null;
  rows.push(await state(experiment,"before_experiment",proposalId,action,relevant[0].block_number-1));
  for (const record of relevant) rows.push(await state(experiment,`after_${record.label.split(":").slice(-1)[0]}`,proposalId,action,record.block_number,record.hash));
}
for (let i=1;i<=3;i++) {
  const e=`BASELINE_R${i}`, record=txs.find((t)=>t.experiment_id===e);
  rows.push(await state(e,"before_execution",null,null,record.block_number-1));
  rows.push(await state(e,"after_execution",null,null,record.block_number,record.hash));
}
rows.push({experiment_id:"H7_ACTION_IDENTITY",step:"computed",proposal_id:"26001|26002",approval_registered:false,
  action_id:"0x6e5776ecfc12848c5ad2c015203c6027df2061c8a8b10812d881139d5850918d|0x04d8e753f40fb7a3e27c0c7eab6c66e5d6c7b229207f96784c5af03d3932b50c",
  route_exists:false,severity:"",trace_count:0,traces:"",assigned_at:0,completed_for:"",completion_evidence_hash:"",unresolved_evidence:false,
  route_satisfied:false,consumed:false,target_state:"",tx_hash:"",block_number:11652263});
const csv = (v) => /[",\n]/.test(String(v ?? "")) ? `"${String(v ?? "").replaceAll('"','""')}"` : String(v ?? "");
const fields=["experiment_id","step","proposal_id","approval_registered","action_id","route_exists","severity","trace_count","traces","assigned_at","completed_for","completion_evidence_hash","unresolved_evidence","route_satisfied","consumed","target_state","tx_hash","block_number"];
writeFileSync(join(out,"state_transitions.csv"),[fields.join(","),...rows.map((r)=>fields.map((f)=>csv(r[f])).join(","))].join("\n")+"\n");
writeFileSync(join(out,"state_transitions.json"),JSON.stringify(rows,null,2)+"\n");
console.log(`state_rows=${rows.length}`);
