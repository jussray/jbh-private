import test from 'node:test';
import assert from 'node:assert/strict';
import {classify} from '../scripts/jbh-actions-triage.mjs';

const subject={runId:7,repositoryId:42,attempt:1,headSha:'a'.repeat(40)};
const repository={id:42,full_name:'jussray/jbh-private'};
const run={id:7,head_sha:subject.headSha,repository,head_repository:repository,head_branch:'main',
  path:'.github/workflows/security-build.yml',event:'push',status:'completed',conclusion:'failure',run_attempt:1};
const job=(name)=>({run_id:7,status:'completed',conclusion:'failure',steps:[{name,conclusion:'failure'}]});
const results=(...jobs)=>({total_count:jobs.length,jobs});
const route=(r=run,j=results(job('Set up job')))=>classify(r,j,subject);
test('runner bootstrap is a one-time manual retry recommendation only',()=>{
  assert.equal(route().reason,'inspect_runner_before_one_manual_retry');
  assert.equal(route({...run,run_attempt:2}).subject,null);
  assert.equal(classify({...run,run_attempt:2},results(job('Set up job')),{...subject,attempt:2}).reason,'review_security_build_no_gate_bypass');
  assert.equal(route({...run,path:run.path+'@refs/heads/main'}).reason,'inspect_runner_before_one_manual_retry');
  assert.equal(route().automaticMutation,false);
});
test('checks exact repository, trusted main subject, event, workflow, and SHA',()=>{
  for(const change of [{head_repository:{id:41}},{head_branch:'fork'},{event:'pull_request'},
    {path:'.github/workflows/deploy-private-payment-control.yml'},{head_sha:'b'.repeat(40)},
    {id:8},{status:'in_progress'}]){
    assert.equal(route({...run,...change}).subject,null);
  }
});
test('payment, secret and merge failures go only to fixed review routes',()=>{
  for(const [file,reason] of [
    ['paid-order-reconciliation-exact-head','review_payment_reconciliation_no_runtime_changes'],
    ['secret-history-scan','review_scan_privately_do_not_suppress'],
    ['merge-membrane-exact-head','review_exact_head_and_protected_gate'],
    ['control-room-test-ledger','review_exact_head_ledger_evidence_no_status_inference'],
  ]){
    const out=route({...run,path:'.github/workflows/'+file+'.yml'});
    assert.equal(out.reason,reason);
    assert.equal(out.checkoutAuthority,false);
  }
});
test('never echoes a job name, diagnostic step, or input payload',()=>{
  const marker='PRIVATE_SYNTHETIC_DATA_1234';
  const out=route({...run,display_title:marker},results({...job(marker),name:marker}));
  assert.equal(out.reason,'review_security_build_no_gate_bypass');
  assert.ok(!JSON.stringify(out).includes(marker));
});
test('missing, paginated, wrong-run and partial results cannot recommend a retry',()=>{
  for(const jobs of [null,{total_count:2,jobs:[job('Set up job')]},
    results({...job('Set up job'),run_id:9}),results({...job('Set up job'),status:'in_progress'})]){
    assert.equal(route(run,jobs).reason,'job_evidence_unavailable');
  }
});
test('green CI never implies payment eligibility',()=>{
  const out=route({...run,conclusion:'success'});
  assert.equal(out.reason,'workflow_passed_no_commerce_claim');
  assert.equal(out.checkoutAuthority,false);
});
