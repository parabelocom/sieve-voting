import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ethers } from "ethers";

const root=process.cwd(),out=process.env.SIEVE_OUTPUT_DIR?resolve(process.env.SIEVE_OUTPUT_DIR):join(root,"outputs","sepolia");
const txs=JSON.parse(readFileSync(join(out,"transactions.json"))).sort((a,b)=>a.block_number-b.block_number||(a.transaction_index??0)-(b.transaction_index??0));
const events=JSON.parse(readFileSync(join(out,"events.json"))).sort((a,b)=>a.block-b.block||(a.transaction_index??0)-(b.transaction_index??0)||a.log_index-b.log_index);
let deployments=null;try{deployments=JSON.parse(readFileSync(join(out,"deployments.json")));}catch{}
const names=["UNKNOWN","FAST","STANDARD","TREASURY","SECURITY","CONSTITUTIONAL"],zero="0x"+"0".repeat(64);
const proposalMap={H1_STANDARD_R1:21001,STANDARD_R2:21002,STANDARD_R3:21003,STANDARD_R4:21004,FAST:21100,TREASURY_R1:22001,SECURITY_R1:23001,CONSTITUTIONAL:24001,H2_UNKNOWN:25001,H8_H9_H10_ESCALATION:27001,H11_REVOCATION:28001,H5_UNAUTHORIZED_CONTROLLER:29001,H12_ATOMIC_ROLLBACK_R1:30001,T2_FAST_TARGET_SCOPE:31002,T3_EXACT_PAYLOAD_BINDING:31003,T5_ALL_UNKNOWN:31005,T6_SECURITY_PLUS_UNKNOWN:31006,T7_TREASURY_PLUS_UNKNOWN:31007};
const eventsByHash=new Map();for(const e of events){const a=eventsByHash.get(e.tx_hash.toLowerCase())??[];a.push(e);eventsByHash.set(e.tx_hash.toLowerCase(),a);}
const coreAddress=deployments?.SieveVoting?.address?.toLowerCase()??"0x0000000000000000000000000000000000000001",unknownAddress=deployments?.AllUnknownSieveVotingHarness?.address?.toLowerCase()??"0x0000000000000000000000000000000000000002";
const targetA=deployments?.TestTarget?.address?.toLowerCase()??"0x0000000000000000000000000000000000000003",targetB=deployments?.TestTargetB?.address?.toLowerCase()??"0x0000000000000000000000000000000000000004";
const key=(contract,action)=>`${contract.toLowerCase()}:${action.toLowerCase()}`;
const approvals=new Map(),approvedHashes=new Map(),routes=new Map(),pendingUnresolved=new Map(),actionForProposal=new Map();
const delay=new Map(),completionRequired=new Map(); let counterA=0,counterB=0;
function approvalKey(contract,p){return `${contract.toLowerCase()}:${p}`;}
function list(value){if(Array.isArray(value))return value;if(typeof value==="string")try{return JSON.parse(value);}catch{}return[];}
function merge(current,added){for(const x of list(added))if(!current.includes(x))current.push(x);}
function apply(e,tx){
  const d=typeof e.decoded_fields==="string"?JSON.parse(e.decoded_fields):e.decoded_fields,contract=e.contract_address?.toLowerCase()??coreAddress;
  if(e.event==="ProposalApprovalChanged")approvals.set(approvalKey(contract,Number(d.proposalId)),String(d.approved)==="true");
  if(e.event==="ApprovedActionCommitted")approvedHashes.set(approvalKey(contract,Number(d.proposalId)),String(d.approved)==="true"?d.actionHash:zero);
  if(e.event==="ParamChanged"&&d.parameter==="requiredDelay")delay.set(`${contract}:${Number(d.newValue)}`,Number(d.newValue));
  if(e.event==="CompletionAuthorityChanged")completionRequired.set(`${contract}:${Number(d.severity)}`,String(d.required)==="true");
  if(e.event==="EvidenceResolutionChanged"){
    const k=key(contract,e.action_id),value=String(d.unresolved)==="true";pendingUnresolved.set(k,value);if(routes.has(k))routes.get(k).unresolved=value;
  }
  if(e.event==="RouteAssigned"){
    const k=key(contract,e.action_id),freshTraces=list(d.traces),r={contract,action:e.action_id,proposal:Number(d.proposalId??e.proposal_id),exists:true,severity:Number(d.severity??e.severity),traces:[],assigned_at:tx.timestamp,completed_for:0,completion_evidence_hash:zero,consumed:false,unresolved:pendingUnresolved.get(k)??freshTraces.includes("UNKNOWN_EVIDENCE")};merge(r.traces,freshTraces);routes.set(k,r);actionForProposal.set(approvalKey(contract,r.proposal),e.action_id);
  }
  if(e.event==="RouteReevaluated"){
    const r=routes.get(key(contract,e.action_id));if(r){r.severity=Number(d.newSeverity);merge(r.traces,d.newTraces);r.assigned_at=tx.timestamp;r.completed_for=0;r.completion_evidence_hash=zero;}
  }
  if(e.event==="RouteCompleted"){
    const r=routes.get(key(contract,e.action_id));if(r){r.completed_for=Number(d.severity);r.completion_evidence_hash=d.evidenceHash;}
  }
  if(e.event==="RouteConsumed"){const r=routes.get(key(contract,e.action_id));if(r)r.consumed=true;}
  if(e.event==="CounterIncremented"){
    if(contract===targetA)counterA=Number(d.newValue);else if(contract===targetB)counterB=Number(d.newValue);
  }
}
function state(experiment,step,p,contract,action,tx){
  const r=action?routes.get(key(contract,action)):null,severity=r?.severity??0;
  const wait=delay.get(`${contract}:${severity}`)??({1:0,2:3600,3:86400,4:604800,5:1814400}[severity]??0);
  const requires=completionRequired.get(`${contract}:${severity}`)??[3,4,5].includes(severity);
  const satisfied=Boolean(r?.exists&&!r.consumed&&!r.unresolved&&severity!==0&&tx.timestamp>=r.assigned_at+wait&&(!requires||r.completed_for>=severity));
  return{experiment_id:experiment,step,proposal_id:p??"",approval_registered:p?approvals.get(approvalKey(contract,p))??false:false,approved_action_hash:p?approvedHashes.get(approvalKey(contract,p))??zero:zero,action_id:action??"",route_exists:r?.exists??false,severity:r?names[severity]:"UNKNOWN",trace_count:r?.traces.length??0,traces:r?.traces.join("|")??"",assigned_at:r?.assigned_at??0,completed_for:names[r?.completed_for??0],completion_evidence_hash:r?.completion_evidence_hash??zero,unresolved_evidence:r?.unresolved??false,route_satisfied:satisfied,consumed:r?.consumed??false,target_state:String(counterA),target_b_state:String(counterB),tx_hash:tx.hash,block_number:tx.block_number,transaction_index:tx.transaction_index??0};
}
const rows=[];
for(const tx of txs){
  const experiment=tx.experiment_id,p=proposalMap[experiment],contract=experiment==="T5_ALL_UNKNOWN"?unknownAddress:coreAddress;
  const action=p?actionForProposal.get(approvalKey(contract,p)):null;
  const suffix=tx.label.split(":").at(-1);
  if(experiment&&p)rows.push(state(experiment,`before_${suffix}`,p,contract,action,tx));
  if(tx.status===1)for(const e of eventsByHash.get(tx.hash.toLowerCase())??[])apply(e,tx);
  const afterAction=p?actionForProposal.get(approvalKey(contract,p)):null;
  if(experiment&&p)rows.push(state(experiment,`after_${suffix}`,p,contract,afterAction,tx));
}
if(deployments){const abi=ethers.AbiCoder.defaultAbiCoder(),chainId=11155111n;const standardData=new ethers.Interface(["function incrementBy(uint256)"]).encodeFunctionData("incrementBy",[1n]);const action=(p)=>ethers.keccak256(abi.encode(["uint256","address","uint256","bytes","bool","uint256","address"],[p,deployments.TestTarget.address,0n,standardData,false,chainId,deployments.SieveVoting.address]));rows.push({experiment_id:"H7_ACTION_IDENTITY",step:"computed",proposal_id:"26001|26002",approval_registered:false,approved_action_hash:zero,action_id:`${action(26001n)}|${action(26002n)}`,route_exists:false,severity:"",trace_count:0,traces:"",assigned_at:0,completed_for:"",completion_evidence_hash:zero,unresolved_evidence:false,route_satisfied:false,consumed:false,target_state:String(counterA),target_b_state:String(counterB),tx_hash:"",block_number:txs.at(-1).block_number,transaction_index:0});}
const fields=["experiment_id","step","proposal_id","approval_registered","approved_action_hash","action_id","route_exists","severity","trace_count","traces","assigned_at","completed_for","completion_evidence_hash","unresolved_evidence","route_satisfied","consumed","target_state","target_b_state","tx_hash","block_number","transaction_index"],esc=v=>/[",\n]/.test(String(v??""))?`"${String(v??"").replaceAll('"','""')}"`:String(v??"");
writeFileSync(join(out,"state_transitions.json"),JSON.stringify(rows,null,2)+"\n");
writeFileSync(join(out,"state_transitions.csv"),[fields.join(","),...rows.map(r=>fields.map(f=>esc(r[f])).join(","))].join("\n")+"\n");
writeFileSync(join(out,"STATE_TRANSITIONS_METHOD.md"),"# State-transition reconstruction\n\nThis reconstruction replays independently refetched Sepolia receipts and decoded logs in `(block, transactionIndex, logIndex)` order. It applies state-changing events only from receipts with `status=1`; status-0 transactions contribute observations but no state mutations. `EvidenceResolutionChanged` is retained even when emitted before `RouteAssigned`, trace arrays use insertion-ordered set union, and target A/B counters are tracked separately by emitting address. Current-state verification is performed separately in `storage_verification.json` using live `eth_call`.\n");
console.log(JSON.stringify({rows:rows.length,routes:routes.size,approvals:approvals.size,counterA,counterB},null,2));
