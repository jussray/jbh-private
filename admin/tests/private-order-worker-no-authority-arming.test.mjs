import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";

// Guard direct authority-table mutations in runtime, deployment and CI code.
// This is defense in depth, not a substitute for independent database ACLs.
const mutation = /\b(?:UPDATE\s+|INSERT\s+INTO\s+|DELETE\s+FROM\s+|TRUNCATE\s+(?:TABLE\s+)?|MERGE\s+INTO\s+)(?:ONLY\s+)?(?:"?public"?\s*\.\s*)?"?jbh_live_checkout_authority"?\b/i;
test("runtime and CI contain no direct authority table mutation",()=>{
 const paths=execFileSync("git",["ls-files","-z","--","admin/payment-worker/src","scripts",".github/workflows"],{encoding:"utf8"}).split("\0").filter(Boolean);
 assert.ok(paths.length>0,"tracked runtime and CI paths required");
 for(const path of paths){
   if(!/\.(?:mjs|cjs|js|ts|sql|sh|ya?ml|py)$/i.test(path))continue;
   assert.equal(mutation.test(readFileSync(path,"utf8")),false,path);
 }
});
test("guard recognizes common direct write forms",()=>{
 for(const text of ["UPDATE public.jbh_live_checkout_authority SET approved=true","insert into \"public\".\"jbh_live_checkout_authority\" values (true)","DELETE FROM jbh_live_checkout_authority","TRUNCATE TABLE public.jbh_live_checkout_authority","MERGE INTO public.jbh_live_checkout_authority"])assert.equal(mutation.test(text),true,text);
 assert.equal(mutation.test("SELECT * FROM public.jbh_live_checkout_authority"),false);
});
