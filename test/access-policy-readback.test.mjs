import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assess, observe} from '../scripts/access-policy-readback.mjs';
const policy=(id,decision,include,app_count=1)=>({id,decision,include,app_count});
const everyone={everyone:{}};
const app=(id,policies)=>({id,policies});
const snapshot=(apps=[],reusable=[])=>({apps,reusable});
test('public bypass remains open even with an Allow policy',()=>{
 const r=assess(snapshot([app('a',[policy('p','allow',[{email_domain:{domain:'example.org'}}]),policy('b','bypass',[everyone])])]));
 assert.equal(r.status,'review_required');assert.equal(r.findings[0].kind,'unrestricted_bypass');assert.equal(r.canClose,false);
});
test('Everyone allow is flagged',()=>assert.equal(assess(snapshot([app('a',[policy('p','allow',[everyone])])])).findings[0].kind,'unrestricted_allow'));
test('malformed email selectors are flagged without exposing addresses',()=>{const r=assess(snapshot([],[policy('p','allow',[{email:{email:'a@example.org b@example.org'}}])]));assert.equal(r.findings[0].kind,'malformed_email');assert.ok(!JSON.stringify(r).includes('example.org'));});
test('unused broad domain is review only',()=>assert.equal(assess(snapshot([],[policy('p','allow',[{email_domain:{domain:'gmail.com'}}],0)])).findings[0].kind,'unused_consumer_domain'));
test('clean inventory is not closure authorization',()=>{const r=assess(snapshot([app('a',[policy('p','allow',[{email:{email:'a@example.org'}}])])]));assert.equal(r.status,'no_listed_conditions');assert.equal(r.canClose,false);});
test('missing policy data fails closed',()=>assert.throws(()=>assess(snapshot([{id:'a'}]))));
test('provider pagination and individual policy readbacks are GET only',async()=>{const calls=[];const fake=async(url,opts)=>{calls.push([url,opts.method]);const u=new URL(url);let result;if(u.pathname.endsWith('/apps')) result=[{id:'a'}];else if(u.pathname.endsWith('/apps/a/policies')) result=[policy('p','bypass',[everyone])];else result=[];return {ok:true,json:async()=>({success:true,result,result_info:{page:1,total_pages:1,total_count:result.length}})}};const r=await observe({account:'a'.repeat(32),token:'test-token',fetcher:fake});assert.equal(r.status,'review_required');assert.ok(calls.every(c=>c[1]==='GET'));});
test('unavailable provider evidence does not pass',async()=>{await assert.rejects(observe({account:'a'.repeat(32),token:'test-token',fetcher:async()=>({ok:false,status:403})}),/HTTP_403/)});

test('conditional Everyone, deny, and Service Auth stay distinct',()=>{
 const r=assess(snapshot([app('a',[
   {...policy('b','bypass',[everyone]),require:[{device_posture:{}}]},
   policy('c','deny',[everyone]),policy('d','non_identity',[everyone]),
 ])]));
 assert.deepEqual(r.findings.map(f=>f.kind),['conditional_bypass_everyone_review','service_auth_everyone_review']);
});
test('malformed rules and repeated applications block rather than look green',()=>{
 assert.throws(()=>assess(snapshot([app('a',[policy('b','bypass',[null])])])),/INVALID_POLICY_RULES/);
 assert.throws(()=>assess(snapshot([app('a',[]),app('a',[])])),/INVALID_APPLICATION/);
});
test('published receipt is bound to exact repository source but contains no policy or app identifiers',async()=>{
 const {summarize}=await import('../scripts/access-policy-readback.mjs');
 const r=assess(snapshot([app('private-app-fixture',[policy('private-policy-fixture','bypass',[everyone])])]));
 const p={repository:'jussray/jbh-private',sha:'a'.repeat(40),runId:'2',attempt:'1'};
 assert.equal(summarize(r,p).findingCounts.unrestricted_bypass,1);
 assert.doesNotMatch(JSON.stringify(summarize(r,p)),/private-.+-fixture/);
 assert.equal(summarize(r,p).canAuthorizeMutation,false);
 assert.throws(()=>summarize(r,{...p,sha:'main'}),/SUBJECT_INVALID/);
});
