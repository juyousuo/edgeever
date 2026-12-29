import { describe, expect, test } from "bun:test";
import { attachHubDoorbell, changedTableRows, signalHubTableCommit } from "./hub-doorbell";
const fields = ["指派目標 Agent", "狀態", "通知狀態"].map((name, i) => ({name, id: "f" + i, type: "select"}));
const row = {id: "record-private", cells: {f0:"Grok-Bot", f1:"待接單", f2:"無須通知", private:"synthetic private text"}};
const commit = {workspaceId:"fixture-workspace", memoId:"fixture-memo", revision:12, fields, puts:[row]};
const fixture = () => {
  const calls = [], tasks = [];
  const env = {
    storage:{db:{prepare(){}, batch(){}},resources:{},diagnostics:{}},
    EDGE_EVER_HUB_DOORBELL_ENABLED:"true",
    EDGE_EVER_HUB_DOORBELL_ORIGIN:"https://personal.example.test",
    EDGE_EVER_HUB_DOORBELL_MEMO_ID:commit.memoId,
    EDGE_EVER_HUB_DOORBELL_WORKSPACE_ID:commit.workspaceId,
    EDGE_EVER_HUB_DOORBELL_URL:"https://example.test/doorbell",
    EDGE_EVER_HUB_DOORBELL_SECRET:"test-fixture-not-real-secret-0000",
    publicNetworkFetch: async (url, init) => { calls.push({url,init}); return new Response(null,{status:202}); },
  };
  const wait = job => tasks.push(job);
  return {env,wait,calls,tasks};
};
describe("personal hub opt-in only", () => {
  test("off, missing configuration, other workspaces/tables, targets and noneligible status are silent", async () => {
    const f = fixture();
    const disabled = attachHubDoorbell({...f.env, EDGE_EVER_HUB_DOORBELL_ENABLED:undefined}, f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN, f.wait);
    signalHubTableCommit(disabled.storage.db, commit);
    const active = attachHubDoorbell(f.env,f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN,f.wait);
    const team = attachHubDoorbell(f.env,"https://team.example.test",f.wait);
    signalHubTableCommit(team.storage.db, commit);
    for (const input of [{...commit,memoId:"other"}, {...commit,workspaceId:"other"},
      {...commit,puts:[{...row,cells:{...row.cells,f0:"Muse"}}]},
      {...commit,puts:[{...row,cells:{...row.cells,f1:"進行中"}}]}, {...commit,puts:[]}]) signalHubTableCommit(active.storage.db,input);
    expect(f.tasks.length).toBe(0);
    expect(f.calls.length).toBe(0);
  });
  test("body is exactly four fields and HMAC verifies against its raw bytes", async () => {
    const f=fixture(), active=attachHubDoorbell(f.env,f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN,f.wait);
    signalHubTableCommit(active.storage.db,commit);
    await Promise.all(f.tasks);
    expect(f.calls.length).toBe(1);
    const {url,init}=f.calls[0];
    expect(url).toBe(f.env.EDGE_EVER_HUB_DOORBELL_URL);
    expect(init.redirect).toBe("error");
    const body = JSON.parse(init.body);
    expect(Object.keys(body).sort()).toEqual(["event_id","table_revision","target_agent","timestamp"]);
    expect(body.table_revision).toBe(12);
    expect(body.target_agent).toBe("Grok-Bot");
    const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(f.env.EDGE_EVER_HUB_DOORBELL_SECRET),
      {name:"HMAC",hash:"SHA-256"},false,["verify"]);
    const signature=Uint8Array.from(init.headers["X-EdgeEver-Signature"].slice(7).match(/../g),hex=>parseInt(hex,16));
    expect(await crypto.subtle.verify("HMAC",key,signature,new TextEncoder().encode(init.body))).toBe(true);
    expect(init.body).not.toContain("private");
  });
  test("notification status is a separate column, and unchanged records are excluded", async () => {
    const f=fixture(), active=attachHubDoorbell(f.env,f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN,f.wait);
    const before={fields,records:[row]};
    const after={fields,records:[row,{id:"two",cells:{f0:"Grok-Bot",f1:"待驗收",f2:"待通知 Ben"}}]};
    const puts = changedTableRows(before,after);
    expect(puts.map(r=>r.id)).toEqual(["two"]);
    signalHubTableCommit(active.storage.db,{...commit,puts});
    await Promise.all(f.tasks);
    expect(f.calls.length).toBe(1);
  });
  test("timeout is background and bounded", async () => {
    const f=fixture();
    let signal;
    const active=attachHubDoorbell({...f.env,publicNetworkFetch:(_url,init) => {signal=init.signal;return new Promise(()=>{});}}, f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN, f.wait);
    const start=performance.now();
    signalHubTableCommit(active.storage.db,commit);
    expect(performance.now()-start).toBeLessThan(1000);
    await Promise.all(f.tasks);
    expect(signal.aborted).toBe(true);
    expect(performance.now()-start).toBeLessThan(3000);
  }, 5000);
});
