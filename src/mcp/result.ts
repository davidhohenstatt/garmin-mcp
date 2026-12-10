import type { CallToolResult } from "@modelcontextprotocol/server";
import { GarminApiError } from "../garmin/client";

/**
 * Upper bound for one tool result, in characters (~8k tokens). Larger results
 * crowd out the conversation; tools offer coarser periods or filters instead.
 */
export const MAX_RESULT_CHARS = 30_000;

export interface JsonResultOptions {
  /** A line for the model, shown before the data (e.g. what was left out). */
  note?: string;
  /** Top-level keys to remove from every object in the result, such as bulky sample arrays. */
  omit?: readonly string[];
}

/**
 * Coordinates and map data never reach the model: the only location a tool
 * returns is the coarse `startLocation` it adds itself (see garmin/location.ts).
 */
const LOCATION_KEY = /(lat|latitude|lon|long|longitude|polyline)$/i;

/**
 * Account and bookkeeping fields Garmin repeats in many responses: the owner's
 * name and photo URLs, internal IDs and UUIDs. They cost tokens and say
 * nothing about the data.
 */
const NOISE_KEY =
  /^(userInfoDto|owner[A-Z]\w*|ownerId|userProfile(Pk|PK|Id)|userId|displayName|displayname|fullName|fullname|profileImageUrl\w*|accessControlRuleDTO|privacy|activityUUID|uuid|deviceId)$/;

/** Serialize data compactly: no nulls, no coordinates, no omitted keys, size-capped. */
export function jsonResult(data: unknown, options: JsonResultOptions = {}): CallToolResult {
  if (data === null || data === undefined) {
    return text(
      "Garmin returned no data for this request: the feature may not be in use, the watch was not worn, or the data has not synced yet.",
    );
  }

  const cleaned = clean(data, new Set(options.omit ?? []), 0);
  const notes = options.note ? [options.note] : [];
  let body = JSON.stringify(cleaned);

  if (body.length > MAX_RESULT_CHARS) {
    const rows = tableRows(cleaned);
    if (!rows) {
      return error(
        `The result is ${body.length.toLocaleString("en")} characters, above the ${MAX_RESULT_CHARS.toLocaleString("en")} limit. Request a shorter range, a coarser period or fewer options.`,
      );
    }
    const total = rows.length;
    rows.splice(fitCount(rows, body.length - JSON.stringify(rows).length));
    body = JSON.stringify(cleaned);
    notes.push(
      `Truncated: showing the first ${rows.length} of ${total} rows to stay within the size limit. Request the rest separately or use a coarser period.`,
    );
  }

  return { content: [...notes.map((note) => ({ type: "text" as const, text: note })), { type: "text", text: body }] };
}

export function text(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }] };
}

/** A tool-level error: returned to the model (not thrown) so it can correct course. */
export function error(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Run a tool body, turning failures into actionable tool errors. */
export async function safely(run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run();
  } catch (cause) {
    if (cause instanceof GarminApiError) return error(cause.message);
    console.error(JSON.stringify({ message: "tool failed", error: String(cause) }));
    return error("Unexpected error while talking to Garmin. Retry; if it keeps failing, check the Worker logs.");
  }
}

/**
 * Rows as `{ columns, rows }`: each key is written once instead of once per
 * row, which roughly halves the size of a list. Missing values are null.
 */
export interface Table {
  columns: string[];
  rows: unknown[][];
}

export function table(records: ReadonlyArray<Record<string, unknown>>): Table {
  const columns: string[] = [];
  for (const record of records) {
    for (const [key, value] of Object.entries(record)) {
      if (value !== null && value !== undefined && !columns.includes(key)) columns.push(key);
    }
  }
  return { columns, rows: records.map((record) => columns.map((column) => record[column] ?? null)) };
}

/** The row array to shorten when a result is too large: a bare array or the rows of a table. */
function tableRows(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object" && Array.isArray((value as Table).rows) && Array.isArray((value as Table).columns)) {
    return (value as Table).rows;
  }
  return undefined;
}

function fitCount(rows: unknown[], overhead: number): number {
  let size = overhead + 2;
  for (let index = 0; index < rows.length; index++) {
    size += JSON.stringify(rows[index]).length + 1;
    if (size > MAX_RESULT_CHARS) return index;
  }
  return rows.length;
}

function clean(value: unknown, omit: Set<string>, depth: number): unknown {
  if (Array.isArray(value)) return value.map((item) => clean(item, omit, depth + 1));
  // Float noise such as 0.7950000166893006 costs tokens and adds nothing.
  if (typeof value === "number" && !Number.isInteger(value)) return Number(value.toPrecision(5));
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  const result: Record<string, unknown> = {};
  const record = value as Record<string, unknown>;
  for (const [key, item] of Object.entries(value)) {
    if (item === null || item === undefined) continue;
    if (LOCATION_KEY.test(key) || NOISE_KEY.test(key)) continue;
    // A GMT timestamp next to its local twin is the same moment twice: keep the local one.
    const gmt = /^(.*)(GMT|Gmt)$/.exec(key);
    if (gmt && (`${gmt[1]}Local` in record)) continue;
    // Omitted keys apply to the response objects themselves, not to arbitrary nested data.
    if (depth <= 2 && omit.has(key)) continue;
    result[key] = typeof item === "number" ? readableTimestamp(key, item) : clean(item, omit, depth + 1);
  }
  return result;
}

/** 2001-09-09 in epoch milliseconds: smaller numbers are not timestamps. */
const MIN_EPOCH_MS = 1e12;

/**
 * Garmin sends many timestamps as epoch milliseconds, which models misread.
 * `…GMT` fields become UTC ISO strings; `…Local` fields hold wall-clock time
 * encoded as UTC, so they become ISO strings without an offset.
 */
function readableTimestamp(key: string, value: number): unknown {
  if (value < MIN_EPOCH_MS || !Number.isInteger(value)) return clean(value, new Set(), 0);
  if (/(GMT|Gmt)$/.test(key) || key === "beginTimestamp" || key === "date") return new Date(value).toISOString().slice(0, 19) + "Z";
  if (/Local$/.test(key)) return new Date(value).toISOString().slice(0, 19);
  return value;
}
