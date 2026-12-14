import { describe, expect, test } from "bun:test";
import { JYS_EXACT_AUTHORITY, continueEnrolledWorkItem, digestWorkItemBinding } from "./hermes-work-item-continuation.mjs";

const VIEW_TIME = 1000;
const mk = () => {
  const target = {workspaceId:"fixture",executorId:"fixture-worker",taskId:"TEST-NOT-BUSINESS-1",taskRevision:1,
    profileId:"fixture-profile",sessionId:"fixture-session",promptId:"fixture-prompt",generation:2,summary:"Append one synthetic marker."};
  target.instructionSha = digestWorkItemBinding(target);
  const receipt = {id:"wi-11111111-1111-4111-8111-111111111111",taskId:target.taskId,version:1,expiresAt:VIEW_TIME+900};
  const request = {transport:JYS_EXACT_AUTHORITY,state:"waiting_for_approval",kind:"approval",profileId:target.profileId,
    sessionId:target.sessionId,promptId:target.promptId,generation:2,choices:["once","deny"]};
  const observed = {native:0,claim:0,marker:0};
  const reserved = new Set();
  const journal = {reserve: async (key) => {
    if (reserved.has(key)) return false;
    reserved.add(key);
    return true;
  }};
  const status = {id:receipt.id,taskId:target.taskId,version:1,statusOnly:true,state:"approved"};
  const claim = {id:receipt.id,taskId:target.taskId,version:1,instructionSha:target.instructionSha,decision:"approve",source:"edgeever-owner",decidedAt:VIEW_TIME-100};
  const receipts = {status:async () => status,claim:async () => {observed.claim++; return claim;}};
  const authority = {pending:async () => request,approveOnce:async (submitted) => {
    observed.native++;
    // Model the native authority's atomic comparison. Never run a real command.
    if (request.state !== "waiting_for_approval" || submitted.generation !== request.generation
      || submitted.promptId !== request.promptId || submitted.sessionId !== request.sessionId
      || submitted.profileId !== request.profileId) return {confirmed:false};
    request.state = "running";
    observed.marker++;
    return {...submitted,confirmed:true};
  }};
  const run = () => continueEnrolledWorkItem({target,receipt,receipts,authority,journal,now:()=>VIEW_TIME});
  return {target,receipt,request,observed,status,claim,receipts,authority,journal,run};
};
describe("worker preserves the exact native Hermes challenge", () => {
  test("two app views racing one real owner receipt settle only one original fake prompt", async () => {
    const f=mk();
    const states=(await Promise.all([f.run(),f.run()])).map(x=>x.state).sort();
    expect(states).toEqual(["already_reserved","native_approval_confirmed"]);
    expect(f.observed).toEqual({native:1,claim:1,marker:1});
  });
  test("legacy transport, wrong profile/session/prompt, stale generation and retired run cannot claim",async()=>{
    for(const patch of [{transport:"legacy-fifo"},{profileId:"other"},{sessionId:"other"},{promptId:"other"},
      {generation:3},{state:"running"},{choices:["deny"]},{kind:"clarify"}]){
      const f=mk();
      Object.assign(f.request,patch);
      expect(await f.run()).toEqual({state:"not_the_waiting_prompt"});
      expect(f.observed.claim).toBe(0);
    }
  });
  test("changed scope text or target generation cannot reuse the original enrollment digest",async()=>{
    for (const patch of [{summary:"A different action"},{generation:3},{taskRevision:5},{instructionSha:"a".repeat(64)}]) {
      const f=mk();
      Object.assign(f.target,patch);
      expect(await f.run()).toEqual({state:"binding_mismatch"});
      expect(f.observed.claim).toBe(0);
    }
  });
  test("wrong or expired owner receipt and mere status responses never release a task",async()=>{
    for (const patch of [{instructionSha:"bad"},{decision:"deny"},{source:"buzz"},{decidedAt:1001},{statusOnly:true},{id:"different"},{mode:"workitem-pilot"},{mode:"hermes-native-once"}]) {
      const f=mk();
      Object.assign(f.claim,patch);
      expect(await f.run()).toEqual({state:"claim_not_authoritative"});
      expect(f.observed.native).toBe(0);
    }
    const f=mk();
    f.receipt.expiresAt=VIEW_TIME;
    expect(await f.run()).toEqual({state:"expired"});
    expect(f.observed.claim).toBe(0);
    const denied=mk();
    denied.status.state="denied";
    expect(await denied.run()).toEqual({state:"not_approved"});
    expect(denied.observed.claim).toBe(0);
  });
  test("change after preflight cannot release the next challenge",async()=>{
    const f=mk();
    const orig=f.receipts.claim;
    f.receipts.claim=async()=>{f.request.generation++;return orig();};
    expect(await f.run()).toEqual({state:"native_settlement_unconfirmed"});
    expect(f.observed.marker).toBe(0);
  });
  test("lost receipt response does not retry or fall back to Buzz",async()=>{
    const f=mk();
    f.receipts.claim=async()=>{f.observed.claim++;throw Error("lost response");};
    expect(await f.run()).toEqual({state:"claim_unconfirmed"});
    expect(await f.run()).toEqual({state:"already_reserved"});
    expect(f.observed).toEqual({native:0,claim:1,marker:0});
  });
  test("lost native response sends no second native approval",async()=>{
    const f=mk();
    const orig=f.authority.approveOnce;
    f.authority.approveOnce=async request=>{
      await orig(request);
      throw Error("lost response");
    };
    expect(await f.run()).toEqual({state:"native_settlement_unconfirmed"});
    expect(await f.run()).toEqual({state:"not_the_waiting_prompt"});
    expect(f.observed).toEqual({native:1,claim:1,marker:1});
  });
});
