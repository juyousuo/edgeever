/**
 * Windows JYS owner-device helper. Protects each Ed25519 private key at rest
 * with DPAPI CurrentUser. A pairing exports only the public key. Programs
 * already running as the same Windows user remain inside the trust boundary.
 */
import { spawnSync } from "node:child_process";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { deviceKeyInfo, receiptPattern, scopedDeviceRequest, validDeviceRoute, workItemPath } from "./edgeever-work-item-device-client.mjs";

const roles = ["hermes","codync"];
const fail = () => { throw new Error("WorkItem device operation unavailable."); };
const entropyPrefix = "EdgeEver.WorkItemDevice.v1:";

function privatePath(role) {
  if (process.platform!=="win32" || !roles.includes(role)) fail();
  const base=process.env.LOCALAPPDATA;
  if (!base || !path.isAbsolute(base) || base.startsWith("\\\\")) fail();
  const dir=path.resolve(base,"JYS-EdgeEver-Device");
  if (path.dirname(dir).toLowerCase()!==path.resolve(base).toLowerCase()) fail();
  return {dir, file:path.join(dir,role+".dpapi")};
}

function protect(op, role, bytes) {
  if (!["Protect","Unprotect"].includes(op) || !roles.includes(role) || bytes.length>16_384) fail();
  const system=process.env.SystemRoot;
  if (!system || !path.isAbsolute(system) || system.startsWith("\\\\")) fail();
  const ps=path.join(system,"System32","WindowsPowerShell","v1.0","powershell.exe");
  const encoded=Buffer.from(bytes.toString("base64"),"ascii");
  try {
    const command="$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
      "$a=[Convert]::FromBase64String([Console]::In.ReadToEnd()); " +
      "$e=[Text.Encoding]::UTF8.GetBytes('"+entropyPrefix+role+"'); " +
      "try {$b=[Security.Cryptography.ProtectedData]::"+op+"($a,$e,[Security.Cryptography.DataProtectionScope]::CurrentUser); " +
      "[Console]::Write([Convert]::ToBase64String($b))} finally { [Array]::Clear($a,0,$a.Length); " +
      "if($null -ne $b){[Array]::Clear($b,0,$b.Length)} }";
    const res=spawnSync(ps,["-NoLogo","-NoProfile","-NonInteractive","-Command",command],{
      input:encoded,windowsHide:true,timeout:4500,maxBuffer:24_576,
      stdio:["pipe","pipe","pipe"],
    });
    try {
      if (res.error || res.status!==0 || !Buffer.isBuffer(res.stdout) || !res.stdout.length ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(res.stdout.toString("ascii"))) fail();
      return Buffer.from(res.stdout.toString("ascii"),"base64");
    } finally {
      res.stdout?.fill?.(0); res.stderr?.fill?.(0);
    }
  } finally { encoded.fill(0); }
}

function checkDirectory(dir) {
  const info=fs.lstatSync(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || fs.realpathSync(dir).toLowerCase()!==dir.toLowerCase()) fail();
}

function loadPrivate(role) {
  const {dir,file}=privatePath(role);
  checkDirectory(dir);
  const stat=fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size<64 || stat.size>16_384) fail();
  const sealed=fs.readFileSync(file);
  const plain=protect("Unprotect",role,sealed);
  try { return createPrivateKey({key:plain,format:"der",type:"pkcs8"}); }
  finally { plain.fill(0); sealed.fill(0); }
}

function initializePublicKey(role) {
  const {dir,file}=privatePath(role);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  checkDirectory(dir);
  if (fs.existsSync(file)) return deviceKeyInfo(loadPrivate(role));
  const {privateKey}=generateKeyPairSync("ed25519");
  const plain=privateKey.export({format:"der",type:"pkcs8"});
  let sealed;
  try {
    sealed=protect("Protect",role,plain);
    fs.writeFileSync(file,sealed,{flag:"wx",mode:0o600});
    return deviceKeyInfo(privateKey);
  } finally { plain.fill(0); sealed?.fill(0); }
}

async function inputText(limit) {
  let size=0; const bytes=[];
  for await (const part of process.stdin) {
    size+=part.length;
    if(size>limit) fail();
    bytes.push(part);
  }
  return Buffer.concat(bytes).toString();
}

async function* lines(input) {
  let carry=Buffer.alloc(0);
  for await (const part of input) {
    if (carry.length+part.length>65_536) fail();
    carry=Buffer.concat([carry,part]);
    for (;;) {
      const e=carry.indexOf(10);
      if(e<0) break;
      yield carry.subarray(0,e).toString("utf8").trim();
      carry=carry.subarray(e+1);
    }
  }
}

function readCurrent(origin) {
  const {dir}=privatePath("codync");
  checkDirectory(dir);
  const file=path.join(dir,"current-receipt.json");
  const stat=fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size>1024) fail();
  const ref=JSON.parse(fs.readFileSync(file,"utf8"));
  if (!ref || ref.v!==1 || ref.origin!==origin || !Number.isSafeInteger(ref.publishedAtMs) ||
      ref.publishedAtMs>Date.now()+5000 || ref.publishedAtMs<Date.now()-300_000) fail();
  return {receiptId:ref.receiptId,taskId:ref.taskId,revision:ref.revision};
}

export async function handleObserverRequest(msg, observer, {current=null,origin=null} = {}) {
  if (msg?.jsonrpc!=="2.0" || !("id" in msg)) return null;
  const {method,params,id}=msg;
  if (method==="initialize") return {jsonrpc:"2.0",id,result:{protocolVersion:params?.protocolVersion??"2024-11-05",
    serverInfo:{name:"jys-edgeever-codync-device",version:"1.0.0"},capabilities:{tools:{}}}};
  if (method==="tools/list") return {jsonrpc:"2.0",id,result:{tools:[{
    name:"read_exact_workitem_status",description:"Read only the known JYS WorkItem receipt. Cannot submit, decide or claim. Use the exact receipt ID, task ID and revision supplied for this request.",
    inputSchema:{type:"object",required:["receiptId","taskId","revision"],additionalProperties:false,
      properties:{receiptId:{type:"string",maxLength:39},taskId:{type:"string",maxLength:120},revision:{type:"integer",minimum:1}}}
  }, ...(origin ? [{name:"open_owner_approval_page",description:"Return the same private EdgeEver approval page link. The signed-in owner must decide.",inputSchema:{type:"object",properties:{},additionalProperties:false}}] : []),
    ...(current ? [{name:"read_current_hermes_approval",description:"Read only the exact recent receipt the JYS host supplied locally. No listing, decision or claim.",inputSchema:{type:"object",properties:{},additionalProperties:false}}] : [])]}};
  if (method==="ping") return {jsonrpc:"2.0",id,result:{}};
  if (method!=="tools/call") return {jsonrpc:"2.0",id,error:{code:-32601,message:"Not supported."}};
  const noArgs=params?.arguments===undefined || (params?.arguments && typeof params.arguments==="object" && Object.keys(params.arguments).length===0);
  if (params?.name==="open_owner_approval_page" && origin && noArgs)
    return {jsonrpc:"2.0",id,result:{content:[{type:"text",text:origin+workItemPath+"/lane"}]}};
  let args=params?.arguments;
  if (params?.name==="read_current_hermes_approval" && current && noArgs) {
    try { args=current(); }
    catch { return {jsonrpc:"2.0",id,result:{isError:true,content:[{type:"text",text:"No current receipt from the JYS host."}]}}; }
  } else if (params?.name!=="read_exact_workitem_status") {
    return {jsonrpc:"2.0",id,error:{code:-32601,message:"Not supported."}};
  }
  const good=args && Object.keys(args).length===3 && typeof args.receiptId==="string" && receiptPattern.test(args.receiptId) &&
    typeof args.taskId==="string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(args.taskId) &&
    Number.isSafeInteger(args.revision) && args.revision>0;
  if (!good) return {jsonrpc:"2.0",id,error:{code:-32602,message:"Exact receipt, task and revision required."}};
  try {
    const observation=await observer(args.receiptId);
    const s=observation?.response;
    if (observation?.http===200 && s?.id===args.receiptId && s.taskId===args.taskId && s.version===args.revision &&
        s.statusOnly===true && ["pending","approved","denied","claimed","expired"].includes(s.state)) {
      return {jsonrpc:"2.0",id,result:{content:[{type:"text",text:JSON.stringify({
        id:s.id,taskId:s.taskId,version:s.version,state:s.state,statusOnly:true})}]}};
    }
  } catch { /* no diagnostic leaks into Codync */ }
  return {jsonrpc:"2.0",id,result:{isError:true,content:[{type:"text",text:"The exact receipt is unavailable to this read-only device."}]}};
}

async function main() {
  const [command,roleOrOrigin,origin,method,route]=process.argv.slice(2);
  if (command==="init" && process.argv.length===4) {
    process.stdout.write(JSON.stringify(initializePublicKey(roleOrOrigin))+"\n");
    return;
  }
  if (command==="request" && process.argv.length===7) {
    const role=roleOrOrigin;
    if (!validDeviceRoute(role,method,route)) fail();
    const body=method==="POST"?await inputText(4096):"";
    const result=await scopedDeviceRequest({origin,role,method,path:route,body,privateKey:loadPrivate(role)});
    process.stdout.write(JSON.stringify(result)+"\n");
    return;
  }
  if (command!=="codync-stdio" || process.argv.length!==4) fail();
  if (new URL(roleOrOrigin).origin!==roleOrOrigin || !roleOrOrigin.startsWith("https://")) fail();
  const observer=receipt => scopedDeviceRequest({origin:roleOrOrigin,role:"codync",method:"GET",
    path:workItemPath+"/"+receipt+"/status",privateKey:loadPrivate("codync")});
  for await (const line of lines(process.stdin)) {
    let message;
    try { message=JSON.parse(line); } catch { continue; }
    const result=await handleObserverRequest(message,observer,{current:()=>readCurrent(roleOrOrigin),origin:roleOrOrigin});
    if (result!==null) process.stdout.write(JSON.stringify(result)+"\n");
  }
}

const invocation = process.platform==="win32" ? x=>x.toLowerCase() : x=>x;
if (process.argv[1] && invocation(path.resolve(process.argv[1]))===invocation(fileURLToPath(import.meta.url))) main().catch(()=>{
  process.stderr.write("WorkItem device operation unavailable.\n"); process.exitCode=2;
});
