import {pathToFileURL} from 'node:url';

const REPOSITORY='jussray/jbh-private';
const KNOWN=Object.freeze({
  '.github/workflows/security-build.yml':'private_security_build',
  '.github/workflows/secret-history-scan.yml':'secret_history',
  '.github/workflows/merge-membrane-exact-head.yml':'merge_membrane',
  '.github/workflows/paid-order-reconciliation-exact-head.yml':'paid_order',
  '.github/workflows/control-room-test-ledger.yml':'test_ledger',
});
const TRANSIENT_SETUP=new Set(['Set up job','Select hosted Node 24 without setup-node']);
const SHA=/^[a-f0-9]{40}$/;

export function classify(run,jobs,{repositoryId,runId,headSha,attempt}={}){
  const result=(reason,subject=null)=>({schema:'jbh/ci-triage@v1',reason,subject,automaticMutation:false,checkoutAuthority:false});
  const workflowPath=typeof run?.path==='string'?run.path.replace(/@(?:refs\/heads\/)?main$/,''):null;
  const lane=workflowPath&&Object.hasOwn(KNOWN,workflowPath)?KNOWN[workflowPath]:null;
  if(!Number.isSafeInteger(repositoryId)||repositoryId<=0||!Number.isSafeInteger(runId)||runId<=0||
    run?.id!==runId||!SHA.test(headSha??'')||run.head_sha!==headSha||
    run.repository?.id!==repositoryId||run.head_repository?.id!==repositoryId||
    run.repository?.full_name!==REPOSITORY||run.head_repository?.full_name!==REPOSITORY||
    run.head_branch!=='main'||!['push','workflow_dispatch'].includes(run.event)||!lane||
    run.status!=='completed'||!Number.isSafeInteger(attempt)||attempt<1||run.run_attempt!==attempt)
    return result('untrusted_or_unsupported');
  const subject={lane,runId,headSha,attempt:run.run_attempt};
  if(run.conclusion==='success')return result('workflow_passed_no_commerce_claim',subject);
  if(run.conclusion!=='failure')return result('review_workflow_conclusion',subject);
  if(!Number.isSafeInteger(jobs?.total_count)||jobs.total_count!==jobs.jobs?.length||
     !Array.isArray(jobs.jobs)||jobs.jobs.length===0||jobs.jobs.length>100||
     jobs.jobs.some(j=>j?.run_id!==runId||j.status!=='completed'))
    return result('job_evidence_unavailable',subject);
  const failed=jobs.jobs.filter(j=>j.conclusion==='failure');
  if(!failed.length||jobs.jobs.some(j=>!['success','failure','skipped','neutral'].includes(j.conclusion)))
    return result('review_nonstandard_failed_job',subject);
  if(lane==='paid_order')return result('review_payment_reconciliation_no_runtime_changes',subject);
  if(lane==='secret_history')return result('review_scan_privately_do_not_suppress',subject);
  if(lane==='merge_membrane')return result('review_exact_head_and_protected_gate',subject);
  if(lane==='test_ledger')return result('review_exact_head_ledger_evidence_no_status_inference',subject);
  const setupOnly=failed.every(j=>{
    if(!Array.isArray(j.steps)||j.steps.some(s=>!['success','failure','skipped'].includes(s?.conclusion)))return false;
    const steps=j.steps.filter(s=>s.conclusion==='failure');
    return steps.length===1&&TRANSIENT_SETUP.has(steps[0].name);
  });
  return result(setupOnly&&run.run_attempt===1?'inspect_runner_before_one_manual_retry':'review_security_build_no_gate_bypass',subject);
}

async function main(){
  const {GH_TOKEN,GITHUB_REPOSITORY,GITHUB_REPOSITORY_ID,RUN_ID,RUN_HEAD_SHA,RUN_ATTEMPT}=process.env;
  if(GITHUB_REPOSITORY!==REPOSITORY||!GH_TOKEN||!/^\d+$/.test(RUN_ID??'')||!/^\d+$/.test(GITHUB_REPOSITORY_ID??'')||!/^\d+$/.test(RUN_ATTEMPT??'')||!SHA.test(RUN_HEAD_SHA??''))
    throw Error('invalid fixed-repository Actions subject');
  const runId=Number(RUN_ID),repositoryId=Number(GITHUB_REPOSITORY_ID),attempt=Number(RUN_ATTEMPT);
  if(!Number.isSafeInteger(runId)||runId<1||!Number.isSafeInteger(repositoryId)||repositoryId<1||!Number.isSafeInteger(attempt)||attempt<1)
    throw Error('invalid numeric Actions subject');
  const path='https://api.github.com/repos/'+REPOSITORY+'/actions/runs/'+runId+'/attempts/'+attempt;
  async function get(url){
    const response=await fetch(url,{method:'GET',redirect:'error',signal:AbortSignal.timeout(10000),headers:{
      Authorization:'Bearer '+GH_TOKEN,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28',
    }});
    if(!response.ok)throw Error('Actions metadata unavailable');
    return response.json();
  }
  const authority={repositoryId,runId,headSha:RUN_HEAD_SHA,attempt};
  const run=await get(path);
  const initial=classify(run,null,authority);
  const receipt=initial.reason==='job_evidence_unavailable'
    ? classify(run,await get(path+'/jobs?per_page=100'),authority):initial;
  console.log(JSON.stringify(receipt));
  if(!receipt.subject||receipt.reason==='job_evidence_unavailable')process.exitCode=1;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)
  main().catch(()=>{console.error('JBH CI triage could not verify the Actions subject');process.exitCode=1;});
