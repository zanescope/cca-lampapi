// The verifier and staging tool are checked out from a reviewed manager commit.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const env = process.env;
const source = path.resolve(env.MANAGER_SOURCE || "source");
const root = path.resolve(env.FEED || "feed-work");
const work = (...args) => path.join(root, ...args);
const read = file => JSON.parse(fs.readFileSync(file,"utf8"));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const repo = "zanescope/cca-lampapi";
const primary = read(path.join(source,"compatibility/default.json"));
const upstream = { key:primary.publicKey, url:primary.url, flavor:"default", repo:"zanescope/CCA-App-Manager" };
const target = {
  key:fs.readFileSync(new URL("public-key.hex", import.meta.url),"utf8").trim(),
  url:"https://raw.githubusercontent.com/" + repo + "/compatibility-feed/compatibility.json",
  flavor:"lampapi", repo,
};
assert.match(target.key,/^[a-f0-9]{64}$/);
assert.notEqual(target.key,upstream.key);
assert.equal(upstream.url,"https://raw.githubusercontent.com/" + upstream.repo + "/compatibility-feed/compatibility.json");
const previous = work("previous.json");
const incoming = work("upstream.json");
const output = work("publish");

function signer(channel,args) {
  execFileSync(process.execPath,[path.join(source,"scripts/sign-compatibility.mjs"), ...args],{
    stdio:"inherit",env:{
      ...env, CCA_COMPATIBILITY_PUBLIC_KEY:channel.key, CCA_COMPATIBILITY_URL:channel.url,
    },
  });
}

export function verify(file, local=false, expired=false) {
  const channel = local ? target : upstream;
  signer(channel,[expired ? "verify-previous":"verify",file]);
  const data = JSON.parse(read(file).payload);
  assert.equal(data.flavorId,channel.flavor);
  assert.equal(data.managerUrl,"https://github.com/" + channel.repo + "/releases");
  assert.equal(data.catalogUrl,new URL(data.revision + "/catalog.json",channel.url).href);
  assert.equal(data.manifestUrl,new URL(data.revision + "/packs/manifest.json",channel.url).href);
  assert.deepEqual([...new Set(data.rules.map(r=>r.app))].sort(),["antigravity","claude","codex"]);
  return data;
}

export function shouldPublish(live,old) {
  assert(Date.parse(live.expiresAt) > Date.now()+86400000,"Upstream is expiring");
  if (!old) return true;
  assert(live.revision >= old.revision,"Rejected rollback");
  assert(Date.parse(live.expiresAt) >= Date.parse(old.expiresAt),"Expiry regression");
  if (live.revision !== old.revision) return true;
  for (const name of ["expiresAt","catalogSha256","manifestSha256","rules"]) {
    assert.deepEqual(live[name],old[name],"Existing revision changed: "+name);
  }
  return false;
}

async function fetchBytes(url, cap, expected) {
  const response = await fetch(url,{redirect:"error",signal:AbortSignal.timeout(60000)});
  assert.equal(response.status,200,"Unexpected HTTP status for "+url);
  const chunks = [];
  let size = 0;
  for await (const bytes of response.body) {
    assert((size += bytes.length) <= cap);
    chunks.push(bytes);
  }
  const bytes = Buffer.concat(chunks);
  if (expected) assert.equal(sha(bytes),expected,"Digest mismatch at "+url);
  return bytes;
}

export function checkCatalog(catalog) {
  assert.equal(catalog.schemaVersion,1);
  assert(catalog.allowedRedirectHosts.every(h => ["release-assets.githubusercontent.com","objects.githubusercontent.com"].includes(h)));
  for (const app of ["claude","codex","antigravity"]) assert(catalog.apps.some(t=>t.id === app+"-desktop"));
  for (const item of catalog.apps) {
    assert(item.sources.length);
    for (const src of item.sources) {
      const url = new URL(src.url);
      assert(url.href.startsWith("https://github.com/zanescope/cca-app-mirror/releases/download/") && !url.search && !url.hash);
    }
  }
}

async function resources(data,dir) {
  const catalog = await fetchBytes(data.catalogUrl,524288,data.catalogSha256);
  checkCatalog(JSON.parse(catalog));
  const manifest = await fetchBytes(data.manifestUrl,262144,data.manifestSha256);
  const { files } = JSON.parse(manifest);
  assert.equal(files.length,9);
  const remaining = new Set(["claude","codex","antigravity"].flatMap(app =>
    ["zh-CN","zh-TW","zh-HK"].map(loc => app+"."+loc+".json")));
  if (dir) {
    fs.mkdirSync(path.join(dir,"packs"),{recursive:true});
    fs.writeFileSync(path.join(dir,"catalog.json"),catalog);
    fs.writeFileSync(path.join(dir,"packs/manifest.json"),manifest);
  }
  for (const item of files) {
    assert(remaining.delete(item.filename));
    assert.equal(item.filename,item.app+"."+item.locale+".json");
    assert.match(item.sha256,/^[0-9a-f]{64}$/);
    const bytes = await fetchBytes(new URL(item.filename,data.manifestUrl),8388608,item.sha256);
    if (dir) fs.writeFileSync(path.join(dir,"packs",item.filename),bytes);
  }
  console.log("Verified", data.flavorId, "r"+data.revision, JSON.parse(catalog).apps.length, "entries and nine packs");
}

function plan() {
  const live = verify(incoming);
  const old = fs.existsSync(previous) ? verify(previous,true,true) : null;
  return {live,changed:shouldPublish(live,old)};
}

async function main(cmd) {
  if (cmd === "plan") {
    fs.mkdirSync(root,{recursive:true});
    // The mutable raw URL can still serve an older snapshot during CDN propagation.
    // Read the exact head and then verify it against the pinned Ed25519 key.
    const commit = execFileSync("git",["ls-remote","--exit-code","https://github.com/"+upstream.repo+".git",
      "refs/heads/compatibility-feed"],{encoding:"utf8"}).split(/\s/)[0];
    assert.match(commit,/^[0-9a-f]{40}$/);
    const url = upstream.url.replace("/compatibility-feed/","/"+commit+"/");
    fs.writeFileSync(incoming,await fetchBytes(url,262144),{flag:"wx"});
    const {live,changed} = plan();
    if (changed) await resources(live,work("inputs"));
    console.log(changed?"Staging new revision":"Already current",live.revision);
    if(env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT,"changed="+changed+"\nrevision="+live.revision+"\n");
    return;
  }
  if (cmd === "sign") {
    const {live,changed} = plan();
    assert(changed);
    const data = {
      schemaVersion:1, flavorId:target.flavor, revision:live.revision, expiresAt:live.expiresAt,
      managerUrl:"https://github.com/"+repo+"/releases",rules:live.rules,
      manifestSha256:live.manifestSha256,catalogSha256:live.catalogSha256,
    };
    const file = work("release.json");
    fs.writeFileSync(file,JSON.stringify(data),{flag:"wx"});
    signer(target,["stage",file,output,"--manifest",work("inputs/packs/manifest.json"),
      "--catalog",work("inputs/catalog.json"),...(fs.existsSync(previous)?["--previous",previous]:[])]);
    assert(!shouldPublish(live,verify(path.join(output,"compatibility.json"),true)));
    return;
  }
  assert.equal(cmd,"check");
  const expected = verify(incoming);
  const file = work("live.json");
  const exact = fs.existsSync(output) ? path.join(output,"compatibility.json") : previous;
  for (let attempt=0;;attempt++) {
    try {
      const bytes = await fetchBytes(target.url,262144);
      if (fs.existsSync(exact)) assert.equal(sha(bytes),sha(fs.readFileSync(exact)));
      fs.writeFileSync(file,bytes);
      const current = verify(file,true);
      assert(!shouldPublish(expected,current));
      await resources(current);
      break;
    } catch (error) {
      if (attempt >= 12) throw error;
      console.warn("Waiting for public readback",attempt+1);
      await delay(30000);
    }
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) await main(process.argv[2]);
