import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { globSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashPassword } from "./auth-crypto";
import { sha256 } from "./hash-utils";
import { fetchEdgeEverApp } from "./index";
import { createSelfHostedStorageAdapter } from "./self-hosted-storage-adapter";
import { WORK_ITEM_APPROVAL_PATH as P } from "./work-item-approval-routes";

const origin = "https://edgeever.test";
const ctx = { waitUntil() {}, passThroughOnException() {} };
const registration = { workspaceId: "ws_default", ownerId: "fixture-owner", executorId: "fixture-executor", requesterTokenId: "fixture-worker", taskId: "FIXTURE-ONLY-001", taskRevision: 1, instructionSha: "c".repeat(64), summary:"Synthetic harmless workflow: <script> never runs, append one marker in the test harness." };
const task = { taskId:registration.taskId, taskRevision:1, instructionSha:"c".repeat(64) };
let db, env, cookie, otherCookie;
const request = (path, opts = {}, config = env, base = origin) =>
  fetchEdgeEverApp(new Request(base+path, opts), config, ctx);
const call = (path, payload, auth = "fixture-workitem-key", config = env) =>
  request(path,{method:"POST",headers:{Authorization:"Bearer "+auth,"Content-Type":"application/json"},body:JSON.stringify(payload)},config);
const create = async () => {
  const a=await call(P,task);
  expect(a.status).toBe(200);
  return a.json();
};
const choose = (link, decision = "approve", version = 1, digest = task.instructionSha,
  c = cookie, requestOrigin = origin) =>
  request(link+"/decision",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Cookie:c,Origin:requestOrigin,"Sec-Fetch-Site":"same-origin"},
    body:new URLSearchParams({version:String(version),digest,decision})});
const claimPayload = { taskId: task.taskId, taskRevision:task.taskRevision, instructionSha:task.instructionSha };

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  for(const path of globSync("migrations/*.sql").sort()) db.exec(readFileSync(path,"utf8"));
  const user = db.query("INSERT INTO users(id,username,password_hash,display_name) VALUES (?,?,?,?)");
  user.run("fixture-owner","fixture_owner",await hashPassword("fixture-owner-password"),"Fixture Owner");
  user.run("fixture-other","fixture_other",await hashPassword("fixture-other-password"),"Fixture Other");
  const api = db.query("INSERT INTO api_tokens(id,name,token_hash,scopes_json,workspace_id) VALUES (?,?,?,?,?)");
  api.run("fixture-worker","Fixture enrolled worker",await sha256("fixture-workitem-key"),JSON.stringify(["read:memos"]),"ws_default");
  api.run("fixture-unenrolled","Fixture unenrolled worker",await sha256("fixture-other-key"),JSON.stringify(["read:memos","write:memos"]),"ws_default");
  env = {
    EDGE_EVER_WORK_ITEM_APPROVAL_ORIGIN:origin, EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT:JSON.stringify(registration),
    storage:createSelfHostedStorageAdapter(db,mkdtempSync(join(tmpdir(),"edgeever-workitem-fixture-"))),
  };
  const login = async(name,pwd)=>{
    const res=await request("/api/v1/auth/login",{method:"POST",headers:{"Content-Type":"application/json",Origin:origin},
      body:JSON.stringify({username:name,password:pwd,deviceId:"fixture-client-"+name})});
    expect(res.status).toBe(200);
    const out = res.headers.getSetCookie().find(x=>x.startsWith("edgeever_session="))?.split(";")[0];
    expect(out).toBeTruthy();
    return out;
  };
  cookie=await login("fixture_owner","fixture-owner-password");
  otherCookie=await login("fixture_other","fixture-other-password");
});
afterEach(()=>db?.close());

describe("WorkItem owner approval: real auth middleware and local SQLite",()=>{
  test("defaults off; unrelated origin or Demo cannot use registration",async()=>{
    expect((await call(P,task,"fixture-workitem-key",{...env,EDGE_EVER_WORK_ITEM_APPROVAL_ORIGIN:undefined})).status).toBe(404);
    expect((await call(P,task,"fixture-workitem-key",{...env,EDGE_EVER_DEMO_MODE:"true"})).status).toBe(404);
    expect((await request(P,{method:"POST",headers:{Authorization:"Bearer fixture-workitem-key","Content-Type":"application/json"},body:JSON.stringify(task)},env,"https://foreign.test")).status).toBe(404);
    expect(db.query("select count(*) AS n from work_item_approvals").get().n).toBe(0);
  });
  test("cannot enroll yourself, use a general write key, or register another WorkItem",async()=>{
    expect((await call(P,task,"fixture-other-key")).status).toBe(403);
    expect((await call(P,{...task,taskId:"DIFFERENT-001"})).status).toBe(403);
    expect((await call(P,{...task,taskRevision:2})).status).toBe(403);
    expect((await call(P,{...task,instructionSha:"0".repeat(64)})).status).toBe(403);
    expect((await call(P,{...task,ownerId:"fixture-other"})).status).toBe(400);
    expect((await call(P,{...task,summary:"Hide what the owner is approving"})).status).toBe(400);
    expect((await request(P,{method:"POST",headers:{Cookie:cookie,"Content-Type":"application/json"},body:JSON.stringify(task)})).status).toBe(403);
    expect(db.query("select count(*) AS n from work_item_approvals").get().n).toBe(0);
  });
  test("two entry reads share the same owner-only URL, HTML is escaped, and GET cannot act",async()=>{
    const a=await create(), b=await create();
    expect(a.id).toBe(b.id);
    expect((await request(a.link)).status).toBe(401);
    expect((await request(a.link,{headers:{Cookie:otherCookie}})).status).toBe(403);
    expect((await request(a.link,{headers:{Authorization:"Bearer fixture-workitem-key"}})).status).toBe(403);
    const ownerView=await request(a.link,{headers:{Cookie:cookie}});
    expect(ownerView.status).toBe(200);
    expect(ownerView.headers.get("cache-control")).toBe("no-store");
    const html=await ownerView.text();
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(db.query("select decision from work_item_approvals").get().decision).toBeNull();
  });
  test("two recorded sources cannot authorize via anonymous, foreign-owner, cross-origin, or stale inputs",async()=>{
    const a=await create();
    expect((await choose(a.link,"approve",1,task.instructionSha,otherCookie)).status).toBe(403);
    expect((await choose(a.link,"approve",1,task.instructionSha,cookie,"https://foreign.test")).status).toBe(403);
    expect((await choose(a.link,"approve",2)).status).toBe(409);
    expect((await choose(a.link,"approve",1,"f".repeat(64))).status).toBe(409);
    expect((await call(a.link+"/claim",claimPayload)).status).toBe(409);
  });
  test("one scoped owner decision and one scoped claim, across racing requests; status is not an execution grant",async()=>{
    const a=await create();
    const decisions=await Promise.all([choose(a.link),choose(a.link)]);
    expect(decisions.map(x=>x.status).sort()).toEqual([303,409]);
    const state=await request(a.link+"/status",{headers:{Authorization:"Bearer fixture-workitem-key"}});
    expect(await state.json()).toMatchObject({state:"approved",version:1,statusOnly:true});
    expect((await call(a.link+"/claim",claimPayload,"fixture-other-key")).status).toBe(403);
    expect((await call(a.link+"/claim",{...claimPayload,taskRevision:2})).status).toBe(409);
    const claims=await Promise.all([call(a.link+"/claim",claimPayload),call(a.link+"/claim",claimPayload)]);
    expect(claims.map(x=>x.status).sort()).toEqual([200,409]);
    const approved=await claims.find(x=>x.status===200).json();
    expect(approved).toMatchObject({taskId:task.taskId,instructionSha:task.instructionSha,version:1,decision:"approve",source:"edgeever-owner",id:a.id});
    expect(db.query("select count(*) AS n from work_item_approvals where consumed_at is not null").get().n).toBe(1);
  });
  test("declining does not release the WorkItem",async()=>{
    const a=await create();
    expect((await choose(a.link,"deny")).status).toBe(303);
    expect((await choose(a.link)).status).toBe(409);
    expect((await call(a.link+"/claim",claimPayload)).status).toBe(409);
    const status=await request(a.link+"/status",{headers:{Authorization:"Bearer fixture-workitem-key"}});
    expect(await status.json()).toMatchObject({state:"denied",statusOnly:true});
  });
});
