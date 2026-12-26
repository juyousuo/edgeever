import type { TableCellValue, TableDocument, TableField, TableRecord } from "@edgeever/shared";
import { AppError } from "./app-error";

/** Bump when a rule below changes, so every index is rebuilt. */
const RULES_VERSION = 4;
const ATTRIBUTE_LIMIT = 10;
const REPLACES_LIMIT = 20;
const DEFAULT_OVERVIEW_SUBJECTS = 30;
const OVERVIEW_SUBJECT_LIMIT = 100;

/** Which fields of one table hold what. Kept per instance, next to the index. */
export type TableFactMapping = {
  subjectFieldId: string;
  /** Each field is an attribute of the subject; its cell is the value. */
  attributeFieldIds: string[];
  /** The entry's own number, which replacesFieldId refers to. */
  entryFieldId?: string;
  statusFieldId?: string;
  /** Status values of entries in force. */
  currentValues?: string[];
  /** Status values of entries that no longer apply. */
  replacedValues?: string[];
  validFromFieldId?: string;
  /** Numbers of the older entries that this one replaces. */
  replacesFieldId?: string;
  /** Checkbox that leaves a record out, such as a test row. */
  ignoreFieldId?: string;
  /** Offset of times written without one, such as "+08:00". Default "+00:00". */
  utcOffset?: string;
  /** For a log that has no fields for these things and writes them into its text. */
  textMarks?: {
    /** Fields to read them from. */
    fieldIds: string[];
    /** Words that open a note with the record IDs of the older entries that this one replaces. */
    replaces?: string[];
    /** Openings of a text that is not in force, such as "[Proposal]". */
    pending?: string[];
    /** Openings of a text that no longer applies, such as "[Replaced]". */
    replaced?: string[];
  };
  /** Keeps a page of what applies now ready to read. */
  overview?: {
    maxSubjects: number;
    /** List only entries whose attribute has one of these values. */
    only?: { fieldId: string; values: string[] };
  };
};

export type FactState = "current" | "replaced" | "other";

export type TableFactEntry = {
  recordId: string;
  entry: string;
  entryKey: string;
  subject: string;
  subjectKey: string;
  facts: Record<string, string | number | boolean>;
  status: string;
  /** null when nothing in the record states it; the replacement links then decide. */
  state: FactState | null;
  /** UTC, or null when the cell holds no readable date. */
  validFrom: string | null;
  /** The cell held a day without a time. */
  validFromDay: boolean;
  /** The cell holds something, but no date that exists. */
  validFromUnreadable: boolean;
  replaces: string[];
};

const FIELD_ROLES = [
  "subjectFieldId", "entryFieldId", "statusFieldId", "validFromFieldId", "replacesFieldId", "ignoreFieldId",
] as const;
const MAPPING_KEYS = new Set<string>([
  ...FIELD_ROLES, "attributeFieldIds", "currentValues", "replacedValues", "utcOffset", "textMarks", "overview",
]);

/** Same subject or number in any case, width, spacing or punctuation. Digits stay apart, so 1-12 is not 11-2. */
export const factKey = (value: string) => value.normalize("NFKC").toLowerCase()
  .replace(/(?<=\p{N})[^\p{L}\p{N}\p{M}]+(?=\p{N})/gu, "-")
  .replace(/(?!(?<=\p{N})-(?=\p{N}))[^\p{L}\p{N}\p{M}]/gu, "");

const TEXT_MARKS = ["replaces", "pending", "replaced"] as const;

const invalid = (message: string) => new AppError("invalid_params", message, 400);

/** Minutes for an offset such as +08:00, +0800 or +8. They run from -12:00 to +14:00 in steps of a quarter. */
export const parseUtcOffset = (value: string): number | null => {
  const match = /^([+-]\d{1,2})(?::(\d{2}))?$/.exec(value) ?? /^([+-]\d{2})(\d{2})$/.exec(value);
  if (!match || !["00", "15", "30", "45"].includes(match[2] ?? "00")) return null;
  const size = Math.abs(Number(match[1])) * 60 + Number(match[2] ?? 0);
  if (size > (match[1].startsWith("-") ? 12 : 14) * 60) return null;
  return match[1].startsWith("-") && size ? -size : size;
};

export const parseTableFactMapping = (value: unknown, document: TableDocument): TableFactMapping => {
  const object = (part: unknown, name: string, keys: Set<string>) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) throw invalid(`${name} must be an object`);
    for (const key of Object.keys(part)) if (!keys.has(key)) throw invalid(`Unknown ${name} key: ${key}`);
    return part as Record<string, unknown>;
  };
  const input = object(value, "mapping", MAPPING_KEYS);
  const fields = new Map(document.fields.map((field) => [field.id, field]));
  const field = (id: unknown, name: string): TableField => {
    const found = typeof id === "string" ? fields.get(id) : undefined;
    if (!found) throw invalid(`${name} is not a field of this table`);
    return found;
  };
  const strings = (list: unknown, name: string): string[] => {
    if (!Array.isArray(list) || !list.length || list.some((item) => typeof item !== "string" || !item.trim())) {
      throw invalid(`${name} must be a non-empty list of strings`);
    }
    return [...new Set(list as string[])];
  };

  const mapping: TableFactMapping = { subjectFieldId: "", attributeFieldIds: strings(input.attributeFieldIds, "attributeFieldIds") };
  if (mapping.attributeFieldIds.length > ATTRIBUTE_LIMIT) throw invalid(`attributeFieldIds holds at most ${ATTRIBUTE_LIMIT} fields`);
  for (const id of mapping.attributeFieldIds) field(id, "attributeFieldIds");
  for (const role of FIELD_ROLES) {
    if (input[role] === undefined && role !== "subjectFieldId") continue;
    const { id, type } = field(input[role], role);
    if (role === "ignoreFieldId" ? type !== "checkbox" : type === "checkbox" || type === "attachment") {
      throw invalid(`${role} cannot be a ${type} field`);
    }
    mapping[role] = id;
  }

  if (mapping.statusFieldId) {
    mapping.currentValues = strings(input.currentValues, "currentValues");
    mapping.replacedValues = input.replacedValues === undefined ? [] : strings(input.replacedValues, "replacedValues");
    if (mapping.currentValues.some((item) => mapping.replacedValues!.includes(item))) {
      throw invalid("A status cannot be in both currentValues and replacedValues");
    }
  } else if (input.currentValues !== undefined || input.replacedValues !== undefined) {
    throw invalid("currentValues and replacedValues need statusFieldId");
  }
  if (mapping.replacesFieldId && !mapping.entryFieldId) throw invalid("replacesFieldId needs entryFieldId");
  if (input.utcOffset !== undefined) {
    if (typeof input.utcOffset !== "string" || parseUtcOffset(input.utcOffset.trim()) === null) {
      throw invalid('utcOffset must look like "+08:00"');
    }
    mapping.utcOffset = input.utcOffset.trim();
  }

  if (input.textMarks !== undefined) {
    const marks = object(input.textMarks, "textMarks", new Set(["fieldIds", ...TEXT_MARKS]));
    mapping.textMarks = { fieldIds: strings(marks.fieldIds, "textMarks.fieldIds") };
    for (const id of mapping.textMarks.fieldIds) {
      const { type } = field(id, "textMarks.fieldIds");
      if (type !== "text") throw invalid(`textMarks.fieldIds cannot hold a ${type} field`);
    }
    for (const name of TEXT_MARKS) {
      if (marks[name] !== undefined) mapping.textMarks[name] = strings(marks[name], `textMarks.${name}`).map((mark) => mark.trim());
    }
    const { replaces, pending, replaced } = mapping.textMarks;
    if (!replaces && !pending && !replaced) throw invalid("textMarks needs replaces, pending or replaced");
    // One table keeps one way to say each thing, so that two ways cannot contradict each other.
    if (replaces && mapping.entryFieldId) throw invalid("textMarks.replaces names record IDs and cannot be combined with entryFieldId");
    if ((pending || replaced) && mapping.statusFieldId) throw invalid("textMarks.pending and textMarks.replaced cannot be combined with statusFieldId");
    if (pending?.some((mark) => replaced?.includes(mark))) throw invalid("A mark cannot be in both textMarks.pending and textMarks.replaced");
  }

  if (input.overview !== undefined) {
    const overview = object(input.overview, "overview", new Set(["maxSubjects", "only"]));
    const max = overview.maxSubjects ?? DEFAULT_OVERVIEW_SUBJECTS;
    if (!Number.isInteger(max) || (max as number) < 1 || (max as number) > OVERVIEW_SUBJECT_LIMIT) {
      throw invalid(`overview.maxSubjects must be a whole number from 1 to ${OVERVIEW_SUBJECT_LIMIT}`);
    }
    mapping.overview = { maxSubjects: max as number };
    if (overview.only !== undefined) {
      const only = object(overview.only, "overview.only", new Set(["fieldId", "values"]));
      if (!mapping.attributeFieldIds.includes(only.fieldId as string)) throw invalid("overview.only.fieldId must be one of attributeFieldIds");
      mapping.overview.only = { fieldId: only.fieldId as string, values: strings(only.values, "overview.only.values") };
    }
  }
  return mapping;
};

const DATE_RE = /(?<!\d)(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})(?!\d)日?(?:(T|\s*)(\d{1,2}):(\d{2})(?!\d)(?::(\d{2})(?!\d)(?:\.\d+)?)?)?/i;
/** Behind a day: a time that could not be read. Behind a time: more of it, or a 12-hour mark. */
const BROKEN_DAY_RE = /^(?:\s*\d{1,2}\s*:|T\s*\d)/i;
const BROKEN_TIME_RE = /^(?::\d|\s*[ap]\.?m\b)/i;
/** Zones by name. Their offset can depend on the date, and CST or IST stand for several, so none is read. */
const ZONE_NAME_RE = new RegExp(`^(?:${[
  "(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)/[A-Z]",
  "(?:[ECMP][SD]?T|AK[SD]T|A[CEW][SD]T|NZ[SD]T|[CEW]ES?T|[BHIJK]ST|HKT|SGT|PHT|ICT|WIB|MSK)(?![A-Za-z])",
  "(?:[台臺][灣北]|北京|中[國国]|香港|日本|[東东]京|[韓韩][國国]|首[爾尔]|新加坡|美[國国]|美[東东]|美西|太平洋|格林[威尼]治|[倫伦]敦|[歐欧]洲|[當当]地|本地|世界)(?:[標标][準准])?(?:[時时][間间]|[時时][區区])",
].join("|")})`);

type Zone = { minutes: number; length: number };

/**
 * Reads the zone at the start of `rest`, the text behind a date or a time. Returns
 * undefined when there is none, and null when one is written that cannot be read:
 * falling back to the table's own offset would then move the time without a word.
 */
const readZone = (rest: string, time: { iso: boolean; minutes: number | null }, whole: boolean): Zone | null | undefined => {
  const lead = /^\s*[([]?\s*/.exec(rest)![0].length;
  const text = rest.slice(lead);
  const zone = (minutes: number | null, length: number) => (minutes === null ? null : { minutes, length: lead + length });
  if (ZONE_NAME_RE.test(text)) return null;
  const utc = /^(?:Z(?![A-Za-z0-9])|(?:UTC|GMT)(?![A-Za-z]))/i.exec(text)?.[0] ?? "";
  // Any run of digits and colons behind a sign belongs to the offset, so a wrong one is not cut down to a right one.
  const signed = /^\s*([+-])\s*(\d[\d:]*)/.exec(text.slice(utc.length));
  if (utc) {
    if (signed && /^z$/i.test(utc)) return null;
    if (signed) return zone(parseUtcOffset(signed[1] + signed[2]), utc.length + signed[0].length);
    // "UTC8" or "UTC+" names an offset that was not finished.
    return /^(?:\s*\+|\s*\d)/.test(text.slice(utc.length)) ? null : zone(0, utc.length);
  }
  if (!signed) return undefined;
  const [all, sign, digits] = signed;
  if (sign === "-" && !time.iso && !whole) {
    // In a cell this is a range, such as "10:00-12:30" or "2026-01-31 - 2026-02-05", if it can be one.
    if (time.minutes === null || /^\s*[-/.年]/.test(text.slice(all.length))) return undefined;
    const end = /^(\d{1,2})(?::(\d{2}))?$/.exec(digits);
    return end && Number(end[1]) * 60 + Number(end[2] ?? 0) > time.minutes ? undefined : null;
  }
  // Without UTC in front, +8 could mean anything.
  return /^\d{2}(?::?\d{2})?$/.test(digits) ? zone(parseUtcOffset(sign + digits), all.length) : null;
};

const two = (value: number) => String(value).padStart(2, "0");

const readFactTime = (value: string, offsetMinutes: number, whole: boolean): { at: string; day: boolean } | null => {
  // People and editors also write the minus as a dash.
  const input = value.normalize("NFKC").replace(/[\u2010-\u2015\u2212]/g, "-").trim();
  const match = DATE_RE.exec(input);
  if (!match || (whole && match.index > 0)) return null;
  const [text, year, month, date, separator, hour, minute, second] = match;
  const day = hour === undefined;
  const rest = input.slice(match.index + text.length);
  if ((day ? BROKEN_DAY_RE : BROKEN_TIME_RE).test(rest)) return null;
  const zone = readZone(rest, { iso: /t/i.test(separator ?? ""), minutes: day ? null : Number(hour) * 60 + Number(minute) }, whole);
  if (zone === null || (whole && !/^\s*[)\]]?$/.test(rest.slice(zone?.length ?? 0)))) return null;
  const parts = [year, month, date, hour ?? 0, minute ?? 0, second ?? 0].map(Number);
  const local = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]));
  // Date.UTC rolls 31 February over to March and 09:60 over to 10:00; such a cell holds no date.
  if (local.toISOString().slice(0, 19) !== `${year}-${parts.slice(1, 3).map(two).join("-")}T${parts.slice(3).map(two).join(":")}`) return null;
  return { at: new Date(local.getTime() - (zone?.minutes ?? offsetMinutes) * 60_000).toISOString(), day };
};

/** First date in a cell, such as "2026-01-31 09:30 (UTC+8)", "2026/1/31" or an ISO time. Other text may stand around it. */
export const parseFactTime = (value: string, offsetMinutes: number) => readFactTime(value, offsetMinutes, false);

/** A date that a caller asks about. It has to be nothing but a date, so a slip is refused and not answered for another day. */
export const parseWholeFactTime = (value: string, offsetMinutes: number) => readFactTime(value, offsetMinutes, true);

export const formatFactTime = (at: string, day: boolean, offsetMinutes: number) => {
  const local = new Date(Date.parse(at) + offsetMinutes * 60_000).toISOString();
  if (day) return local.slice(0, 10);
  const size = Math.abs(offsetMinutes);
  const zone = `${offsetMinutes < 0 ? "-" : "+"}${two(Math.floor(size / 60))}:${two(size % 60)}`;
  return `${local.slice(0, local.slice(17, 19) === "00" ? 16 : 19)}${zone}`;
};

const cellText = (value: TableCellValue | undefined): string => {
  if (Array.isArray(value)) return value.map((item) => item.filename).join(", ");
  return value === null || value === undefined ? "" : String(value).trim();
};

const cellFact = (value: TableCellValue | undefined) =>
  typeof value === "number" || typeof value === "boolean" ? value : cellText(value);

/** A cell can name one number or several, so both the whole cell and its parts are kept. */
const replacedKeys = (text: string, own: string) => {
  const keys = [text, ...text.split(/[\s,，、;；|/／()（）]+/)].map(factKey).filter((key) => key && key !== own);
  return [...new Set(keys)].slice(0, REPLACES_LIMIT);
};

const RECORD_ID = "rec_[A-Za-z0-9_-]+";
/**
 * Where a mark counts: as a note of its own at the start of a line, there also behind tags in square
 * brackets, at the start of a bracket or as a new sentence. In the middle of a sentence it never
 * counts, because what stands before it can say "not", "if" or "whether".
 */
const NOTE_START = "(?<=(?:^(?:\\s*(?:\\[[^\\]\\n]*\\]|【[^】\\n]*】))*|[。；;（(]|[.!]\\s)\\s*)";
/** A question mark further on in the same sentence. One inside a web address is none. */
const NO_QUESTION = "(?!(?:(?![.!]\\s)[^。；;｜|）)\\n])*(?:？|\\?(?![A-Za-z0-9_=&%])))";
const LIST_GAP = "(?:\\s|[,、/／&+和與与及]|and)+";
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Record IDs that a note names behind one of the words, one or several in a list. A Chinese comma
 * ends the list, because a new clause starts there, unless the word is repeated behind it. Whatever
 * is written in another way names nothing: both entries then stay in sight.
 */
export const recordsNamedAfter = (text: string, markWords: string[]) => {
  // A Latin word has to end there: "replace" is not found in "replacements".
  const words = markWords.map((word) => escapeRegExp(word) + (/[A-Za-z]$/.test(word) ? "(?![A-Za-z])" : ""));
  const named = `(?:${words.join("|")})[\\s:：]*${RECORD_ID}`;
  const pattern = new RegExp(`${NOTE_START}${named}(?:${LIST_GAP}${RECORD_ID}|(?:${LIST_GAP}|\\s*，\\s*)${named})*${NO_QUESTION}`, "gim");
  return [...new Set((text.match(pattern) ?? []).flatMap((note) => note.match(new RegExp(RECORD_ID, "gi")) ?? []))];
};

const opensWith = (value: string, marks: string[] | undefined) => {
  const text = value.normalize("NFKC").trimStart().toLowerCase();
  return Boolean(marks?.some((mark) => text.startsWith(mark.normalize("NFKC").toLowerCase())));
};

export const mappingOffset = (mapping: TableFactMapping) => parseUtcOffset(mapping.utcOffset ?? "+00:00") ?? 0;

/** The name under which each attribute stands in the facts. Two fields of the same name are told apart by their ID. */
const attributeNames = (mapping: TableFactMapping, nameOf: (id: string) => string | null | undefined) => {
  const taken = new Set<string>();
  return new Map(mapping.attributeFieldIds.map((id) => {
    const name = nameOf(id) ?? id;
    const own = taken.has(name) ? `${name} (${id})` : name;
    taken.add(own);
    return [id, own];
  }));
};

/** Turns one record into its entry, or null when the mapping leaves the record out. No model or network is involved. */
export const tableFactEntry = (document: Pick<TableDocument, "fields">, record: TableRecord, mapping: TableFactMapping): TableFactEntry | null => {
  const text = (id: string | undefined) => (id ? cellText(record.cells[id]) : "");
  if (mapping.ignoreFieldId && record.cells[mapping.ignoreFieldId] === true) return null;
  const facts: TableFactEntry["facts"] = {};
  for (const [id, name] of attributeNames(mapping, (id) => document.fields.find((field) => field.id === id)?.name)) {
    const value = cellFact(record.cells[id]);
    if (value !== "") facts[name] = value;
  }
  const entry = text(mapping.entryFieldId);
  const marks = mapping.textMarks;
  const marked = marks?.fieldIds.map(text) ?? [];
  // Without a number of its own, a record goes by its ID.
  const entryKey = factKey(marks?.replaces ? record.id : entry);
  const subject = text(mapping.subjectFieldId);
  const status = text(mapping.statusFieldId);
  const start = text(mapping.validFromFieldId);
  const from = parseFactTime(start, mappingOffset(mapping));
  return {
    recordId: record.id,
    entry,
    entryKey,
    subject,
    subjectKey: factKey(subject),
    facts,
    status,
    state: !mapping.statusFieldId
      ? marked.some((value) => opensWith(value, marks?.replaced)) ? "replaced"
        : marked.some((value) => opensWith(value, marks?.pending)) ? "other" : null
      : mapping.currentValues!.includes(status) ? "current"
        : mapping.replacedValues!.includes(status) ? "replaced" : "other",
    validFrom: from?.at ?? null,
    validFromDay: from?.day ?? false,
    validFromUnreadable: Boolean(start && !from),
    replaces: marks?.replaces
      ? [...new Set(marked.flatMap((value) => recordsNamedAfter(value, marks.replaces!)).map(factKey))].filter((key) => key !== entryKey).slice(0, REPLACES_LIMIT)
      : replacedKeys(text(mapping.replacesFieldId), entryKey),
  };
};

const mappedFieldIds = (mapping: TableFactMapping) =>
  [...FIELD_ROLES.flatMap((role) => mapping[role] ?? []), ...mapping.attributeFieldIds, ...(mapping.textMarks?.fieldIds ?? [])];

/** Changes when the stored entries no longer match how this table would be read now. */
export const tableFactLayout = (document: Pick<TableDocument, "fields">, mapping: TableFactMapping) => JSON.stringify([
  RULES_VERSION, mapping,
  mappedFieldIds(mapping).map((id) => document.fields.find((field) => field.id === id)?.name ?? null),
]);

/** Whether a layout was made by the present rules for this mapping, whatever the fields are called now. */
export const layoutFollowsRules = (layout: string, mappingJson: string) => {
  const [version, mapping] = JSON.parse(layout) as [number, TableFactMapping];
  return version === RULES_VERSION && JSON.stringify(mapping) === mappingJson;
};

/** Names of the attributes at the last build, by field ID. */
export const builtAttributeNames = (layout: string) => {
  const [, mapping, names] = JSON.parse(layout) as [number, TableFactMapping, (string | null)[]];
  const ids = mappedFieldIds(mapping);
  return attributeNames(mapping, (id) => names[ids.indexOf(id)]);
};

/** Mapped fields that were deleted from the table, read from the layout of its last build. */
export const missingMappedFields = (layout: string) => {
  const [, mapping, names] = JSON.parse(layout) as [number, TableFactMapping, (string | null)[]];
  return [...new Set(mappedFieldIds(mapping).filter((_, index) => names[index] === null))];
};
