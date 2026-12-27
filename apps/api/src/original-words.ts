/**
 * How words of a question meet the words of an original text. ASCII case, spaces, line
 * breaks and Markdown marks make no difference, in SQL and here. Nor does the way in which
 * the number of an article is written: 第 10 條, 第１０條, 第十條 and 第一○條 are the same.
 * One grammar below reads such a number, for a question, a text and the article above a passage.
 */

const IGNORED = [" ", "\n", "\r", "\t", "　", "\u00a0", "*", "_", "`", "\\"];
/** Strikethrough. One tilde alone is a range, as in 第 3~5 條, and not article 35. */
const STRUCK = "~~";
const fold = (text: string) => text.replace(/[ \n\r\t　\u00a0*_`\\]+/g, "").replaceAll(STRUCK, "").replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
const foldSql = (column: string) =>
  `lower(replace(${IGNORED.reduce((sql, character) => `replace(${sql}, char(${character.charCodeAt(0)}), '')`, column)}, '${STRUCK}', ''))`;

const NUMERALS = "零一二三四五六七八九";
const ZEROS = ["零", "〇", "○"];
/** One character of a number in a reference. */
const NUMBER = "[0-9０-９零〇○一二三四五六七八九十百千]";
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

// What a reader does not see inside a number: emphasis, code, strikethrough, underline, characters without
// width, inline HTML and both ends of a link. <sup> is not among them, because 1<sup>2</sup> is a footnote.
const TAGS = "a|b|big|code|del|em|font|i|ins|kbd|mark|s|small|span|strike|strong|u";
const WIDTHLESS = "\\u00ad\\u200b-\\u200d\\u2060\\ufeff";
const MARK = `(?:[*_\`\\\\${WIDTHLESS}]|~~|\\+\\+|</?(?:${TAGS}|${TAGS.toUpperCase()})(?:[ \\t][^<>\\n]{0,1000})?>`
  + String.raw`|\[(?=(?:[^\[\]\\\n]|\n(?!\s*\n)){1,200}\]\()|\]\((?:[^()\n]|\([^()\n]{0,200}\)){0,1000}\))`;
const MARKS = new RegExp(`${MARK}+`, "g");
/** What a reader sees of a whole text. */
const seen = (text: string) => text.replace(MARKS, "");
/** For a piece of a match below. It can end inside a link, and then the start of that link is no mark by itself. */
export const withoutMarks = (text: string) => seen(text).replaceAll("[", "");
const GAP = `(?:[ \\n\\r\\t　\\u00a0]|${MARK})`;
const compact = (text: string) => withoutMarks(text).replace(/[ \n\r\t　\u00a0]+/g, "");

/** A run of digits up to its real end, also when a part of it is bold. A space ends it, because in "第 10 條之 1 1." the second 1 begins a list. */
const whole = (digit: string) => `${digit}(?:${MARK}*${digit})*(?!${MARK}*${digit})`;
/** 第 10 條, 第 10 條之 1 and 第 10-1 條, and the same for the other parts of a law. Between 第 and 條 a space does not end a number. */
const reference = (gap: string, unit: string) =>
  `第${gap}*(${NUMBER}(?:${gap}*${NUMBER})*)(?:${gap}*[-－]${gap}*([0-9０-９](?:${gap}*[0-9０-９])*))?${gap}*(${unit})(?:${gap}*之${gap}*(${whole(NUMBER)}))?`;
const UNIT = "[編编章節节條条項项款目點点]";
const REFERENCE = new RegExp(reference(GAP, UNIT), "g");
/** "第 10 條", "第十條之一", "第 10-1 條" or "Article 10" at the start of a line, and not in the middle of a sentence. */
export const ARTICLE = new RegExp(
  `${MARK}*(${reference(`(?:[ \\t　\\u00a0]|${MARK})`, "[條条]")}|Article[ \\t]+${MARK}*${whole("[0-9]")}(?:${MARK}*[A-Za-z](?![A-Za-z]))?)(?=${MARK}*(?:$|[\\s:：.．（(])|\\*)`, "y",
);
/** Stands behind the number after 之, so that 之 1 is not found in 之 11. */
const END = "\u0001";
/** Writes every reference in one way: 第10條之1. */
const unify = (text: string) => text.replace(REFERENCE, (written, number: string, part: string | undefined, unit: string, of: string | undefined) => {
  const value = readNumber(compact(number));
  const inserted = part === undefined ? undefined : readNumber(compact(part));
  if (value === null || inserted === null) return written;
  const last = of && compact(of);
  const below = last === undefined ? undefined : readNumber(last);
  return `第${value}${unit}${inserted === undefined ? "" : `之${inserted}${END}`}${below === undefined ? "" : below === null ? `之${last}` : `之${below}${END}`}`;
});
const UNIFIED = new RegExp(`(第\\d+${UNIT}(?:之\\d+${END})*)`);

export type Word = {
  /** Folded, with its references in one way. */
  text: string;
  /** Whether it has one. */
  refers: boolean;
};

/** What a copied question can have besides: footnotes, other tags, and links whose address stands elsewhere. A space takes its place, as none of it joins two numbers. */
const COPIED = /<sup\b[^<>]*>[^<>]*<\/sup>|<\/?[A-Za-z][^<>]*>|&nbsp;|\[\^[^[\]]*\]|\]\[[^[\]]*\]|[[\]]/gi;
/** A lone sign, such as the one of a heading, a quote or a list. */
const SIGN = /^(?:~|#{1,6}|[>+-])$/;
/**
 * A reference with spaces in it, such as 第 10 條, is one word. A question with a reference can be
 * copied from a formatted text, as [第 10 條](address) or <p>第 10 條</p>, and is read as it is seen there.
 */
export const readWords = (query: string, limit: number): Word[] => {
  const plain = seen(query).replace(COPIED, " ");
  const refers = plain.search(REFERENCE) >= 0;
  return (refers ? plain : query).replace(REFERENCE, compact).split(/\s+/)
    .map((word) => ({ text: fold(unify(word)), refers: word.search(REFERENCE) >= 0 }))
    .filter((word) => word.text && !(refers ? SIGN : /^~$/).test(word.text)).slice(0, limit);
};

/** Looks for all words in one text. With a reference among them, the text is read without its marks as well. */
export const holdsWords = (words: Word[]) => {
  const refers = words.some((word) => word.refers);
  return (text: string) => {
    const folded = fold(refers ? unify(seen(text)) : text);
    return words.every((word) => folded.includes(word.text));
  };
};

// D1 takes 100 values with a statement, and 50 bytes for a pattern.
const SQL_VALUES = 60;
// The folded text still has the marks that are longer than one character. A word can stand on both sides of
// one, so such a note is read. For a number, the mark has to follow 第 or a digit. NUMBER is in two halves
// there, to keep the patterns short, and as they are slow, they only run on a text that has such a mark.
const holdsAny = (texts: string[]) => texts.map((text) => `instr(folded, '${text}') > 0`).join(" OR ");
const INVISIBLE = holdsAny(["\u00ad", "\u200b", "\u200c", "\u200d", "\u2060", "\ufeff"]);
const MARKED = `${INVISIBLE} OR ${holdsAny(["<", "](", "++"])}`;
// CASE, because a plain AND asks for both of its sides.
const BROKEN = `CASE WHEN marked THEN ${INVISIBLE} OR ${["0-9０-９零〇○一二三四", "五六七八九十百千第"]
  .flatMap((half) => [`folded GLOB '*[${half}][[<+]*'`, `folded GLOB '*[${half}]](*'`]).join(" OR ")} ELSE 0 END`;
/**
 * The same question in SQL. With references it can let through a little too much, because it
 * asks for the parts of such a word one by one. It never leaves out a match.
 */
export const wordsSql = (words: Word[], column: string) => {
  const conditions: string[] = [];
  const binds: string[] = [];
  const refers = words.some((word) => word.refers);
  for (const part of words.flatMap((word) => word.text.split(UNIFIED)).filter(Boolean)) {
    const [, number, unit] = UNIFIED.test(part) ? /(\d+)(.)/.exec(part)! : [];
    const asked = number ? spellings(Number(number)).flatMap((form) => [`第${form}${unit}`, `第${form}-`]) : [refers ? part.replaceAll("－", "-") : part];
    if (binds.length + asked.length > SQL_VALUES) continue;
    conditions.push(`(${number ? "broken OR " : refers ? "marked OR " : ""}${asked.map(() => "instr(folded, ?) > 0").join(" OR ")})`);
    binds.push(...asked);
  }
  // LIMIT keeps SQLite from folding the text again for each of the words.
  const folded = `SELECT ${refers ? `replace(${foldSql(column)}, '－', '-')` : foldSql(column)} AS folded LIMIT 1`;
  const from = refers ? `SELECT folded, marked, ${BROKEN} AS broken FROM (SELECT folded, ${MARKED} AS marked FROM (${folded}) LIMIT 1) LIMIT 1` : folded;
  return { sql: conditions.length ? `AND EXISTS (SELECT 1 FROM (${from}) WHERE ${conditions.join(" AND ")})` : "", binds };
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
  for (let left = fold(text).indexOf(word.text); from < text.length && left > 0;) {
    const struck = text.startsWith(STRUCK, from);
    if (!struck && !IGNORED.includes(text[from])) left--;
    from += struck ? STRUCK.length : 1;
  }
  return from;
};
