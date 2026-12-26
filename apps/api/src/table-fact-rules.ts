import type { TableCellValue, TableDocument, TableField, TableRecord } from "@edgeever/shared";
import { AppError } from "./app-error";

/** Bump when a rule below changes, so every index is rebuilt. */
const RULES_VERSION = 2;
const ATTRIBUTE_LIMIT = 10;
const REPLACES_LIMIT = 20;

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
  /** null when the table has no status field; the replacement links then decide. */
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
const MAPPING_KEYS = new Set<string>([...FIELD_ROLES, "attributeFieldIds", "currentValues", "replacedValues", "utcOffset"]);

/** Same subject or number in any case, width, spacing or punctuation. Digits stay apart, so 1-12 is not 11-2. */
export const factKey = (value: string) => value.normalize("NFKC").toLowerCase()
  .replace(/(?<=\p{N})[^\p{L}\p{N}\p{M}]+(?=\p{N})/gu, "-")
  .replace(/(?!(?<=\p{N})-(?=\p{N}))[^\p{L}\p{N}\p{M}]/gu, "");

const invalid = (message: string) => new AppError("invalid_params", message, 400);

/** Minutes for an offset in use somewhere, from -12:00 to +14:00. */
export const parseUtcOffset = (value: string): number | null => {
  const match = /^([+-]\d{1,2}):?([0-5]\d)?$/.exec(value.trim());
  if (!match) return null;
  const size = Math.abs(Number(match[1])) * 60 + Number(match[2] ?? 0);
  if (size > (match[1].startsWith("-") ? 12 : 14) * 60) return null;
  return match[1].startsWith("-") && size ? -size : size;
};

export const parseTableFactMapping = (value: unknown, document: TableDocument): TableFactMapping => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("mapping must be an object");
  const input = value as Record<string, unknown>;
  for (const key of Object.keys(input)) if (!MAPPING_KEYS.has(key)) throw invalid(`Unknown mapping key: ${key}`);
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
    if (typeof input.utcOffset !== "string" || parseUtcOffset(input.utcOffset) === null) {
      throw invalid('utcOffset must look like "+08:00"');
    }
    mapping.utcOffset = input.utcOffset.trim();
  }
  return mapping;
};

const DATE_RE = /(?<!\d)(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})(?!\d)日?(?:[T\s]*(\d{1,2})[:：](\d{2})(?!\d)(?:[:：](\d{2})(?:\.\d+)?)?)?(?:\s*[(（]?\s*(?:(Z)(?![A-Za-z])|(?:UTC|GMT)\s*(?:([+-]\d{1,2}(?::?\d{2})?)(?!\d))?|([+-]\d{2}:?\d{2})(?!\d)))?/i;

const two = (value: number) => String(value).padStart(2, "0");

/** First date in a cell, such as "2026-01-31 09:30 (UTC+8)", "2026/1/31" or an ISO time. */
export const parseFactTime = (value: string, offsetMinutes: number): { at: string; day: boolean } | null => {
  const match = DATE_RE.exec(value.normalize("NFKC"));
  if (!match) return null;
  const [text, year, month, date, hour, minute, second, zulu, named, numeric] = match;
  const day = hour === undefined;
  // "10:00-12:30" is a time range. Only an ISO time carries a bare minus offset.
  const offset = named ?? (numeric?.startsWith("-") && !/\dT\d/i.test(text) ? undefined : numeric);
  const utc = /UTC|GMT/i.test(text);
  // "UTC+8888" names an offset, but none that exists. Reading it as UTC would be a guess.
  if (utc && !offset && /^\s*[+-]\s*\d/.test(match.input.slice(match.index + text.length))) return null;
  const minutes = offset ? parseUtcOffset(offset) : zulu || utc ? 0 : offsetMinutes;
  if (minutes === null) return null;
  const parts = [year, month, date, hour ?? 0, minute ?? 0, second ?? 0].map(Number);
  const local = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]));
  // Date.UTC rolls 31 February over to March and 09:60 over to 10:00; such a cell holds no date.
  if (local.toISOString().slice(0, 19) !== `${year}-${parts.slice(1, 3).map(two).join("-")}T${parts.slice(3).map(two).join(":")}`) return null;
  return { at: new Date(local.getTime() - minutes * 60_000).toISOString(), day };
};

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

export const mappingOffset = (mapping: TableFactMapping) => parseUtcOffset(mapping.utcOffset ?? "+00:00") ?? 0;

/** Turns one record into its entry, or null when the mapping leaves the record out. No model or network is involved. */
export const tableFactEntry = (document: Pick<TableDocument, "fields">, record: TableRecord, mapping: TableFactMapping): TableFactEntry | null => {
  const text = (id: string | undefined) => (id ? cellText(record.cells[id]) : "");
  if (mapping.ignoreFieldId && record.cells[mapping.ignoreFieldId] === true) return null;
  const facts: TableFactEntry["facts"] = {};
  for (const id of mapping.attributeFieldIds) {
    const value = cellFact(record.cells[id]);
    const name = document.fields.find((field) => field.id === id)?.name ?? id;
    if (value !== "") facts[name in facts ? `${name} (${id})` : name] = value;
  }
  const entry = text(mapping.entryFieldId);
  const entryKey = factKey(entry);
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
    state: !mapping.statusFieldId ? null
      : mapping.currentValues!.includes(status) ? "current"
        : mapping.replacedValues!.includes(status) ? "replaced" : "other",
    validFrom: from?.at ?? null,
    validFromDay: from?.day ?? false,
    validFromUnreadable: Boolean(start && !from),
    replaces: replacedKeys(text(mapping.replacesFieldId), entryKey),
  };
};

const mappedFieldIds = (mapping: TableFactMapping) =>
  [...FIELD_ROLES.flatMap((role) => mapping[role] ?? []), ...mapping.attributeFieldIds];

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

/** Mapped fields that were deleted from the table, read from the layout of its last build. */
export const missingMappedFields = (layout: string) => {
  const [, mapping, names] = JSON.parse(layout) as [number, TableFactMapping, (string | null)[]];
  return mappedFieldIds(mapping).filter((_, index) => names[index] === null);
};
