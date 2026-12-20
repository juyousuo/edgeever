import { BlobReader, Uint8ArrayReader, ZipReader, type FileEntry } from "@zip.js/zip.js/index-native.js";
import sax, { type QualifiedTag } from "sax";
import { detectPublishImageMimeType, PUBLISH_IMAGE_EXTENSIONS } from "../publish-image";
import { invalidImportResourceSize } from "./metadata";
import { findImportReferences } from "./references";
import { addIssue, basename, dirname, normalPath, zipEntryBytes, type ImportSources } from "./sources";
import type { ImportIndex, ImportResource, SourceEntry } from "./types";

type Parts = Map<string, FileEntry>;
type Relation = { type: string; target: string; external: boolean };

const PRESENTATION_MAIN_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
  "application/vnd.openxmlformats-officedocument.presentationml.slideshow.main+xml",
]);

const attribute = (tag: QualifiedTag, name: string) =>
  Object.values(tag.attributes).find(attr => attr.local === name)?.value;

const invalid = (): never => {
  throw new Error("invalidPptx");
};

const literal = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\\`*_[\]!#|~$]/g, "\\$&");

function paragraphMarkdown(value: string, inTable: boolean) {
  return value.trim()
    .replace(/(?:(?:https?|ftp):\/\/|www\.)\S+/gi, url =>
      url.includes("\\") || url.includes("![image](") || url.includes("&amp;")
        ? url.replace(/[:.]/, "\\$&") : url)
    .replace(/^([ \t]*)([-+=])/gm, "$1\\$2")
    .replace(/^([ \t]*\d+)([.)])(?=\s)/gm, "$1\\$2")
    .replace(/\r\n?|\n/g, inTable ? "<br>" : "  \n");
}

const tableMarkdown = (rows: string[][]) => {
  const width = rows.reduce((n, row) => Math.max(n, row.length), 0);
  if (!width) return "";
  const line = (row: string[]) => {
    const padded = [...row];
    while (padded.length < width) padded.push("");
    return `| ${padded.join(" | ")} |`;
  };
  return [line(rows[0]!), line(Array<string>(width).fill("---")), ...rows.slice(1).map(line)].join("\n");
};

async function readXml(entry: FileEntry | undefined, signal: AbortSignal | undefined, handlers: {
  root: string;
  open: (tag: QualifiedTag) => void;
  text?: (value: string) => void;
  close?: (tag: QualifiedTag) => void;
}) {
  if (!entry) throw new Error("invalidPptx");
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
      if (!id || !target || !type || relations.has(id)) throw new Error("invalidPptx");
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

async function checkPresentationType(parts: Parts, path: string, signal: AbortSignal | undefined) {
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
  if (!PRESENTATION_MAIN_TYPES.has(override ?? fallback ?? "")) invalid();
}

async function readSlideIds(entry: FileEntry | undefined, signal: AbortSignal | undefined): Promise<string[]> {
  const ids: string[] = [];
  let inList = false;
  await readXml(entry, signal, {
    root: "presentation",
    open(tag) {
      if (tag.local === "sldIdLst") inList = true;
      else if (inList && tag.local === "sldId") {
        const id = attribute(tag, "id");
        // In presentationML `<p:sldId id="256" r:id="rId2"/>`, r:id is namespace-qualified.
        const relId = Object.values(tag.attributes).find(attr => attr.local === "id" && attr.uri !== "")?.value
          ?? Object.values(tag.attributes).find(attr => attr.name.endsWith(":id"))?.value
          ?? id;
        if (relId) ids.push(relId);
      }
    },
    close(tag) {
      if (tag.local === "sldIdLst") inList = false;
    },
  });
  return ids;
}

type ParagraphState = {
  value: string;
  level: number;
  bullet: "none" | "char" | "num" | "auto";
};

async function readNotesSlide(entry: FileEntry | undefined, signal: AbortSignal | undefined, escapeMarkdown: boolean): Promise<string[]> {
  if (!entry) return [];
  const notes: string[] = [];
  let inSp = false;
  let placeholderType = "";
  let paragraph: ParagraphState | undefined;
  let inText = false;
  let skip = 0;

  await readXml(entry, signal, {
    root: "notes",
    open(tag) {
      if (skip) { skip++; return; }
      const name = tag.local;
      if (name === "Fallback") { skip = 1; return; }
      if (name === "sp") {
        inSp = true;
        placeholderType = "";
      }
      if (!inSp) return;
      if (name === "ph") {
        placeholderType = attribute(tag, "type") ?? "body";
      }
      if (placeholderType !== "body") return;
      if (name === "p") paragraph = { value: "", level: 0, bullet: "auto" };
      if (!paragraph) return;
      if (name === "t") inText = true;
      if (name === "br") paragraph.value += "\n";
      if (name === "tab") paragraph.value += "\t";
    },
    text(value) {
      if (inText && paragraph && !skip) {
        paragraph.value += escapeMarkdown ? literal(value) : value;
      }
    },
    close(tag) {
      if (skip) { skip--; return; }
      const name = tag.local;
      if (name === "t") inText = false;
      if (name === "p" && paragraph) {
        const raw = paragraph.value.trim();
        paragraph = undefined;
        if (raw) {
          const formatted = escapeMarkdown ? paragraphMarkdown(raw, false) : raw.replace(/\r\n?|\n/g, " ");
          if (formatted) notes.push(formatted);
        }
      }
      if (name === "sp") {
        inSp = false;
        placeholderType = "";
      }
    },
  });
  return notes;
}

async function readSlideContent(
  entry: FileEntry | undefined,
  slideNumber: number,
  onImage: (id: string, alt: string) => string,
  warnings: Set<string>,
  signal: AbortSignal | undefined,
  escapeMarkdown: boolean,
  speakerNotes: string[],
): Promise<string> {
  let title = "";
  const blocks: string[] = [];

  let skip = 0;
  let shapeDepth = 0;
  let placeholderType = "";
  let inPic = false;
  let picAlt = "";
  let picEmitted = false;
  let paragraph: ParagraphState | undefined;
  let shapeLines: string[] = [];
  let inText = false;

  let table: string[][] | undefined;
  let row: string[] | undefined;
  let cell: string[] | undefined;
  let skipMergedCell = false;

  const formatText = (raw: string, inTable: boolean) => {
    if (!escapeMarkdown) {
      const cleaned = raw.trim().replace(/\r\n?|\n/g, inTable ? "<br>" : "\n");
      return inTable ? cleaned.replaceAll("|", "\\|") : cleaned;
    }
    return paragraphMarkdown(raw, inTable);
  };

  await readXml(entry, signal, {
    root: "sld",
    open(tag) {
      if (skip) { skip++; return; }
      const name = tag.local;
      if (name === "Fallback") { skip = 1; return; }
      if (["AlternateContent", "chart", "relIds", "oleObj", "oMath", "math"].includes(name)) {
        warnings.add("pptxComplex");
      }

      if (name === "sp") {
        shapeDepth++;
        if (shapeDepth === 1) {
          placeholderType = "";
          shapeLines = [];
        }
      }
      if (shapeDepth === 1 && name === "ph") {
        placeholderType = attribute(tag, "type") ?? "";
      }

      if (name === "pic") {
        inPic = true;
        picAlt = "";
        picEmitted = false;
      }
      if (inPic && name === "cNvPr") {
        picAlt = (attribute(tag, "descr") || attribute(tag, "title") || "").trim();
      }
      if (inPic && !picEmitted && name === "blip") {
        const id = attribute(tag, "embed") ?? attribute(tag, "link");
        if (id) {
          const rendered = onImage(id, picAlt);
          if (rendered) {
            if (cell) cell.push(rendered);
            else blocks.push(rendered);
          }
          picEmitted = true;
        }
      }

      if (name === "tbl") {
        table = [];
      }
      if (table && name === "tr") {
        row = [];
      }
      if (table && row && name === "tc") {
        const hMerge = attribute(tag, "hMerge");
        const vMerge = attribute(tag, "vMerge");
        const gridSpan = Number(attribute(tag, "gridSpan") ?? "1");
        const rowSpan = Number(attribute(tag, "rowSpan") ?? "1");
        if (hMerge || vMerge || gridSpan > 1 || rowSpan > 1) {
          warnings.add("pptxComplex");
        }
        skipMergedCell = hMerge === "1" || hMerge === "true" || vMerge === "1" || vMerge === "true";
        cell = [];
      }

      if (name === "p" && (shapeDepth > 0 || cell)) {
        paragraph = { value: "", level: 0, bullet: "auto" };
      }
      if (!paragraph) return;
      if (name === "pPr") {
        const lvl = Number(attribute(tag, "lvl") ?? "0");
        if (Number.isInteger(lvl) && lvl >= 0 && lvl <= 8) paragraph.level = lvl;
      }
      if (name === "buNone") paragraph.bullet = "none";
      if (name === "buChar") paragraph.bullet = "char";
      if (name === "buAutoNum") paragraph.bullet = "num";
      if (name === "t") inText = true;
      if (name === "br") paragraph.value += "\n";
      if (name === "tab") paragraph.value += "\t";
    },
    text(value) {
      if (inText && paragraph && !skip) {
        paragraph.value += escapeMarkdown ? literal(value) : value;
      }
    },
    close(tag) {
      if (skip) { skip--; return; }
      const name = tag.local;
      if (name === "t") inText = false;
      if (name === "p" && paragraph) {
        const current = paragraph;
        paragraph = undefined;
        if (placeholderType === "sldNum") return;
        const content = formatText(current.value, Boolean(cell));
        if (!content) return;
        if (cell) {
          if (!skipMergedCell) cell.push(content);
          return;
        }
        const isTitle = placeholderType === "title" || placeholderType === "ctrTitle";
        if (isTitle) {
          const singleLine = content.replace(/\s* {2}\n\s*/g, " ").replace(/\s*\n\s*/g, " ").trim();
          if (!title) title = singleLine;
          else shapeLines.push(`### ${singleLine}`);
          return;
        }
        const indent = "  ".repeat(Math.min(4, current.level));
        if (current.bullet === "num") {
          shapeLines.push(`${indent}1. ${content.replace(/  \n/g, `\n${indent}   `)}`);
        } else if (current.bullet === "char" || (current.level > 0 && current.bullet !== "none" && placeholderType !== "subTitle")) {
          shapeLines.push(`${indent}- ${content.replace(/  \n/g, `\n${indent}  `)}`);
        } else {
          shapeLines.push(content);
        }
      }
      if (name === "sp" && shapeDepth > 0) {
        shapeDepth--;
        if (shapeDepth === 0) {
          if (shapeLines.length) {
            const isList = shapeLines.every(line => /^\s*(?:-|\d+\.)\s/.test(line));
            blocks.push(shapeLines.join(isList ? "\n" : "\n\n"));
          }
          shapeLines = [];
          placeholderType = "";
        }
      }
      if (name === "pic") {
        inPic = false;
        picAlt = "";
        picEmitted = false;
      }
      if (name === "tc" && cell && row) {
        row.push(skipMergedCell ? "" : cell.join("<br>"));
        cell = undefined;
        skipMergedCell = false;
      }
      if (name === "tr" && row && table) {
        if (row.some(item => item.length > 0)) table.push(row);
        row = undefined;
      }
      if (name === "tbl" && table) {
        const rendered = tableMarkdown(table);
        if (rendered) blocks.push(rendered);
        table = undefined;
      }
    },
  });

  if (speakerNotes.length > 0) {
    blocks.push(speakerNotes.map(note => `> ${note.replace(/\n/g, "\n> ")}`).join("\n>\n"));
  }

  if (!title && blocks.length === 0) return "";
  const heading = `## ${title || `Slide ${slideNumber}`}`;
  return [heading, ...blocks].join("\n\n").trim();
}

async function imageType(entry: FileEntry, signal: AbortSignal | undefined) {
  if (invalidImportResourceSize({ mimeType: "image/*", byteSize: entry.uncompressedSize })) throw new Error("resourceSize");
  const header = new Uint8Array(Math.min(64, entry.uncompressedSize));
  let size = 0;
  for await (const chunk of zipEntryBytes(entry, signal, true)) {
    if (size < header.length) header.set(chunk.subarray(0, header.length - size), size);
    size += chunk.length;
  }
  const mime = detectPublishImageMimeType(header);
  if (!mime || size !== entry.uncompressedSize) throw new Error("invalidPptxImage");
  return mime;
}

async function parsePptxParts(
  parts: Parts,
  onSlideImage: (slidePath: string, slideRels: Map<string, Relation>, relId: string, alt: string, warnings: Set<string>) => string,
  escapeMarkdown: boolean,
  warnings: Set<string>,
  signal: AbortSignal | undefined,
): Promise<string> {
  const root = await readRelations(parts, "", signal);
  const main = [...root.values()].find(rel => rel.type === "officeDocument");
  if (!main) invalid();
  const presentationPath = partPath("", main!);
  await checkPresentationType(parts, presentationPath, signal);
  const presRelations = await readRelations(parts, presentationPath, signal);
  const slideRelIds = await readSlideIds(parts.get(presentationPath), signal);

  const slidePaths: string[] = [];
  for (const relId of slideRelIds) {
    const rel = presRelations.get(relId);
    if (!rel || rel.type !== "slide") throw new Error("invalidPptx");
    slidePaths.push(partPath(presentationPath, rel));
  }

  const sections: string[] = [];
  for (const [idx, slidePath] of slidePaths.entries()) {
    signal?.throwIfAborted();
    if (!parts.has(slidePath)) invalid();
    const slideRels = await readRelations(parts, slidePath, signal);
    const notesRel = [...slideRels.values()].find(rel => rel.type === "notesSlide" && !rel.external);
    const notesEntry = notesRel ? parts.get(partPath(slidePath, notesRel)) : undefined;
    const speakerNotes = await readNotesSlide(notesEntry, signal, escapeMarkdown);
    const section = await readSlideContent(
      parts.get(slidePath),
      idx + 1,
      (relId, alt) => onSlideImage(slidePath, slideRels, relId, alt, warnings),
      warnings,
      signal,
      escapeMarkdown,
      speakerNotes,
    );
    if (section) sections.push(section);
  }
  return sections.join(sections.length > 1 ? "\n\n---\n\n" : "\n\n").trim();
}

export async function readPptx(fileIndex: number, sources: ImportSources, index: ImportIndex, signal?: AbortSignal) {
  const { file, path } = sources.files[fileIndex]!;
  const entryKey = `pptx:${fileIndex}`;
  const warnings = new Set<string>();
  try {
    if (!/\.pptx$/i.test(path)) invalid();
    const { reader, entries: parts } = sources.openZip(new BlobReader(file), fileIndex);
    for await (const entry of reader.getEntriesGenerator()) {
      signal?.throwIfAborted();
      if (entry.directory) continue;
      const name = normalPath(entry.filename);
      if (entry.encrypted || parts.has(name) || (entry.unixMode && (entry.unixMode & 0xf000) === 0xa000)) invalid();
      parts.set(name, entry);
    }

    const images = new Map<string, string>();
    const occurrences: string[] = [];
    const contentMarkdown = await parsePptxParts(
      parts,
      (slidePath, slideRels, relId, _alt, warn) => {
        const rel = slideRels.get(relId);
        if (!rel || rel.type !== "image") throw new Error("missingResource");
        if (rel.external) {
          warn.add("pptxExternalImage");
          return "";
        }
        const name = partPath(slidePath, rel);
        if (!parts.has(name)) throw new Error("missingResource");
        const key = images.get(name) ?? `${entryKey}:${images.size}`;
        images.set(name, key);
        occurrences.push(key);
        return `![image](${key})`;
      },
      true,
      warnings,
      signal,
    );

    for (const warning of warnings) await addIssue(index, warning, path, "warning");
    if (!contentMarkdown) throw new Error("noNotes");
    const references = images.size
      ? findImportReferences(contentMarkdown).filter(ref => ref.image).map(ref => ({ ...ref, resourceKey: ref.href }))
      : [];
    if (references.length !== occurrences.length || references.some((ref, i) => ref.href !== occurrences[i])) {
      throw new Error("invalidPptxImage");
    }

    const resources: ImportResource[] = [];
    for (const [name, key] of images) {
      const entry = parts.get(name)!;
      const mimeType = await imageType(entry, signal);
      const filename = `image-${resources.length + 1}.${PUBLISH_IMAGE_EXTENSIONS[mimeType]}`;
      const size = entry.uncompressedSize;
      await index.put<SourceEntry>("entry", key, { key, path: name, size, fileIndex, archivePath: name });
      resources.push({ key, entryKey: key, filename, mimeType, byteSize: size });
    }
    return { entryKey, contentMarkdown, resources, references };
  } catch (error) {
    signal?.throwIfAborted();
    const code = error instanceof Error && ["missingResource", "resourceSize", "noNotes", "invalidPptxImage"].includes(error.message)
      ? error.message
      : "invalidPptx";
    await addIssue(index, code, path);
  }
}

export async function extractPptxMarkdownFromBytes(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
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
    const warnings = new Set<string>();
    return await parsePptxParts(
      parts,
      (_slidePath, slideRels, relId, alt) => {
        const rel = slideRels.get(relId);
        if (!rel || rel.external) return "";
        return alt ? `[Image: ${alt.replace(/[\r\n\]]+/g, " ").trim()}]` : "";
      },
      false,
      warnings,
      signal,
    );
  } finally {
    await reader.close().catch(() => {});
  }
}
