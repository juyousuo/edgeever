import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { serializeTableDocument } from "@edgeever/shared";
import { sqliteApi } from "../../../tests/fixtures/sqlite-api.mjs";
import { sha256 } from "./hash-utils.ts";
import { fetchEdgeEverApp } from "./index.ts";
import { createMemoRecord } from "./memo-service.ts";
import { refreshFactOverviews } from "./table-fact-overview.ts";
import { factKey, recordsNamedAfter } from "./table-fact-rules.ts";

afterEach(() => setSystemTime());

// An invented work log: no status field and no numbers. What replaces what stands in the text.
const FIELDS = [
  { id: "when", name: "時間", type: "text" },
  { id: "topic", name: "主題", type: "text" },
  { id: "kind", name: "類型", type: "select", options: ["決定", "進度", "教訓"] },
  { id: "said", name: "結論", type: "text" },
];
const MAPPING = {
  subjectFieldId: "topic", attributeFieldIds: ["said", "kind"], validFromFieldId: "when", utcOffset: "+08:00",
  textMarks: { fieldIds: ["said"], replaces: ["取代", "replaces"], pending: ["[提案]"], replaced: ["[已作廢]"] },
  overview: {},
};
const row = (id, when, topic, kind, said) => ({ id: `rec_${id}`, cells: { when, topic, kind, said } });
const LOG = [
  row("a1", "2026-01-05 09:00", "會議室", "決定", "櫃台登記"),
  row("a2", "2026-02-10 14:30", "會議室", "決定", "改成線上登記。取代 rec_a1"),
  row("a3", "2026-03-15 10:00", "會議室", "進度", "線上登記頁面做到一半"),
  row("a4", "2026-03-16 10:00", "會議室", "決定", "[提案] 改成抽籤。（取代 rec_a2）"),
  row("b1", "2026-01-08 08:00", "停車", "決定", "地下二樓"),
  row("b2", "2026-04-01 08:00", "訪客與貨車停車", "決定", "地下一樓。（取代：rec_b1；依據：主管會議）"),
  row("c1", "2026-01-20 09:00", "倉庫鑰匙", "決定", "[已作廢] 放在警衛室"),
  row("d1", "2026-05-01 09:00", "印表機", "教訓", "不要取代 rec_b2 的做法，墨水先試印"),
  row("d2", "2026-05-02 09:00", "印表機", "進度", "接續 rec_d1，已試印"),
];

const addLog = async ({ db, sqlite }, records = LOG, { notebook = "nb_a", title = "Log", sharedStorage = true } = {}) => {
  const contentMarkdown = serializeTableDocument({ schemaVersion: 1, fields: FIELDS, records, view: { filters: [], sort: null } });
  if (sharedStorage) return (await createMemoRecord(db, "ws_a", { notebookId: notebook, title, contentMarkdown }, { actorType: "user", actorId: "u" }, "test")).id;
  sqlite.query("INSERT INTO memos (id, workspace_id, notebook_id, title) VALUES ('memo_t', 'ws_a', ?, ?)").run(notebook, title);
  sqlite.query("INSERT INTO memo_contents (memo_id, content_json, content_markdown, content_hash) VALUES ('memo_t', '{}', ?, 'h')").run(contentMarkdown);
  return "memo_t";
};
const ready = async (records, mapping = MAPPING, options = {}) => {
  const context = await sqliteApi(options);
  const memoId = await addLog(context, records, options);
  const summary = await context.call("set_table_fact_index", { memoId, mapping });
  const overview = async (call = context.call) => (await call("query_table_facts", { memoId, overview: true })).overviews[0];
  const edit = async (tool, args) => context.call(tool, { memoId, expectedRevision: (await context.call("get_table_records", { memoId, limit: 1 })).revision, ...args });
  return { ...context, memoId, summary, overview, edit };
};
const stored = ({ sqlite, memoId }) => sqlite.query("SELECT version, next_change_at, body_json FROM table_fact_overviews WHERE table_id = ?").get(memoId);
/** Runs `action` before the statement at `position`, and notes whether the answer had been read by then. */
const interruptAt = (context, position, action) => {
  const reached = { answered: undefined };
  let left = position;
  context.log.length = 0;
  context.interruptBefore({ test: () => left-- === 0 }, async () => {
    reached.answered = context.log.some((sql) => /AS in_force_total/.test(sql));
    await action();
  });
  return reached;
};
const ids = (items) => items.map((item) => item.recordId.slice(4));

describe("replacements written in a text", () => {
  const named = (text) => recordsNamedAfter(text, ["取代", "replaces"]);

  test("are read as a complete note, with one record ID or a list", () => {
    for (const [text, ...found] of [
      ["取代 rec_1a-2b", "rec_1a-2b"], ["取代rec_1", "rec_1"], ["[已決定] 取代 rec_1｜依會議：改線上", "rec_1"], ["【已決定】[急] 取代：rec_1。改線上", "rec_1"],
      ["改線上登記。（取代 rec_1；來源：會議）", "rec_1"], ["改線上登記。取代 rec_1", "rec_1"], ["改線上登記\n取代 rec_1 \n會議決定", "rec_1"], ["改線上。（取代 rec_1）（來源：會議）", "rec_1"], ["改線上（來源：會議）（取代 rec_1）", "rec_1"],
      ["取代rec_1、rec_2 和 rec_3", "rec_1", "rec_2", "rec_3"], ["（取代 rec_1, 取代 rec_2，取代 rec_3）", "rec_1", "rec_2", "rec_3"],
      ["Approved. Replaces rec_1 and rec_2.", "rec_1", "rec_2"], ["Book online. (Replaces rec_1). Shall we tell them?", "rec_1"], ["replaces rec_1; see https://example.com/?page=2", "rec_1"],
    ]) expect({ text, found: named(text) }).toEqual({ text, found });
  });

  test("are not read out of a sentence that says more, before or behind them", () => {
    for (const text of [
      "不取代 rec_1", "不會再取代 rec_1", "不要取代 rec_1", "尚未取代 rec_1", "沒有取代 rec_1", "暫不考慮取代 rec_1", "（不再取代 rec_1）", "[已決定] 不會取代 rec_1",
      "討論是否取代 rec_1", "（是否取代 rec_1）", "可能取代 rec_1", "擬取代 rec_1", "未決：取代 rec_1", "如果通過，取代 rec_1", "是否依 [第 3 條] 取代 rec_1",
      "取代 rec_1？", "取代 rec_1?", "取代 rec_1 嗎", "取代 rec_1 嗎？", "取代 rec_1、rec_2？", "取代 rec_1、rec_2 嗎", "取代 rec_12，好不好？", "取代 rec_1 還是保留", "（取代 rec_1 還是保留？）",
      "取代 rec_1 已否決", "取代 rec_1 待討論。", "取代 rec_1（待確認）", "取代 rec_1，尚未拍板", "取代 rec_1：否決", "取代 rec_1 的提案沒有通過", "取代 rec_1, 取代 rec_2 都不通過",
      "擬改線上（取代 rec_1）", "如果通過就改線上（取代 rec_1；依會議）", "改線上。（取代 rec_1）已否決", "改線上。（取代 rec_1），尚未拍板", "Book online. (Replaces rec_1) was rejected", "Plan: book online (replaces rec_1)",
      // Only a part is replaced, so the rest still applies.
      "取代 rec_1 中「地點」一項", "取代 rec_1 的週末時段。其餘照舊",
      "Replaces rec_12?", "replaces rec_1, or not?", "replaces rec_1 once approved", "Replaces rec_1 and rec_2 was rejected.",
      "never replaces rec_1", "This may replace rec_1", "whether it replaces rec_1", "Once approved, replaces rec_1", "misreplaces rec_1", "Replacesrec rec_1",
      "接續 rec_1", "見 rec_1", "取代舊做法，見 rec_1", "取代 10/21 的價格", "rec_1 被取代", "規則寫「取代 rec_1」時",
    ]) expect({ text, found: named(text) }).toEqual({ text, found: [] });
  });

  test("are told by what may stand next to them, not by a list of words that deny them", () => {
    const signs = Array.from({ length: 0xffef - 0x20 }, (_, index) => String.fromCharCode(index + 0x20))
      .filter((sign) => /[\p{L}\p{N}\p{P}\p{S}\p{Zs}]/u.test(sign));
    expect(signs.length).toBeGreaterThan(50_000);
    const counted = (toText) => signs.filter((sign) => named(toText(sign)).length).join("");
    // In front of the note, in the middle of a text.
    expect(counted((sign) => `前文${sign}取代 rec_1`)).toBe(";。；");
    expect(counted((sign) => `前文${sign}（取代 rec_1）`)).toBe(");。）；");
    // Behind it, with more text to come.
    expect(counted((sign) => `取代 rec_1${sign}後文`)).toBe(";|。；｜");
    expect(counted((sign) => `取代 rec_1 ${sign}後文`)).toBe(";|。；｜");
    expect(counted((sign) => `（取代 rec_1）${sign}後文`)).toBe("(;|。（；｜");
    for (const tail of ["嗎", "已否決", "還是保留", "未定", "作廢", "待核准", "再議", "不成立", "只是提案", "maybe", "pending", "x"]) {
      // Latin letters right behind an ID would belong to it.
      for (const gap of [...(/[a-z]/.test(tail) ? [] : [""]), " ", "　", "，", "、", "：", "—", "（", "「"]) expect({ tail, gap, found: named(`[已決定] 取代 rec_1、rec_2${gap}${tail}`) }).toEqual({ tail, gap, found: [] });
    }
  });

  test("leave a decision in force that is only denied or discussed to be replaced", async () => {
    const { overview, call, memoId, summary } = await ready([
      row("p1", "2026-01-05 09:00", "會議室", "決定", "櫃台登記"), row("p2", "2026-02-05 09:00", "停車", "決定", "地下二樓"),
      row("p3", "2026-03-05 09:00", "會議室討論", "進度", "討論是否取代 rec_p1"), row("p4", "2026-03-06 09:00", "停車討論", "決定", "維持原案，不會再取代 rec_p2"),
      row("p5", "2026-03-07 09:00", "停車提案", "進度", "取代 rec_p2 已否決"), row("p6", "2026-03-08 09:00", "會議室假日", "決定", "取代 rec_p1 的假日部分：假日不開放"),
    ]);
    expect(summary).toMatchObject({ entries: 6, replacedEntries: 0 });
    expect(await overview()).toMatchObject({ inForce: 6, leftOut: { replaced: 0, pending: 0, startingLater: 0 } });
    for (const [subject, id] of [["會議室", "rec_p1"], ["停車", "rec_p2"]]) {
      const [fact] = (await call("query_table_facts", { memoId, subject })).facts;
      expect(fact.recordId).toBe(id);
      expect(fact).not.toHaveProperty("replacedBy");
    }
  });

  test("end the older entry, and a proposal ends nothing", async () => {
    const { call, memoId, summary } = await ready();
    expect(summary).toMatchObject({ entries: LOG.length, replacedEntries: 3 });
    expect(summary).not.toHaveProperty("replacedRecordsNotFound");
    const history = async (subject) => (await call("query_table_facts", { memoId, subject, history: true })).facts
      .map(({ recordId, current, validTo, replacedBy, note }) => ({ recordId, current, validTo, replacedBy, note }));
    expect(await history("會議室")).toEqual([
      { recordId: "rec_a4", current: false, validTo: undefined, replacedBy: undefined, note: "marked as pending" },
      { recordId: "rec_a3", current: true, validTo: undefined, replacedBy: undefined, note: undefined },
      { recordId: "rec_a2", current: true, validTo: undefined, replacedBy: undefined, note: undefined },
      { recordId: "rec_a1", current: false, validTo: "2026-02-10T14:30+08:00", replacedBy: "rec_a2", note: undefined },
    ]);
    expect(await history("倉庫鑰匙")).toEqual([{ recordId: "rec_c1", current: false, validTo: undefined, replacedBy: undefined, note: "end not recorded" }]);
    // The old name leads to the entry that replaced it, and a day before the change still gives the old one.
    expect((await call("query_table_facts", { memoId, subject: "停車" })).facts.map((fact) => fact.recordId)).toEqual(["rec_b2"]);
    expect((await call("query_table_facts", { memoId, subject: "停車", at: "2026-03-31" })).facts.map((fact) => fact.recordId)).toEqual(["rec_b1"]);
  });

  test("that name no record of the table are counted when the index is set", async () => {
    expect((await ready([...LOG, row("e1", "2026-06-01 09:00", "郵件", "決定", "取代 rec_elsewhere")])).summary).toMatchObject({ replacedEntries: 3, replacedRecordsNotFound: 1 });
  });

  test("need a mapping that fits", async () => {
    const { call, memoId } = await ready();
    const { textMarks } = MAPPING;
    for (const change of [
      { textMarks: {} }, { textMarks: { fieldIds: ["said"] } }, { textMarks: { ...textMarks, fieldIds: ["kind"] } }, { textMarks: { ...textMarks, fieldIds: ["nope"] } },
      { textMarks: { ...textMarks, extra: 1 } }, { textMarks: { ...textMarks, replaced: ["[提案]"] } }, { textMarks, entryFieldId: "topic" },
      { textMarks, statusFieldId: "kind", currentValues: ["決定"] }, { overview: { maxSubjects: 0 } }, { overview: { maxSubjects: 101 } }, { overview: true },
      { overview: { only: { fieldId: "topic", values: ["x"] } } }, { overview: { only: { fieldId: "kind", values: [] } } },
    ]) await expect(call("set_table_fact_index", { memoId, mapping: { ...MAPPING, ...change } })).rejects.toMatchObject({ code: "invalid_params" });
  });
});

describe("the overview", () => {
  test("has one line for each subject, its newest entry in force", async () => {
    const { overview, memoId } = await ready();
    expect(await overview()).toEqual({
      memoId, title: "Log", inForce: 5, subjects: 3,
      items: [
        { subject: "印表機", value: "接續 rec_d1，已試印", validFrom: "2026-05-02T09:00+08:00", others: 1, recordId: "rec_d2" },
        { subject: "訪客與貨車停車", value: "地下一樓。（取代：rec_b1；依據：主管會議）", validFrom: "2026-04-01T08:00+08:00", recordId: "rec_b2" },
        // a2 applies as well: nothing says that the progress note a3 replaces it.
        { subject: "會議室", value: "線上登記頁面做到一半", validFrom: "2026-03-15T10:00+08:00", others: 1, recordId: "rec_a3" },
      ],
      subjectsNotListed: 0, leftOut: { replaced: 3, pending: 1, startingLater: 0 },
    });
  });

  test("can be limited to some kinds of entries and to a number of subjects, and says what it leaves out", async () => {
    const decisions = await ready(LOG, { ...MAPPING, overview: { only: { fieldId: "kind", values: ["決定"] }, maxSubjects: 1 } });
    expect(await decisions.overview()).toMatchObject({ inForce: 2, subjects: 2, subjectsNotListed: 1, items: [{ recordId: "rec_b2" }], leftOut: { replaced: 3, pending: 1 } });
  });

  test("shortens a long value and names entries left out for a doubtful reason", async () => {
    const { overview } = await ready([
      row("x1", "2026-02-01 09:00", "A", "決定", `${"很長的一句話。".repeat(40)}`),
      row("y1", "2026-02-05 09:00", "B", "決定", "新的"),
      row("y2", "2026-01-01 09:00", "B", "決定", "日期比較早。（取代 rec_y1）"),
    ]);
    const page = await overview();
    expect([...page.items.find((item) => item.recordId === "rec_x1").value].length).toBe(120);
    expect(page.items.find((item) => item.recordId === "rec_x1").value.endsWith("…")).toBe(true);
    expect(page).toMatchObject({ inForce: 2, doubtful: ["rec_y1"] });
  });

  test("agrees with a separate reading of random logs, entry by entry", async () => {
    let seed = 11;
    const pick = (count) => { seed = (seed * 48271) % 2147483647; return seed % count; };
    const context = await sqliteApi();
    const clock = (minutes) => new Date(Date.UTC(2026, 0, 1) + minutes * 60_000).toISOString().slice(0, 16).replace("T", " ");
    let replacedSeen = 0;
    for (let round = 0; round < 20; round++) {
      const size = 45;
      const records = Array.from({ length: size }, (_, index) => {
        const minutes = pick(25) === 0 ? 525_600_000 + pick(5000) : index * 90 + pick(300);
        const links = Array.from({ length: pick(4) === 0 ? 1 + pick(2) : 0 }, () => `rec_${round}x${pick(size)}`);
        const open = pick(12) === 0 ? "[提案] " : pick(15) === 0 ? "[已作廢] " : "";
        return row(`${round}x${index}`, pick(30) === 0 ? "" : clock(minutes), pick(20) === 0 ? "" : `Topic ${pick(18)}`, ["決定", "進度", "教訓"][pick(3)],
          `${open}v${index}${links.length ? `。（取代 ${links.join("、")}）` : ""}${pick(9) === 0 ? `。接續 rec_${round}x${pick(size)}` : ""}`);
      });
      // The rules said again, without any of the index code: from the cells, straight in memory.
      const now = Date.now();
      const time = ({ cells }) => (cells.when ? Date.parse(`${cells.when.replace(" ", "T")}:00+08:00`) : null);
      const pending = (record) => record.cells.said.startsWith("[提案]");
      const enders = (record) => records.filter((other) => other !== record && !pending(other)
        && (/（取代 ([^）]*)）/.exec(other.cells.said)?.[1].split("、") ?? []).includes(record.id));
      const applies = records.filter((record) => {
        if (pending(record) || (time(record) ?? 0) > now) return false;
        const newer = enders(record);
        const given = newer.map(time).filter((end) => end !== null && end >= (time(record) ?? -Infinity));
        if (record.cells.said.startsWith("[已作廢]") || newer.length) return given.length > 0 && Math.min(...given) > now;
        return true;
      });
      replacedSeen += records.filter((record) => enders(record).length).length;
      const newestFirst = (left, right) => (time(right) ?? -Infinity) - (time(left) ?? -Infinity) || (left.id < right.id ? -1 : 1);

      const memoId = await addLog(context, records);
      for (const only of [undefined, ["決定", "教訓"]]) {
        const listed = Map.groupBy(applies.filter((record) => !only || only.includes(record.cells.kind)).sort(newestFirst), (record) => factKey(record.cells.topic) || record.id);
        await context.call("set_table_fact_index", { memoId, mapping: { ...MAPPING, overview: { maxSubjects: 100, ...(only && { only: { fieldId: "kind", values: only } }) } } });
        const [page] = (await context.call("query_table_facts", { memoId, overview: true })).overviews;
        expect({ round, only, items: page.items.map((item) => [item.recordId, item.others ?? 0]) })
          .toEqual({ round, only, items: [...listed.values()].map(([first, ...others]) => [first.id, others.length]) });
        expect(page.inForce).toBe([...listed.values()].flat().length);
        expect(page.subjectsNotListed).toBe(0);
      }
      // What the page counts is what paging through all lookups gives.
      const all = await context.call("query_table_facts", { memoId, limit: 100 });
      expect(all.facts.map((fact) => fact.recordId).sort()).toEqual(applies.map((record) => record.id).sort());
      await context.call("set_table_fact_index", { memoId, mapping: null });
    }
    expect(replacedSeen).toBeGreaterThan(100);
  });

  test("works for a register with status and number fields too", async () => {
    const context = await sqliteApi();
    const fields = [
      { id: "no", name: "No", type: "text" }, { id: "state", name: "State", type: "select", options: ["In force", "Replaced", "Open"] },
      { id: "topic", name: "Topic", type: "text" }, { id: "rule", name: "Rule", type: "text" }, { id: "old", name: "Replaces", type: "text" },
    ];
    const records = [["R-1", "Replaced", "Desk", "old", ""], ["R-2", "In force", "Desk", "new", "R-1"], ["R-3", "Open", "Desk", "idea", "R-2"], ["R-4", "In force", "Lamp", "off", ""]]
      .map(([no, state, topic, rule, old]) => ({ id: `rec_${no}`, cells: { no, state, topic, rule, old } }));
    const { id: memoId } = await createMemoRecord(context.db, "ws_a", { notebookId: "nb_a", title: "Rules", contentMarkdown: serializeTableDocument({ schemaVersion: 1, fields, records, view: { filters: [], sort: null } }) }, { actorType: "user", actorId: "u" }, "test");
    await context.call("set_table_fact_index", { memoId, mapping: {
      subjectFieldId: "topic", attributeFieldIds: ["rule"], entryFieldId: "no", statusFieldId: "state", currentValues: ["In force"], replacedValues: ["Replaced"], replacesFieldId: "old", overview: {},
    } });
    expect((await context.call("query_table_facts", { overview: true })).overviews[0]).toMatchObject({
      inForce: 2, items: [{ entry: "R-4", value: "off" }, { entry: "R-2", value: "new" }], leftOut: { replaced: 1, pending: 1, startingLater: 0 },
    });
  });
});

describe("keeping the overview current", () => {
  const http = async (context) => {
    context.sqlite.query("INSERT INTO users (id, username, password_hash) VALUES ('u', 'owner', 'x')").run();
    context.sqlite.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('ws_a', 'u', 'owner')").run();
    context.sqlite.query("INSERT INTO api_tokens (id, workspace_id, name, token_hash, scopes_json) VALUES ('tok', 'ws_a', 'Agent', ?, '[\"read:memos\",\"write:memos\"]')").run(await sha256("overview_test_token"));
    const later = [];
    return async (name, args) => {
      const response = await fetchEdgeEverApp(new Request("https://notes.example.com/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer overview_test_token", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }), { storage: { db: context.db, resources: {} }, EDGE_EVER_AUTH_PASSWORD: "configured" }, { waitUntil: (promise) => { later.push(promise); }, passThroughOnException: () => undefined });
      const { result, error } = await response.json();
      expect(error).toBeUndefined();
      expect(result.isError).toBe(false);
      const pending = later.splice(0);
      expect(pending.length).toBe(1);
      await Promise.all(pending);
      return result.structuredContent;
    };
  };

  test("a write through the API prepares the next page, which is then read with one statement and no network", async () => {
    const context = await ready();
    const request = await http(context);
    const network = spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("no network allowed"); });
    try {
      await context.overview();
      const { revision } = await context.call("get_table_records", { memoId: context.memoId, limit: 1 });
      await request("add_table_record", { memoId: context.memoId, expectedRevision: revision, cells: { when: "2026-06-01 09:00", topic: "會議室", kind: "決定", said: "取代 rec_a2。改回櫃台" } });
      const prepared = stored(context);
      expect(JSON.parse(prepared.body_json).items[0]).toMatchObject({ value: "取代 rec_a2。改回櫃台", others: 1 });
      context.log.length = 0;
      expect(await context.overview()).toMatchObject({ inForce: 5, leftOut: { replaced: 4, pending: 1 }, items: [{ subject: "會議室" }, {}, {}] });
      expect(context.log.filter((sql) => /table_fact|ee_table|memo_contents/.test(sql)).length).toBe(1);
      expect(stored(context)).toEqual(prepared);
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

  for (const sharedStorage of [true, false]) {
    test(`is never out of date, ${sharedStorage ? "with shared table storage" : "with tables stored in the memo"}`, async () => {
      const context = await sqliteApi({ sharedStorage });
      const memoId = await addLog(context, LOG, { sharedStorage });
      await context.call("set_table_fact_index", { memoId, mapping: MAPPING });
      const overview = async () => (await context.call("query_table_facts", { overview: true })).overviews[0];
      const revision = async () => (await context.call("get_table_records", { memoId, limit: 1 })).revision;
      expect(await overview()).toMatchObject({ inForce: 5 });
      // Direct calls run no background work, so the reader has to notice the change.
      await context.call("update_table_record", { memoId, recordId: "rec_c1", expectedRevision: await revision(), cells: { said: "放在櫃台" } });
      expect(await overview()).toMatchObject({ inForce: 6, leftOut: { replaced: 2 } });
      await context.call("delete_table_record", { memoId, recordId: "rec_b2", expectedRevision: await revision() });
      const page = await overview();
      expect(page).toMatchObject({ inForce: 6, leftOut: { replaced: 1 } });
      expect(ids(page.items)).toContain("b1");
      await context.call("update_table_schema", { memoId, expectedRevision: await revision(), operations: [{ op: "update_field", fieldId: "said", changes: { name: "Conclusion" } }] });
      expect((await overview()).items[0].value).toBe("接續 rec_d1，已試印");
    });
  }

  test("changes by itself when an entry starts to apply", async () => {
    setSystemTime(new Date("2026-06-01T00:00:00Z"));
    const context = await ready([row("a1", "2026-01-01 09:00", "Hours", "決定", "9 to 5"), row("a2", "2026-06-02 09:00", "Hours", "決定", "10 to 6. (replaces rec_a1)")]);
    expect(await context.overview()).toMatchObject({ items: [{ value: "9 to 5" }], leftOut: { replaced: 0, startingLater: 1 } });
    expect(stored(context).next_change_at).toBe("2026-06-02T01:00:00.000Z");
    expect(await refreshFactOverviews(context.db)).toEqual({ refreshed: 0 });
    setSystemTime(new Date("2026-06-02T01:00:00Z"));
    expect((await context.overview()).items).toMatchObject([{ value: "10 to 6. (replaces rec_a1)" }]);
    setSystemTime(new Date("2026-06-03T00:00:00Z"));
    expect(await refreshFactOverviews(context.db)).toEqual({ refreshed: 0 });
  });

  test("the timer prepares it when no request did, once", async () => {
    const context = await ready();
    expect(await refreshFactOverviews(context.db)).toEqual({ refreshed: 1 });
    expect(await refreshFactOverviews(context.db)).toEqual({ refreshed: 0 });
    expect(JSON.parse(stored(context).body_json).inForce).toBe(5);
  });

  test("costs nothing for tables that do not ask for it", async () => {
    const context = await ready(LOG, { ...MAPPING, overview: undefined });
    expect(await refreshFactOverviews(context.db)).toEqual({ refreshed: 0 });
    await expect(context.overview()).rejects.toMatchObject({ code: "not_found" });
    expect(stored(context)).toBeNull();
  });

  test("an edit while it is built is not covered by an old page", async () => {
    const context = await ready();
    context.interruptBefore(/INSERT INTO table_fact_overviews/, () => context.edit("add_table_record", { cells: { when: "2026-07-01 09:00", topic: "New", kind: "決定", said: "later" } }));
    expect((await context.overview()).items.map((item) => item.subject)).not.toContain("New");
    expect(stored(context)).toBeNull();
    expect((await context.overview()).items[0].subject).toBe("New");
  });

  for (const sharedStorage of [true, false]) {
    test(`holds an edit made before any statement up to the answer, ${sharedStorage ? "with shared table storage" : "with tables stored in the memo"}`, async () => {
      const original = await ready(LOG, MAPPING, { sharedStorage });
      const { memoId } = original;
      const before = { statements: 0, answered: 0 };
      for (let position = 0; ; position++) {
        const context = await sqliteApi({ copyOf: original });
        const newest = async () => (await context.call("query_table_facts", { overview: true })).overviews[0].items[0].subject;
        const reached = interruptAt(context, position, async () => {
          const { revision } = await context.call("get_table_records", { memoId, limit: 1 });
          await context.call("add_table_record", { memoId, expectedRevision: revision, cells: { when: "2026-07-01 09:00", topic: "New", kind: "決定", said: "later" } });
        });
        const seen = [await newest(), await newest()];
        // From the second call on, the first page would have come from the store.
        const { answered } = reached;
        if (answered === undefined || (answered && before.answered > 1)) break;
        expect({ position, seen }).toEqual({ position, seen: [answered ? "印表機" : "New", "New"] });
        before[answered ? "answered" : "statements"]++;
      }
      expect(before.statements).toBeGreaterThan(2);
      expect(before.answered).toBeGreaterThan(0);
    });
  }

  test("switched off or removed before any statement of a first reading, it gives out no page and no counts", async () => {
    const original = await ready();
    for (const mapping of [{ ...MAPPING, overview: undefined }, null]) {
      let answered = 0;
      for (let position = 0; ; position++) {
        const context = { ...await sqliteApi({ copyOf: original }), memoId: original.memoId };
        const reached = interruptAt(context, position, () => context.call("set_table_fact_index", { memoId: original.memoId, mapping }));
        const outcome = await context.call("query_table_facts", { overview: true }).then((page) => page, (error) => error.code);
        if (reached.answered === undefined) break;
        if (reached.answered) answered++;
        expect({ position, outcome, kept: stored(context) }).toEqual({ position, outcome: "not_found", kept: null });
      }
      // Also when the counts had been read and only the page was still to be stored.
      expect(answered).toBeGreaterThan(0);
    }
  });

  test("a table whose overview is switched off meanwhile does not take the others with it", async () => {
    const context = await ready();
    const other = await addLog(context, [row("o1", "2026-01-01 09:00", "Other", "決定", "stays")], { title: "Other" });
    await context.call("set_table_fact_index", { memoId: other, mapping: MAPPING });
    context.interruptBefore(/AS in_force_total/, () => context.call("set_table_fact_index", { memoId: context.memoId, mapping: { ...MAPPING, overview: undefined } }));
    expect((await context.call("query_table_facts", { overview: true })).overviews.map((page) => page.memoId)).toEqual([other]);
  });

  test("goes with a new mapping, a deleted field and a removed index", async () => {
    const context = await ready();
    const { call, memoId } = context;
    await context.overview();
    await call("set_table_fact_index", { memoId, mapping: { ...MAPPING, attributeFieldIds: ["kind", "said"] } });
    expect(stored(context)).toBeNull();
    expect((await context.overview()).items[0].value).toBe("進度");
    await context.edit("update_table_schema", { operations: [{ op: "remove_field", fieldId: "kind" }], allowDataChanges: true });
    expect(await call("query_table_facts", { overview: true })).toMatchObject({ brokenMappings: [{ memoId, missingFieldIds: ["kind"] }] });
    await call("set_table_fact_index", { memoId, mapping: null });
    expect(stored(context)).toBeNull();
  });

  test("a memo that stopped being a table is reported and not rebuilt over and over", async () => {
    const context = await ready(LOG, MAPPING, { sharedStorage: false });
    await context.overview();
    context.sqlite.query("UPDATE memo_contents SET content_markdown = 'Just text', revision = revision + 1 WHERE memo_id = ?").run(context.memoId);
    expect(await refreshFactOverviews(context.db)).toEqual({ refreshed: 1 });
    expect(await refreshFactOverviews(context.db)).toEqual({ refreshed: 0 });
    expect(await context.call("query_table_facts", { overview: true })).toEqual({ asOf: "now", overviews: [], brokenMappings: [{ memoId: context.memoId, reason: "This memo is not a table any more." }] });
  });
});

describe("safety of the overview", () => {
  test("shows only tables that the token can read, prepared or not", async () => {
    const context = await ready();
    const other = await addLog(context, [row("s1", "2026-01-01 09:00", "Secret", "決定", "hidden")], { notebook: "nb_other", title: "Private" });
    await context.call("set_table_fact_index", { memoId: other, mapping: MAPPING });
    const limited = context.caller({ notebookAccess: [{ notebookId: "nb_a", read: true, write: false }] });
    for (const prepared of [false, true]) {
      if (prepared) await refreshFactOverviews(context.db);
      expect((await limited("query_table_facts", { overview: true })).overviews.map((page) => page.memoId)).toEqual([context.memoId]);
      await expect(limited("query_table_facts", { memoId: other, overview: true })).rejects.toMatchObject({ code: "not_found" });
      await expect(context.caller({ workspaceId: "ws_b" })("query_table_facts", { overview: true })).rejects.toMatchObject({ code: "not_found" });
    }
    expect((await context.call("query_table_facts", { overview: true })).overviews.length).toBe(2);
    await expect(context.caller({ scopes: ["write:memos"] })("query_table_facts", { overview: true })).rejects.toMatchObject({ status: 403 });
    context.sqlite.query("UPDATE memos SET is_deleted = 1 WHERE id = ?").run(other);
    expect((await context.call("query_table_facts", { overview: true })).overviews.length).toBe(1);
  });

  test("a table that leaves the token's notebooks before any statement up to the answer is not shown", async () => {
    const original = await ready();
    for (const change of ["notebook_id = 'nb_other'", "is_deleted = 1"]) {
      let refused = 0;
      for (let position = 0; ; position++) {
        const context = await sqliteApi({ copyOf: original });
        const limited = context.caller({ notebookAccess: [{ notebookId: "nb_a", read: true, write: false }] });
        const reached = interruptAt(context, position, () => { context.sqlite.exec(`UPDATE memos SET ${change} WHERE id = '${original.memoId}'`); });
        const outcome = await limited("query_table_facts", { overview: true }).then((page) => page.overviews.length, (error) => error.code);
        if (reached.answered !== false) break;
        refused++;
        expect({ change, position, outcome, kept: stored({ ...context, memoId: original.memoId }) }).toEqual({ change, position, outcome: "not_found", kept: null });
      }
      expect(refused).toBeGreaterThan(2);
    }
  });

  test("refuses filters instead of ignoring them", async () => {
    const { call } = await ready();
    for (const extra of [{ subject: "會議室" }, { text: "登記" }, { at: "2026-01-01" }, { history: true }, { limit: 5 }]) {
      await expect(call("query_table_facts", { overview: true, ...extra })).rejects.toMatchObject({ code: "invalid_params" });
    }
  });

  test("never changes the table", async () => {
    const context = await ready();
    const read = () => context.sqlite.query("SELECT * FROM memo_contents WHERE memo_id = ?").get(context.memoId);
    const rows = () => context.sqlite.query("SELECT * FROM ee_table_records WHERE table_id = ? ORDER BY record_id").all(context.memoId);
    const before = [read(), rows()];
    await context.overview();
    await refreshFactOverviews(context.db);
    expect([read(), rows()]).toEqual(before);
  });
});
