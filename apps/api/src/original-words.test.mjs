import { describe, expect, test } from "bun:test";
import { sqliteApi } from "../../../tests/fixtures/sqlite-api.mjs";
import { createMemoRecord } from "./memo-service.ts";
import { setMemoOriginal } from "./original-texts.ts";
import { holdsWords, readNumber, readWords, spellings } from "./original-words.ts";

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
