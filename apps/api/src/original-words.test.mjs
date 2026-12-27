import { describe, expect, test } from "bun:test";
import { sqliteApi } from "../../../tests/fixtures/sqlite-api.mjs";
import { createMemoRecord } from "./memo-service.ts";
import { setMemoOriginal } from "./original-texts.ts";
import { splitPassages } from "./original-passages.ts";
import { holdsWords, readNumber, readWords, spellings, wordsSql } from "./original-words.ts";

const PERSON = { actorType: "user", actorId: "usr_1" };
const holds = (query, text) => holdsWords(readWords(query, 8))(text);

describe("numbers in references", () => {
  test("every spelling is read as its own number, and no two numbers share one", () => {
    const seen = new Map();
    for (let value = 1; value <= 9999; value++) {
      for (const text of spellings(value)) {
        expect(seen.get(text)).toBeUndefined();
        seen.set(text, value);
        if (readNumber(text) !== value) throw new Error(`${text} is not read as ${value}`);
      }
    }
  });

  test("the usual spellings are among them, and others are not guessed", () => {
    for (const [text, value] of [["10", 10], ["１０", 10], ["十", 10], ["一○", 10], ["一〇", 10], ["二十三", 23], ["二三", 23], ["一百零一", 101], ["一○一", 101], ["一百十", 110], ["一百一十", 110], ["一百十一", 111], ["一千一百十", 1110], ["一千零三十", 1030]]) {
      expect({ text, value: readNumber(text) }).toEqual({ text, value });
    }
    for (const text of ["", "0", "010", "〇", "二一百", "一百二", "十十", "百", "10000", "1十", "一0"]) expect({ text, value: readNumber(text) }).toEqual({ text, value: null });
  });
});

describe("references in a question", () => {
  test("meet every spelling, and the number as a whole", () => {
    const same = ["第 10 條", "第10條", "第１０條", "第十條", "第 十 條", "第一○條", "第**十**條", "第十\n條"];
    for (const query of same) for (const text of same) expect({ query, text, holds: holds(query, `依${text}規定辦理`) }).toEqual({ query, text, holds: true });
    for (const query of same) for (const text of ["第 1 條", "第 110 條", "第 100 條", "第二十條", "第十項", "第 10 頁", "10 條"]) expect({ query, text, holds: holds(query, text) }).toEqual({ query, text, holds: false });
    const inserted = ["第 10 條之 1", "第十條之一", "第 10-1 條", "第１０－１條", "第 10 條 之 一"];
    for (const query of inserted) {
      for (const text of inserted) expect({ query, text, holds: holds(query, `${text}\n100 平方公尺`) }).toEqual({ query, text, holds: true });
      for (const text of ["第 10 條之 11", "第十條之十一", "第 10 條\n之 2", "第 10 條", "第 101 條"]) expect({ query, text, holds: holds(query, text) }).toEqual({ query, text, holds: false });
      expect(holds("第 10 條", query)).toBe(true);
    }
    expect(holds("第十條第二項", "第 10 條第 2 項")).toBe(true);
    expect(holds("第十條第二項", "第 10 條的第 2 項")).toBe(false);
    expect(holds("依第十條 第三章", "第 3 章\n依第 10 條")).toBe(true);
    // Only in references. A quantity stays as it was written.
    expect(holds("一千平方公尺", "1000 平方公尺")).toBe(false);
    expect(holds("第二一百條", "第二一百條")).toBe(true);
  });

  // Each shows the same to a reader as the text without it.
  const WRAPS = [["**", "**"], ["*", "*"], ["***", "***"], ["__", "__"], ["`", "`"], ["~~", "~~"], ["++", "++"], ["<u>", "</u>"], ['<span style="color: red">', "</span>"], ["<B>", "</B>"], ["[", "](https://example.com/law)"], ["[**", "**](#a)"], ["\u200b", ""], ["\ufeff", "\u00ad"]];

  test("are read to the last digit, whatever part of them is formatted", () => {
    for (const [open, close] of WRAPS) {
      const on = (text) => `${open}${text}${close}`;
      for (const [text, own, others] of [
        [`第十條之十${on("一")}`, "第 10 條之 11", ["第 10 條之 10", "第 10 條之 1"]], [`第10條之1${on("1")}`, "第十條之十一", ["第十條之一"]], [`第10條之${on("1")}1`, "第十條之十一", ["第十條之一"]],
        [`第十條之${on("十一")}`, "第 10 條之 11", ["第 10 條之 10"]], [`第十條${on("之十一")}`, "第 10 條之 11", ["第 10 條之 10"]], [`第十條之${on("十")}${on("一")}`, "第 10 條之 11", ["第 10 條之 10"]],
        [`第10-1${on("1")}條`, "第十條之十一", ["第十條之一", "第 1 條"]], [`第${on("10")}-${on("11")}條`, "第十條之十一", ["第十條之一"]], [`第1${on("1")}條`, "第十一條", ["第 1 條"]], [`第${on("十")}一條`, "第 11 條", ["第 10 條", "第 1 條"]],
        [`${on("第十")}一條`, "第 11 條", ["第 10 條"]], [on("第十一條"), "第 11 條", ["第 10 條", "第 1 條"]], [`第十一${on("條")}`, "第 11 條", ["第 10 條", "第 1 條"]],
      ]) {
        for (const sentence of [text, `依${text}規定`, `${text}　本法。`]) {
          expect({ sentence, own, holds: holds(own, sentence) }).toEqual({ sentence, own, holds: true });
          for (const other of others) expect({ sentence, other, holds: holds(other, sentence) }).toEqual({ sentence, other, holds: false });
        }
        // The article above a passage is the same one, and the passage itself stays as it was written.
        const label = on(text).startsWith("\u200b") || on(text).startsWith("\ufeff") ? text.replace(/[\u200b\ufeff\u00ad]/g, "") : text.replaceAll(open, "").replaceAll(close, "");
        for (const line of [`${text}\n`, `${text}　`, `**${text}**\n`]) {
          const markdown = `第 9 條\n甲。\n${line}乙。`;
          const last = splitPassages(markdown).at(-1);
          expect({ markdown, section: last.section }).toEqual({ markdown, section: label });
          // A line with nothing but the number is not a part of what stands below it.
          expect(markdown.slice(last.start, last.end)).toBe(line.endsWith("\n") ? "乙。" : `${line}乙。`.trimStart());
        }
      }
    }
  });

  test("end where a reader sees them end", async () => {
    const { sqlite } = await sqliteApi();
    for (const [text, own, others] of [
      ["第 10 條之 1 1. 甲", "第 10 條之 1", ["第 10 條之 11"]], ["第十條之一\n一、甲", "第 10 條之 1", ["第 10 條之 11"]], ["**第 10 條之 1**\n1. 甲", "第 10 條之 1", ["第 10 條之 11"]],
      ["第 10 條之 1[1]", "第 10 條之 1", ["第 10 條之 11"]], ["第 10 條之 1[^1]", "第 10 條之 1", ["第 10 條之 11"]], ["第 10 條之 1<sup>1</sup>", "第 10 條之 1", ["第 10 條之 11"]], ["第 10 條之 1<br>1、甲", "第 10 條之 1", ["第 10 條之 11"]],
      ["第 10 條之 1~3", "第 10 條之 1", ["第 10 條之 13"]], ["第 3~5 條", "第 3~5 條", ["第 35 條", "第 3 條"]], ["第 3 \\~ 5 條", "第 3~5 條", ["第 35 條"]],
    ]) {
      expect({ text, own, holds: holds(own, text) }).toEqual({ text, own, holds: true });
      for (const other of others) expect({ text, other, holds: holds(other, text) }).toEqual({ text, other, holds: false });
    }
    // One tilde says from where to where, also outside of a reference.
    for (const [query, text, found] of [["3~5 公尺", "寬 3~5 公尺", true], ["3~5 公尺", "寬 35 公尺", false], ["35 公尺", "寬 3~5 公尺", false], ["35 公尺", "寬 ~~3~~5 公尺", true], ["3 ~ 5 公尺", "寬 3 至 5 公尺", true]]) {
      const words = readWords(query, 8);
      const { sql, binds } = wordsSql(words, "?1");
      expect({ query, text, found: holdsWords(words)(text) }).toEqual({ query, text, found });
      expect({ query, text, found: Boolean(sqlite.query(`SELECT 1 WHERE 1 ${sql}`).get(text, ...binds)) }).toEqual({ query, text, found });
    }
    // What does not end behind the number is no heading, and never the start of a longer one.
    for (const line of ["第十條之十**一項**規定", "第 10 條之 1**1款**", "第十條規定", "第 10 條之 1、"]) expect({ line, section: splitPassages(line)[0].section }).toEqual({ line, section: undefined });
    for (const [line, section] of [["Article 1**0**", "Article 10"], ["**Article 1**", "Article 1"], ["Article **10**A", "Article 10A"], ["Article 10**Scope**", "Article 10"], ["第　十　條　甲", "第　十　條"]]) expect({ line, section: splitPassages(`${line}\n乙`)[0].section }).toEqual({ line, section });
  });

  test("the database lets every note through that holds the words", async () => {
    let seed = 11;
    const pick = (list) => { seed = (seed * 48271) % 2147483647; return list[seed % list.length]; };
    const api = await sqliteApi();
    const numbers = [1, 3, 10, 11, 13, 35, 101, 110];
    const wrap = (text) => {
      const [open, close] = pick([["", ""], ["", ""], ["", ""], ...WRAPS]);
      return open + text + close;
    };
    const dress = (text) => [...text].map(wrap).join("");
    /** Longer pieces, so that a mark also stands before or behind 第 and 條 alone. */
    const pieces = (text) => (text.includes("\n") ? [text] : text.split(new RegExp(`(?<=^.{${pick([1, 2, 3])}})`)).flatMap((piece) => piece.match(/.{1,3}/gu))).map(wrap).join("");
    const write = ({ value, inserted }, change) => {
      const number = change(pick(spellings(value)));
      if (!inserted) return `第${pick(["", " "])}${number}${pick(["", "\n"])}${change("條")}`;
      return /^[0-9]+$/.test(spellings(value)[0]) && pick([true, false]) ? `第${change(String(value))}-${change(String(inserted))} 條` : `第${number}條之${change(pick(spellings(inserted)))}`;
    };
    const texts = Array.from({ length: 400 }, () => {
      const parts = [0, 1].map(() => ({ value: pick(numbers), inserted: pick([0, 0, 1, 11, 13]) }));
      return { parts, text: parts.map((part) => `依${pick([true, false]) ? write(part, dress) : pieces(write(part, (text) => text))}規定`).join("\n") };
    });
    let let_through = 0;
    let held = 0;
    for (let round = 0; round < 60; round++) {
      const asked = { value: pick(numbers), inserted: pick([0, 0, 1, 11, 13]) };
      const query = `${write(asked, (text) => text).replace("\n", "")} ${pick(["規定", "依", ""])}`;
      const words = readWords(query, 8);
      const { sql, binds } = wordsSql(words, "t.value");
      const rows = new Set((await api.db.prepare(`SELECT t.key AS key FROM json_each(?) t WHERE 1 ${sql}`).bind(JSON.stringify(texts.map(({ text }) => text)), ...binds).all()).results.map((row) => Number(row.key)));
      let_through += rows.size;
      for (const [index, { parts, text }] of texts.entries()) {
        const expected = parts.some((part) => part.value === asked.value && (!asked.inserted || part.inserted === asked.inserted));
        expect({ query, text, holds: holdsWords(words)(text) }).toEqual({ query, text, holds: expected });
        if (expected) {
          held++;
          expect({ query, text, through: rows.has(index) }).toEqual({ query, text, through: true });
        }
      }
    }
    expect(held).toBeGreaterThan(2_000);
    expect(let_through).toBeLessThan(60 * 400);
  });

  test("find the same through the tool as a list of what was written", async () => {
    let seed = 7;
    const pick = (list) => { seed = (seed * 48271) % 2147483647; return list[seed % list.length]; };
    const numbers = [1, 2, 10, 11, 20, 23, 99, 100, 101, 110, 111, 1010, 1110];
    const spaces = ["", " ", "　", "\n", "**"];
    const write = ({ value, inserted, unit }) => {
      const number = pick(spellings(value));
      if (inserted && /^[0-9]+$/.test(number) && pick([true, false])) return `第${pick(spaces)}${number}-${inserted}${pick(spaces)}${unit}`;
      return `第${pick(spaces)}${number}${pick(spaces)}${unit}${inserted ? `${pick(spaces)}之${pick(spaces)}${pick(spellings(inserted))}` : ""}`;
    };
    const reference = () => ({ value: pick(numbers), inserted: pick([0, 0, 1, 2, 11]), unit: pick(["條", "條", "項"]) });
    const api = await sqliteApi();
    const written = [];
    for (let note = 0; note < 60; note++) {
      const parts = [reference(), reference(), reference()];
      const { id } = await createMemoRecord(api.db, "ws_a", { notebookId: "nb_a", title: `Note ${note}`, contentMarkdown: parts.map((part) => `依 ${write(part)} 規定`).join("\n\n") }, PERSON, "test");
      await setMemoOriginal(api.db, "ws_a", id, true, PERSON);
      parts.forEach((part, index) => written.push({ ...part, place: `${id}:${index + 1}` }));
    }
    let found = 0;
    for (let round = 0; round < 120; round++) {
      const asked = reference();
      const query = write(asked).replace(/\n|\*\*/g, "");
      const places = [];
      let cursor;
      do {
        const answer = await api.call("find_original_passages", { query, limit: 50, ...(cursor ? { cursor } : {}) });
        places.push(...answer.passages.map((passage) => `${passage.memoId}:${passage.paragraph}`));
        expect(answer).not.toHaveProperty("wordsApart");
        cursor = answer.nextCursor;
      } while (cursor);
      const expected = written.filter((part) => part.value === asked.value && part.unit === asked.unit && (!asked.inserted || part.inserted === asked.inserted)).map((part) => part.place);
      expect({ query, places: places.sort() }).toEqual({ query, places: expected.sort() });
      found += places.length;
    }
    expect(found).toBeGreaterThan(200);
  });

  test("many references in one question stay within what a statement can take", async () => {
    const api = await sqliteApi();
    const text = Array.from({ length: 12 }, (_, index) => `第 ${index + 101} 條`).join("、");
    const { id } = await createMemoRecord(api.db, "ws_a", { notebookId: "nb_a", title: "Many", contentMarkdown: `${text}\n\n第一百零一條` }, PERSON, "test");
    await setMemoOriginal(api.db, "ws_a", id, true, PERSON);
    const query = text.replaceAll(" ", "").replaceAll("、", " ");
    expect((await api.call("find_original_passages", { query })).passages.map((passage) => passage.paragraph)).toEqual([1]);
    expect((await api.call("find_original_passages", { query: text.replaceAll(" ", "") })).passages.map((passage) => passage.paragraph)).toEqual([1]);
    expect(await api.call("find_original_passages", { query: "第一百零一條 第二百條" })).toEqual({ passages: [] });
  });

  test("a long paragraph is cut around the reference, and an article of its own is a section", async () => {
    const api = await sqliteApi();
    const { id } = await createMemoRecord(api.db, "ws_a", { notebookId: "nb_a", title: "Long", contentMarkdown: `${"甲".repeat(3000)}第一百十條${"乙".repeat(3000)}\n\n第 10 條\n甲。\n第 10-1 條\n乙。\n第一○條之二　丙。` }, PERSON, "test");
    await setMemoOriginal(api.db, "ws_a", id, true, PERSON);
    const find = async (query) => (await api.call("find_original_passages", { query })).passages;
    const [long] = await find("第 110 條");
    expect(long).toMatchObject({ paragraph: 1, cut: true });
    expect(long.text).toContain("甲第一百十條乙");
    expect((await find("第十條之一")).map(({ section, text }) => ({ section, text }))).toEqual([{ section: "第 10-1 條", text: "乙。" }]);
    expect((await find("第 10 條")).map(({ section }) => section)).toEqual(["第 10 條", "第 10-1 條", "第一○條之二"]);
  });
});
