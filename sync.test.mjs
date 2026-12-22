import test from "node:test";
import assert from "node:assert/strict";
import { checkCatalog, shouldPublish } from "./sync.mjs";

const live = {revision:3,expiresAt:new Date(Date.now()+120*86400000).toISOString(),rules:[{app:"codex"}],
  manifestSha256:"aa".repeat(32),catalogSha256:"bb".repeat(32)};
test("bootstrap and follow each upstream revision once",()=>{
  assert(shouldPublish(live,null));
  assert(shouldPublish(live,{...live,revision:2}));
  assert(!shouldPublish(live,structuredClone(live)));
});
test("reject stale or mutated revisions and shortened lifetimes",()=>{
  assert.throws(()=>shouldPublish(live,{...live,revision:4}));
  for (const change of [{rules:[]},{manifestSha256:"changed"},{catalogSha256:"changed"}]) {
    assert.throws(()=>shouldPublish(live,{...live,...change}));
  }
  assert.throws(()=>shouldPublish({...live,expiresAt:new Date().toISOString()},null));
  assert.throws(()=>shouldPublish(live,{...live,revision:2,expiresAt:new Date(Date.now()+121*86400000).toISOString()}));
});
test("only public mirror packages and known CDN redirects",()=>{
  const url="https://github.com/zanescope/cca-app-mirror/releases/download/example/asset";
  const catalog={schemaVersion:1,allowedRedirectHosts:["release-assets.githubusercontent.com"],
    apps:["claude","codex","antigravity"].map(app=>({id:app+"-desktop",sources:[{url}]}))};
  checkCatalog(catalog);
  assert.throws(()=>checkCatalog({...catalog,apps:catalog.apps.slice(1)}));
  assert.throws(()=>checkCatalog({...catalog,allowedRedirectHosts:["bad.example"]}));
  for (const invalid of [url+"?token=bad",url.replace("github.com","github.com.invalid"),url.replace("cca-app-mirror","other")]) {
    catalog.apps[0].sources[0].url=invalid;
    assert.throws(()=>checkCatalog(catalog));
  }
});
