import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { deviceKeyInfo, signedDeviceHeaders } from "../../../scripts/edgeever-work-item-device-client.mjs";
import { globSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashPassword } from "./auth-crypto";
import { sha256 } from "./hash-utils";
import { fetchEdgeEverApp } from "./index";
import { createSelfHostedStorageAdapter } from "./self-hosted-storage-adapter";
import { WORK_ITEM_APPROVAL_PATH as P } from "./work-item-approval-routes";
import { WORK_ITEM_NATIVE_MODE, WORK_ITEM_NATIVE_SCOPE, WORK_ITEM_STATUS_SCOPE } from "./work-item-status-policy";
import { createWorkItemStatusReader } from "../../../scripts/edgeever-work-item-status-stdio.mjs";
import { checkPilotGate, createPilotReceiptClient, openPilotGate, pilotBinding } from "../../../scripts/edgeever-work-item-pilot-gate.mjs";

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

  const tokenPath = "/api/v1/api-tokens";
  const freshStatusToken = (body={}, owner=cookie) => request(tokenPath, {
    method:"POST", headers:{Cookie:owner,"Content-Type":"application/json"},
    body:JSON.stringify({name:"WorkItem viewer fixture",scopes:[WORK_ITEM_STATUS_SCOPE],
      expiresAt:new Date(Date.now()+600_000).toISOString(),...body}),
  });

  test("status credentials are owner-only, short-lived, immutable and not part of a default grant", async ()=>{
    expect((await freshStatusToken({scopes:[WORK_ITEM_STATUS_SCOPE,"read:memos"]})).status).toBe(400);
    expect((await freshStatusToken({expiresAt:null})).status).toBe(400);
    expect((await freshStatusToken({expiresAt:new Date(Date.now()+7_200_000).toISOString()})).status).toBe(400);
    expect((await freshStatusToken({notebookAccess:null})).status).toBe(400);
    db.query("UPDATE workspace_members SET role='member' WHERE user_id='fixture-other'").run();
    expect((await freshStatusToken({},otherCookie)).status).toBe(403);
    const response=await freshStatusToken();
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const {apiToken,token}=await response.json();
    expect(apiToken.scopes).toEqual([WORK_ITEM_STATUS_SCOPE]);
    expect(JSON.stringify(apiToken)).not.toContain(token);
    expect(db.query("SELECT token_value FROM api_tokens WHERE id=?").get(apiToken.id).token_value).toBeNull();
    const listed=await request(tokenPath,{headers:{Cookie:cookie}}).then(r=>r.json());
    expect(listed.availableScopes).not.toContain(WORK_ITEM_STATUS_SCOPE);
    expect(JSON.stringify(listed)).not.toContain(token);
    const discovered=await request("/.well-known/oauth-authorization-server").then(r=>r.json());
    expect(discovered.scopes_supported).not.toContain(WORK_ITEM_STATUS_SCOPE);
    const patch=(id,body)=>request(tokenPath+"/"+id,{method:"PATCH",headers:{Cookie:cookie,"Content-Type":"application/json"},body:JSON.stringify(body)});
    expect((await patch(apiToken.id,{scopes:["read:memos"]})).status).toBe(400);
    expect((await patch("fixture-worker",{scopes:[WORK_ITEM_STATUS_SCOPE]})).status).toBe(400);
  });

  test("owner can issue a separate pilot credential that cannot be recovered or used without enrollment", async () => {
    const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
    const response = await freshStatusToken({name:"isolated pilot",scopes:["workitem:pilot"],expiresAt,notebookAccess:[]});
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const {apiToken,token}=await response.json();
    expect(apiToken).toMatchObject({scopes:["workitem:pilot"],expiresAt,notebookAccess:[],token:null});
    const listed = await request(tokenPath,{headers:{Cookie:cookie}}).then(r=>r.json());
    expect(listed.availableScopes).not.toContain("workitem:pilot");
    expect(JSON.stringify(listed)).not.toContain(token);
    expect((await call(P,task,token)).status).toBe(403);
    expect((await request("/api/v1/memos",{headers:{Authorization:"Bearer "+token}})).status).toBe(401);
  });

  test("live Codync reader cannot issue, claim, approve, or open a different receipt", async ()=>{
    const created = await freshStatusToken();
    expect(created.status).toBe(201);
    const {apiToken,token}=await created.json();
    const a=await create();
    const viewer = { headers:{Authorization:"Bearer "+token} };
    expect((await request(a.link+"/status",viewer)).status).toBe(403);
    env={...env,EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT:JSON.stringify({...registration,statusTokenId:apiToken.id})};
    const read=createWorkItemStatusReader({origin,receiptId:a.id,taskId:task.taskId,version:1,credential:token},
      (url,init)=>request(url.pathname,init));
    expect(await read()).toMatchObject({id:a.id,state:"pending",statusOnly:true});
    expect((await call(P,task,token)).status).toBe(401);
    expect((await call(a.link+"/claim",task,token)).status).toBe(401);
    expect((await request(a.link+"/decision",{...viewer,method:"POST"})).status).toBe(401);
    expect((await request(a.link,viewer)).status).toBe(401);
    expect((await request("/api/v1/memos",viewer)).status).toBe(401);
    expect((await request(P+"/wi-00000000-0000-4000-8000-000000000001/status",viewer)).status).toBe(404);
    const before=await read();
    expect(before.decidedAt).toBeNull();
    expect((await choose(a.link)).status).toBe(303);
    const decision=await read();
    expect(decision).toMatchObject({id:a.id,state:"approved",statusOnly:true,version:1});
    expect(decision.decidedAt).toBeGreaterThan(0);
    expect((await call(a.link+"/claim",task)).status).toBe(200);
    expect(await read()).toMatchObject({id:a.id,state:"claimed",statusOnly:true});
    expect(db.query("SELECT last_used_at FROM api_tokens WHERE id=?").get(apiToken.id).last_used_at).toBeNull();
    expect(db.query("select count(*) AS n from work_item_approvals where consumed_at is not null").get().n).toBe(1);
    const revoked=await request(tokenPath+"/"+apiToken.id,{method:"DELETE",headers:{Cookie:cookie}});
    expect(revoked.status).toBe(200);
    expect((await request(a.link+"/status",viewer)).status).toBe(401);
  });

  test("an expired observer or a viewer identifier reused as the executor fails closed",async()=>{
    const a=await create(),created=await freshStatusToken();
    const {apiToken,token}=await created.json();
    const viewer = { headers:{Authorization:"Bearer "+token} };
    const enrollment={...registration,statusTokenId:apiToken.id};
    env={...env,EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT:JSON.stringify(enrollment)};
    expect((await request(a.link+"/status",viewer)).status).toBe(200);
    env={...env,EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT:JSON.stringify({...enrollment,requesterTokenId:apiToken.id})};
    expect((await request(a.link+"/status",viewer)).status).toBe(404);
    env={...env,EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT:JSON.stringify(enrollment)};
    db.query("UPDATE api_tokens SET expires_at=? WHERE id=?").run(new Date(Date.now()-1000).toISOString(),apiToken.id);
    expect((await request(a.link+"/status",viewer)).status).toBe(401);
  });

  test("one operator-enrolled WorkItem pilot releases only its local workflow, not native Hermes or Codync permissions", async()=>{
    const runnerCreated=await freshStatusToken({name:"One isolated pilot",scopes:["workitem:pilot"]});
    const observerCreated=await freshStatusToken();
    expect(runnerCreated.status).toBe(201);
    expect(observerCreated.status).toBe(201);
    const runner=await runnerCreated.json(),observer=await observerCreated.json();
    expect((await call(P,task,runner.token)).status).toBe(403);
    expect((await freshStatusToken({scopes:["workitem:pilot","workitem:status"]})).status).toBe(400);
    env={...env,EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT:JSON.stringify({
      ...registration,mode:"workitem-pilot",requesterTokenId:runner.apiToken.id,statusTokenId:observer.apiToken.id,
    })};
    expect((await call(P,task,"fixture-workitem-key")).status).toBe(403);
    expect((await call(P,{...task,taskRevision:2},runner.token)).status).toBe(403);
    expect((await request("/api/v1/memos",{headers:{Authorization:"Bearer "+runner.token}})).status).toBe(401);
    const issued=await call(P,task,runner.token);
    expect(issued.status).toBe(200);
    const item=await issued.json();
    expect(item.mode).toBe("workitem-pilot");
    expect(await request(item.link,{headers:{Cookie:cookie}}).then(r=>r.text())).toContain("原生指令權限仍須在 App 內確認");
    const cfg=pilotBinding({origin,receiptId:item.id,taskId:task.taskId,version:1,instructionSha:task.instructionSha});
    const send=(url,init)=>request(url.pathname,init);
    const worker=createPilotReceiptClient(cfg,runner.token,send);
    const reader=createWorkItemStatusReader({origin,receiptId:item.id,taskId:task.taskId,version:1,credential:observer.token},send);
    const local=join(mkdtempSync(join(tmpdir(),"edgeever-pilot-api-")),"gate.sqlite");
    const first=await openPilotGate(local,cfg);
    try {
      expect((await checkPilotGate({binding:cfg,store:first,client:worker})).state).toBe("pending");
      expect(await reader()).toMatchObject({state:"pending",statusOnly:true});
      expect((await call(item.link+"/claim",task,observer.token)).status).toBe(401);
      expect((await call(item.link+"/decision",task,runner.token)).status).toBe(401);
      expect((await choose(item.link)).status).toBe(303);
      expect(await reader()).toMatchObject({state:"approved",statusOnly:true});
      expect(await checkPilotGate({binding:cfg,store:first,client:worker})).toMatchObject({state:"released",nativeAction:false,receiptId:item.id});
      expect(await reader()).toMatchObject({state:"claimed",statusOnly:true});
      const reopened=await openPilotGate(local,cfg,{readOnly:true});
      try { expect(reopened.state().state).toBe("released"); }
      finally { reopened.close(); }
      expect(db.query("SELECT count(*) AS n FROM work_item_approvals WHERE consumed_at IS NOT NULL").get().n).toBe(1);
    } finally { first.close(); }
  });
  test("native request receipt is distinct; two views share one real owner decision with one claim", async () => {
    const native = await freshStatusToken({scopes:[WORK_ITEM_NATIVE_SCOPE]}).then(r => r.json());
    const observer = await freshStatusToken().then(r => r.json());
    const pilot = await freshStatusToken({scopes:["workitem:pilot"]}).then(r => r.json());
    const deadline = Date.now() + 120_000;
    const base = {...registration,mode:WORK_ITEM_NATIVE_MODE,requesterTokenId:native.apiToken.id,
      statusTokenId:observer.apiToken.id,nativeDeadlineMs:deadline};
    const withNative = (opts={}) => ({...env,EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT:JSON.stringify({...base,...opts})});
    expect((await call(P,task,native.token)).status).toBe(403);
    expect((await call(P,task,native.token,withNative({nativeDeadlineMs:Date.now()-1}))).status).toBe(404);
    expect((await call(P,task,native.token,withNative({nativeDeadlineMs:Date.now()+1_000_000}))).status).toBe(404);
    env = withNative();
    expect((await call(P,{...task,instructionSha:"f".repeat(64)},native.token)).status).toBe(403);
    expect((await call(P,task,pilot.token)).status).toBe(403);
    expect((await call(P,task,observer.token)).status).toBe(401);
    const created = await call(P,task,native.token);
    expect(created.status).toBe(200);
    const a=await created.json();
    expect(a).toMatchObject({mode:WORK_ITEM_NATIVE_MODE,expiresAt:deadline,state:"pending"});
    const views=await Promise.all([1,2].map(()=>request(a.link,{headers:{Cookie:cookie}}).then(r=>r.text())));
    expect(views[0]).toBe(views[1]);
    expect(views[0]).toContain("只核准原 Hermes 正在等待的這一筆請求");
    expect((await call(a.link+"/claim",task,native.token)).status).toBe(409);
    expect((await choose(a.link,"approve",1,task.instructionSha,otherCookie)).status).toBe(403);
    expect((await request(a.link,{headers:{Authorization:"Bearer "+observer.token}})).status).toBe(401);
    expect((await call(a.link+"/claim",task,observer.token)).status).toBe(401);
    expect((await request("/api/v1/memos",{headers:{Authorization:"Bearer "+native.token}})).status).toBe(401);
    const decisions=await Promise.all([choose(a.link),choose(a.link)]);
    expect(decisions.map(r=>r.status).sort()).toEqual([303,409]);
    const claims=await Promise.all([call(a.link+"/claim",task,native.token),call(a.link+"/claim",task,native.token)]);
    expect(claims.map(r=>r.status).sort()).toEqual([200,409]);
    expect(await claims.find(r=>r.status===200).json()).toMatchObject({id:a.id,mode:WORK_ITEM_NATIVE_MODE,
      ownerId:registration.ownerId,instructionSha:task.instructionSha,source:"edgeever-owner",expiresAt:deadline});
    const read=await request(a.link+"/status",{headers:{Authorization:"Bearer "+observer.token}});
    expect(await read.json()).toMatchObject({id:a.id,state:"claimed",statusOnly:true});
    expect((await freshStatusToken({scopes:[WORK_ITEM_NATIVE_SCOPE,"read:memos"]})).status).toBe(400);
    expect((await request("/.well-known/oauth-authorization-server").then(r=>r.json())).scopes_supported)
      .not.toContain(WORK_ITEM_NATIVE_SCOPE);
  });

  const setupLane = async () => {
    const native = await freshStatusToken({scopes:[WORK_ITEM_NATIVE_SCOPE]}).then(r => r.json());
    const observer = await freshStatusToken().then(r => r.json());
    const lane = {
      ownerId:registration.ownerId, workspaceId:registration.workspaceId, laneId:"JYS-fixture",
      requesterTokenId:native.apiToken.id, statusTokenId:observer.apiToken.id,
    };
    const fixedConfig = env.EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT;
    env = {...env, EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT:undefined, EDGE_EVER_WORK_ITEM_NATIVE_LANE:JSON.stringify(lane)};
    const work = (name="A") => ({
      taskId:"JYS-FIXTURE-"+name,taskRevision:1,instructionSha:"d".repeat(64),
      summary:"Review one synthetic action: <example>",deadlineMs:Date.now()+90_000,
    });
    return {native,observer,lane,fixedConfig,work};
  };
  test("native lane receives successive requests without a new deployment; owner alone decides and the observer reads only", async () => {
    const {native,observer,work}=await setupLane();
    const a1=work();
    const posted=await call(P,a1,native.token);
    expect(posted.status).toBe(200);
    const a=await posted.json();
    expect(a).toMatchObject({mode:WORK_ITEM_NATIVE_MODE,expiresAt:a1.deadlineMs,state:"pending"});
    expect((await call(P,a1,native.token).then(r=>r.json())).id).toBe(a.id);
    expect((await call(P,{...a1,deadlineMs:a1.deadlineMs+500},native.token)).status).toBe(409);
    expect((await call(P,{...a1,summary:"Different action"},native.token)).status).toBe(409);
    const vue={headers:{Authorization:"Bearer "+observer.token}};
    expect((await request(a.link+"/status",vue).then(r=>r.json())).state).toBe("pending");
    expect((await request(a.link,vue)).status).toBe(401);
    expect((await call(a.link+"/claim",a1,observer.token)).status).toBe(401);
    expect((await choose(a.link,"approve",1,a1.instructionSha,otherCookie)).status).toBe(403);
    const html=await request(a.link,{headers:{Cookie:cookie}}).then(r=>r.text());
    expect(html).toContain("&lt;example&gt;");
    expect(html).toContain("申請端提供的動作摘要");
    expect((await choose(a.link,"approve",1,a1.instructionSha)).status).toBe(303);
    // An approved-but-not-yet-claimed request still occupies the slot.
    const b1=work("B");
    expect((await call(P,b1,native.token)).status).toBe(409);
    const exact={taskId:a1.taskId,taskRevision:a1.taskRevision,instructionSha:a1.instructionSha};
    expect((await call(a.link+"/claim",exact,native.token)).status).toBe(200);
    expect((await call(a.link+"/claim",exact,native.token)).status).toBe(409);
    expect((await request(a.link+"/status",vue).then(r=>r.json())).state).toBe("claimed");
    expect((await call(P,b1,native.token)).status).toBe(409); // per-lane cooldown
    db.query("UPDATE work_item_approvals SET created_at=created_at-11000 WHERE id=?").run(a.id);
    const next=await call(P,b1,native.token);
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({taskId:b1.taskId,state:"pending"});
  });

  test("disabled/conflicting native policy, mixed roles and caller identities all fail closed", async () => {
    const {native,observer,lane,fixedConfig,work}=await setupLane();
    const a=work();
    expect((await call(P,a,native.token,{...env,EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT:fixedConfig})).status).toBe(404);
    expect((await call(P,a,native.token,{...env,EDGE_EVER_WORK_ITEM_NATIVE_LANE:JSON.stringify({...lane,statusTokenId:lane.requesterTokenId})})).status).toBe(404);
    expect((await call(P,a,native.token,{...env,EDGE_EVER_WORK_ITEM_NATIVE_LANE:"{}"})).status).toBe(404);
    expect((await call(P,a,observer.token)).status).toBe(401);
    expect((await call(P,a,"fixture-workitem-key")).status).toBe(403);
    expect((await call(P,{...a,ownerId:"fixture-other"},native.token)).status).toBe(400);
    expect((await call(P,{...a,summary:"Bearer fixturePrivateValue"},native.token)).status).toBe(400);
    expect((await call(P,{...a,deadlineMs:Date.now()+900_000},native.token)).status).toBe(409);
    expect(db.query("SELECT count(*) AS n FROM work_item_approvals").get().n).toBe(0);
  });

  test("native admission is atomic, expiry cannot revive a receipt, and changing lane denies access", async () => {
    const {native,observer,lane,work}=await setupLane();
    const tasks=[work("RACE-A"),work("RACE-B")];
    const attempts=await Promise.all(tasks.map(t=>call(P,t,native.token)));
    expect(attempts.map(x=>x.status).sort()).toEqual([200,409]);
    const winner=await attempts.find(x=>x.status===200).json();
    const t=tasks.find(t=>t.taskId===winner.taskId);
    const headers={headers:{Authorization:"Bearer "+observer.token}};
    expect((await request(winner.link+"/status",headers,{...env,EDGE_EVER_WORK_ITEM_NATIVE_LANE:JSON.stringify({...lane,laneId:"other-lane"})})).status).toBe(404);
    db.query("UPDATE work_item_approvals SET created_at=?, expires_at=? WHERE id=?").run(Date.now()-60_000,Date.now()-100,winner.id);
    expect((await choose(winner.link,"approve",1,t.instructionSha)).status).toBe(409);
    expect((await call(P,{...t,deadlineMs:Date.now()+90_000},native.token)).status).toBe(409);
    expect((await request(winner.link+"/status",headers).then(x=>x.json())).state).toBe("expired");
    expect(db.query("SELECT count(*) AS n FROM work_item_approvals").get().n).toBe(1);
  });

  test("signed owner pairs short-lived roles and rotates them without a deploy; old approvals cannot revive", async () => {
    const {native,observer,work}=await setupLane();
    const identity={ownerId:registration.ownerId,workspaceId:registration.workspaceId,laneId:"managed-JYS"};
    env={...env,EDGE_EVER_WORK_ITEM_NATIVE_LANE:JSON.stringify(identity)};
    const route=P+"/lane";
    const configure = (requester,status,revision="",c=cookie,reqOrigin=origin) =>
      request(route,{method:"POST",headers:{Cookie:c,Origin:reqOrigin,"Sec-Fetch-Site":"same-origin",
        "Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({requester,status,revision})});
    expect((await request(route,{headers:{Cookie:otherCookie}})).status).toBe(403);
    expect((await request(route,{headers:{Authorization:"Bearer "+native.token}})).status).toBe(401);
    expect((await configure(native.apiToken.id,observer.apiToken.id,"",cookie,"https://other.invalid")).status).toBe(403);
    expect((await configure(native.apiToken.id,native.apiToken.id)).status).toBe(400);
    expect((await call(P,work(),native.token)).status).toBe(404);
    expect((await configure(observer.apiToken.id,native.apiToken.id)).status).toBe(409);
    expect((await configure(native.apiToken.id,observer.apiToken.id)).status).toBe(303);
    const firstForm=await request(route,{headers:{Cookie:cookie}});
    const html=await firstForm.text();
    expect(html).not.toContain(native.token);
    expect(html).not.toContain(observer.token);
    expect(html).toContain(native.apiToken.id);
    expect(html).not.toContain("data-pending-work-item");
    const oldRevision=db.query("SELECT revision FROM work_item_native_pairs").get().revision;
    const a1=work();
    const a=await call(P,a1,native.token).then(r=>r.json());
    expect(a.mode).toBe(WORK_ITEM_NATIVE_MODE);
    const ownerLanding = () => request(route,{headers:{Cookie:cookie}}).then(r=>r.text());
    expect(await ownerLanding()).toContain('data-pending-work-item href="'+a.link+'"');
    expect((await request(route,{headers:{Authorization:"Bearer "+observer.token}})).status).toBe(401);
    expect((await request(route,{headers:{Cookie:otherCookie}})).status).toBe(403);
    expect(db.query("SELECT decision FROM work_item_approvals WHERE id=?").get(a.id).decision).toBeNull();
    expect((await choose(a.link,"approve",1,a1.instructionSha)).status).toBe(303);
    expect(await ownerLanding()).not.toContain("data-pending-work-item");
    const fresh=await freshStatusToken().then(r=>r.json());
    expect((await configure(native.apiToken.id,fresh.apiToken.id)).status).toBe(409);
    expect((await configure(native.apiToken.id,fresh.apiToken.id,oldRevision)).status).toBe(303);
    expect((await configure(native.apiToken.id,observer.apiToken.id,oldRevision)).status).toBe(409);
    expect((await choose(a.link,"approve",1,a1.instructionSha)).status).toBe(404);
    const oldClaim={taskId:a1.taskId,taskRevision:1,instructionSha:a1.instructionSha};
    expect((await call(a.link+"/claim",oldClaim,native.token)).status).toBe(404);
    expect((await request(a.link+"/status",{headers:{Authorization:"Bearer "+observer.token}})).status).toBe(403);
    expect((await request(a.link+"/status",{headers:{Authorization:"Bearer "+fresh.token}})).status).toBe(404);
    const b1=work("AFTER-ROTATION");
    const b=await call(P,b1,native.token).then(r=>r.json());
    expect(b).toMatchObject({taskId:b1.taskId,state:"pending"});
    const read=await request(b.link+"/status",{headers:{Authorization:"Bearer "+fresh.token}});
    expect(await read.json()).toMatchObject({id:b.id,statusOnly:true,state:"pending"});
    expect(await ownerLanding()).toContain(b.link);
    expect(await ownerLanding()).not.toContain(a.link);
    db.query("UPDATE api_tokens SET is_revoked=1 WHERE id=?").run(native.apiToken.id);
    expect(await ownerLanding()).not.toContain(b.link);
    db.query("UPDATE api_tokens SET is_revoked=0 WHERE id=?").run(native.apiToken.id);
    db.query("UPDATE work_item_approvals SET created_at=?, expires_at=? WHERE id=?").run(Date.now()-60000,Date.now()-1,b.id);
    expect(await ownerLanding()).not.toContain(b.link);
  });

  const useDevices = () => {
    const native=generateKeyPairSync("ed25519").privateKey;
    const status=generateKeyPairSync("ed25519").privateKey;
    const identity={ownerId:registration.ownerId,workspaceId:registration.workspaceId,laneId:"JYS-device-qa"};
    env={...env,EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT:undefined,EDGE_EVER_WORK_ITEM_NATIVE_LANE:JSON.stringify(identity)};
    const control=P+"/lane/devices";
    const form=(payload,c=cookie,reqOrigin=origin) => request(control,{
      method:"POST",headers:{Cookie:c,Origin:reqOrigin,"Sec-Fetch-Site":"same-origin","Content-Type":"application/x-www-form-urlencoded"},
      body:new URLSearchParams({action:"pair",revision:"",requesterKey:deviceKeyInfo(native).publicKey,
                               statusKey:deviceKeyInfo(status).publicKey,...payload})});
    const work=(name="device-one") => ({taskId:name,taskRevision:1,instructionSha:"f".repeat(64),
      summary:"Synthetic device approval",deadlineMs:Date.now()+90_000});
    const signed=(path,method,key=native,payload,options={})=>{
      const body=payload===undefined?"":JSON.stringify(payload);
      return {method,body:payload===undefined?undefined:body,
        headers:signedDeviceHeaders({role:"hermes",path,method,origin,body,privateKey:key,...options})};
    };
    return {control,form,work,native,status,signed};
  };

  test("daily devices pair only by browser owner and use one immutable receipt after separate human consent", async()=>{
    const {control,form,work,status,signed}=useDevices();
    expect((await request(control)).status).toBe(401);
    expect((await request(control,{headers:{Cookie:otherCookie}})).status).toBe(403);
    expect((await form({},cookie,"https://untrusted.invalid")).status).toBe(403);
    expect((await form({statusKey:"looks-like-private-data"})).status).toBe(409);
    const ownerSession=db.query("SELECT id,created_at FROM sessions WHERE user_id=?").get(registration.ownerId);
    db.query("UPDATE sessions SET created_at=? WHERE id=?").run(new Date(Date.now()-660_000).toISOString(),ownerSession.id);
    expect((await form({})).status).toBe(403);
    db.query("UPDATE sessions SET created_at=? WHERE id=?").run(ownerSession.created_at,ownerSession.id);
    expect((await form({})).status).toBe(303);
    expect((await form({})).status).toBe(409);
    expect(db.query("SELECT COUNT(*) AS n FROM audit_events WHERE action='workitem.devices.paired'").get().n).toBe(1);
    const a=work(), requestBody=signed(P,"POST",undefined,a);
    const raced=await Promise.all([request(P,requestBody),request(P,requestBody)]);
    expect(raced.map(r=>r.status).sort()).toEqual([200,401]);
    const receipt=await raced.find(r=>r.status===200).json();
    expect((await request(P+"/lane",{headers:{Cookie:cookie}}).then(r=>r.text()))).toContain(receipt.link);
    const path=receipt.link+"/status";
    expect(await request(path,signed(path,"GET",status)).then(r=>r.json())).toMatchObject({id:receipt.id,statusOnly:true,state:"pending"});
    expect((await request(P,signed(P,"POST",status,work("observer")))).status).toBe(401);
    expect((await choose(receipt.link,"approve",1,a.instructionSha,otherCookie)).status).toBe(403);
    const exact={taskId:a.taskId,taskRevision:1,instructionSha:a.instructionSha};
    const claim=receipt.link+"/claim";
    expect((await request(claim,signed(claim,"POST",undefined,exact))).status).toBe(409);
    expect((await choose(receipt.link,"approve",1,a.instructionSha)).status).toBe(303);
    const single=signed(claim,"POST",undefined,exact);
    const after=await Promise.all([request(claim,single),request(claim,single)]);
    expect(after.map(r=>r.status).sort()).toEqual([200,401]);
    expect((await request(claim,signed(claim,"POST",undefined,exact))).status).toBe(409);
    expect(await request(path,signed(path,"GET",status)).then(r=>r.json())).toMatchObject({id:receipt.id,state:"claimed",statusOnly:true});
    expect(db.query("SELECT COUNT(*) AS n FROM work_item_approvals").get().n).toBe(1);
  });

  test("device proof never crosses target, body, role, protected path, time or origin", async()=>{
    const {form,work,signed}=useDevices();
    expect((await form({})).status).toBe(303);
    const a=work(), opts=signed(P,"POST",undefined,a);
    expect((await request(P,{...opts,body:JSON.stringify({...a,summary:"modified body"})})).status).toBe(401);
    expect((await request(P+"?same=0",opts)).status).toBe(401);
    expect((await request(P,opts,env,"https://mitm.invalid")).status).toBe(401);
    expect((await request(P,signed(P,"POST",undefined,a,{created:Math.floor(Date.now()/1000)-35}))).status).toBe(401);
    expect((await request(P,{...opts,headers:{...opts.headers,Cookie:cookie}})).status).toBe(401);
    expect((await request(P,{...opts,headers:{...opts.headers,"Content-Type":"text/plain"}})).status).toBe(401);
    expect((await request("/api/v1/notebooks",{headers:opts.headers})).status).toBe(401);
    expect((await request(P,{...opts,body:"a".repeat(4097)})).status).toBe(401);
    expect((await request(P,opts,{...env,EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT:JSON.stringify(registration)})).status).toBe(401);
    expect(db.query("SELECT COUNT(*) AS n FROM work_item_approvals").get().n).toBe(0);
  });

  test("rotation and revocation stop old continuation without restoring test-pair credentials", async()=>{
    const {form,work,native,status,signed}=useDevices();
    const testRole=async scope=>request("/api/v1/api-tokens",{method:"POST",headers:{Cookie:cookie,"Content-Type":"application/json"},body:JSON.stringify({
      name:"legacy",scopes:[scope],expiresAt:new Date(Date.now()+360_000).toISOString(),
    })}).then(r=>r.json());
    const testRoleA=await testRole(WORK_ITEM_NATIVE_SCOPE),testRoleB=await testRole(WORK_ITEM_STATUS_SCOPE);
    const legacy=()=>request(P+"/lane",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Origin:origin,Cookie:cookie},
      body:new URLSearchParams({requester:testRoleA.apiToken.id,status:testRoleB.apiToken.id,revision:""})});
    expect((await legacy()).status).toBe(303);
    expect((await form({})).status).toBe(303);
    const item=work();
    const receipt=await request(P,signed(P,"POST",native,item)).then(r=>r.json());
    const rev=db.query("SELECT revision FROM work_item_native_device_pairs").get().revision;
    expect((await form({action:"revoke",revision:rev})).status).toBe(400); // revoke accepts only action and revision
    const revoke=()=>request(P+"/lane/devices",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Origin:origin,Cookie:cookie},
      body:new URLSearchParams({action:"revoke",revision:rev})});
    expect((await revoke()).status).toBe(303);
    expect((await revoke()).status).toBe(409);
    expect(db.query("SELECT COUNT(*) AS n FROM audit_events WHERE action='workitem.devices.revoked'").get().n).toBe(1);
    expect(db.query("SELECT COUNT(*) AS n FROM work_item_native_pairs").get().n).toBe(0);
    expect((await request(receipt.link+"/status",signed(receipt.link+"/status","GET",status))).status).toBe(401);
    expect((await choose(receipt.link,"approve",1,item.instructionSha)).status).toBe(404);
    expect((await call(P,work("legacy-after-revoke"),testRoleA.token)).status).toBe(404);
    expect((await legacy()).status).toBe(409);
    expect((await form({revision:rev})).status).toBe(409);
  });

  test.skipIf(!process.env.HERMES_APPROVAL_TRANSPORT_SOURCE)(
    "same paired devices survive the next Desktop/ACP launch without token issuance", async()=>{
      const {form,status,signed}=useDevices();
      expect((await form({})).status).toBe(303);
      const revision=db.query("SELECT revision FROM work_item_native_device_pairs").get().revision;
      const before=db.query("SELECT COUNT(*) AS n FROM api_tokens").get().n;
      for (const source of ["gui","acp"]) {
        const child=Bun.spawn(["python3","-B","tests/fixtures/hermes-daily-device-stdio.py",
          process.env.HERMES_APPROVAL_TRANSPORT_SOURCE,source],{stdin:"pipe",stdout:"pipe",stderr:"pipe"});
        const lines=(await import("node:readline")).createInterface({
          input:(await import("node:stream")).Readable.fromWeb(child.stdout),crlfDelay:Infinity});
        const reply=x=>{child.stdin.write(JSON.stringify(x)+"\n");child.stdin.flush();};
        let result,receipt;
        try {
          for await (const raw of lines) {
            const m=JSON.parse(raw);
            if (m.event==="ready") {
              const dummy=P+"/wi-9c36a338-0721-4d8d-9bab-8427fca132ec/status";
              const a=await request(dummy,signed(dummy,"GET"));
              const b=await request(dummy,signed(dummy,"GET",status));
              reply({ok:a.status===404&&b.status===404});
            } else if (m.event==="http") {
              const resp=await request(m.path,signed(m.path,m.method,undefined,m.data??undefined));
              const data=await resp.json();
              if (m.path===P) {expect(resp.status).toBe(200);receipt=data;}
              reply(resp.ok?data:{});
            } else if (m.event==="pending") {
              expect(m.url).toBe(origin+receipt.link);
              const statusPath=receipt.link+"/status";
              const observed=await request(statusPath,signed(statusPath,"GET",status)).then(r=>r.json());
              expect(observed).toMatchObject({id:receipt.id,statusOnly:true,state:"pending"});
              expect((await choose(receipt.link,"approve",1,m.digest)).status).toBe(303);
              reply({owner:true});
            } else if (m.event==="done") {result=m;break;}
          }
          expect(result).toMatchObject({choice:"once",duplicate:"deny",markers:1});
          expect(await child.exited).toBe(0);
          const statusPath=receipt.link+"/status";
          expect(await request(statusPath,signed(statusPath,"GET",status)).then(r=>r.json()))
            .toMatchObject({id:receipt.id,statusOnly:true,state:"claimed"});
          // Allow a second synthetic request without waiting out the real ten-second cool-down.
          db.query("UPDATE work_item_approvals SET created_at=created_at-11000 WHERE id=?").run(receipt.id);
        } finally { lines.close();child.stdin.end();child.kill(); }
      }
      expect(db.query("SELECT COUNT(*) AS n FROM api_tokens").get().n).toBe(before);
      expect(db.query("SELECT revision FROM work_item_native_device_pairs").get().revision).toBe(revision);
    },25_000);

  // Runs only when an exact stock Hermes contract source is supplied locally.
  test.skipIf(!process.env.HERMES_APPROVAL_TRANSPORT_SOURCE)(
    "same owner URL, real EdgeEver auth/SQLite and the stock Hermes approval callback agree", async () => {
      const observer = await freshStatusToken().then(r => r.json());
      const native = await freshStatusToken({scopes:[WORK_ITEM_NATIVE_SCOPE]}).then(r => r.json());
      const source = process.env.HERMES_APPROVAL_TRANSPORT_SOURCE;
      const child = Bun.spawn(["python3","-B","tests/fixtures/hermes-exact-owner-stdio.py",source],
        { stdin:"pipe",stdout:"pipe",stderr:"pipe" });
      let shared, receipt, completed, requests=[];
      const reply = data => { child.stdin.write(JSON.stringify(data)+"\n"); child.stdin.flush(); };
      const lines = (await import("node:readline")).createInterface({
        input:(await import("node:stream")).Readable.fromWeb(child.stdout), crlfDelay:Infinity,
      });
      try {
        for await (const line of lines) {
          const detail = JSON.parse(line);
          if (detail.op === "fixture_enrollment") {
            expect(detail.digest).toMatch(/^[a-f0-9]{64}$/);
            env={...env,EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT:JSON.stringify({
              ...registration,instructionSha:detail.digest,mode:WORK_ITEM_NATIVE_MODE,
              nativeDeadlineMs:Date.now()+12_000,requesterTokenId:native.apiToken.id,statusTokenId:observer.apiToken.id,
            })};
            reply({ready:true});
          } else if (detail.op === "fixture_http") {
            requests.push([detail.method,detail.path]);
            const res = detail.method === "GET"
              ? await request(detail.path,{headers:{Authorization:"Bearer "+native.token}})
              : await call(detail.path,detail.body,native.token);
            const body=await res.json();
            if (detail.path===P && res.status===200) receipt=body;
            reply({status:res.status,body});
          } else if (detail.op === "fixture_views") {
            const headers={Cookie:cookie};
            const reader=createWorkItemStatusReader({origin,receiptId:receipt.id,taskId:task.taskId,version:1,
              approvalView:WORK_ITEM_NATIVE_MODE,credential:observer.token}, (url,init)=>request(url.pathname,init));
            shared=await reader();
            expect(shared.ownerApprovalUrl).toBe(detail.url);
            expect(shared.state).toBe("pending");
            expect((await request(receipt.link,{headers})).status).toBe(200);
            expect((await choose(receipt.link,"approve",1,detail.digest)).status).toBe(303);
            reply({presented:true});
          } else if (detail.op === "fixture_done") {
            completed=detail;
            break;
          } else {
            throw Error("Unexpected synthetic transport event");
          }
        }
        expect(await child.exited).toBe(0);
        expect(completed).toMatchObject({choice:"once",continuationMarkers:1});
        expect(requests.filter(([method,path])=>method==="POST" && path.endsWith("/claim"))).toHaveLength(1);
        const observerAfter=await request(receipt.link+"/status",{headers:{Authorization:"Bearer "+observer.token}});
        expect(await observerAfter.json()).toMatchObject({state:"claimed",statusOnly:true,mode:WORK_ITEM_NATIVE_MODE});
      } finally {
        lines.close();
        child.stdin.end();
        child.kill();
      }
    },20_000);

});
