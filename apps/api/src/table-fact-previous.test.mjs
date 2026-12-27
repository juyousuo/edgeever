import { beforeAll, describe, expect, test } from "bun:test";
import { serializeTableDocument } from "@edgeever/shared";
import { sqliteApi } from "../../../tests/fixtures/sqlite-api.mjs";
import { createMemoRecord } from "./memo-service.ts";

// What replaced what is written in two ways: as numbers in a field of a register, or as record IDs in the text of a log.
const REGISTER = {
  fields: [
    { id: "no", name: "No", type: "text" }, { id: "state", name: "狀態", type: "select", options: ["有效", "待確認", "已取代"] },
    { id: "topic", name: "主題", type: "text" }, { id: "said", name: "結論", type: "text" }, { id: "cost", name: "Cost", type: "number" },
    { id: "paid", name: "Paid", type: "checkbox" }, { id: "old", name: "取代", type: "text" }, { id: "from", name: "開始", type: "text" },
  ],
  mapping: {
    subjectFieldId: "topic", attributeFieldIds: ["said", "cost", "paid"], entryFieldId: "no", statusFieldId: "state",
    currentValues: ["有效"], replacedValues: ["已取代"], validFromFieldId: "from", replacesFieldId: "old", utcOffset: "+08:00",
  },
};
const LOG = {
  fields: [{ id: "from", name: "時間", type: "text" }, { id: "topic", name: "主題", type: "text" }, { id: "said", name: "結論", type: "text" }],
  mapping: {
    subjectFieldId: "topic", attributeFieldIds: ["said"], validFromFieldId: "from", utcOffset: "+08:00",
    textMarks: { fieldIds: ["said"], replaces: ["取代"], pending: ["[提案]"], replaced: ["[已作廢]"] },
  },
};
const addTable = async (context, { fields, mapping }, records, { notebook = "nb_a" } = {}) => {
  const contentMarkdown = serializeTableDocument({ schemaVersion: 1, fields, records, view: { filters: [], sort: null } });
  const { id: memoId } = await createMemoRecord(context.db, "ws_a", { notebookId: notebook, title: "Table", contentMarkdown }, { actorType: "user", actorId: "u" }, "test");
  await context.call("set_table_fact_index", { memoId, mapping });
  return memoId;
};
const ready = async (kind, records) => {
  const context = await sqliteApi();
  const memoId = await addTable(context, kind, records);
  return { ...context, memoId, ask: (args = {}, call = context.call) => call("query_table_facts", { memoId, ...args }) };
};
const entry = (no, state, topic, said, old, from, more = {}) => ({ id: `rec_${no}`, cells: { no, state, topic, said, old, from, ...more } });
const line = (id, from, topic, said) => ({ id: `rec_${id}`, cells: { from, topic, said } });
const ids = (list = []) => list.map((item) => item.recordId);

describe("the entry before", () => {
  // Twenty-four chains of two to five versions. Every third one changes its name, and every fourth one has days without times.
  const chains = Array.from({ length: 24 }, (_, chain) => Array.from({ length: 2 + (chain % 4) }, (_, version) => {
    const day = `2026-0${version + 1}-${String(chain + 1).padStart(2, "0")}`;
    return {
      id: `rec_c${chain}v${version}`,
      topic: chain % 3 === 0 && version ? `第 ${chain} 案（改名 ${version}）` : `第 ${chain} 案`,
      said: `第 ${chain} 案第 ${version} 版：word${chain}x${version}`,
      from: chain % 4 === 0 ? day : `${day} 09:3${version}`,
      shown: chain % 4 === 0 ? day : `${day}T09:3${version}+08:00`,
    };
  }));
  const kinds = {
    "a register with numbers": [REGISTER, (chain, version) => {
      const { id, topic, said, from } = chain[version];
      return { id, cells: { no: id.slice(4), state: version === chain.length - 1 ? "有效" : "已取代", topic, said, from, old: version ? chain[version - 1].id.slice(4) : "" } };
    }],
    "a log that says it in its text": [LOG, (chain, version) => {
      const { id, topic, said, from } = chain[version];
      return { id, cells: { topic, from, said: version ? `${said}。（取代 ${chain[version - 1].id}）` : said } };
    }],
  };
  for (const [name, [kind, toRecord]] of Object.entries(kinds)) {
    test(`comes with every answer on ${chains.length} chains in ${name}`, async () => {
      const { ask, call, memoId } = await ready(kind, chains.flatMap((chain) => chain.map((_, version) => toRecord(chain, version))));
      for (const chain of chains) {
        const now = chain.at(-1);
        const before = chain.at(-2);
        const said = (version) => toRecord(chain, version).cells.said;
        const answer = {
          subject: now.topic, facts: { 結論: said(chain.length - 1) }, validFrom: now.shown, recordId: now.id,
          // The day of the change stands at both ends: the new entry starts when the one before ends.
          previous: [{
            ...(before.topic === now.topic ? {} : { subject: before.topic }), facts: { 結論: said(chain.length - 2) },
            validFrom: before.shown, validTo: now.shown, recordId: before.id,
          }],
        };
        // The register also has numbers, a status and a checkbox, which are looked at further down.
        const plain = ({ entry: _entry, status: _status, facts: { 結論 }, ...fact }) => ({ ...fact, facts: { 結論 } });
        const strip = ({ memoId: table, ...fact }) => {
          expect(table).toBe(memoId);
          return { ...plain(fact), previous: fact.previous?.map(plain) };
        };
        // By its present name, by its first name, and by words that only the first version has.
        const [present] = (await ask({ subject: now.topic })).facts;
        expect(strip(present)).toEqual(answer);
        const [renamed] = (await ask({ subject: chain[0].topic })).facts;
        expect(strip(renamed)).toEqual({ ...answer, ...(chain[0].topic === now.topic ? {} : { foundThrough: "older entry" }) });
        const byText = await ask({ text: `word${chain[0].id.slice(5).replace("v", "x")}` });
        expect({ ...byText, facts: byText.facts.map(strip) }).toEqual({ asOf: "now", total: 1, replacedEntries: 1, facts: [{ ...answer, foundThrough: "older entry" }] });
        // The link leads to the whole record.
        const { records: [record] } = await call("get_table_records", { memoId, recordId: present.previous[0].recordId });
        expect(record.cells.said).toBe(said(chain.length - 2));
        // The history has every step, each with the one before it.
        const { facts: history } = await ask({ subject: now.topic, history: true });
        expect(history.map((fact) => [fact.recordId, ids(fact.previous)])).toEqual(chain.map(({ id }, version) => [id, version ? [chain[version - 1].id] : []]).reverse());
      }
    });
  }

  test("agrees with a separate reading of random logs, now and on other days", async () => {
    let seed = 5;
    const pick = (count) => { seed = (seed * 48271) % 2147483647; return seed % count; };
    const context = await sqliteApi();
    const clock = (minutes) => new Date(Date.UTC(2026, 0, 1) + minutes * 60_000).toISOString().slice(0, 16).replace("T", " ");
    const SIZE = 40;
    let shown = 0;
    let led = 0;
    let kept = 0;
    for (let round = 0; round < 12; round++) {
      const records = Array.from({ length: SIZE }, (_, index) => {
        const minutes = pick(20) === 0 ? 525_600_000 + pick(5000) : index * 90 + pick(300);
        const links = [...new Set(Array.from({ length: pick(3) === 0 ? 1 + pick(3) : 0 }, () => `rec_${round}x${pick(SIZE)}`))];
        const open = pick(6) === 0 ? "[提案] " : pick(15) === 0 ? "[已作廢] " : "";
        return line(`${round}x${index}`, pick(30) === 0 ? "" : clock(minutes), `Topic ${pick(12)}`, `${open}v${index}w${links.length ? `。（取代 ${links.join("、")}）` : ""}`);
      });
      const memoId = await addTable(context, LOG, records);
      // The rules said again from the cells, without any of the index code.
      const time = ({ cells }) => (cells.from ? Date.parse(`${cells.from.replace(" ", "T")}:00+08:00`) : null);
      const pending = (record) => record.cells.said.startsWith("[提案]");
      const named = (record) => (/（取代 ([^）]*)）/.exec(record.cells.said)?.[1].split("、") ?? []).filter((id) => id !== record.id);
      const byId = new Map(records.map((record) => [record.id, record]));
      const replaced = (record) => (pending(record) ? [] : named(record)).sort((left, right) =>
        (time(byId.get(right)) ?? -Infinity) - (time(byId.get(left)) ?? -Infinity) || (left < right ? -1 : 1));
      const applies = (record, at, now) => {
        if (pending(record) || (time(record) ?? 0) > at) return false;
        const newer = records.filter((other) => !pending(other) && named(other).includes(record.id));
        const ends = newer.map(time).filter((end) => end !== null && end >= (time(record) ?? -Infinity));
        return !record.cells.said.startsWith("[已作廢]") && !newer.length ? true : ends.length ? Math.min(...ends) > at : at < now;
      };
      /** Where decisions lead from one entry: on to newer ones, or back to older ones if it has not started. Proposals lead nowhere. */
      const settled = (record) => (pending(record) ? [] : named(record));
      const reach = (record, at, links = settled) => {
        const forward = pending(record) || (time(record) ?? 0) <= at;
        const seen = new Set([record.id]);
        for (const id of seen) for (const other of records) if (forward ? links(other).includes(id) : links(byId.get(id)).includes(other.id)) seen.add(other.id);
        return [...seen].map((id) => byId.get(id));
      };
      for (const minutes of [undefined, pick(SIZE * 90), pick(SIZE * 90)]) {
        const now = Date.now();
        const at = minutes === undefined ? now : Date.UTC(2026, 0, 1) + (minutes - 480) * 60_000;
        const when = minutes === undefined ? {} : { at: clock(minutes) };
        const all = await context.call("query_table_facts", { memoId, limit: 100, ...when });
        expect({ round, ...when, found: Object.fromEntries(all.facts.map((fact) => [fact.recordId, ids(fact.previous)])) })
          .toEqual({ round, ...when, found: Object.fromEntries(records.filter((record) => applies(record, at, now)).map((record) => [record.id, replaced(record)])) });
        shown += all.facts.flatMap((fact) => fact.previous ?? []).length;
        // One word that stands in a single entry leads to whatever applies in its place.
        for (let word = 0; word < 6; word++) {
          const record = records[pick(SIZE)];
          const answer = await context.call("query_table_facts", { memoId, text: /v\d+w/.exec(record.cells.said)[0], limit: 100, ...when });
          const expected = applies(record, at, now) ? [record] : reach(record, at).filter((other) => applies(other, at, now));
          expect({ round, ...when, asked: record.id, found: ids(answer.facts).sort() }).toEqual({ round, ...when, asked: record.id, found: expected.map((other) => other.id).sort() });
          if (!applies(record, at, now)) kept += reach(record, at, named).filter((other) => applies(other, at, now)).length - expected.length;
          for (const fact of answer.facts) if (fact.recordId !== record.id) { led++; expect(fact.foundThrough).toMatch(/^(older|newer) entry$/); }
        }
      }
      await context.call("set_table_fact_index", { memoId, mapping: null });
    }
    expect(shown).toBeGreaterThan(200);
    expect(led).toBeGreaterThan(20);
    // Some of these words would have led to other decisions through a proposal.
    expect(kept).toBeGreaterThan(0);
  });
});

describe("words that lead on to another entry", () => {
  // [提案] marks a proposal that nobody has approved, and [已作廢] an entry that no longer applies.
  const cases = {
    // The proposal would have replaced the withdrawn rule. A decision on another matter replaced the proposal.
    "not from a withdrawn entry through a proposal to another decision": {
      records: [
        line("old", "2026-01-01 09:00", "停車", "[已作廢] 甲字 停地下二樓"),
        line("idea", "2026-02-01 09:00", "停車", "[提案] 乙字 改停地下一樓。（取代 rec_old）"),
        line("other", "2026-03-01 09:00", "門禁", "丙字 改用感應卡。（取代 rec_idea）"),
      ],
      found: { 甲字: [], 乙字: ["rec_other"], 丙字: ["rec_other"] },
      counted: { 甲字: { replacedEntries: 1 }, 乙字: { pendingEntries: 1 } },
      history: { 甲字: ["rec_old"], 乙字: ["rec_idea"] },
    },
    "not from a proposal to what other proposals named with it": {
      records: [
        line("old", "2026-01-01 09:00", "停車", "[已作廢] 甲字 停地下二樓"),
        line("one", "2026-02-01 09:00", "停車", "[提案] 乙字。（取代 rec_old）"),
        line("two", "2026-02-02 09:00", "停車", "[提案] 丁字。（取代 rec_one）"),
        line("other", "2026-03-01 09:00", "門禁", "丙字。（取代 rec_two）"),
      ],
      found: { 甲字: [], 乙字: [], 丁字: ["rec_other"] },
      counted: { 甲字: { replacedEntries: 1 }, 乙字: { pendingEntries: 1 }, 丁字: { pendingEntries: 1 } },
      history: { 甲字: ["rec_old"], 乙字: ["rec_one"], 丁字: ["rec_two"] },
    },
    "not from an entry that starts later through a proposal to an older one": {
      records: [
        line("now", "2026-01-01 09:00", "門禁", "甲字 用鑰匙"),
        line("idea", "2026-02-01 09:00", "門禁", "[提案] 乙字 用密碼。（取代 rec_now）"),
        line("later", "2999-01-01 09:00", "停車", "丙字 抽籤。（取代 rec_idea）"),
      ],
      found: { 甲字: ["rec_now"], 乙字: [], 丙字: [] },
      counted: { 乙字: { pendingEntries: 1 }, 丙字: { startingLater: 1 } },
      history: { 乙字: ["rec_idea"], 丙字: ["rec_later"] },
    },
    "along decisions, also when a proposal names the same entry": {
      records: [
        line("old", "2026-01-01 09:00", "停車", "甲字 停地下二樓"),
        line("idea", "2026-01-15 09:00", "停車", "[提案] 乙字。（取代 rec_old）"),
        line("mid", "2026-02-01 09:00", "停車", "丙字 停地下一樓。（取代 rec_old）"),
        line("new", "2026-03-01 09:00", "停車", "丁字 停一樓。（取代 rec_mid）"),
        line("other", "2026-04-01 09:00", "門禁", "戊字 改用感應卡。（取代 rec_idea）"),
      ],
      found: { 甲字: ["rec_new"], 丙字: ["rec_new"], 乙字: ["rec_other"] },
      counted: { 甲字: { replacedEntries: 1 } },
      history: { 甲字: ["rec_old"] },
    },
  };
  for (const [name, { records, found, counted, history }] of Object.entries(cases)) {
    test(name, async () => {
      const { ask } = await ready(LOG, records);
      for (const [text, expected] of Object.entries(found)) {
        const answer = await ask({ text });
        expect({ text, found: ids(answer.facts) }).toEqual({ text, found: expected });
        expect(answer).toMatchObject(counted[text] ?? {});
      }
      // The words themselves are always in the history, a proposal's too.
      for (const [text, expected] of Object.entries(history)) expect(ids((await ask({ text, history: true })).facts)).toEqual(expected);
    });
  }
});

describe("details of the entry before", () => {
  const LONG = "很長的一句話。".repeat(40);
  const RECORDS = [
    entry("A-1", "已取代", "會議室", LONG, "", "2026-01-05 09:00", { cost: 0, paid: false }),
    entry("A-2", "有效", "會議室借用", "線上登記", "A-1", "2026-02-10", { cost: 12.5, paid: true }),
    entry("A-3", "待確認", "會議室借用", "改成抽籤", "A-2", "2026-03-01"),
    entry("B-1", "有效", "停車", "地下二樓", "", "2026-01-08"),
    entry("B-2", "有效", "停車", "地下一樓", "B-1", "2026-04-01"),
    entry("C-1", "已取代", "鑰匙", "放警衛室", "", "2026-01-20"),
    entry("D-1", "待確認", "印表機", "換機型", "", "2026-01-20"),
    ...Array.from({ length: 7 }, (_, index) => entry(`E-${index + 1}`, "已取代", `舊規則 ${index + 1}`, `v${index}`, "", `2026-01-0${index + 1}`)),
    entry("E-8", "有效", "合併規則", "只留一份", "E-1、E-2、E-3、E-4、E-5、E-6、E-7", "2026-05-01"),
    entry("F-1", "已取代", "雨天", "舊", "", "2026-03-01"),
    entry("F-2", "有效", "雨天", "日期比較早", "F-1", "2026-02-01"),
    entry("G-1", "有效", "明年", "現在的做法", "", "2026-01-01"),
    entry("G-2", "有效", "明年", "以後的新做法", "G-1", "2999-01-01"),
    entry("H-1", "有效", "日期漏寫", "先前的做法", "", "2026-01-01"),
    entry("H-2", "有效", "日期漏寫", "後來的做法", "H-1", ""),
  ];
  let ask;
  beforeAll(async () => { ({ ask } = await ready(REGISTER, RECORDS)); });
  const first = async (args) => (await ask(args)).facts[0];

  test("shortens long values, keeps numbers and yes or no as they are, and gives the full text in the history", async () => {
    const { previous } = await first({ subject: "會議室借用" });
    expect(previous).toEqual([{
      subject: "會議室", facts: { 結論: `${LONG.slice(0, 119)}…`, Cost: 0, Paid: false }, entry: "A-1",
      validFrom: "2026-01-05T09:00+08:00", validTo: "2026-02-10", recordId: "rec_A-1",
    }]);
    expect((await ask({ subject: "會議室", history: true })).facts.at(-1).facts.結論).toBe(LONG);
  });

  test("shows only the wanted attributes of both", async () => {
    const fact = await first({ subject: "會議室借用", attributes: ["cost"] });
    expect([fact.facts, fact.previous[0].facts]).toEqual([{ Cost: 12.5 }, { Cost: 0 }]);
  });

  test("a proposal has replaced nothing, and is counted when it is all there is", async () => {
    const history = await ask({ subject: "會議室借用", history: true });
    expect(history.facts.map((fact) => [fact.entry, ids(fact.previous)])).toEqual([["A-3", []], ["A-2", ["rec_A-1"]], ["A-1", []]]);
    expect(await ask({ subject: "印表機" })).toEqual({ asOf: "now", match: "exact", facts: [], total: 0, pendingEntries: 1 });
    // The words of a proposal do not lead to the rule that it would have changed.
    expect(await ask({ text: "抽籤" })).toEqual({ asOf: "now", facts: [], total: 0, pendingEntries: 1 });
  });

  test("an entry that was replaced by nothing known is counted instead of being passed over in silence", async () => {
    expect(await ask({ subject: "鑰匙" })).toEqual({ asOf: "now", match: "exact", facts: [], total: 0, replacedEntries: 1 });
    expect(await ask({ text: "警衛室" })).toEqual({ asOf: "now", facts: [], total: 0, replacedEntries: 1 });
  });

  test("says when more were replaced than it shows", async () => {
    const fact = await first({ subject: "合併規則" });
    expect(fact.previous.map((old) => old.entry)).toEqual(["E-7", "E-6", "E-5", "E-4", "E-3"]);
    expect(fact.previousNotShown).toBe(2);
    expect(fact.previous.every((old) => !("status" in old) && !("replacedBy" in old))).toBe(true);
  });

  test("keeps what the table contradicts", async () => {
    // B-1 is still marked as in force, so both are listed.
    const both = (await ask({ subject: "停車" })).facts;
    expect(both.map((fact) => fact.entry)).toEqual(["B-2", "B-1"]);
    expect(both[0].previous).toMatchObject([{ entry: "B-1", status: "有效", note: "marked as in force, but B-2 replaces it" }]);
    // Nobody wrote down when H-1 ended, so for an earlier day nothing can be said against it.
    for (const [at, note] of [[undefined, "marked as in force, but H-2 replaces it"], ["2026-02-01", undefined]]) {
      const { facts } = await ask({ subject: "日期漏寫", at });
      const own = facts.find((fact) => fact.entry === "H-1");
      const [shown] = facts.find((fact) => fact.entry === "H-2").previous;
      expect({ at, notes: [own.note, shown.note] }).toEqual({ at, notes: [note, note] });
    }
    expect((await first({ subject: "雨天" })).previous).toMatchObject([{ entry: "F-1", note: "F-2 replaces it but starts earlier, so the end is not certain" }]);
  });

  test("words of an entry that has not started lead to the one that applies until then", async () => {
    expect(await ask({ text: "以後的新做法" })).toMatchObject({ total: 1, startingLater: 1, facts: [{ entry: "G-1", foundThrough: "newer entry", replacedBy: "G-2", validTo: "2999-01-01" }] });
    expect(await ask({ text: "線上登記", at: "2026-01-31" })).toMatchObject({ total: 1, facts: [{ entry: "A-1", foundThrough: "newer entry" }] });
  });

  test("a subject and words together stay within that subject's versions", async () => {
    expect((await ask({ subject: "會議室借用", text: "很長" })).facts).toMatchObject([{ entry: "A-2", foundThrough: "older entry" }]);
    expect((await ask({ subject: "停車", text: "很長" })).facts).toEqual([]);
    // The history lists only what holds the words.
    expect((await ask({ text: "很長", history: true })).facts.map((fact) => fact.entry)).toEqual(["A-1"]);
  });

  test("entries that replace each other or themselves come to an end", async () => {
    const { ask: askLoop } = await ready(REGISTER, [
      entry("L-1", "已取代", "圈", "one", "L-2、L-1", "2026-01-01"), entry("L-2", "已取代", "圈", "two", "L-1", "2026-01-01"), entry("L-3", "有效", "圈外", "three", "L-2", "2026-02-01"),
    ]);
    expect((await askLoop({ text: "one" })).facts.map((fact) => [fact.entry, ids(fact.previous), fact.foundThrough])).toEqual([["L-3", ["rec_L-2"], "older entry"]]);
    expect((await askLoop({ subject: "圈", history: true })).facts.map((fact) => ids(fact.previous))).toEqual([["rec_L-2"], ["rec_L-1"], ["rec_L-2"]]);
  });

  test("is shown only to a token that can read the table, and never changes the table", async () => {
    const context = await ready(REGISTER, RECORDS);
    const other = await addTable(context, REGISTER, RECORDS.map((record) => ({ ...record, id: `${record.id}_hidden` })), { notebook: "nb_other" });
    const limited = context.caller({ notebookAccess: [{ notebookId: "nb_a", read: true, write: false }] });
    const before = context.sqlite.query("SELECT memo_id, revision, content_hash FROM memo_contents ORDER BY memo_id").all();
    const answer = await limited("query_table_facts", { text: "很長" });
    expect(answer.facts.map((fact) => fact.memoId)).toEqual([context.memoId]);
    expect(JSON.stringify(answer)).not.toContain("hidden");
    await expect(limited("query_table_facts", { memoId: other, text: "很長" })).rejects.toMatchObject({ code: "not_found" });
    expect((await context.call("query_table_facts", { text: "很長" })).total).toBe(2);
    expect(context.sqlite.query("SELECT memo_id, revision, content_hash FROM memo_contents ORDER BY memo_id").all()).toEqual(before);
  });
});
