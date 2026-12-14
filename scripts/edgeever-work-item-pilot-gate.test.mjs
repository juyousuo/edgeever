
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkPilotGate, createPilotReceiptClient, openPilotGate, pilotBinding } from "./edgeever-work-item-pilot-gate.mjs";
const binding=pilotBinding({origin:"https://edgeever.test",receiptId:"wi-12345678-1234-4123-8123-123456789abc",taskId:"ONE-SYNTHETIC-ITEM",version:1,instructionSha:"2".repeat(64)});
const t=1797231600000;
const base={mode:"workitem-pilot",id:binding.receiptId,taskId:binding.taskId,version:1,decidedAt:t-1};
const status=(state="approved")=>({...base,state,statusOnly:true});
const approved=(extra={})=>({...base,source:"edgeever-owner",decision:"approve",instructionSha:binding.instructionSha,expiresAt:t+1000,...extra});
let folder,path,handles=[];
beforeEach(()=>{ folder=mkdtempSync(join(tmpdir(),"edgeever-pilot-journal-"));path=join(folder,"pilot.sqlite"); handles=[];});
afterEach(()=>{for(const h of handles) h.close(); if(folder.startsWith(join(tmpdir(),"edgeever-pilot-journal-")))rmSync(folder,{recursive:true,force:true});});
const open=async(opts)=>{const h=await openPilotGate(path,binding,opts);handles.push(h);return h;};
const check=(store,client)=>checkPilotGate({binding,store,client,clock:()=>t});

test("two workers race, only one consumes and releases; a reconnect can read the original result without another claim", async()=>{
  const a=await open(),b=await open();
  let claims=0;
  const client={status:async()=>status(),claimOnce:async()=>{claims++;return approved();}};
  const results=await Promise.all([check(a,client),check(b,client)]);
  expect(results.some(v=>v.state==="released")).toBe(true);
  expect(results.every(v=>v.nativeAction===false)).toBe(true);
  expect(claims).toBe(1);
  const reader=await open({readOnly:true});
  expect(reader.state()).toEqual({state:"released",decidedAt:t-1});
  expect(reader.reserve).toBeUndefined();
  const c=await open();
  expect((await check(c,{status:()=>{throw Error("a released gate never contacts EdgeEver")}})).state).toBe("released");
  expect(claims).toBe(1);
});

test("deny, expiration or a consumed-but-unknown receipt never opens the workflow", async()=>{
  const a=await open();
  for (const x of ["pending","denied","expired","claimed"]) {
    const found=await check(a,{status:async()=>status(x),claimOnce:()=>{throw Error("not allowed");}});
    expect(found.state).toBe(x==="claimed"?"needs-reconciliation":x);
    expect(a.state().state).toBe("waiting");
  }
});

test("lost claim responses go to reconciliation; there is no automatic replay",async()=>{
  const a=await open();let attempts=0;
  const client={status:async()=>status(),claimOnce:async()=>{attempts++;throw Error("lost result after send");}};
  expect((await check(a,client)).state).toBe("needs-reconciliation");
  expect((await check(await open(),client)).state).toBe("needs-reconciliation");
  expect(attempts).toBe(1);
});

test("a durable reservation survives a process crash without reopening the gate",async()=>{
  const a=await open();expect(a.reserve(t)).toBe(true);
  const b=await open(),client={status:()=>{throw Error("cannot requery after reservation")}};
  expect((await check(b,client)).state).toBe("needs-reconciliation");
  expect(b.state().state).toBe("claiming");
});

test("a mismatched or expired claim cannot be used even if EdgeEver approved",async()=>{
  const a=await open();
  expect((await check(a,{status:async()=>status(),claimOnce:async()=>approved({instructionSha:"f".repeat(64),expiresAt:t-1})})).state).toBe("needs-reconciliation");
  expect(a.state().state).toBe("needs-reconciliation");
  await expect(openPilotGate(path,pilotBinding({...binding,version:2}))).rejects.toThrow("different WorkItem");
});

test("client sends only a pinned HTTPS status and one explicit claim, never follow redirects or send model/tool instructions",async()=>{
  const calls=[];
  const c=createPilotReceiptClient(binding,"eev_only_synthetic_runner",async(url,init)=>{
    calls.push({url:String(url),init});
    return Response.json(init.method==="GET"?status():approved());
  });
  await c.status();await c.claimOnce();
  expect(calls.map(x=>[x.init.method,x.url.split("/").at(-1),x.init.redirect])).toEqual([["GET","status","error"],["POST","claim","error"]]);
  expect(JSON.parse(calls[1].init.body)).toEqual({taskId:binding.taskId,taskRevision:1,instructionSha:binding.instructionSha});
  expect(Object.keys(JSON.parse(calls[1].init.body))).not.toContain("command");
});
