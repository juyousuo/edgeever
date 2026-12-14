import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import {
  claimApproval, decideApproval, isEnrolledBrowserOwner, isEnrolledRequester, isEnrolledStatusObserver, issueApproval,
  parseEnrollment, parseWorkItem, readApproval, validRequestId,
} from "./work-item-approval";
const enrolled = { workspaceId: "team", ownerId: "owner", executorId: "work-item-runner", requesterTokenId: "agent-approval", taskId: "WI-100", taskRevision: 2, instructionSha: "a".repeat(64), summary: "Verify the already scoped work item output." };
const agent = { kind: "agent", actorType: "agent", workspaceId: "team", tokenId: "agent-approval", scopes:["read:memos"] };
const owner = { kind: "user", actorType: "user", workspaceId: "team", actorId: "owner", role: "owner", sessionId: "real-session" };
const t = { taskId: "WI-100", taskRevision: 2, instructionSha: "a".repeat(64) };
const now = 1797228000000;
const browser = (headers = { Cookie: "edgeever_session=fixture" }) => new Request("https://example.test", { headers });
let sqlite, db;
beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(readFileSync("migrations/0118_work_item_approvals.sql","utf8"));
  db = { prepare: (sql) => ({ bind: (...values) => ({
    run: async () => sqlite.query(sql).run(...values),
    first: async () => sqlite.query(sql).get(...values) ?? null,
  }) }) };
});
afterEach(() => sqlite?.close());
const make = () => issueApproval(db,enrolled,t,now);
const apply = (id, decision = "approve", rev = 2, digest = t.instructionSha, at = now + 1, e = enrolled) => decideApproval(db,e,id,rev,digest,decision,at);
const take = (id, req = t, at = now + 2, e = enrolled) => claimApproval(db,e,id,req,at);

describe("single-use WorkItem authorization receipt", () => {
  test("enrollment is strict and not supplied by the task", () => {
    expect(parseEnrollment(JSON.stringify(enrolled))).toEqual(enrolled);
    expect(parseEnrollment(JSON.stringify({...enrolled, mode:"global"}))).toBeNull();
    expect(parseEnrollment(JSON.stringify({...enrolled, ownerId:"*"}))).toBeNull();
    for (const summary of [undefined,""," bad ","x".repeat(501),"bad\u202e"]) {
      expect(parseEnrollment(JSON.stringify({...enrolled,summary}))).toBeNull();
    }
    expect(parseEnrollment(undefined)).toBeNull();
  });
  test("only the enrolled worker can register or claim", () => {
    expect(isEnrolledRequester(agent,enrolled)).toBe(true);
    expect(isEnrolledRequester({...agent,tokenId:"other"},enrolled)).toBe(false);
    expect(isEnrolledRequester({...agent,workspaceId:"other"},enrolled)).toBe(false);
    expect(isEnrolledRequester({...agent,scopes:undefined},enrolled)).toBe(false);
    expect(isEnrolledRequester({...agent,scopes:["workitem:status"]},enrolled)).toBe(false);
    expect(isEnrolledRequester(owner,enrolled)).toBe(false);
  });
  test("only the bound standalone status scope can observe", () => {
    const withReader={...enrolled,statusTokenId:"status-observer"};
    const reader={...agent,tokenId:"status-observer",scopes:["workitem:status"]};
    expect(isEnrolledStatusObserver(reader,withReader)).toBe(true);
    expect(isEnrolledStatusObserver({...reader,scopes:undefined},withReader)).toBe(false);
    expect(isEnrolledStatusObserver({...reader,scopes:["read:memos","workitem:status"]},withReader)).toBe(false);
    expect(isEnrolledStatusObserver({...reader,workspaceId:"other"},withReader)).toBe(false);
  });
  test("other owner, agent, restricted session, header credentials and ambiguous cookies are refused", () => {
    expect(isEnrolledBrowserOwner(owner,enrolled,browser())).toBe(true);
    for (const a of [agent,{...owner,actorId:"other"},{...owner,workspaceId:"other"},{...owner,role:"member"},{...owner,sessionId:undefined},{...owner,mfaRestricted:true}]) {
      expect(isEnrolledBrowserOwner(a,enrolled,browser())).toBe(false);
    }
    for (const headers of [{},{Cookie:"edgeever_session=a", Authorization:"Bearer synthetic"},{Cookie:"edgeever_session=a; edgeever_session=b"}]) {
      expect(isEnrolledBrowserOwner(owner,enrolled,browser(headers))).toBe(false);
    }
  });
  test("task payload cannot select a different principal, open unscoped actions or hide controls", () => {
    expect(parseWorkItem(t)).toEqual(t);
    for (const x of [null, {...t, ownerId:"other"}, {...t, taskId:"../other"}, {...t, instructionSha:""}, {...t, taskRevision:0}, {...t, summary:""}, {...t, summary:"bad\u202e"}, {...t, summary:" abc "}]) {
      expect(parseWorkItem(x)).toBeNull();
    }
  });
  test("two callers issuing the same immutable WorkItem get the same one record", async () => {
    const [a,b] = await Promise.all([make(),make()]);
    expect(validRequestId(a.id)).toBe(true);
    expect(a.id).toBe(b.id);
    expect((await issueApproval(db,enrolled,t,now+20)).expires_at).toBe(a.expires_at);
    expect(await issueApproval(db,{...enrolled,summary:"Changed operation"},t,now+20)).toBeNull();
    expect(await issueApproval(db,enrolled,{...t,instructionSha:"b".repeat(64)},now+20)).toBeNull();
  });
  test("read/decide cannot cross workspace, owner, token or executor", async () => {
    const x = await make();
    for (const e of [{...enrolled,workspaceId:"else"},{...enrolled,ownerId:"else"},{...enrolled,requesterTokenId:"else"},{...enrolled,executorId:"else"}]) {
      expect(await readApproval(db,e,x.id)).toBeNull();
      expect(await apply(x.id,"approve",2,t.instructionSha,now+1,e)).toBeNull();
    }
    expect((await readApproval(db,enrolled,x.id)).decision).toBeNull();
  });
  test("a changed operator summary invalidates an old displayed request", async () => {
    const x = await make();
    const changed = {...enrolled,summary:"Another scope"};
    expect(await readApproval(db,changed,x.id)).toBeNull();
    expect(await apply(x.id,"approve",2,t.instructionSha,now+1,changed)).toBeNull();
    expect(await apply(x.id)).toEqual({id:x.id});
    expect(await take(x.id,t,now+2,changed)).toBeNull();
  });
  test("wrong revision/digest and expired or premature decisions do not settle", async () => {
    const x = await make();
    expect(await apply(x.id,"approve",1)).toBeNull();
    expect(await apply(x.id,"approve",2,"b".repeat(64))).toBeNull();
    expect(await apply(x.id,"approve",2,t.instructionSha,now-1)).toBeNull();
    expect(await apply(x.id,"approve",2,t.instructionSha,x.expires_at)).toBeNull();
  });
  test("deny and never-answered records cannot claim", async () => {
    const x = await make();
    expect(await take(x.id)).toBeNull();
    expect(await apply(x.id,"deny")).toEqual({id:x.id});
    expect(await apply(x.id,"approve")).toBeNull();
    expect(await take(x.id)).toBeNull();
  });
  test("exact approval races and two consumer claims settle only once", async () => {
    const x = await make();
    const choices = await Promise.all([apply(x.id),apply(x.id)]);
    expect(choices.filter(Boolean)).toEqual([{id:x.id}]);
    for (const req of [{...t,taskId:"wrong"}, {...t,taskRevision:3}, {...t,instructionSha:"c".repeat(64)}]) {
      expect(await take(x.id,req)).toBeNull();
    }
    const claims = await Promise.all([take(x.id),take(x.id)]);
    expect(claims.filter(Boolean)).toEqual([{id:x.id,task_id:t.taskId,task_revision:t.taskRevision,instruction_sha:t.instructionSha,decided_at:now+1}]);
    expect(await take(x.id)).toBeNull();
  });
  test("approved but expired receipt never becomes executable", async () => {
    const x = await make();
    expect(await apply(x.id)).toEqual({id:x.id});
    expect(await take(x.id,t,x.expires_at)).toBeNull();
    expect((await readApproval(db,enrolled,x.id)).consumed_at).toBeNull();
  });
});
