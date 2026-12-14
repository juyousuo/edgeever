import {describe,expect,test} from "bun:test";
import {inheritManagedWorkItemLane} from "./wrangler-runner.mjs";
const O="EDGE_EVER_WORK_ITEM_APPROVAL_ORIGIN", N="EDGE_EVER_WORK_ITEM_NATIVE_LANE",
  F="EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT";
const flag=(name,text,type="plain_text")=>({name,text,type});
const v=(...bindings)=>JSON.stringify({resources:{bindings}});
const scope={workspaceId:"fixture-ws",ownerId:"fixture-owner",laneId:"fixture-lane"};
const enabled=v(flag(O,"https://example.test"),flag(N,JSON.stringify(scope)),
  flag("UNRELATED","not-copied"),{name:"EDGE_EVER_AUTH_PASSWORD",type:"secret_text"});
describe("active owner lane deployment",()=>{
  test("keeps only the same two public active settings",()=>{
    expect(inheritManagedWorkItemLane([enabled])).toEqual({[O]:"https://example.test",[N]:JSON.stringify(scope)});
    expect(inheritManagedWorkItemLane([enabled,enabled])).toEqual(inheritManagedWorkItemLane([enabled]));
    expect(inheritManagedWorkItemLane([enabled],true)).toEqual({});
  });
  test("does not turn on a new deployment or resurrect a fixed pilot",()=>{
    expect(inheritManagedWorkItemLane([])).toEqual({});
    expect(inheritManagedWorkItemLane([v(flag(O,"https://example.test"),flag(F,"fixed-fixture"))])).toEqual({});
  });
  test("fails before deployment on mixed active states or unsafe metadata",()=>{
    expect(()=>inheritManagedWorkItemLane([enabled,v()])).toThrow("disagree");
    expect(()=>inheritManagedWorkItemLane([v(flag(O,"https://example.test"),flag(N,JSON.stringify({...scope,requesterTokenId:"fixture"})))])).toThrow();
    expect(()=>inheritManagedWorkItemLane([v(flag(O,"https://example.test"),flag(N,JSON.stringify(scope),"secret_text"))])).toThrow();
    expect(()=>inheritManagedWorkItemLane([v(flag(O,"https://example.test"),flag(N,JSON.stringify(scope)),flag(F,"fixture"))])).toThrow();
  });
});
