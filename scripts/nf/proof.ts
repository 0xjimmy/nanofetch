import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

import { loadConfig, type NanoFetchConfig } from "./config.ts";
import { findRepoRoot, flagBool, flagString, parseArgs, printJson } from "./exec.ts";

export const verifierFiles = ["nitro-proof","observation.vk","verify.wasm","wasm_exec.js","compact.key", "Verifier.sol","consumer.so","ceremony.json"] as const;
export const proverFiles = [...verifierFiles,"observation.r1cs","observation.pk"] as const;
const hashPattern = /^[0-9a-f]{64}$/;
export async function fileDigest(path:string) {
  const hash=createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
type Pins=NanoFetchConfig["trust"]["proofRelease"];
function record(v: unknown): v is Record<string,unknown> { return typeof v==="object" && v!==null && !Array.isArray(v); }
async function manifest(dir:string,pins:Pins) {
  const path=join(dir,"manifest.json");
  if ((await stat(path)).size>65536 || await fileDigest(path)!==pins.manifestSha256) throw new Error("Release manifest digest mismatch.");
  const m:unknown=JSON.parse(await readFile(path,"utf8"));
  if (!record(m) || m.profileId!=="nitro-direct-gnark-groth16-bn254-1" || m.proofEncoding!=="bn254-affine-be-384"
    || m.gnark!=="v0.16.5" || m.gnarkCrypto!=="v0.22.1-0.20261109214502-1b28c4e97311" || typeof m.go!=="string" || !m.go
    || JSON.stringify(m.publicInputs)!=='["statementHashHi","statementHashLo"]' || m.commitments!==1 || !record(m.sha256)
    || m.sha256["observation.vk"]!==pins.vkSha256) throw new Error("Unsupported release manifest or key.");
  const files: Record<string,string>={};
  for (const name of proverFiles) {
    const digest=m.sha256[name];
    if (typeof digest!=="string" || !hashPattern.test(digest)) throw new Error("Missing artifact digest for "+name);
    files[name]=digest;
  }
  return files;
}
async function download(url:URL,path:string){
  const response=await fetch(url,{signal:AbortSignal.timeout(1_800_000)});
  if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}) for ${url.pathname}`);
  const reader=response.body.getReader();
  async function* chunks() {
    try {
      for (;;) {
        const {done,value}=await reader.read();
        if (done) return;
        yield value;
      }
    } finally { reader.releaseLock(); }
  }
  await pipeline(chunks(), createWriteStream(path,{flags:"wx",mode:0o600}));
}
export async function fetchOrLocateProofRelease(cfg:NanoFetchConfig,options:{overrideDir?:string|undefined;silent?:boolean;verifierOnly?:boolean;localOnly?:boolean}={}) {
  const pins=cfg.trust.proofRelease, root=findRepoRoot();
  const local=options.overrideDir ?? process.env["NANOFETCH_PROOF_RELEASE"] ?? pins.localDir;
  let dir=resolve(root,local||"packages/circuits/target/release"),source="local";
  const files=options.verifierOnly?verifierFiles:proverFiles;
  try {
    if (!hashPattern.test(pins.manifestSha256) || !hashPattern.test(pins.vkSha256)) throw new Error("Publish and pin the production manifest and verification key.");
    if (!existsSync(dir) && !options.overrideDir && !process.env["NANOFETCH_PROOF_RELEASE"]) {
      dir=resolve(root,".tmp/proof-release",pins.manifestSha256,options.verifierOnly?"verifier":"prover");
      source="prebuilt";
      if (!existsSync(dir) && !options.localOnly) {
        const base=new URL((pins.url ?? "").replace(/\/?$/,"/"));
        if(base.protocol!=="https:") throw new Error("The release URL must use HTTPS.");
        await mkdir(dirname(dir),{recursive:true});const temp=await mkdtemp(dir+"-");
        try{
          await download(new URL("manifest.json",base),join(temp,"manifest.json"));
          const hashes=await manifest(temp,pins);
          for(const name of files){
            const path=join(temp,name);await download(new URL(name,base),path);
            if(await fileDigest(path)!==hashes[name]) throw new Error("Digest mismatch for "+name);
          }
          await chmod(join(temp,"nitro-proof"),0o755);
          try {await rename(temp,dir)}catch(error){if(!existsSync(dir))throw error}
        }finally{await rm(temp,{recursive:true,force:true})}
      }
    }
    const hashes=await manifest(dir,pins);
    for(const name of files){if(await fileDigest(join(dir,name))!==hashes[name])throw new Error("Digest mismatch for "+name)}
    return {ok:true,dir,source,errors:[]};
  }catch(error){return {ok:false,dir,source,errors:[error instanceof Error?error.message:"Invalid proof release."]}}
}
export async function handleProofCommand(argv:readonly string[]){
  const {positionals,flags}=parseArgs(argv),sub=positionals[0];
  if(flagBool(flags,"help") || !["fetch","verify"].includes(sub??"")){
    console.log("Usage: pnpm nf proof <fetch|verify> [--verifier-only] [--dir PATH] [--json]");
    return flagBool(flags,"help")?0:1;
  }
  const {config}=loadConfig(flagString(flags,"config"));
  const result=await fetchOrLocateProofRelease(config,{overrideDir:flagString(flags,"dir"),verifierOnly:flagBool(flags,"verifier-only"),localOnly:sub==="verify"});
  if(flagBool(flags,"json"))printJson(result);else if(result.ok)console.log(result.dir);else console.error(result.errors.join("\n"));
  return result.ok?0:1;
}
