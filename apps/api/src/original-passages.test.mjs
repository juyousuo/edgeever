import { beforeAll, describe, expect, test } from "bun:test";
import { serializeTableDocument } from "@edgeever/shared";
import { sqliteApi } from "../../../tests/fixtures/sqlite-api.mjs";
import { createMemoRecord } from "./memo-service.ts";
import { splitPassages } from "./original-passages.ts";
import { setMemoOriginal } from "./original-texts.ts";

const PERSON = { actorType: "user", actorId: "usr_1" };
const read = (markdown) => splitPassages(markdown).map(({ start, end, opensSection: _opens, ...place }) => ({ ...place, text: markdown.slice(start, end) }));

describe("where a passage stands", () => {
  test("pages count from marks that say plainly that a page starts", () => {
    for (const mark of [(n) => `## Page ${n}`, (n) => `# 第 ${n} 頁`, (n) => `### 第${n}页`, (n) => `<!-- page ${n} -->`, (n) => `<!--PAGE: ${n}-->`, (n) => `[Page ${n}]`, (n) => `【第 ${n} 頁】`]) {
      expect(read(`before\n\n${mark(3)}\n\none\n\n${mark(12)}\ntwo`)).toEqual([
        { paragraph: 1, text: "before" }, { paragraph: 2, page: 3, text: "one" }, { paragraph: 3, page: 12, text: "two" },
      ]);
    }
  });

  test("the foot of a page and words about pages are text", () => {
    for (const foot of ["第 3 頁", "第 3 頁，共 9 頁", "Page 3", "3", "- 3 -", "見第 3 頁【第 3 頁】", "## Page 3 of the plan", "[Page 3] shows the plan"]) {
      const passages = read(`## Page 2\n\none\n\n${foot}\n\ntwo`);
      expect({ foot, pages: passages.filter((passage) => passage.page !== 2) }).toEqual({ foot, pages: [] });
    }
  });

  test("a form feed starts the next page of a text file, unless marks give the numbers", () => {
    expect(read("one\n\ftwo\n\nthree\n\f\n\ffour")).toEqual([
      { paragraph: 1, page: 1, text: "one" }, { paragraph: 2, page: 2, text: "two" }, { paragraph: 3, page: 2, text: "three" }, { paragraph: 4, page: 4, text: "four" },
    ]);
    expect(read("one\n\f[Page 7]\ntwo\fthree")).toEqual([{ paragraph: 1, text: "one" }, { paragraph: 2, page: 7, text: "two" }, { paragraph: 3, page: 7, text: "three" }]);
  });

  test("articles start a passage, and a sentence that mentions one does not", () => {
    expect(read("第 1 條\n甲。\n第 2 條　乙。\n第十條之一：丙\n依第 3 條規定\n第 4 條第 2 項規定應辦理\n\n**第 5 條** 丁\nArticle 6. Six\nArticle 7 of the law")).toEqual([
      { paragraph: 1, section: "第 1 條", text: "甲。" },
      { paragraph: 2, section: "第 2 條", text: "第 2 條　乙。" },
      { paragraph: 3, section: "第十條之一", text: "第十條之一：丙\n依第 3 條規定\n第 4 條第 2 項規定應辦理" },
      { paragraph: 4, section: "第 5 條", text: "**第 5 條** 丁" },
      { paragraph: 5, section: "Article 6", text: "Article 6. Six" },
      { paragraph: 6, section: "Article 7", text: "Article 7 of the law" },
    ]);
  });

  test("seconds come from subtitles and from times in brackets", () => {
    expect(read("1\n00:00:01,500 --> 00:00:04,000\nHello\n\n2\n00:01:05.000 --> 00:01:09.000\nagain")).toEqual([
      { paragraph: 1, second: 1, text: "1\n00:00:01,500 --> 00:00:04,000\nHello" }, { paragraph: 2, second: 65, text: "2\n00:01:05.000 --> 00:01:09.000\nagain" },
    ]);
    expect(read("[02:05] one\n(1:00:00) two\n【00:59】three\n10:30 開會\n[3:75] none")).toEqual([
      { paragraph: 1, second: 125, text: "[02:05] one" }, { paragraph: 2, second: 3600, text: "(1:00:00) two" },
      { paragraph: 3, second: 59, text: "【00:59】three\n10:30 開會\n[3:75] none" },
    ]);
  });

  test("passages follow each other and leave out only blank space, headings and page marks", () => {
    let seed = 11;
    const pick = (list) => { seed = (seed * 48271) % 2147483647; return list[seed % list.length]; };
    const lines = ["", "", "text", "  indented", "一、項目", "第 1 條", "第 2 條 內容", "## 標題", "## Page 4", "【第 5 頁】", "\f", "a\fb", "[00:01] said", "1", "00:00:01,000 --> 00:00:02,000", "| a | b |", "```", "　", "\t", "emoji 😀"];
    for (let round = 0; round < 300; round++) {
      const markdown = Array.from({ length: 1 + (seed % 25) }, () => pick(lines)).join(pick(["\n", "\n", "\r\n"]));
      const passages = splitPassages(markdown);
      expect(passages.map((passage) => passage.paragraph)).toEqual(passages.map((_, index) => index + 1));
      let end = 0;
      let between = "";
      for (const passage of passages) {
        expect(passage.start).toBeGreaterThanOrEqual(end);
        const text = markdown.slice(passage.start, passage.end);
        expect(text).toBe(text.trim());
        expect(text).not.toBe("");
        between += `${markdown.slice(end, passage.start)}\n`;
        end = passage.end;
      }
      between += markdown.slice(end);
      expect(between.split(/[\n\f]/).map((line) => line.trim()).filter((line) => line && !/^(#|【第 5 頁】$|第 1 條$)/.test(line))).toEqual([]);
    }
  });
});

describe("finding passages", () => {
  let api;
  let long;
  let summary;
  const add = async (title, contentMarkdown, original = true) => {
    const { id } = await createMemoRecord(api.db, "ws_a", { notebookId: "nb_a", title, contentMarkdown }, PERSON, "test");
    if (original) await setMemoOriginal(api.db, "ws_a", id, true, PERSON);
    return id;
  };
  const find = (args) => api.call("find_original_passages", args);
  beforeAll(async () => {
    api = await sqliteApi();
    long = await add("Long", `開頭\n\n${"甲".repeat(3000)}關鍵詞${"乙".repeat(3000)}\n\n結尾`);
    for (let note = 0; note < 45; note++) await add(`Note ${note}`, Array.from({ length: 4 }, (_, part) => `共同 part ${part} of ${note}`).join("\n\n"));
    summary = await add("Summary", "共同 結論：關鍵詞 已經整理過", false);
  });

  test("reads on through the cursor until everything was given once", async () => {
    for (const limit of [7, 50]) {
      const seen = [];
      let cursor;
      let calls = 0;
      do {
        const page = await find({ query: "共同", limit, ...(cursor ? { cursor } : {}) });
        expect(page.passages.length).toBeLessThanOrEqual(limit);
        seen.push(...page.passages.map((passage) => passage.text));
        cursor = page.nextCursor;
        calls++;
      } while (cursor && calls < 100);
      expect(seen.length).toBe(180);
      expect(new Set(seen).size).toBe(180);
      expect(calls).toBeLessThan(limit === 7 ? 30 : 8);
    }
  });

  test("summaries and other notes are never among them", async () => {
    const { passages } = await find({ query: "關鍵詞" });
    expect(passages.map((passage) => passage.memoId)).toEqual([long]);
    // Nothing found is not the same as looking in the wrong place.
    expect(await find({ memoId: long, query: "沒有這個詞" })).toEqual({ passages: [] });
    await expect(find({ memoId: "memo_none" })).rejects.toMatchObject({ code: "not_found" });
    await expect(find({ memoId: summary, query: "關鍵詞" })).rejects.toMatchObject({ code: "not_original" });
  });

  test("cuts a long paragraph around the words, and gives all of it by its number", async () => {
    const { passages: [found] } = await find({ query: "關鍵詞" });
    expect(found).toMatchObject({ paragraph: 2, cut: true });
    expect(found.text.length).toBe(800);
    expect(found.text).toContain("甲關鍵詞乙");
    const { passages: [whole] } = await find({ memoId: long, paragraph: 2 });
    expect(whole.text.length).toBe(6003);
    expect(whole).not.toHaveProperty("cut");
  });

  test("ignores spaces, line breaks, marks and ASCII case, and wants all words in one paragraph", async () => {
    const id = await add("Forms", "The **Fire** Safety\nPlan 防火\n區劃 A\\_1\n\nanother part");
    for (const query of ["fire safety plan", "FIRE", "防火區劃", "防 火", "a_1", "safetyplan防火"]) {
      expect({ query, found: (await find({ query, memoId: id })).passages.map((passage) => passage.paragraph) }).toEqual({ query, found: [1] });
    }
    expect(await find({ query: "Fire another" })).toEqual({ passages: [], wordsApart: [{ memoId: id, title: "Forms" }] });
    expect(await find({ query: "100% _ '" })).toEqual({ passages: [] });
  });

  test("says when an original is no text, and what a question lacks", async () => {
    const table = await add("Table", serializeTableDocument({ schemaVersion: 1, fields: [{ id: "a", name: "A", type: "text" }], records: [{ id: "r", cells: { a: "共同" } }], view: { filters: [], sort: null } }));
    await expect(find({ memoId: table })).rejects.toMatchObject({ code: "not_text" });
    for (const args of [{}, { page: 1, query: "a" }, { paragraph: 2, notebookId: "nb_a", query: "a" }, { query: "a", cursor: "nonsense" }]) {
      await expect(find(args)).rejects.toMatchObject({ code: "invalid_params" });
    }
    // A place that cannot exist is an error, and not an empty answer.
    for (const place of [{ page: -1 }, { page: 1.5 }, { page: "2" }, { page: null }, { paragraph: 0 }, { paragraph: "two" }, { second: -5 }, { second: Number.NaN }]) {
      await expect(find({ memoId: long, ...place })).rejects.toMatchObject({ code: "invalid_params" });
    }
    expect((await find({ memoId: long, paragraph: 3 })).passages).toHaveLength(1);
  });
});
