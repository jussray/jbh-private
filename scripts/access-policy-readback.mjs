import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
const idOk=v=>typeof v==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(v);
const mailOk=v=>typeof v==='string'&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const consumer=new Set(['gmail.com','outlook.com','hotmail.com','yahoo.com','icloud.com']);
export function assess({apps,reusable}){
 if(!Array.isArray(apps)||!Array.isArray(reusable))throw Error('INVALID_INVENTORY');
 const findings=[];const seen=new Set();
 function inspect(p,appId){
  if(!idOk(p?.id)||!['allow','deny','bypass','non_identity'].includes(p.decision)||!Array.isArray(p.include)||!p.include.length)throw Error('INVALID_POLICY');
  const key=appId+':'+p.id;if(seen.has(key))throw Error('DUPLICATE_POLICY');seen.add(key);
  const add=kind=>findings.push({appId,policyId:p.id,kind});
  if(p.decision!=='deny'&&p.include.some(x=>Object.hasOwn(x,'everyone')))add(p.decision==='non_identity'?'unrestricted_service_auth':'unrestricted_'+p.decision);
  if(p.include.some(x=>Object.hasOwn(x,'email')&&!mailOk(x.email?.email)))add('malformed_email');
  if(appId===null&&p.decision==='allow'&&p.app_count===0&&p.include.some(x=>consumer.has(x.email_domain?.domain?.toLowerCase())))add('unused_consumer_domain');
 }
 const ids=new Set();for(const a of apps){if(!idOk(a?.id)||ids.has(a.id)||!Array.isArray(a.policies))throw Error('INVALID_APPLICATION');ids.add(a.id);for(const p of a.policies)inspect(p,a.id);}
 for(const p of reusable)inspect(p,null);
 findings.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
 return {schema:'fcr/access-policy-readback@v1',scope:'listed-policy-conditions-only',status:findings.length?'review_required':'no_listed_conditions',appCount:apps.length,reusableCount:reusable.length,findings,canClose:false,canAuthorizeMutation:false,containsCredentials:false};
}
export async function observe({account,token,fetcher=fetch}){
 if(!/^[a-f0-9]{32}$/.test(account??'')||!token||/[^\x21-\x7e]/.test(token))throw Error('READBACK_CONFIG_INVALID');
 const base='https://api.cloudflare.com/client/v4/accounts/'+account+'/access/';
 async function list(path){const all=[];let expectedPages,expectedCount;for(let page=1;page<=100;page++){
  const url=new URL(path,base);url.searchParams.set('page',String(page));url.searchParams.set('per_page','100');
  const res=await fetcher(url.toString(),{method:'GET',headers:{Authorization:'Bearer '+token,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(12000)});
  if(!res.ok)throw Error('READBACK_HTTP_'+res.status);const b=await res.json(),i=b.result_info;
  if(b.success!==true||!Array.isArray(b.result)||i?.page!==page||!Number.isInteger(i.total_pages)||i.total_pages<0||!Number.isInteger(i.total_count)||i.total_count<0)throw Error('READBACK_INCOMPLETE');
  if(page===1){expectedPages=i.total_pages;expectedCount=i.total_count;}if(i.total_pages!==expectedPages||i.total_count!==expectedCount)throw Error('READBACK_CHANGED');all.push(...b.result);
  if(page>=expectedPages){if(all.length!==expectedCount)throw Error('READBACK_INCOMPLETE');return all;}
 }throw Error('READBACK_PAGE_LIMIT');}
 const apps=await list('apps');const reusable=await list('policies');const hydrated=[];
 for(const a of apps){if(!idOk(a?.id))throw Error('INVALID_APPLICATION');hydrated.push({id:a.id,policies:await list('apps/'+a.id+'/policies')});}
 const receipt=assess({apps:hydrated,reusable});return {...receipt,observedAt:new Date().toISOString(),digest:'sha256:'+createHash('sha256').update(JSON.stringify(receipt)).digest('hex')};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{const result=await observe({account:process.env.CF_ACCOUNT_ID,token:process.env.CF_ACCESS_READ_TOKEN});console.log(JSON.stringify(result,null,2));if(result.status!=='no_listed_conditions')process.exitCode=1;}
 catch{console.error('Access readback blocked; no closure or mutation authorized.');process.exitCode=2;}
}
