import { Uint8ArrayReader, ZipReader, type FileEntry } from "@zip.js/zip.js/index-native.js";
import sax, { type QualifiedTag } from "sax";
import { basename, dirname, normalPath, zipEntryBytes } from "./sources";

type Parts = Map<string, FileEntry>;
type Relation = { type: string; target: string; external: boolean };

const WORKBOOK_MAIN_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
  "application/vnd.ms-excel.sheet.macroEnabled.main+xml",
]);

const MAX_SHEET_COLUMNS = 128;

const attribute = (tag: QualifiedTag, name: string) =>
  Object.values(tag.attributes).find(attr => attr.local === name)?.value;

const invalid = (): never => {
  throw new Error("invalidXlsx");
};

async function readXml(entry: FileEntry | undefined, signal: AbortSignal | undefined, handlers: {
  root: string;
  open: (tag: QualifiedTag) => void;
  text?: (value: string) => void;
  close?: (tag: QualifiedTag) => void;
}) {
  if (!entry) throw new Error("invalidXlsx");
  const parser = sax.parser(true, { xmlns: true });
  const stack: QualifiedTag[] = [];
  let rootSeen = false;
  parser.onerror = parser.ondoctype = parser.onsgmldeclaration = invalid;
  parser.onopentag = node => {
    const tag = node as QualifiedTag;
    if (!stack.length) {
      if (rootSeen || tag.local !== handlers.root) invalid();
      rootSeen = true;
    }
    stack.push(tag);
    handlers.open(tag);
  };
  parser.onclosetag = () => {
    const tag = stack.pop()!;
    handlers.close?.(tag);
  };
  if (handlers.text) parser.ontext = parser.oncdata = handlers.text;
  let decoder: TextDecoder | undefined;
  for await (const bytes of zipEntryBytes(entry, signal, true)) {
    decoder ??= new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
      : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8", { fatal: true });
    parser.write(decoder.decode(bytes, { stream: true }));
  }
  parser.write(decoder?.decode() ?? "").close();
  if (!rootSeen) invalid();
}

async function readRelations(parts: Parts, path: string, signal: AbortSignal | undefined) {
  const relations = new Map<string, Relation>();
  const rels = path ? normalPath([dirname(path), "_rels", basename(path) + ".rels"].filter(Boolean).join("/")) : "_rels/.rels";
  if (path && !parts.has(rels)) return relations;
  await readXml(parts.get(rels), signal, {
    root: "Relationships",
    open(tag) {
      if (tag.local !== "Relationship") return;
      const id = attribute(tag, "Id");
      const target = attribute(tag, "Target");
      const type = attribute(tag, "Type")?.split("/").at(-1);
      if (!id || !target || !type || relations.has(id)) throw new Error("invalidXlsx");
      const external = attribute(tag, "TargetMode")?.toLowerCase() === "external" || /^(?:[a-z][\w+.-]*:|\/\/|\\)/i.test(target);
      relations.set(id, { type, target, external });
    },
  });
  return relations;
}

function partPath(from: string, relation: Relation) {
  if (relation.external) invalid();
  const target = decodeURIComponent(relation.target);
  return normalPath(target.startsWith("/") ? target.slice(1) : [dirname(from), target].filter(Boolean).join("/"));
}

async function checkWorkbookType(parts: Parts, path: string, signal: AbortSignal | undefined) {
  let override: string | undefined, fallback: string | undefined;
  await readXml(parts.get("[Content_Types].xml"), signal, {
    root: "Types",
    open(tag) {
      if (tag.local === "Override" && decodeURIComponent(attribute(tag, "PartName") ?? "") === "/" + path) {
        override = attribute(tag, "ContentType");
      }
      if (tag.local === "Default" && attribute(tag, "Extension") === path.split(".").at(-1)) {
        fallback = attribute(tag, "ContentType");
      }
    },
  });
  if (!WORKBOOK_MAIN_TYPES.has(override ?? fallback ?? "")) invalid();
}

function columnIndexFromCellRef(ref: string | undefined, fallback: number): number {
  if (!ref) return fallback;
  const match = /^([A-Za-z]+)/.exec(ref);
  if (!match) return fallback;
  let value = 0;
  for (const ch of match[1]!.toUpperCase()) {
    value = value * 26 + (ch.charCodeAt(0) - 64);
    if (value > MAX_SHEET_COLUMNS) return MAX_SHEET_COLUMNS;
  }
  return Math.max(0, value - 1);
}

const escapeCell = (value: string) =>
  value.trim().replace(/\r\n?|\n/g, "<br>").replaceAll("|", "\\|");

const renderTable = (rows: string[][]) => {
  const nonEmptyRows = rows.filter(row => row.some(cell => cell.length > 0));
  if (!nonEmptyRows.length) return "";
  let width = 0;
  for (const row of nonEmptyRows) {
    for (let i = row.length - 1; i >= 0; i--) {
      if (row[i]) {
        width = Math.max(width, i + 1);
        break;
      }
    }
  }
  if (!width) return "";
  const line = (row: string[]) => {
    const slice = row.slice(0, width);
    while (slice.length < width) slice.push("");
    return `| ${slice.join(" | ")} |`;
  };
  return [line(nonEmptyRows[0]!), line(Array<string>(width).fill("---")), ...nonEmptyRows.slice(1).map(line)].join("\n");
};

async function readSharedStrings(entry: FileEntry | undefined, signal: AbortSignal | undefined): Promise<string[]> {
  if (!entry) return [];
  const strings: string[] = [];
  let current: string | undefined;
  let inText = false;
  let skipPhonetic = 0;
  await readXml(entry, signal, {
    root: "sst",
    open(tag) {
      if (skipPhonetic) { skipPhonetic++; return; }
      if (tag.local === "rPh") { skipPhonetic = 1; return; }
      if (tag.local === "si") current = "";
      if (current !== undefined && tag.local === "t") inText = true;
    },
    text(value) {
      if (inText && current !== undefined && !skipPhonetic) current += value;
    },
    close(tag) {
      if (skipPhonetic) { skipPhonetic--; return; }
      if (tag.local === "t") inText = false;
      if (tag.local === "si" && current !== undefined) {
        strings.push(current);
        current = undefined;
      }
    },
  });
  return strings;
}

async function readWorksheet(entry: FileEntry | undefined, sharedStrings: string[], signal: AbortSignal | undefined): Promise<string> {
  const rows: string[][] = [];
  let row: string[] | undefined;
  let nextCol = 0;
  let cellCol = 0;
  let cellType = "";
  let cellValue = "";
  let inValue = false;
  let inInlineStr = false;
  let skipPhonetic = 0;

  await readXml(entry, signal, {
    root: "worksheet",
    open(tag) {
      if (skipPhonetic) { skipPhonetic++; return; }
      if (tag.local === "rPh") { skipPhonetic = 1; return; }
      if (tag.local === "row") {
        row = [];
        nextCol = 0;
      }
      if (!row) return;
      if (tag.local === "c") {
        cellCol = columnIndexFromCellRef(attribute(tag, "r"), nextCol);
        nextCol = cellCol + 1;
        cellType = attribute(tag, "t") ?? "";
        cellValue = "";
      }
      if (tag.local === "v") inValue = true;
      if (tag.local === "is") inInlineStr = true;
      if (inInlineStr && tag.local === "t") inValue = true;
    },
    text(value) {
      if (inValue && !skipPhonetic) cellValue += value;
    },
    close(tag) {
      if (skipPhonetic) { skipPhonetic--; return; }
      if (tag.local === "v" || tag.local === "t") inValue = false;
      if (tag.local === "is") inInlineStr = false;
      if (tag.local === "c" && row) {
        if (cellCol < MAX_SHEET_COLUMNS) {
          let resolved = cellValue;
          if (cellType === "s") {
            const idx = Number(cellValue.trim());
            resolved = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx]! : "";
          } else if (cellType === "b") {
            resolved = cellValue.trim() === "1" ? "TRUE" : cellValue.trim() === "0" ? "FALSE" : cellValue;
          }
          while (row.length <= cellCol) row.push("");
          row[cellCol] = escapeCell(resolved);
        }
      }
      if (tag.local === "row" && row) {
        if (row.some(item => item.length > 0)) rows.push(row);
        row = undefined;
      }
    },
  });

  return renderTable(rows);
}

export async function extractXlsxMarkdownFromBytes(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  const reader = new ZipReader(new Uint8ArrayReader(bytes), { useWebWorkers: false });
  const parts: Parts = new Map();
  try {
    for await (const entry of reader.getEntriesGenerator()) {
      signal?.throwIfAborted();
      if (entry.directory) continue;
      const name = normalPath(entry.filename);
      if (entry.encrypted || parts.has(name) || (entry.unixMode && (entry.unixMode & 0xf000) === 0xa000)) invalid();
      parts.set(name, entry);
    }

    const root = await readRelations(parts, "", signal);
    const main = [...root.values()].find(rel => rel.type === "officeDocument");
    if (!main) invalid();
    const workbookPath = partPath("", main!);
    await checkWorkbookType(parts, workbookPath, signal);
    const wbRelations = await readRelations(parts, workbookPath, signal);

    const sharedRel = [...wbRelations.values()].find(rel => rel.type === "sharedStrings" && !rel.external);
    const sharedStrings = await readSharedStrings(sharedRel ? parts.get(partPath(workbookPath, sharedRel)) : undefined, signal);

    const sheets: Array<{ name: string; relId: string }> = [];
    await readXml(parts.get(workbookPath), signal, {
      root: "workbook",
      open(tag) {
        if (tag.local !== "sheet") return;
        const state = attribute(tag, "state");
        if (state === "veryHidden") return;
        const name = (attribute(tag, "name") ?? "").trim() || `Sheet ${sheets.length + 1}`;
        const relId = Object.values(tag.attributes).find(attr => attr.local === "id" && attr.uri !== "")?.value
          ?? Object.values(tag.attributes).find(attr => attr.name.endsWith(":id"))?.value
          ?? "";
        if (relId) sheets.push({ name, relId });
      },
    });

    const sections: string[] = [];
    for (const sheet of sheets) {
      signal?.throwIfAborted();
      const rel = wbRelations.get(sheet.relId);
      if (!rel || rel.external || rel.type !== "worksheet") continue;
      const sheetEntry = parts.get(partPath(workbookPath, rel));
      if (!sheetEntry) continue;
      const table = await readWorksheet(sheetEntry, sharedStrings, signal);
      if (table) sections.push(`## ${sheet.name}\n\n${table}`);
    }
    return sections.join("\n\n").trim();
  } finally {
    await reader.close().catch(() => {});
  }
}
