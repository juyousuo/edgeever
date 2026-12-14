import { expect, test } from "bun:test";
import { PassThrough, Readable } from "node:stream";
import { createWorkItemStatusReader, describeWorkItemStatus, serveWorkItemStatus, statusTool } from "./edgeever-work-item-status-stdio.mjs";

const id = "wi-00000000-0000-4000-8000-000000000001", taskId = "STATUS-CANARY";
const config = { origin: "https://edgeever.example.test", receiptId: id, taskId, version: 3, credential: "eev_synthetic_observer" };
const state = { id,taskId,version:3,state:"claimed",decidedAt:1234,statusOnly:true };

test("client makes exactly one HTTPS read pinned to the enrolled receipt and rejects redirects", async () => {
  const calls=[];
  const read=createWorkItemStatusReader(config,async(url,init)=>{
    calls.push({url:String(url),init});
    return Response.json({...state,source:"untrusted extra field"});
  });
  expect(await read()).toEqual(state);
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toEqual(config.origin+"/api/v1/work-item-approvals/"+id+"/status");
  expect(calls[0].init).toMatchObject({method:"GET",redirect:"error",credentials:"omit",cache:"no-store"});
  expect(calls[0].init.body).toBeUndefined();
  expect(statusTool.inputSchema.additionalProperties).toBe(false);
});

test("rejects insecure endpoints, a different version, non-status data and oversized output",async()=>{
  expect(()=>createWorkItemStatusReader({...config,origin:"http://edgeever.example.test"})).toThrow();
  expect(()=>createWorkItemStatusReader({...config,origin:"https://user@edgeever.example.test"})).toThrow();
  for (const res of [Response.json({...state,version:4}),Response.json({...state,statusOnly:false}),
    new Response("x".repeat(4097),{headers:{"content-type":"application/json"}}),
    Response.redirect("https://other.example.test",302)]) {
    await expect(createWorkItemStatusReader(config,async()=>res)()).rejects.toThrow();
  }
});

test("consuming the receipt does not assert a native resume or completion", () => {
  expect(describeWorkItemStatus("approved")).toBe("已核准，等待 Hermes 領取回執。");
  expect(describeWorkItemStatus("claimed")).toBe("核准回執已領取；原任務是否續跑待原生回執確認。");
  expect(describeWorkItemStatus("unknown")).toBe("工作單狀態未確認。");
});

test("Codync live read then late reopen reports lost access, not a changed decision, and never re-approves", async () => {
  const requests = [];
  let live = true;
  const read = createWorkItemStatusReader(config, async (url, init) => {
    requests.push([String(url), init.method]);
    return live ? Response.json(state) : new Response("untrusted response text", { status: 401 });
  });
  const invoke = async clock => {
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: statusTool.name, arguments: {} } };
    const output = new PassThrough();
    let transcript = "";
    output.setEncoding("utf8").on("data", chunk => { transcript += chunk; });
    await serveWorkItemStatus({ read, input: Readable.from([JSON.stringify(call) + "\n"]), output, clock });
    return JSON.parse(transcript).result;
  };
  const first = await invoke(() => 1_700_000_000_000);
  expect(JSON.parse(first.content[0].text)).toEqual({ ...state, observedAt: "2023-11-14T22:13:20.000Z" });
  live = false;
  const after = await invoke(() => 1_700_003_600_000);
  expect(after.isError).toBe(true);
  expect(after.content[0].text).toContain("The saved decision is unknown");
  expect(after.content[0].text).toContain("No new approval is requested");
  expect(JSON.stringify(after)).not.toContain("claimed");
  expect(JSON.stringify(after)).not.toContain("untrusted response text");
  expect(requests).toEqual(Array.from({ length: 2 }, () => [config.origin + "/api/v1/work-item-approvals/" + id + "/status", "GET"]));
});

test("an explicitly enrolled native view displays the fixed owner URL only while pending, without approving", async () => {
  const reads = [];
  let live = { ...state, mode: "hermes-native-once", state: "pending", decidedAt: null, link: "https://untrusted.invalid/" };
  const observer = createWorkItemStatusReader({ ...config, approvalView: "hermes-native-once" }, async (url, init) => {
    reads.push([String(url), init.method]);
    return Response.json(live);
  });
  expect(await observer()).toMatchObject({statusOnly:true,state:"pending",
    ownerApprovalUrl:config.origin+"/api/v1/work-item-approvals/"+id});
  live = { ...live, state: "claimed" };
  expect(await observer()).not.toHaveProperty("ownerApprovalUrl");
  live = { ...live, mode: "workitem-pilot" };
  await expect(observer()).rejects.toThrow();
  expect(reads.every(([url, method]) => url.endsWith("/"+id+"/status") && method==="GET")).toBe(true);
});
