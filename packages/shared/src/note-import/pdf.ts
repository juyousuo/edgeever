import { addIssue, type ImportSources } from "./sources";
import type { ImportIndex, ImportOptions } from "./types";

const MAX_DECOMPRESSED_TOTAL_BYTES = 32 * 1024 * 1024;
const latin1Decoder = new TextDecoder("latin1");

const WIN_ANSI_EXTRAS: Record<number, string> = {
  0x80: "€", 0x82: "‚", 0x83: "ƒ", 0x84: "„", 0x85: "…", 0x86: "†", 0x87: "‡",
  0x88: "ˆ", 0x89: "‰", 0x8a: "Š", 0x8b: "‹", 0x8c: "Œ", 0x8e: "Ž",
  0x91: "‘", 0x92: "’", 0x93: "“", 0x94: "”", 0x95: "•", 0x96: "–", 0x97: "—",
  0x98: "˜", 0x99: "™", 0x9a: "š", 0x9b: "›", 0x9c: "œ", 0x9e: "ž", 0x9f: "Ÿ",
};

const literal = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\\`*_[\]!#|~$]/g, "\\$&");

function paragraphMarkdown(value: string) {
  return value.trim()
    .replace(/(?:(?:https?|ftp):\/\/|www\.)\S+/gi, url =>
      url.includes("\\") || url.includes("&amp;") ? url.replace(/[:.]/, "\\$&") : url)
    .replace(/^([ \t]*)([-+=])/gm, "$1\\$2")
    .replace(/^([ \t]*\d+)([.)])(?=\s)/gm, "$1\\$2")
    .replace(/\r\n?|\n/g, "  \n");
}

const isCjkChar = (ch: string | undefined): boolean => {
  if (!ch) return false;
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x20000 && code <= 0x2fa1f)
  );
};

async function inflateStreamBytes(input: Uint8Array, budget: { remaining: number }, signal?: AbortSignal): Promise<Uint8Array> {
  const tryFormat = async (format: "deflate" | "deflate-raw"): Promise<Uint8Array> => {
    const ds = new DecompressionStream(format);
    const writer = ds.writable.getWriter();
    const reader = ds.readable.getReader();
    const writePromise = writer.write(new Uint8Array(input))
      .then(() => writer.close())
      .catch(() => undefined);
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        budget.remaining -= value.byteLength;
        if (budget.remaining < 0) throw new Error("invalidPdf");
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      await writePromise;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  };

  try {
    return await tryFormat("deflate");
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || error.message === "invalidPdf")) throw error;
    return await tryFormat("deflate-raw");
  }
}

function applyPngUpPredictor(data: Uint8Array, columns: number): Uint8Array {
  const rowBytes = columns + 1;
  if (columns <= 0 || data.byteLength < rowBytes) return data;
  const rows = Math.floor(data.byteLength / rowBytes);
  const out = new Uint8Array(rows * columns);
  for (let r = 0; r < rows; r++) {
    const filter = data[r * rowBytes]!;
    const srcOffset = r * rowBytes + 1;
    const dstOffset = r * columns;
    const prevOffset = (r - 1) * columns;
    for (let c = 0; c < columns; c++) {
      const raw = data[srcOffset + c]!;
      const left = c > 0 ? out[dstOffset + c - 1]! : 0;
      const up = r > 0 ? out[prevOffset + c]! : 0;
      const upLeft = r > 0 && c > 0 ? out[prevOffset + c - 1]! : 0;
      let val = raw;
      if (filter === 1) val = (raw + left) & 0xff;
      else if (filter === 2) val = (raw + up) & 0xff;
      else if (filter === 3) val = (raw + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pr = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        val = (raw + pr) & 0xff;
      }
      out[dstOffset + c] = val;
    }
  }
  return out;
}

type PdfObject = {
  dict: string;
  stream?: Uint8Array;
};

function extractBalancedDict(source: string, startIndex = 0): string {
  const open = source.indexOf("<<", startIndex);
  if (open === -1) return source.slice(startIndex).trim();
  let depth = 0;
  let i = open;
  while (i < source.length) {
    if (source[i] === "(") {
      let pDepth = 1;
      i++;
      while (i < source.length && pDepth > 0) {
        if (source[i] === "\\") i += 2;
        else {
          if (source[i] === "(") pDepth++;
          else if (source[i] === ")") pDepth--;
          i++;
        }
      }
      continue;
    }
    if (source[i] === "<" && source[i + 1] === "<") {
      depth++;
      i += 2;
      continue;
    }
    if (source[i] === ">" && source[i + 1] === ">") {
      depth--;
      i += 2;
      if (depth === 0) return source.slice(open, i);
      continue;
    }
    i++;
  }
  return source.slice(open);
}

function stripTopLevelNestedDicts(dict: string): string {
  const inner = dict.startsWith("<<") && dict.endsWith(">>") ? dict.slice(2, -2) : dict;
  let out = "";
  let depth = 0;
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === "<" && inner[i + 1] === "<") {
      depth++;
      if (depth === 1) out += " <<>> ";
      i += 2;
      continue;
    }
    if (inner[i] === ">" && inner[i + 1] === ">") {
      depth = Math.max(0, depth - 1);
      i += 2;
      continue;
    }
    if (depth === 0) out += inner[i];
    i++;
  }
  return out;
}

function dictSubValue(dict: string, key: string): string | undefined {
  const inner = dict.startsWith("<<") && dict.endsWith(">>") ? dict.slice(2, -2) : dict;
  let depth = 0;
  let bracketDepth = 0;
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === "(") {
      let pDepth = 1;
      i++;
      while (i < inner.length && pDepth > 0) {
        if (inner[i] === "\\") i += 2;
        else {
          if (inner[i] === "(") pDepth++;
          else if (inner[i] === ")") pDepth--;
          i++;
        }
      }
      continue;
    }
    if (inner[i] === "<" && inner[i + 1] === "<") { depth++; i += 2; continue; }
    if (inner[i] === ">" && inner[i + 1] === ">") { depth = Math.max(0, depth - 1); i += 2; continue; }
    if (inner[i] === "[") { bracketDepth++; i++; continue; }
    if (inner[i] === "]") { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }
    if (depth === 0 && bracketDepth === 0 && inner[i] === "/") {
      const match = /^\/([A-Za-z0-9_.+-]+)/.exec(inner.slice(i));
      if (match) {
        const name = match[1]!;
        i += match[0].length;
        if (name === key) {
          while (i < inner.length && /\s/.test(inner[i]!)) i++;
          if (inner[i] === "<" && inner[i + 1] === "<") return extractBalancedDict(inner, i);
          if (inner[i] === "[") {
            let b = 1;
            const start = i++;
            while (i < inner.length && b > 0) {
              if (inner[i] === "[") b++;
              else if (inner[i] === "]") b--;
              i++;
            }
            return inner.slice(start, i);
          }
          const refMatch = /^(\d+\s+\d+\s+R)\b/.exec(inner.slice(i));
          if (refMatch) return refMatch[1];
          const tokenMatch = /^(\/[^\s/<>[\]()]+|[^\s/<>[\]()]+)/.exec(inner.slice(i));
          return tokenMatch?.[1];
        }
        continue;
      }
    }
    i++;
  }
  return undefined;
}

function parseRefs(value: string | undefined): number[] {
  if (!value) return [];
  return [...value.matchAll(/(\d+)\s+\d+\s+R\b/g)].map(match => Number(match[1]));
}

async function decodePdfStream(
  obj: PdfObject,
  objects: Map<number, PdfObject>,
  budget: { remaining: number },
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!obj.stream) return new Uint8Array(0);
  let filter = dictSubValue(obj.dict, "Filter") ?? "";
  const filterRef = /^(\d+)\s+\d+\s+R$/.exec(filter.trim());
  if (filterRef) filter = objects.get(Number(filterRef[1]))?.dict ?? "";
  if (!filter || filter === "/Identity") return obj.stream;
  if (filter.includes("/FlateDecode")) {
    let raw = await inflateStreamBytes(obj.stream, budget, signal);
    const parmsRaw = dictSubValue(obj.dict, "DecodeParms");
    const parms = parmsRaw && /^\d+\s+\d+\s+R$/.test(parmsRaw)
      ? objects.get(Number(parmsRaw.split(/\s+/)[0]))?.dict
      : parmsRaw;
    if (parms) {
      const predictor = Number(dictSubValue(parms, "Predictor") ?? "1");
      const columns = Number(dictSubValue(parms, "Columns") ?? "0");
      if (predictor >= 10 && columns > 0) {
        raw = applyPngUpPredictor(raw, columns);
      }
    }
    return raw;
  }
  return obj.stream;
}

function decodeHexToUnicode(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  if (!clean) return "";
  if (clean.length <= 2) {
    const code = Number.parseInt(clean, 16);
    return Number.isNaN(code) ? "" : String.fromCharCode(code);
  }
  const padded = clean.length % 4 === 0 ? clean : clean.padStart(Math.ceil(clean.length / 4) * 4, "0");
  let out = "";
  for (let i = 0; i < padded.length; i += 4) {
    const unit = Number.parseInt(padded.slice(i, i + 4), 16);
    if (!Number.isNaN(unit)) out += String.fromCharCode(unit);
  }
  return out;
}

type FontDecoder = {
  twoByte: boolean;
  cmap: Map<number, string>;
};

function parseToUnicodeCMap(cmapText: string, defaultTwoByte: boolean): FontDecoder {
  const cmap = new Map<number, string>();
  let twoByte = defaultTwoByte;

  for (const block of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    const pairs = [...block[1]!.matchAll(/<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>/g)];
    for (const pair of pairs) {
      const srcHex = pair[1]!.replace(/\s+/g, "");
      if (srcHex.length > 2) twoByte = true;
      const code = Number.parseInt(srcHex, 16);
      const dst = decodeHexToUnicode(pair[2]!);
      if (!Number.isNaN(code) && dst) cmap.set(code, dst);
    }
  }

  for (const block of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const body = block[1]!;
    const regex = /<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>\s*(?:<([0-9A-Fa-f\s]+)>|\[([\s\S]*?)\])/g;
    for (const match of body.matchAll(regex)) {
      const loHex = match[1]!.replace(/\s+/g, "");
      const hiHex = match[2]!.replace(/\s+/g, "");
      if (loHex.length > 2 || hiHex.length > 2) twoByte = true;
      const lo = Number.parseInt(loHex, 16);
      const hi = Number.parseInt(hiHex, 16);
      if (Number.isNaN(lo) || Number.isNaN(hi) || hi < lo || hi - lo > 65535) continue;
      if (match[3] !== undefined) {
        const baseStr = decodeHexToUnicode(match[3]);
        if (!baseStr) continue;
        const prefix = baseStr.slice(0, -1);
        const startCode = baseStr.charCodeAt(baseStr.length - 1);
        for (let code = lo; code <= hi; code++) {
          cmap.set(code, prefix + String.fromCharCode(startCode + (code - lo)));
        }
      } else if (match[4] !== undefined) {
        const items = [...match[4].matchAll(/<([0-9A-Fa-f\s]+)>/g)];
        for (let idx = 0; idx < items.length && lo + idx <= hi; idx++) {
          const dst = decodeHexToUnicode(items[idx]![1]!);
          if (dst) cmap.set(lo + idx, dst);
        }
      }
    }
  }

  return { twoByte, cmap };
}

function decodePdfStringBytes(bytes: Uint8Array, font: FontDecoder | undefined): string {
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.byteLength; i += 2) {
      out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
    return out;
  }

  if (font && (font.cmap.size > 0 || font.twoByte)) {
    let out = "";
    if (font.twoByte) {
      for (let i = 0; i < bytes.byteLength; i += 2) {
        if (i + 1 < bytes.byteLength) {
          const code = (bytes[i]! << 8) | bytes[i + 1]!;
          const mapped = font.cmap.get(code);
          if (mapped !== undefined) {
            out += mapped;
          } else if (code >= 0x20 && code <= 0x7e) {
            out += String.fromCharCode(code);
          }
        }
      }
      return out;
    }
    for (const byte of bytes) {
      const mapped = font.cmap.get(byte);
      if (mapped !== undefined) out += mapped;
      else if (WIN_ANSI_EXTRAS[byte]) out += WIN_ANSI_EXTRAS[byte]!;
      else if (byte >= 0x20 || byte === 0x09 || byte === 0x0a) out += String.fromCharCode(byte);
    }
    return out;
  }

  let out = "";
  for (const byte of bytes) {
    if (WIN_ANSI_EXTRAS[byte]) out += WIN_ANSI_EXTRAS[byte]!;
    else if (byte >= 0x20 || byte === 0x09 || byte === 0x0a) out += String.fromCharCode(byte);
  }
  return out;
}

type PdfToken =
  | { kind: "str"; bytes: Uint8Array }
  | { kind: "num"; value: number }
  | { kind: "name"; value: string }
  | { kind: "array"; items: PdfToken[] }
  | { kind: "op"; value: string };

function tokenizeContentStream(source: string): PdfToken[] {
  const tokens: PdfToken[] = [];
  const stack: PdfToken[][] = [tokens];
  let i = 0;
  const push = (tok: PdfToken) => stack[stack.length - 1]!.push(tok);

  while (i < source.length) {
    const ch = source[i]!;
    if (ch <= " ") { i++; continue; }
    if (ch === "%") {
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") i++;
      continue;
    }
    if (ch === "(") {
      i++;
      const bytes: number[] = [];
      let depth = 1;
      while (i < source.length && depth > 0) {
        const c = source[i]!;
        if (c === "\\") {
          i++;
          if (i >= source.length) break;
          const esc = source[i]!;
          if (esc >= "0" && esc <= "7") {
            let oct = esc;
            i++;
            for (let k = 0; k < 2 && i < source.length && source[i]! >= "0" && source[i]! <= "7"; k++, i++) {
              oct += source[i]!;
            }
            bytes.push(Number.parseInt(oct, 8) & 0xff);
            continue;
          }
          if (esc === "\r") {
            i++;
            if (source[i] === "\n") i++;
            continue;
          }
          if (esc === "\n") { i++; continue; }
          const map: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12 };
          bytes.push(map[esc] ?? esc.charCodeAt(0));
          i++;
          continue;
        }
        if (c === "(") { depth++; bytes.push(40); i++; continue; }
        if (c === ")") {
          depth--;
          if (depth > 0) bytes.push(41);
          i++;
          continue;
        }
        bytes.push(c.charCodeAt(0) & 0xff);
        i++;
      }
      push({ kind: "str", bytes: new Uint8Array(bytes) });
      continue;
    }
    if (ch === "<" && source[i + 1] === "<") {
      // Skip dictionary literals (such as marked-content BDC properties); watch for BI...EI inline images
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        if (source[i] === "<" && source[i + 1] === "<") { depth++; i += 2; }
        else if (source[i] === ">" && source[i + 1] === ">") { depth--; i += 2; }
        else i++;
      }
      continue;
    }
    if (ch === "<") {
      i++;
      let hex = "";
      while (i < source.length && source[i] !== ">") {
        const c = source[i]!;
        if ((c >= "0" && c <= "9") || (c >= "a" && c <= "f") || (c >= "A" && c <= "F")) hex += c;
        i++;
      }
      if (source[i] === ">") i++;
      if (hex.length % 2 === 1) hex += "0";
      const out = new Uint8Array(hex.length / 2);
      for (let k = 0; k < out.length; k++) out[k] = Number.parseInt(hex.slice(k * 2, k * 2 + 2), 16);
      push({ kind: "str", bytes: out });
      continue;
    }
    if (ch === "[") {
      const arr: PdfToken[] = [];
      push({ kind: "array", items: arr });
      stack.push(arr);
      i++;
      continue;
    }
    if (ch === "]") {
      if (stack.length > 1) stack.pop();
      i++;
      continue;
    }
    if (ch === "/") {
      i++;
      const start = i;
      while (i < source.length && !/[\s/<>[\]()]/.test(source[i]!)) i++;
      push({ kind: "name", value: source.slice(start, i) });
      continue;
    }
    const start = i;
    while (i < source.length && !/[\s/<>[\]()]/.test(source[i]!)) i++;
    const word = source.slice(start, i);
    if (word === "BI") {
      // Skip inline image data through whitespace-delimited EI
      const eiMatch = /[\s]EI(?=[\s/<>[\]()]|$)/.exec(source.slice(i));
      i = eiMatch ? i + eiMatch.index + eiMatch[0].length : source.length;
      continue;
    }
    const num = Number(word);
    if (!Number.isNaN(num) && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
      push({ kind: "num", value: num });
    } else {
      push({ kind: "op", value: word });
    }
  }
  return tokens;
}

function appendSmartText(currentLine: string, piece: string, gapHint: boolean): string {
  if (!piece) return currentLine;
  if (!currentLine) return piece;
  if (gapHint && !/\s$/.test(currentLine) && !/^\s/.test(piece)) {
    const prevLast = currentLine.at(-1);
    const nextFirst = piece[0];
    if (!isCjkChar(prevLast) && !isCjkChar(nextFirst)) {
      return `${currentLine} ${piece}`;
    }
  }
  return currentLine + piece;
}

function extractTextFromContentTokens(
  tokens: PdfToken[],
  fonts: Map<string, FontDecoder>,
  xobjects: Map<string, PdfToken[]>,
  depth = 0,
): string[] {
  const lines: string[] = [];
  let currentLine = "";
  let activeFont: FontDecoder | undefined;
  let lastY: number | undefined;
  const operands: PdfToken[] = [];

  const flushLine = () => {
    const trimmed = currentLine.replace(/[ \t]+/g, " ").trim();
    if (trimmed) lines.push(trimmed);
    currentLine = "";
  };

  for (const token of tokens) {
    if (token.kind !== "op") {
      operands.push(token);
      continue;
    }
    const op = token.value;
    if (op === "BT") {
      lastY = undefined;
    } else if (op === "ET") {
      flushLine();
      lastY = undefined;
    } else if (op === "Tf" && operands.length >= 2) {
      const fontNameTok = operands[operands.length - 2];
      if (fontNameTok?.kind === "name") {
        activeFont = fonts.get(fontNameTok.value);
      }
    } else if ((op === "Td" || op === "TD") && operands.length >= 2) {
      const txTok = operands[operands.length - 2];
      const tyTok = operands[operands.length - 1];
      const ty = tyTok?.kind === "num" ? tyTok.value : 0;
      const tx = txTok?.kind === "num" ? txTok.value : 0;
      if (Math.abs(ty) > 0.5) {
        flushLine();
      } else if (tx > 2 && currentLine) {
        currentLine = appendSmartText(currentLine, " ", false);
      }
    } else if (op === "Tm" && operands.length >= 6) {
      const yTok = operands[operands.length - 1];
      const y = yTok?.kind === "num" ? yTok.value : undefined;
      if (y !== undefined) {
        if (lastY !== undefined && Math.abs(y - lastY) > 2) flushLine();
        lastY = y;
      }
    } else if (op === "T*") {
      flushLine();
    } else if (op === "Tj" && operands.length >= 1) {
      const strTok = operands[operands.length - 1];
      if (strTok?.kind === "str") {
        currentLine = appendSmartText(currentLine, decodePdfStringBytes(strTok.bytes, activeFont), false);
      }
    } else if (op === "'" && operands.length >= 1) {
      flushLine();
      const strTok = operands[operands.length - 1];
      if (strTok?.kind === "str") {
        currentLine = appendSmartText(currentLine, decodePdfStringBytes(strTok.bytes, activeFont), false);
      }
    } else if (op === '"' && operands.length >= 3) {
      flushLine();
      const strTok = operands[operands.length - 1];
      if (strTok?.kind === "str") {
        currentLine = appendSmartText(currentLine, decodePdfStringBytes(strTok.bytes, activeFont), false);
      }
    } else if (op === "TJ" && operands.length >= 1) {
      const arrTok = operands[operands.length - 1];
      if (arrTok?.kind === "array") {
        let gap = false;
        for (const item of arrTok.items) {
          if (item.kind === "num") {
            if (item.value < -180) gap = true;
          } else if (item.kind === "str") {
            const decoded = decodePdfStringBytes(item.bytes, activeFont);
            currentLine = appendSmartText(currentLine, decoded, gap);
            gap = false;
          }
        }
      }
    } else if (op === "Do" && operands.length >= 1 && depth < 4) {
      const nameTok = operands[operands.length - 1];
      if (nameTok?.kind === "name") {
        const sub = xobjects.get(nameTok.value);
        if (sub) {
          flushLine();
          lines.push(...extractTextFromContentTokens(sub, fonts, xobjects, depth + 1));
        }
      }
    }
    operands.length = 0;
  }

  flushLine();
  return lines;
}

export async function extractPdfPagesFromBytes(bytes: Uint8Array, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  const raw = latin1Decoder.decode(bytes);
  const headerIndex = raw.slice(0, 1024).indexOf("%PDF-");
  if (headerIndex === -1 || !raw.includes("%%EOF")) {
    throw new Error("invalidPdf");
  }
  if (/\/Encrypt\s+\d+\s+\d+\s+R\b|\/Encrypt\s*<</.test(raw)) {
    throw new Error("invalidPdf");
  }

  const objects = new Map<number, PdfObject>();
  const objRegex = /(?:^|[\r\n\s])(\d+)\s+(\d+)\s+obj\b/g;
  for (const match of raw.matchAll(objRegex)) {
    signal?.throwIfAborted();
    const id = Number(match[1]);
    const bodyStart = match.index! + match[0].length;
    const endObj = raw.indexOf("endobj", bodyStart);
    if (endObj === -1) continue;
    const segment = raw.slice(bodyStart, endObj);
    const streamMatch = /stream(?:\r\n|\n)/.exec(segment);
    if (streamMatch) {
      const dictPart = extractBalancedDict(segment.slice(0, streamMatch.index));
      const dataStart = bodyStart + streamMatch.index + streamMatch[0].length;
      const declaredLenRaw = dictSubValue(dictPart, "Length");
      let streamEnd = -1;
      if (declaredLenRaw && /^\d+$/.test(declaredLenRaw)) {
        const candidateEnd = dataStart + Number(declaredLenRaw);
        if (candidateEnd <= endObj && /^\s*endstream\b/.test(raw.slice(candidateEnd, candidateEnd + 16))) {
          streamEnd = candidateEnd;
        }
      }
      if (streamEnd === -1) {
        const foundEnd = raw.indexOf("endstream", dataStart);
        if (foundEnd !== -1 && foundEnd < endObj) {
          streamEnd = foundEnd;
          if (raw[streamEnd - 1] === "\n") streamEnd--;
          if (raw[streamEnd - 1] === "\r") streamEnd--;
        }
      }
      objects.set(id, {
        dict: dictPart,
        stream: streamEnd >= dataStart ? bytes.subarray(dataStart, streamEnd) : new Uint8Array(0),
      });
    } else {
      objects.set(id, { dict: segment.trim() });
    }
  }

  if (objects.size === 0) throw new Error("invalidPdf");

  const budget = { remaining: MAX_DECOMPRESSED_TOTAL_BYTES };

  // Unpack PDF 1.5+ /Type /ObjStm compressed objects
  const initialObjects = Array.from(objects.values());
  for (const obj of initialObjects) {
    if (!/\/Type\s*\/ObjStm\b/.test(stripTopLevelNestedDicts(obj.dict)) || !obj.stream) continue;
    const n = Number(dictSubValue(obj.dict, "N") ?? "0");
    const first = Number(dictSubValue(obj.dict, "First") ?? "0");
    if (n <= 0 || first <= 0) continue;
    const unpacked = latin1Decoder.decode(await decodePdfStream(obj, objects, budget, signal));
    const headerTokens = unpacked.slice(0, first).trim().split(/\s+/).map(Number);
    for (let idx = 0; idx < n && idx * 2 + 1 < headerTokens.length; idx++) {
      const subId = headerTokens[idx * 2]!;
      const relOffset = headerTokens[idx * 2 + 1]!;
      const nextRelOffset = idx + 1 < n && (idx + 1) * 2 + 1 < headerTokens.length
        ? headerTokens[(idx + 1) * 2 + 1]!
        : unpacked.length - first;
      if (!objects.has(subId) && first + relOffset <= unpacked.length) {
        objects.set(subId, { dict: unpacked.slice(first + relOffset, first + nextRelOffset).trim() });
      }
    }
  }

  const resolveDict = (value: string | undefined): string | undefined => {
    if (!value) return undefined;
    const ref = /^(\d+)\s+\d+\s+R$/.exec(value.trim());
    return ref ? objects.get(Number(ref[1]))?.dict : value;
  };

  // Walk /Pages tree in order to collect /Page objects with inherited /Resources
  type PageEntry = { id: number; dict: string; inheritedResources?: string };
  const orderedPages: PageEntry[] = [];
  const visited = new Set<number>();

  const walkPagesNode = (id: number, inheritedResources?: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    const obj = objects.get(id);
    if (!obj) return;
    const topOnly = stripTopLevelNestedDicts(obj.dict);
    const ownResources = resolveDict(dictSubValue(obj.dict, "Resources")) ?? inheritedResources;
    if (/\/Type\s*\/Pages\b/.test(topOnly)) {
      for (const kid of parseRefs(dictSubValue(obj.dict, "Kids"))) {
        walkPagesNode(kid, ownResources);
      }
    } else if (/\/Type\s*\/Page\b/.test(topOnly)) {
      orderedPages.push({ id, dict: obj.dict, inheritedResources: ownResources });
    }
  };

  // Locate /Root from trailer or xref stream
  let rootId: number | undefined;
  const rootMatches = [...raw.matchAll(/\/Root\s+(\d+)\s+\d+\s+R\b/g)];
  if (rootMatches.length > 0) {
    rootId = Number(rootMatches.at(-1)![1]);
  }
  if (rootId !== undefined) {
    const rootObj = objects.get(rootId);
    const pagesRefs = parseRefs(dictSubValue(rootObj?.dict ?? "", "Pages"));
    if (pagesRefs[0] !== undefined) walkPagesNode(pagesRefs[0]);
  }
  if (orderedPages.length === 0) {
    for (const [id, obj] of objects) {
      if (/\/Type\s*\/Page\b/.test(stripTopLevelNestedDicts(obj.dict))) {
        orderedPages.push({ id, dict: obj.dict, inheritedResources: resolveDict(dictSubValue(obj.dict, "Resources")) });
      }
    }
  }
  if (orderedPages.length === 0) throw new Error("invalidPdf");

  const fontCache = new Map<number, FontDecoder>();
  const buildFontDecoder = async (fontDict: string, cacheKey?: number): Promise<FontDecoder> => {
    if (cacheKey !== undefined && fontCache.has(cacheKey)) return fontCache.get(cacheKey)!;
    const encoding = dictSubValue(fontDict, "Encoding") ?? "";
    const subtype = dictSubValue(fontDict, "Subtype") ?? "";
    const defaultTwoByte = /Identity-[HV]/.test(encoding) || subtype === "/Type0";
    const toUnicodeRefs = parseRefs(dictSubValue(fontDict, "ToUnicode"));
    let decoder: FontDecoder = { twoByte: defaultTwoByte, cmap: new Map() };
    if (toUnicodeRefs[0] !== undefined) {
      const cmapObj = objects.get(toUnicodeRefs[0]);
      if (cmapObj?.stream) {
        const cmapBytes = await decodePdfStream(cmapObj, objects, budget, signal);
        decoder = parseToUnicodeCMap(latin1Decoder.decode(cmapBytes), defaultTwoByte);
      }
    }
    if (cacheKey !== undefined) fontCache.set(cacheKey, decoder);
    return decoder;
  };

  const parseDictEntries = (dict: string | undefined): Array<[string, string]> => {
    if (!dict) return [];
    const inner = dict.startsWith("<<") && dict.endsWith(">>") ? dict.slice(2, -2) : dict;
    const keys = [...inner.matchAll(/\/([A-Za-z0-9_.+-]+)/g)];
    const seen = new Set<string>();
    const entries: Array<[string, string]> = [];
    for (const match of keys) {
      const k = match[1]!;
      if (seen.has(k)) continue;
      const val = dictSubValue(dict, k);
      if (val !== undefined) {
        seen.add(k);
        entries.push([k, val]);
      }
    }
    return entries;
  };

  const pages: string[] = [];
  for (const page of orderedPages) {
    signal?.throwIfAborted();
    const resourcesDict = resolveDict(dictSubValue(page.dict, "Resources")) ?? page.inheritedResources;
    const fontGroupDict = resolveDict(dictSubValue(resourcesDict ?? "", "Font"));
    const fonts = new Map<string, FontDecoder>();
    for (const [fontKey, fontVal] of parseDictEntries(fontGroupDict)) {
      const ref = /^(\d+)\s+\d+\s+R$/.exec(fontVal.trim());
      const refId = ref ? Number(ref[1]) : undefined;
      const fontDict = refId !== undefined ? objects.get(refId)?.dict : fontVal;
      if (fontDict) {
        fonts.set(fontKey, await buildFontDecoder(fontDict, refId));
      }
    }

    const xobjectGroupDict = resolveDict(dictSubValue(resourcesDict ?? "", "XObject"));
    const xobjects = new Map<string, PdfToken[]>();
    for (const [xoKey, xoVal] of parseDictEntries(xobjectGroupDict)) {
      const ref = /^(\d+)\s+\d+\s+R$/.exec(xoVal.trim());
      const xoObj = ref ? objects.get(Number(ref[1])) : undefined;
      if (xoObj?.stream && /\/Subtype\s*\/Form\b/.test(xoObj.dict)) {
        const xoBytes = await decodePdfStream(xoObj, objects, budget, signal);
        xobjects.set(xoKey, tokenizeContentStream(latin1Decoder.decode(xoBytes)));
      }
    }

    const contentsRaw = dictSubValue(page.dict, "Contents");
    let contentRefs = parseRefs(contentsRaw);
    if (contentRefs.length === 1 && !contentsRaw?.trim().startsWith("[")) {
      const target = objects.get(contentRefs[0]!);
      if (target && !target.stream && target.dict.trim().startsWith("[")) {
        contentRefs = parseRefs(target.dict);
      }
    }

    const streamTexts: string[] = [];
    for (const refId of contentRefs) {
      const streamObj = objects.get(refId);
      if (!streamObj?.stream) continue;
      const decoded = await decodePdfStream(streamObj, objects, budget, signal);
      streamTexts.push(latin1Decoder.decode(decoded));
    }

    if (streamTexts.length === 0) {
      pages.push("");
      continue;
    }
    const tokens = tokenizeContentStream(streamTexts.join("\n"));
    const lines = extractTextFromContentTokens(tokens, fonts, xobjects);
    pages.push(lines.join("\n"));
  }

  return pages;
}

export function formatPdfPagesToMarkdown(pages: string[], escapeForEditor: boolean): string {
  const normalizedPages = pages.map(page =>
    page
      .split(/\r\n?|\n/)
      .map(line => line.replace(/[ \t]+/g, " ").trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
  );

  if (!normalizedPages.some(page => page.length > 0)) {
    throw new Error("pdfNoTextLayer");
  }

  const formatPageBody = (pageText: string) => {
    if (!escapeForEditor) return pageText;
    return pageText
      .split(/\n{2,}/)
      .map(block => paragraphMarkdown(literal(block)))
      .filter(Boolean)
      .join("\n\n");
  };

  if (normalizedPages.length === 1) {
    return formatPageBody(normalizedPages[0]!);
  }

  const sections: string[] = [];
  for (const [idx, pageText] of normalizedPages.entries()) {
    if (!pageText) continue;
    const body = formatPageBody(pageText);
    if (body) sections.push(`## Page ${idx + 1}\n\n${body}`);
  }
  if (!sections.length) throw new Error("pdfNoTextLayer");
  return sections.join("\n\n").trim();
}

export async function extractPdfMarkdownFromBytes(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  const pages = await extractPdfPagesFromBytes(bytes, signal);
  return formatPdfPagesToMarkdown(pages, false);
}

export async function readPdf(
  fileIndex: number,
  sources: ImportSources,
  index: ImportIndex,
  signal?: AbortSignal,
  options?: ImportOptions,
) {
  const { file, path } = sources.files[fileIndex]!;
  const entryKey = `pdf:${fileIndex}`;
  try {
    if (!/\.pdf$/i.test(path)) throw new Error("invalidPdf");
    const preExtracted = options?.pdfExtractions?.[fileIndex];
    let pages: string[];
    if (preExtracted) {
      if (!preExtracted.ok) throw new Error(preExtracted.code ?? "invalidPdf");
      pages = preExtracted.pages;
    } else {
      const bytes = new Uint8Array(await file.arrayBuffer());
      pages = await extractPdfPagesFromBytes(bytes, signal);
    }
    const contentMarkdown = formatPdfPagesToMarkdown(pages, true);
    if (!contentMarkdown) throw new Error("pdfNoTextLayer");
    return { entryKey, contentMarkdown, resources: [], references: [] };
  } catch (error) {
    signal?.throwIfAborted();
    const code = error instanceof Error && error.message === "pdfNoTextLayer" ? "pdfNoTextLayer" : "invalidPdf";
    await addIssue(index, code, path);
  }
}
