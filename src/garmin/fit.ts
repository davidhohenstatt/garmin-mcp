/**
 * Activity file decoding. Garmin's download endpoint returns a ZIP archive with
 * the original file, usually a single FIT file. Decoding uses Garmin's official
 * FIT JavaScript SDK; the result is reduced to compact tables for the model.
 */
import { Decoder, Profile, Stream } from "@garmin/fitsdk";
import { unzipSync } from "fflate";
import { type Table, table } from "../mcp/result";
import { recordsStart } from "./location";

const SEMICIRCLES_TO_DEGREES = 180 / 2 ** 31;
/** Gaps between records longer than this are pauses and don't count towards split times. */
const MAX_RECORD_GAP_S = 30;

export interface FitOptions {
  /** Include the record timeline, evenly downsampled to at most `maxRows` rows. */
  timeline: boolean;
  maxRows: number;
  /** Length of the computed distance splits in metres; 0 for none. */
  splitMeters: number;
}

export interface ActivityFile {
  errors?: string[];
  laps?: Table;
  splits?: Table;
  /** Seconds in heart rate zones 0-5 for the whole session, and the upper bpm limit of each zone. */
  hrZones?: { seconds: number[]; upperBpm?: number[] };
  powerZones?: { seconds: number[]; upperW?: number[] };
  sets?: Table;
  timeline?: Table;
  /** First position a minute into the activity, for activities whose summary has no start point. */
  startLocation?: string;
}

export interface DistanceSplit {
  split: number;
  distanceMeters: number;
  seconds: number;
  pacePerKm: string;
  avgHeartRate?: number;
  ascentMeters?: number;
}

type Message = Record<string, unknown>;

export function unzipActivity(bytes: Uint8Array): Array<{ name: string; data: Uint8Array }> {
  // Some activities are served as a bare FIT file rather than a ZIP archive.
  if (!isZip(bytes)) return [{ name: "activity.fit", data: bytes }];
  return Object.entries(unzipSync(bytes)).map(([name, data]) => ({ name, data }));
}

export function isFit(data: Uint8Array): boolean {
  return Decoder.isFIT(Stream.fromByteArray(data));
}

export function decodeActivity(data: Uint8Array, options: FitOptions): ActivityFile {
  const { messages, errors } = new Decoder(Stream.fromByteArray(data)).read({ includeUnknownData: false });
  const records = ((messages.recordMesgs ?? []) as Message[]).map(withDegrees);
  const laps = (messages.lapMesgs ?? []) as Message[];
  const sets = ((messages.setMesgs ?? []) as Message[]).filter((set) => set.setType === "active");
  const zones = ((messages.timeInZoneMesgs ?? []) as Message[]).find((zone) => zone.referenceMesg === "session");
  const splits = options.splitMeters > 0 ? distanceSplits(records, options.splitMeters) : [];

  return {
    ...(errors.length > 0 && { errors: errors.map((error) => error.message) }),
    ...(laps.length > 1 && { laps: table(laps.map(compactLap)) }),
    ...(splits.length > 0 && { splits: table(splits.map(({ split: _, ...row }) => row)) }),
    ...(Array.isArray(zones?.timeInHrZone) && {
      hrZones: { seconds: rounded(zones.timeInHrZone), upperBpm: zones.hrZoneHighBoundary as number[] | undefined },
    }),
    ...(Array.isArray(zones?.timeInPowerZone) && {
      powerZones: { seconds: rounded(zones.timeInPowerZone), upperW: zones.powerZoneHighBoundary as number[] | undefined },
    }),
    ...(sets.length > 0 && { sets: table(sets.map(compactSet)) }),
    ...(options.timeline && records.length > 0 && { timeline: timelineTable(downsample(records, options.maxRows)) }),
    startLocation: recordsStart(records),
  };
}

function isZip(bytes: Uint8Array): boolean {
  return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/** FIT stores coordinates as semicircles; convert `positionLat` / `positionLong` to degrees. */
function withDegrees(record: Message): Message {
  const lat = record.positionLat;
  const lon = record.positionLong;
  return typeof lat === "number" && typeof lon === "number"
    ? { ...record, positionLat: lat * SEMICIRCLES_TO_DEGREES, positionLong: lon * SEMICIRCLES_TO_DEGREES }
    : record;
}

const num = (value: unknown) => (typeof value === "number" ? value : undefined);
const round = (value: unknown, digits = 0) => {
  const n = num(value);
  return n === undefined ? undefined : Math.round(n * 10 ** digits) / 10 ** digits;
};
const rounded = (values: unknown[]) => values.map((value) => round(value) ?? 0);

function compactLap(lap: Message, index: number): Message {
  const speed = num(lap.enhancedAvgSpeed ?? lap.avgSpeed);
  return {
    lap: index + 1,
    distKm: round(num(lap.totalDistance) !== undefined ? (lap.totalDistance as number) / 1000 : undefined, 2),
    timeS: round(lap.totalTimerTime),
    kmh: speed !== undefined ? round(speed * 3.6, 1) : undefined,
    avgHR: lap.avgHeartRate,
    maxHR: lap.maxHeartRate,
    avgW: lap.avgPower,
    ascentM: lap.totalAscent,
  };
}

/** Strength sets with readable exercise names, e.g. "barbellBenchPress". Weight is in kilograms. */
function compactSet(set: Message): Message {
  const category = Array.isArray(set.category) ? (set.category[0] as string | undefined) : undefined;
  const subtype = Array.isArray(set.categorySubtype) ? num(set.categorySubtype[0]) : undefined;
  const names = category ? (Profile.types as Record<string, Record<number, string> | undefined>)[`${category}ExerciseName`] : undefined;
  return {
    exercise: (subtype !== undefined && names?.[subtype]) || category || "unknown",
    reps: set.repetitions,
    kg: round(set.weight, 1),
    timeS: round(set.duration),
  };
}

const seconds = (value: unknown) => (value instanceof Date ? value.getTime() / 1000 : undefined);

/** The record fields worth a timeline. Positions are left out on purpose. */
const TIMELINE: Array<[string, (record: Message, start: number) => unknown]> = [
  ["s", (record, start) => Math.round((seconds(record.timestamp) ?? start) - start)],
  ["distM", (record) => round(record.distance)],
  ["kmh", (record) => round(num(record.enhancedSpeed ?? record.speed) !== undefined ? (num(record.enhancedSpeed ?? record.speed) as number) * 3.6 : undefined, 1)],
  ["hr", (record) => record.heartRate],
  ["cad", (record) => record.cadence],
  ["w", (record) => record.power],
  ["altM", (record) => round(record.enhancedAltitude ?? record.altitude)],
];

function timelineTable(records: Message[]): Table {
  const start = seconds(records[0]?.timestamp) ?? 0;
  return table(records.map((record) => Object.fromEntries(TIMELINE.map(([name, read]) => [name, read(record, start)]))));
}

/**
 * Splits of `splitMeters` computed from the full-resolution records, like the
 * per-kilometre splits in Garmin Connect. Time is interpolated at each
 * boundary; gaps longer than MAX_RECORD_GAP_S (pauses) are left out.
 */
export function distanceSplits(records: Message[], splitMeters: number): DistanceSplit[] {
  const points: Array<{ t: number; d: number; hr?: number; alt?: number }> = [];
  for (const record of records) {
    const t = seconds(record.timestamp);
    const d = num(record.distance);
    if (t === undefined || d === undefined) continue;
    points.push({ t, d, hr: num(record.heartRate), alt: num(record.enhancedAltitude ?? record.altitude) });
  }

  const splits: DistanceSplit[] = [];
  let boundary = splitMeters;
  let acc = { seconds: 0, hrSeconds: 0, hrSum: 0, ascent: 0 };
  const add = (time: number, hr: number | undefined) => {
    acc.seconds += time;
    if (hr !== undefined) {
      acc.hrSum += hr * time;
      acc.hrSeconds += time;
    }
  };
  const close = (distance: number) => {
    if (distance <= 0 || acc.seconds <= 0) return;
    splits.push({
      split: splits.length + 1,
      distanceMeters: Math.round(distance),
      seconds: Math.round(acc.seconds),
      pacePerKm: formatPace((acc.seconds / distance) * 1000),
      ...(acc.hrSeconds > 0 && { avgHeartRate: Math.round(acc.hrSum / acc.hrSeconds) }),
      ...(acc.ascent > 0 && { ascentMeters: Math.round(acc.ascent) }),
    });
    acc = { seconds: 0, hrSeconds: 0, hrSum: 0, ascent: 0 };
  };

  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1]!;
    const b = points[index]!;
    const dt = b.t - a.t;
    const counted = dt > 0 && dt <= MAX_RECORD_GAP_S ? dt : 0;
    const dd = b.d - a.d;
    const hr = b.hr ?? a.hr;
    if (a.alt !== undefined && b.alt !== undefined && b.alt > a.alt) acc.ascent += b.alt - a.alt;
    let from = a.d;
    while (dd > 0 && b.d >= boundary) {
      add((counted * (boundary - from)) / dd, hr);
      close(splitMeters);
      from = boundary;
      boundary += splitMeters;
    }
    add(dd > 0 ? (counted * (b.d - from)) / dd : counted, hr);
  }
  const last = points.at(-1);
  if (last) close(last.d - (boundary - splitMeters));
  return splits;
}

function formatPace(secondsPerKm: number): string {
  const rounded = Math.round(secondsPerKm);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")}`;
}

/** Evenly spaced sample that always keeps the first and last items. */
export function downsample<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  if (max <= 1) return items.slice(0, max);
  const step = (items.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, index) => items[Math.round(index * step)] as T);
}
