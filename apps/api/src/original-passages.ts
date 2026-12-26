import {
  hasPosterDocumentMarker, hasWhiteboardDocumentMarker, parseDiagramDocument, parseInfographicDocument, parseTableDocument,
} from "@edgeever/shared";
import { AppError } from "./app-error";
import { isOriginalSql, ORIGINALS_SQL } from "./original-texts";
import type { DatabaseAdapter } from "./storage-contract";
import { memoNotebookAccessSql, notebookAccessBinds, type NotebookAccess } from "./token-notebook-access";

/**
 * Finds passages in original texts and says where they stand: the page, the paragraph,
 * the heading or article above, and the second of a recording. All of it is worked out
 * from the note's own text while reading. Nothing is stored, and the text stays as it is.
 */

export type Passage = {
  /** Position of the passage in the note's Markdown. Its text is exactly this slice. */
  start: number;
  end: number;
  /** Counted through the whole note, from 1. Headings and page marks do not count. */
  paragraph: number;
  page?: number;
  /** The heading or article number that the passage stands under. */
  section?: string;
  /** Whether the passage is the first one below that heading. */
  opensSection?: true;
  second?: number;
};

const NOTES_PER_CALL = 20;
const CHARACTERS_PER_CALL = 1_000_000;
const SHOWN_CHARACTERS = 800;
/** One passage that was asked for by its number is shown up to this length. */
const WHOLE_CHARACTERS = 20_000;
const WORD_LIMIT = 8;
const NOTES_NAMED = 10;

// Forms that say plainly that a page starts here. A line with only a number, or a bare "Page 3"
// or "第 3 頁", is not one of them: most often it is the foot of the page that ends there.
const PAGE_MARKS = [
  String.raw`#{1,6}[ \t]+(?:Page[ \t]+(\d+)|第[ \t]*(\d+)[ \t]*[頁页])`,
  String.raw`<!--[ \t]*page[ \t]*[:=]?[ \t]*(\d+)[ \t]*-->`,
  String.raw`[[【](?:Page[ \t]+(\d+)|第[ \t]*(\d+)[ \t]*[頁页])[\]】]`,
].join("|");
const PAGE_MARK = new RegExp(PAGE_MARKS, "iy");
const HAS_PAGE_MARK = new RegExp(`(?:^|\\f)[ \\t]*(?:${PAGE_MARKS})[ \\t]*(?:$|\\f)`, "im");
const HEADING = /#{1,6}[ \t]+(\S.*)/y;
const CJK_NUMBER = "[0-9０-９零〇一二三四五六七八九十百千]+";
// "第 10 條", "第十條之一" and "Article 10", at the start of a line and not in the middle of a sentence.
const ARTICLE = new RegExp(String.raw`(?:\*\*)?(第[ \t]*${CJK_NUMBER}[ \t]*[條条](?:[ \t]*之[ \t]*${CJK_NUMBER})?|Article[ \t]+\d+[A-Za-z]?)(?=$|[\s　:：.．*（(])`, "y");
const CUE = /(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,]\d{3}[ \t]+-->/y;
const TIME = /[[(【](?:(\d{1,3}):)?(\d{1,2}):([0-5]\d)(?:[.,]\d+)?[\])】]/y;

const at = (pattern: RegExp, text: string, index: number) => {
  pattern.lastIndex = index;
  return pattern.exec(text);
};
const seconds = ([, hours, minutes, rest]: RegExpExecArray) => Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(rest);

/**
 * Splits a note into passages, in the order of the text. A blank line, a heading, an article
 * number, a time and a page mark each start a new one. Headings and page marks are no passages.
 */
export const splitPassages = (markdown: string): Passage[] => {
  const passages: Passage[] = [];
  // Text files mark the start of a page with a form feed. It counts only where nothing says the number.
  const feeds = markdown.includes("\f") && !HAS_PAGE_MARK.test(markdown);
  let open: { start: number; end: number } | null = null;
  let page = feeds ? 1 : undefined;
  let section: string | undefined;
  let fresh = false;
  let second: number | undefined;
  const close = () => {
    if (!open) return;
    passages.push({
      ...open, paragraph: passages.length + 1,
      ...(page === undefined ? {} : { page }), ...(section === undefined ? {} : { section }),
      ...(fresh ? { opensSection: true as const } : {}), ...(second === undefined ? {} : { second }),
    });
    fresh = false;
    open = null;
  };
  // Lines end at a line break or a form feed.
  for (const { 0: whole, index } of markdown.matchAll(/[^\n\f]*(?:[\n\f]|$)/g)) {
    if (index && markdown[index - 1] === "\f") {
      close();
      if (feeds) page = page! + 1;
    }
    const start = index + whole.length - whole.trimStart().length;
    const end = Math.max(start, index + whole.trimEnd().length);
    if (start === end) {
      close();
      continue;
    }
    const mark = at(PAGE_MARK, markdown, start);
    if (mark && start + mark[0].length === end) {
      close();
      page = Number(mark.slice(1).find((number) => number !== undefined));
      continue;
    }
    const heading = at(HEADING, markdown, start);
    if (heading) {
      close();
      section = markdown.slice(start, end).replace(/^#+\s+|\s+#+$|\*\*/g, "");
      fresh = true;
      continue;
    }
    const article = at(ARTICLE, markdown, start);
    if (article) {
      close();
      section = article[1];
      fresh = true;
      // Only the number, and the text follows below.
      if (/^[\s*:：.．　]*$/.test(markdown.slice(start + article[0].length, end))) continue;
    }
    const cue = at(CUE, markdown, start);
    const time = cue ?? at(TIME, markdown, start);
    if (time) {
      // Subtitles have their running number on the line above the times.
      const number = cue && open && /^\d+$/.test(markdown.slice(open.start, open.end)) ? open : null;
      if (!number) close();
      second = seconds(time);
    }
    open = open ? { start: open.start, end } : { start, end };
  }
  close();
  return passages;
};

// The same in SQL and here: ASCII case, spaces, line breaks and Markdown marks make no difference.
const IGNORED = [" ", "\n", "\r", "\t", "　", "\u00a0", "*", "_", "`", "~", "\\"];
const IGNORED_RUN = /[ \n\r\t　\u00a0*_`~\\]+/g;
const fold = (text: string) => text.replace(IGNORED_RUN, "").replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
const foldSql = (column: string) =>
  `lower(${IGNORED.reduce((sql, character) => `replace(${sql}, char(${character.charCodeAt(0)}), '')`, column)})`;

/** The slice to show, around the first of the words, and never in the middle of a character. */
const show = (text: string, words: string[], length: number) => {
  if (text.length <= length) return { text };
  const first = words[0];
  let from = 0;
  if (first) {
    // Walks to the same place in the text itself.
    for (let left = fold(text).indexOf(first); from < text.length && left > 0; from++) if (!IGNORED.includes(text[from])) left--;
    from = Math.min(Math.max(0, from - Math.floor(length / 4)), text.length - length);
  }
  const whole = (index: number) => (/[\uDC00-\uDFFF]/.test(text[index] ?? "") ? index + 1 : index);
  return { text: text.slice(whole(from), whole(from + length)), cut: true as const };
};

export type OriginalPassage = {
  memoId: string;
  title: string | null;
  /** The note's revision that these places belong to. */
  revision: number;
  page?: number;
  paragraph: number;
  section?: string;
  second?: number;
  text: string;
  /** Only a part of the paragraph is shown. */
  cut?: true;
};

type Row = { id: string; title: string | null; revision: number; content_markdown: string; shared_table_revision: number | null };

const parseCursor = (cursor: string | null | undefined) => {
  if (!cursor) return null;
  const match = /^(.+):(\d+)$/.exec(cursor);
  if (!match) throw new AppError("invalid_params", "cursor must be the nextCursor of an earlier answer", 400);
  return { memoId: match[1], paragraph: Number(match[2]) };
};

const isPlainText = (row: Row) => row.shared_table_revision === null && !hasPosterDocumentMarker(row.content_markdown)
  && !hasWhiteboardDocumentMarker(row.content_markdown) && !parseTableDocument(row.content_markdown)
  && !parseDiagramDocument(row.content_markdown) && !parseInfographicDocument(row.content_markdown);

export const findOriginalPassages = async (db: DatabaseAdapter, workspaceId: string, options: {
  query?: string | null; memoId?: string | null; notebookId?: string | null;
  page?: number | null; paragraph?: number | null; second?: number | null;
  limit: number; cursor?: string | null; notebookAccess?: NotebookAccess;
}) => {
  const words = (options.query ?? "").split(/\s+/).map(fold).filter(Boolean).slice(0, WORD_LIMIT);
  const place = [options.page, options.paragraph, options.second].some((value) => value !== null && value !== undefined);
  if (!words.length && !options.memoId) throw new AppError("invalid_params", "Pass a query, a memoId or both", 400);
  if (place && !options.memoId) throw new AppError("invalid_params", "page, paragraph and second need a memoId", 400);
  const after = parseCursor(options.cursor);
  const access = options.notebookAccess;
  const rows = (await db.prepare(
    `WITH RECURSIVE ${ORIGINALS_SQL},
     below(id) AS (
       SELECT id FROM notebooks WHERE id = ? AND workspace_id = ?
       UNION
       SELECT n.id FROM below b CROSS JOIN notebooks n INDEXED BY idx_notebooks_parent ON n.parent_id = b.id
     ),
     marked(id) AS (${options.memoId
    ? `SELECT m.id FROM memos m WHERE m.id = ? AND ${isOriginalSql("m")}`
    : `SELECT memo_id FROM original_memos
       UNION
       SELECT m.id FROM originals o CROSS JOIN memos m INDEXED BY idx_memos_workspace_notebook_feed ON m.workspace_id = ? AND m.notebook_id = o.id`})
     SELECT m.id, m.title, c.revision, c.content_markdown, c.shared_table_revision
     FROM marked CROSS JOIN memos m ON m.id = marked.id CROSS JOIN memo_contents c ON c.memo_id = m.id
     WHERE m.workspace_id = ? AND m.is_deleted = 0 ${access?.restricted ? `AND ${memoNotebookAccessSql("m.notebook_id", access, "read")}` : ""}
       ${options.notebookId ? "AND m.notebook_id IN (SELECT id FROM below)" : ""} ${after ? "AND m.id >= ?" : ""}
       ${words.map(() => `AND instr(${foldSql("c.content_markdown")}, ?) > 0`).join(" ")}
     ORDER BY m.id LIMIT ${NOTES_PER_CALL + 1}`,
  ).bind(
    options.notebookId ?? "", workspaceId, options.memoId ?? workspaceId, workspaceId, ...(access?.restricted ? notebookAccessBinds(access, "read") : []),
    ...(after ? [after.memoId] : []), ...words,
  ).all<Row>()).results;

  if (options.memoId && !rows.length) {
    const note = await db.prepare(
      `SELECT ${isOriginalSql("m")} AS original FROM memos m WHERE m.id = ? AND m.workspace_id = ? AND m.is_deleted = 0
         ${access?.restricted ? `AND ${memoNotebookAccessSql("m.notebook_id", access, "read")}` : ""}`,
    ).bind(options.memoId, workspaceId, ...(access?.restricted ? notebookAccessBinds(access, "read") : [])).first<{ original: number }>();
    if (!note) throw new AppError("not_found", "Memo not found", 404);
    if (!note.original) throw new AppError("not_original", "This note is not marked as an original text. Read it with get_memo.", 400);
  }

  const passages: OriginalPassage[] = [];
  const apart: { memoId: string; title: string | null }[] = [];
  let nextCursor: string | null = null;
  let read = 0;
  for (const [index, row] of rows.entries()) {
    if (index === NOTES_PER_CALL || (index && read + row.content_markdown.length > CHARACTERS_PER_CALL)) {
      nextCursor = `${row.id}:0`;
      break;
    }
    read += row.content_markdown.length;
    if (!isPlainText(row)) {
      if (options.memoId) throw new AppError("not_text", "This original is a table, diagram or poster. Read it with get_memo, get_table_records or its own tool.", 400);
      continue;
    }
    const all = splitPassages(row.content_markdown);
    // The moment asked for lies in the last passage that has begun by then.
    const begun = options.second == null ? null : all.filter((passage) => passage.second !== undefined && passage.second <= options.second!).at(-1);
    let found = false;
    for (const passage of all) {
      if (options.page != null && passage.page !== options.page) continue;
      if (options.paragraph != null && passage.paragraph !== options.paragraph) continue;
      if (options.second != null && (!begun || passage.second !== begun.second)) continue;
      const text = row.content_markdown.slice(passage.start, passage.end);
      // A heading counts as part of the passage that it opens.
      const folded = fold(`${passage.opensSection ? passage.section : ""}\n${text}`);
      if (!words.every((word) => folded.includes(word))) continue;
      found = true;
      if (after && row.id === after.memoId && passage.paragraph <= after.paragraph) continue;
      if (passages.length === options.limit) {
        const last = passages.at(-1)!;
        nextCursor = last.memoId === row.id ? `${row.id}:${last.paragraph}` : `${row.id}:0`;
        break;
      }
      passages.push({
        memoId: row.id, title: row.title, revision: row.revision,
        ...(passage.page === undefined ? {} : { page: passage.page }), paragraph: passage.paragraph,
        ...(passage.section === undefined ? {} : { section: passage.section }), ...(passage.second === undefined ? {} : { second: passage.second }),
        ...show(text, words, options.paragraph != null ? WHOLE_CHARACTERS : SHOWN_CHARACTERS),
      });
    }
    if (nextCursor) break;
    if (!found && words.length && !place) apart.push({ memoId: row.id, title: row.title });
  }
  return {
    passages,
    // All words are in the note, but in different paragraphs.
    ...(apart.length ? { wordsApart: apart.slice(0, NOTES_NAMED) } : {}),
    ...(nextCursor ? { nextCursor } : {}),
  };
};
