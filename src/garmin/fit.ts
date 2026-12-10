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
/** Sets shorter than this are accidental button presses. */
const MIN_SET_S = 5;
/** A single "set" longer than this means sets were not recorded, just the session. */
const UNRECORDED_SET_S = 300;

export type SplitStyle = "pace" | "speed";

export interface FitOptions {
  /** Include the record timeline, evenly downsampled to at most `maxRows` rows. */
  timeline: boolean;
  maxRows: number;
  /** Length of the computed distance splits in metres; 0 for none. */
  splitMeters: number;
  /** Pace (min/km) on foot and skis, speed (km/h) on the bike. */
  splitStyle: SplitStyle;
  /** Pool and open-water swims: rests folded into laps, pace per 100 m. */
  swim: boolean;
}

export interface ActivityFile {
  errors?: string[];
  /** Legs of a multisport activity (triathlon…): one row per sport. */
  legs?: Table;
  laps?: Table;
  splits?: Table;
  /** Seconds in heart rate zones 0-5 for the whole activity, and the upper bpm limit of each zone. */
  hrZones?: { seconds: number[]; upperBpm?: number[] };
  powerZones?: { seconds: number[]; upperW?: number[] };
  sets?: Table | string;
  timeline?: Table;
  /** First position a minute into the activity, for activities whose summary has no start point. */
  startLocation?: string;
}

export type DistanceSplit = {
  distM: number;
  timeS: number;
  pace?: string;
  kmh?: number;
  avgHR?: number;
  ascentM?: number;
};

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
  const sessions = (messages.sessionMesgs ?? []) as Message[];
  const multisport = sessions.length > 1;
  const laps = ((messages.lapMesgs ?? []) as Message[]).map((lap, index) => ({ ...lap, leg: multisport ? legOf(sessions, index) : undefined }));
  const zones = ((messages.timeInZoneMesgs ?? []) as Message[]).filter((zone) => zone.referenceMesg === "session");
  const splits = options.splitMeters > 0 && !regularLaps(laps, options.splitMeters) ? distanceSplits(records, options.splitMeters, options.splitStyle) : [];
  const lapRows = options.swim ? swimLaps(laps) : laps.map(compactLap);

  return {
    ...(errors.length > 0 && { errors: errors.map((error) => error.message) }),
    ...(multisport && { legs: table(sessions.map(compactLeg)) }),
    ...(lapRows.length > 1 && { laps: table(lapRows) }),
    ...(splits.length > 0 && { splits: table(splits) }),
    ...zoneSummary(zones),
    ...setSummary((messages.setMesgs ?? []) as Message[]),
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
const positive = (value: unknown) => (typeof value === "number" && value > 0 ? value : undefined);
const round = (value: unknown, digits = 0) => {
  const n = num(value);
  return n === undefined ? undefined : Math.round(n * 10 ** digits) / 10 ** digits;
};

function formatDuration(totalSeconds: number): string {
  const rounded = Math.round(totalSeconds);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")}`;
}

/** The sport of the session a lap belongs to, from the sessions' first lap index and lap count. */
function legOf(sessions: Message[], lapIndex: number): string | undefined {
  const session = sessions.find((s) => {
    const first = num(s.firstLapIndex);
    const count = num(s.numLaps);
    return first !== undefined && count !== undefined && lapIndex >= first && lapIndex < first + count;
  });
  return session ? String(session.sport ?? "") || undefined : undefined;
}

function compactLeg(session: Message): Message {
  const speed = positive(session.enhancedAvgSpeed ?? session.avgSpeed);
  return {
    sport: session.sport,
    distKm: round(positive(session.totalDistance) !== undefined ? (session.totalDistance as number) / 1000 : undefined, 2),
    timeMin: round(num(session.totalTimerTime) !== undefined ? (session.totalTimerTime as number) / 60 : undefined, 1),
    kmh: speed !== undefined ? round(speed * 3.6, 1) : undefined,
    avgHR: session.avgHeartRate,
    maxHR: session.maxHeartRate,
    avgW: session.avgPower,
    ascentM: positive(session.totalAscent),
  };
}

function compactLap(lap: Message, index: number): Message {
  const speed = positive(lap.enhancedAvgSpeed ?? lap.avgSpeed);
  const distance = positive(lap.totalDistance);
  return {
    lap: index + 1,
    leg: lap.leg,
    distKm: distance !== undefined ? round(distance / 1000, 2) : undefined,
    timeS: round(lap.totalTimerTime),
    kmh: speed !== undefined ? round(speed * 3.6, 1) : undefined,
    avgHR: lap.avgHeartRate,
    maxHR: lap.maxHeartRate,
    avgW: positive(lap.avgPower),
    ascentM: positive(lap.totalAscent),
  };
}

/**
 * Pool swims record a lap per interval and another per rest. Rests (no
 * distance) are folded into the swim before them as `restS`, and pace is per
 * 100 m, the way swimmers read it.
 */
function swimLaps(laps: Message[]): Message[] {
  const rows: Message[] = [];
  for (const lap of laps) {
    const distance = positive(lap.totalDistance);
    const time = num(lap.totalTimerTime) ?? 0;
    const previous = rows.at(-1);
    if (distance === undefined) {
      if (previous) previous.restS = Math.round((num(previous.restS) ?? 0) + time);
      continue;
    }
    rows.push({
      lap: rows.length + 1,
      distM: Math.round(distance),
      timeS: Math.round(time),
      pace100m: formatDuration((time / distance) * 100),
      avgHR: lap.avgHeartRate,
      maxHR: lap.maxHeartRate,
    });
  }
  return rows;
}

/**
 * Laps the watch made automatically every N metres (auto-lap) carry the same
 * information as distance splits, so splits are skipped. Interval sessions
 * with uneven laps keep both.
 */
function regularLaps(laps: Message[], splitMeters: number): boolean {
  const distances = laps.map((lap) => num(lap.totalDistance) ?? 0);
  if (distances.length < 3) return false;
  const full = distances.slice(0, -1);
  const reference = full[0]!;
  if (reference < splitMeters * 0.5) return false;
  return full.every((distance) => Math.abs(distance - reference) <= reference * 0.03);
}

/** HR and power zones summed over every session, so a triathlon counts all its legs. */
function zoneSummary(zones: Message[]): Pick<ActivityFile, "hrZones" | "powerZones"> {
  const sum = (key: string) => {
    const arrays = zones.map((zone) => zone[key]).filter(Array.isArray) as number[][];
    if (arrays.length === 0) return undefined;
    const length = Math.max(...arrays.map((array) => array.length));
    return Array.from({ length }, (_, index) => Math.round(arrays.reduce((total, array) => total + (num(array[index]) ?? 0), 0)));
  };
  const hr = sum("timeInHrZone");
  const power = sum("timeInPowerZone");
  const hrLimits = zones.find((zone) => Array.isArray(zone.hrZoneHighBoundary))?.hrZoneHighBoundary as number[] | undefined;
  const powerLimits = zones.find((zone) => Array.isArray(zone.powerZoneHighBoundary))?.powerZoneHighBoundary as number[] | undefined;
  return {
    ...(hr && { hrZones: { seconds: hr, upperBpm: hrLimits } }),
    ...(power && power.some((seconds) => seconds > 0) && { powerZones: trimPowerZones(power, powerLimits) }),
  };
}

/** Garmin pads power zones with empty zones and a 4000 W placeholder: keep the real zones only. */
function trimPowerZones(seconds: number[], limits: number[] | undefined): { seconds: number[]; upperW?: number[] } {
  const real = (limit: unknown) => typeof limit === "number" && limit > 0 && limit < 3000;
  let end = seconds.length;
  while (end > 1 && (seconds[end - 1] ?? 0) === 0 && !real(limits?.[end - 1])) end--;
  // The top zone has no upper limit: null instead of the placeholder.
  const upper = limits?.slice(0, end).map((limit) => (real(limit) ? limit : null));
  return { seconds: seconds.slice(0, end), ...(upper && { upperW: upper as number[] }) };
}

/**
 * Strength sets with readable exercise names, e.g. "barbellBenchPress". Weight
 * is in kilograms and left out when not entered (Garmin stores 0). A session
 * without set tracking shows up as a single set spanning the activity: that is
 * reported as not recorded instead of as a set.
 */
function setSummary(messages: Message[]): Pick<ActivityFile, "sets"> {
  const active = messages.filter((set) => set.setType === "active" && (num(set.duration) ?? 0) >= MIN_SET_S);
  if (active.length === 0) return {};
  if (active.length === 1 && (num(active[0]!.duration) ?? 0) > UNRECORDED_SET_S) {
    return { sets: "Sets were not recorded on the watch for this session." };
  }
  return { sets: table(active.map(compactSet)) };
}

function compactSet(set: Message): Message {
  const category = Array.isArray(set.category) ? (set.category[0] as string | undefined) : undefined;
  const subtype = Array.isArray(set.categorySubtype) ? num(set.categorySubtype[0]) : undefined;
  const names = category ? (Profile.types as Record<string, Record<number, string> | undefined>)[`${category}ExerciseName`] : undefined;
  return {
    exercise: (subtype !== undefined && names?.[subtype]) || (category && category !== "unknown" ? category : "unrecognised"),
    reps: positive(set.repetitions),
    kg: positive(set.weight) !== undefined ? round(set.weight, 1) : undefined,
    timeS: round(set.duration),
  };
}

const seconds = (value: unknown) => (value instanceof Date ? value.getTime() / 1000 : undefined);

/** The record fields worth a timeline. Positions are left out on purpose. Cadence is per leg (rpm) on foot. */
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
 * boundary; gaps longer than MAX_RECORD_GAP_S (pauses) are left out. A last
 * split shorter than a tenth of the split length is merged into the one
 * before it.
 */
export function distanceSplits(records: Message[], splitMeters: number, style: SplitStyle = "pace"): DistanceSplit[] {
  const points: Array<{ t: number; d: number; hr?: number; alt?: number }> = [];
  for (const record of records) {
    const t = seconds(record.timestamp);
    const d = num(record.distance);
    if (t === undefined || d === undefined) continue;
    points.push({ t, d, hr: num(record.heartRate), alt: num(record.enhancedAltitude ?? record.altitude) });
  }

  type Raw = { distance: number; seconds: number; hrSum: number; hrSeconds: number; ascent: number };
  const raw: Raw[] = [];
  let boundary = splitMeters;
  let acc: Raw = { distance: 0, seconds: 0, hrSeconds: 0, hrSum: 0, ascent: 0 };
  const add = (time: number, hr: number | undefined) => {
    acc.seconds += time;
    if (hr !== undefined) {
      acc.hrSum += hr * time;
      acc.hrSeconds += time;
    }
  };
  const close = (distance: number) => {
    if (distance <= 0 || acc.seconds <= 0) return;
    raw.push({ ...acc, distance });
    acc = { distance: 0, seconds: 0, hrSeconds: 0, hrSum: 0, ascent: 0 };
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

  // A last split of a few metres has a meaningless pace: merge it into the previous one.
  const tail = raw.at(-1);
  if (raw.length > 1 && tail && tail.distance < splitMeters / 10) {
    raw.pop();
    const previous = raw.at(-1)!;
    previous.distance += tail.distance;
    previous.seconds += tail.seconds;
    previous.hrSum += tail.hrSum;
    previous.hrSeconds += tail.hrSeconds;
    previous.ascent += tail.ascent;
  }

  return raw.map((split) => ({
    distM: Math.round(split.distance),
    timeS: Math.round(split.seconds),
    ...(style === "speed"
      ? { kmh: Math.round((split.distance / split.seconds) * 36) / 10 }
      : { pace: formatDuration((split.seconds / split.distance) * 1000) }),
    ...(split.hrSeconds > 0 && { avgHR: Math.round(split.hrSum / split.hrSeconds) }),
    ...(split.ascent > 0 && { ascentM: Math.round(split.ascent) }),
  }));
}

/** Evenly spaced sample that always keeps the first and last items. */
export function downsample<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  if (max <= 1) return items.slice(0, max);
  const step = (items.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, index) => items[Math.round(index * step)] as T);
}
