import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {buildReadinessResult,parseReadinessProbe} from "../../.worker-test-dist/jusspay-live-receipt-model.js";
const read=path=>readFileSync(new URL("../../"+path,import.meta.url),"utf8");
test("independent authority is denied by default, expires and cannot be written by the reader",()=>{
 const sql=read("admin/migrations/020_jbh_live_checkout_authority.sql");
 const policy=read("admin/payment-worker/src/jusspay-live-authority.ts");
 assert.match(sql,/approved boolean NOT NULL DEFAULT false/);
 assert.match(sql,/emergency_clear boolean NOT NULL DEFAULT false/);
 assert.match(sql,/REVOKE ALL ON public\.jbh_live_checkout_authority FROM PUBLIC/);
 assert.match(policy,/expires_at > statement_timestamp\(\)/);
 assert.match(policy,/url === env\.DATABASE_URL/);
 for(const permission of ["INSERT","UPDATE","DELETE","TRUNCATE","TRIGGER"]) assert.ok(policy.includes(",'"+permission+"')"));
 assert.match(policy,/catch \{ return false; \}/);
});
test("checkout probe checks authority but receipt recording is unchanged",()=>{
 const source=read("admin/payment-worker/src/jusspay-live-receipt.ts");
 const [receipt,probe]=source.split("export async function handleJussPayLiveReceiptReadiness");
 assert.doesNotMatch(receipt,/await liveCheckoutAuthority/);
 assert.match(probe,/if \(!await liveCheckoutAuthority\(env,coreReleaseSha\)\) return json\(\{error:"checkout_authority_unavailable"\},503\)/);
 assert.match(probe,/buildReadinessResult\(probe,env\.RELEASE_SHA\)/);
 const guard=probe.indexOf("if (!await liveCheckoutAuthority");
 const build=probe.indexOf("buildReadinessResult(probe,env.RELEASE_SHA)");
 const sign=probe.indexOf("signReadinessResponse(JSON.stringify(result),secret)");
 assert.ok(guard>=0 && guard<build && build<sign,"authorization must precede response construction and signing");
 const parsed=parseReadinessProbe({schema:"jbh-private/jusspay-live-readiness@v3",coreReleaseSha:"a".repeat(40),nonce:"12345678-1234-4234-8234-123456789abc"});
 assert.ok(parsed);
 assert.equal(buildReadinessResult(parsed,"b".repeat(40)).checkoutAuthority,"approved-v3");
});
test("legacy checkout cannot create a live order or Stripe session",()=>{
 const src=read("admin/api/checkout.ts");
 assert.match(src,/\^sk_test_/);
 assert.ok(src.indexOf("^sk_test_")<src.indexOf("storage.createOrder"));
 assert.ok(src.indexOf("^sk_test_")<src.indexOf("stripe.checkout.sessions.create"));
});

test("authority reader rejects column-level grants, role switching and elevated memberships",()=>{
 const policy=read("admin/payment-worker/src/jusspay-live-authority.ts");
 for(const s of ["current_user = session_user","pg_has_role(current_user,r.oid,'MEMBER')","r.rolsuper OR r.rolcreaterole OR r.rolbypassrls","has_any_column_privilege(current_user","has_any_column_privilege(r.oid","has_schema_privilege(r.oid,'public','CREATE')","SELECT relowner FROM pg_catalog.pg_class"]) assert.ok(policy.includes(s),s);
});

test("only an independently approved exact release pair can grant checkout readiness",()=>{
 const sql=read("admin/migrations/020_jbh_live_checkout_authority.sql");
 const policy=read("admin/payment-worker/src/jusspay-live-authority.ts");
 const receiver=read("admin/payment-worker/src/jusspay-live-receipt.ts");
 for(const s of ["core_release_sha","receiver_release_sha","NOT approved OR","expires_at IS NOT NULL"])assert.ok(sql.includes(s),s);
 for(const s of ["core_release_sha = ${coreReleaseSha}","receiver_release_sha = ${env.RELEASE_SHA}"])assert.ok(policy.includes(s),s);
 const schema="jbh-private/jusspay-live-readiness@v3";
 const coreReleaseSha="a".repeat(40),releaseSha="b".repeat(40),nonce="12345678-1234-4234-8234-123456789abc";
 const input={schema,coreReleaseSha,nonce};
 const parsed=parseReadinessProbe(input);
 assert.deepEqual(parsed,input);
 assert.equal(parseReadinessProbe({...input,schema:"jbh-private/jusspay-live-readiness@v1"}),null);
 assert.equal(parseReadinessProbe({...input,unexpected:true}),null);
 assert.equal(parseReadinessProbe({...input,coreReleaseSha:"invalid"}),null);
 assert.equal(parseReadinessProbe({...input,nonce:"invalid"}),null);
 const result=buildReadinessResult(parsed,releaseSha);
 assert.deepEqual(result,{schema,livemode:true,configured:true,checkoutAuthority:"approved-v3",coreReleaseSha,nonce,releaseSha});
 assert.deepEqual(Object.keys(result),["schema","livemode","configured","checkoutAuthority","coreReleaseSha","nonce","releaseSha"]);
 assert.match(receiver,/parseReadinessProbe\(parsed\)/);
 assert.match(receiver,/buildReadinessResult\(probe,env\.RELEASE_SHA\)/);
});

test("authority migration contains two complete SHA checks and exactly one closed seed",()=>{
 const sql=read("admin/migrations/020_jbh_live_checkout_authority.sql");
 for(const column of ["core_release_sha","receiver_release_sha"]) {
   assert.ok(sql.includes(column+" text CHECK ("+column+" ~ '^[a-f0-9]{40}$')"),column);
 }
 assert.equal((sql.match(/^\s*INSERT INTO public\.jbh_live_checkout_authority/gm)||[]).length,1);
 assert.equal((sql.match(/^COMMIT;$/gm)||[]).length,1);
});
