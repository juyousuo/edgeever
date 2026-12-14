import { describe, expect, test } from "bun:test";
import { createJysExactApprovalPort } from "./hermes-work-item-native-port.mjs";
import { digestWorkItemBinding } from "./hermes-work-item-continuation.mjs";

const target = {workspaceId:"test",executorId:"test-executor",taskId:"test-task",taskRevision:1,
  profileId:"test-profile",sessionId:"test-session",promptId:"test-prompt",generation:2,summary:"Emit synthetic marker."};
target.instructionSha=digestWorkItemBinding(target);
const conn={runtimeCommit:"a428f5344f777ccafe389c79d5b09384abef1437",profileId:target.profileId,sessionId:target.sessionId,
  scope:"one-session",capabilities:["session:read","session:approve"]};
const prompt={kind:"approval",prompt_id:target.promptId,execution_generation:2,choices:["once","deny"]};
const projection={session_id:target.sessionId,stored_session_id:target.sessionId,running:true,execution_generation:2,
  messages_omitted:true,messages:[],prompts:[prompt]};
describe("native port for the installed JYS authority",()=>{
  test("refuses legacy, profile-wide or write-capable credentials",()=>{
    for (const patch of [{runtimeCommit:"old"},{scope:"profile"},{scope:"host"},{sessionId:"other"},{profileId:"other"},
      {capabilities:["session:read","session:approve","session:submit"]},{capabilities:["session:approve","session:approve"]}]) {
      expect(()=>createJysExactApprovalPort(target,{...conn,...patch},async()=>{})).toThrow();
    }
  });
  test("requests no transcript and sends exact one-time approval only",async()=>{
    const events=[];
    const port=createJysExactApprovalPort(target,conn,async(method,params)=>{
      events.push([method,params]);
      return method==="session.resume" ? projection : {status:"resolved",prompt_id:target.promptId};
    });
    expect((await port.pending(target)).promptId).toBe(target.promptId);
    expect(await port.approveOnce({...target,generation:3})).toEqual({confirmed:false});
    expect(await port.approveOnce(target)).toMatchObject({confirmed:true,promptId:target.promptId});
    expect(events).toEqual([["session.resume",{session_id:"test-session",omit_messages:true}],
      ["approval.respond",{session_id:"test-session",execution_generation:2,prompt_id:"test-prompt",choice:"once"}]]);
  });
  test("wrong or ambiguous native prompt is not actionable",async()=>{
    for (const patch of [{stored_session_id:"other"},{messages_omitted:false},{messages:["not allowed"]},
      {execution_generation:3},{prompts:[prompt,prompt]},{prompts:[{...prompt,choices:["deny"]}]},{running:false}]) {
      const port=createJysExactApprovalPort(target,conn,async()=>({...projection,...patch}));
      expect(await port.pending(target)).toBeNull();
    }
  });
  test("already resolved is not proof that this receipt authorized the native prompt",async()=>{
    for (const reply of [{status:"already_resolved",prompt_id:target.promptId},{status:"resolved",prompt_id:"wrong"},null]) {
      const port=createJysExactApprovalPort(target,conn,async()=>reply);
      expect(await port.approveOnce(target)).toEqual({confirmed:false});
    }
  });
});
