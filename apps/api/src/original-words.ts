/**
 * How words of a question meet the words of an original text. ASCII case, spaces, line
 * breaks and Markdown marks make no difference, in SQL and here. Nor does the way in which
 * the number of an article is written: 第 10 條, 第１０條, 第十條 and 第一○條 are the same.
 */

const IGNORED = [" ", "\n", "\r", "\t", "　", "\u00a0", "*", "_", "`", "~", "\\"];
const GAP = "[ \\n\\r\\t　\\u00a0*_`~\\\\]";
const GAPS = new RegExp(`${GAP}+`, "g");
const fold = (text: string) => text.replace(GAPS, "").replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
const foldSql = (column: string) =>
  `lower(${IGNORED.reduce((sql, character) => `replace(${sql}, char(${character.charCodeAt(0)}), '')`, column)})`;

const NUMERALS = "零一二三四五六七八九";
const ZEROS = ["零", "〇", "○"];
/** One character of a number in a reference. */
export const NUMBER = "[0-9０-９零〇○一二三四五六七八九十百千]";
const wide = (digits: string) => digits.replace(/\d/g, (digit) => String.fromCharCode(digit.charCodeAt(0) + 0xfee0));

/** 101 as 一百零一, and 110 as 一百一十 or 一百十. */
const counted = (value: number, zero: string, ten: string) => {
  let text = "";
  let gap = "";
  for (const [index, digit] of [...String(value).padStart(4, "0")].entries()) {
    const unit = "千百十"[index] ?? "";
    if (digit === "0") gap = text && zero;
    else {
      text += gap + (digit === "1" && unit === "十" ? ten : NUMERALS[Number(digit)] + unit);
      gap = "";
    }
  }
  return text;
};

/** The ways to write a number from 1 to 9999 in a reference, first in ASCII digits. */
export const spellings = (value: number) => {
  const digits = String(value);
  return [...new Set([
    digits, wide(digits),
    ...ZEROS.flatMap((zero) => [digits.replace(/\d/g, (digit) => (digit === "0" ? zero : NUMERALS[Number(digit)])), counted(value, zero, "十"), counted(value, zero, "一十")]),
  ])];
};

const known = new Map<string, number | null>();
/** Reads exactly what spellings() writes. Anything else, such as 二一百 or 010, stays a word. */
export const readNumber = (text: string) => {
  const before = known.get(text);
  if (before !== undefined) return before;
  let value = 0;
  let digit = 0;
  const plain = !/[十百千]/.test(text);
  for (const character of text.slice(0, 12).normalize("NFKC")) {
    const unit = { 十: 10, 百: 100, 千: 1000 }[character];
    if (unit) {
      value += (digit || 1) * unit;
      digit = 0;
    } else {
      const next = /\d/.test(character) ? Number(character) : Math.max(0, NUMERALS.indexOf(character));
      digit = plain ? digit * 10 + next : next;
    }
  }
  value += digit;
  const read = value >= 1 && value <= 9999 && spellings(value).includes(text) ? value : null;
  if (known.size > 5_000) known.clear();
  known.set(text, read);
  return read;
};

// 第 10 條, 第 10 條之 1 and 第 10-1 條, and the same for the other parts of a law.
const UNIT = "[編编章節节條条項项款目點点]";
const REFERENCE = new RegExp(
  `第${GAP}*(${NUMBER}(?:${GAP}*${NUMBER})*)(?:${GAP}*[-－]${GAP}*([0-9０-９]+))?${GAP}*(${UNIT})(?:${GAP}*之${GAP}*(${NUMBER}+))?`, "g",
);
/** Stands behind the number after 之, so that 之 1 is not found in 之 11. */
const END = "\u0001";
/** Writes every reference in one way: 第10條之1. */
const unify = (text: string) => text.replace(REFERENCE, (whole, number: string, part: string | undefined, unit: string, of: string | undefined) => {
  const value = readNumber(number.replace(GAPS, ""));
  const inserted = part === undefined ? undefined : readNumber(part);
  if (value === null || inserted === null) return whole;
  const below = of === undefined ? undefined : readNumber(of);
  return `第${value}${unit}${inserted === undefined ? "" : `之${inserted}${END}`}${below === undefined ? "" : below === null ? `之${of}` : `之${below}${END}`}`;
});
const UNIFIED = new RegExp(`(第\\d+${UNIT}(?:之\\d+${END})*)`);

export type Word = {
  /** Folded, with its references in one way. */
  text: string;
  /** Whether it has one. */
  refers: boolean;
};

/** A reference with spaces in it, such as 第 10 條, is one word. */
export const readWords = (query: string, limit: number): Word[] =>
  query.replace(REFERENCE, (whole) => whole.replace(GAPS, "")).split(/\s+/)
    .map((word) => ({ text: fold(unify(word)), refers: word.search(REFERENCE) >= 0 })).filter((word) => word.text).slice(0, limit);

/** Looks for all words in one text. */
export const holdsWords = (words: Word[]) => {
  const refers = words.some((word) => word.refers);
  return (text: string) => {
    const folded = fold(refers ? unify(text) : text);
    return words.every((word) => folded.includes(word.text));
  };
};

// D1 takes 100 values with a statement.
const SQL_VALUES = 60;
/**
 * The same question in SQL. With references it can let through a little too much, because it
 * asks for the parts of such a word one by one. It never leaves out a match.
 */
export const wordsSql = (words: Word[], column: string) => {
  const conditions: string[] = [];
  const binds: string[] = [];
  for (const part of words.flatMap((word) => word.text.split(UNIFIED)).filter(Boolean)) {
    const [, number, unit] = UNIFIED.test(part) ? /(\d+)(.)/.exec(part)! : [];
    const forms = number ? spellings(Number(number)) : [part];
    const asked = number ? [...forms.map((form) => `第${form}${unit}`), ...forms.slice(0, 2).flatMap((form) => [`第${form}-`, `第${form}－`])] : forms;
    if (binds.length + asked.length > SQL_VALUES) continue;
    conditions.push(`(${asked.map(() => "instr(folded, ?) > 0").join(" OR ")})`);
    binds.push(...asked);
  }
  // LIMIT keeps SQLite from folding the text again for each of the words.
  return { sql: conditions.length ? `AND EXISTS (SELECT 1 FROM (SELECT ${foldSql(column)} AS folded LIMIT 1) WHERE ${conditions.join(" AND ")})` : "", binds };
};

/** Where a word stands in the text itself, or 0. */
export const placeOf = (text: string, word: Word) => {
  if (word.refers) {
    for (const match of text.matchAll(REFERENCE)) {
      const reference = fold(unify(match[0]));
      if (reference.includes(word.text) || word.text.includes(reference)) return match.index;
    }
    return 0;
  }
  let from = 0;
  for (let left = fold(text).indexOf(word.text); from < text.length && left > 0; from++) if (!IGNORED.includes(text[from])) left--;
  return from;
};
