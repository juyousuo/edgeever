import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { signedDeviceHeaders,scopedDeviceRequest,workItemPath } from "./edgeever-work-item-device-client.mjs";
import { handleObserverRequest } from "./edgeever-work-item-device-windows.mjs";

const origin="https://example.test", receiptId="wi-1898c5b2-a9d4-4bb2-994b-e18f54b437a7";
const privateKey=generateKeyPairSync("ed25519").privateKey;
test("Codync client cannot produce a mutating signature or follow a redirect",async()=>{
  expect(()=>signedDeviceHeaders({role:"codync",method:"POST",origin,path:workItemPath,privateKey})).toThrow();
  expect(()=>signedDeviceHeaders({role:"hermes",method:"POST",origin,path:workItemPath+"/"+receiptId+"/decision",privateKey})).toThrow();
  let got;
  const r=await scopedDeviceRequest({role:"codync",method:"GET",origin,path:workItemPath+"/"+receiptId+"/status",privateKey,
    fetcher:async(u,f)=>{got={u,...f};return new Response(null,{status:302,headers:{Location:"https://other.test"}});}});
  expect(got.redirect).toBe("error");
  expect(got.credentials).toBe("omit");
  expect(r).toEqual({http:302,response:null});
});
test("Codync tool reads an exact receipt and never leaks a mutable response or credential",async()=>{
  const args={receiptId,taskId:"fixture-device",revision:1};
  const current=()=>args;
  const rpc=(name,args)=>({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}});
  const called=[];
  const observer=async id=>{called.push(id);return {http:200,response:{id,taskId:args.taskId,version:1,state:"claimed",statusOnly:true,
    instructionSha:"sensitive-fixture",token:"should-not-be-returned"}}};
  expect((await handleObserverRequest(rpc("open_owner_approval_page",{}),observer,{origin})).result.content[0].text).toBe(origin+workItemPath+"/lane");
  const msg=await handleObserverRequest(rpc("read_current_hermes_approval",{}),observer,{origin,current});
  expect(JSON.parse(msg.result.content[0].text)).toEqual({id:receiptId,taskId:args.taskId,version:1,state:"claimed",statusOnly:true});
  expect((await handleObserverRequest(rpc("claim",args),observer)).error.code).toBe(-32601);
  expect((await handleObserverRequest(rpc("read_exact_workitem_status",{...args,revision:2}),observer)).result.isError).toBeTrue();
  expect(called).toEqual([receiptId,receiptId]);
});
