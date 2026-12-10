/**
 * Compact projections of Garmin's records, so a model reads a few short
 * columns instead of kilobytes of JSON per day or activity.
 */
import { summaryStart } from "../garmin/location";

type Row = Record<string, unknown>;

const path = (row: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((value, key) => (value && typeof value === "object" ? (value as Row)[key] : undefined), row);
const num = (value: unknown) => (typeof value === "number" ? value : undefined);
const round = (value: unknown, digits = 0) => {
  const n = num(value);
  return n === undefined ? undefined : Math.round(n * 10 ** digits) / 10 ** digits;
};
const hours = (secondsValue: unknown) => round(num(secondsValue) !== undefined ? (secondsValue as number) / 3600 : undefined, 2);

/** One day of `usersummary-service/v2/dailysummaries`. */
export function summarizeDay(day: Row): Row {
  return {
    date: day.calendarDate,
    steps: path(day, "movement", "steps", "value"),
    restingHR: path(day, "heartRate", "restingValue"),
    avgStress: path(day, "stress", "avgLevel"),
    bbMax: path(day, "bodyBattery", "maxValue"),
    bbMin: path(day, "bodyBattery", "minValue"),
    bbCharged: path(day, "bodyBattery", "chargedValue"),
    bbDrained: path(day, "bodyBattery", "drainedValue"),
    napMin: napMinutes(path(day, "bodyBattery", "activityEvents")),
    modMin: path(day, "intensityMinutes", "moderate"),
    vigMin: path(day, "intensityMinutes", "vigorous"),
    activeKcal: path(day, "calories", "burnedActive"),
    avgSpO2: path(day, "pulseOx", "avgValue"),
    avgResp: path(day, "respiration", "avgValue"),
  };
}

function napMinutes(events: unknown): number | undefined {
  if (!Array.isArray(events)) return undefined;
  const ms = events
    .filter((event) => (event as Row)?.eventType === "NAP")
    .reduce((sum, event) => sum + (num((event as Row).durationInMillis) ?? 0), 0);
  return ms > 0 ? Math.round(ms / 60_000) : undefined;
}

/** "HH:MM" of a local timestamp, sent either as an ISO-like string or as epoch milliseconds. */
function clock(value: unknown): string | undefined {
  if (typeof value === "string") return value.slice(11, 16) || undefined;
  if (typeof value === "number" && value > 1e12) return new Date(value).toISOString().slice(11, 16);
  return undefined;
}

/** One night of `sleep-service/sleep/dailySleepSummariesByDate`, by wake-up date. */
export function summarizeSleep(night: Row): Row {
  return {
    date: night.calendarDate,
    sleepH: hours(night.sleepTimeSeconds),
    sleepScore: path(night, "sleepScores", "overall", "value"),
    deepH: hours(night.deepSleepSeconds),
    remH: hours(night.remSleepSeconds),
    awakeH: hours(night.awakeSleepSeconds),
    sleepNeedH: round(num(path(night, "sleepNeed", "actual")) !== undefined ? (path(night, "sleepNeed", "actual") as number) / 60 : undefined, 2),
    sleepHR: night.avgHeartRate,
    sleepStress: night.avgSleepStress,
    bed: clock(night.sleepStartTimestampLocal),
    wake: clock(night.sleepEndTimestampLocal),
    feedback: night.sleepScoreFeedback,
    needTonightH: round(num(path(night, "nextSleepNeed", "actual")) !== undefined ? (path(night, "nextSleepNeed", "actual") as number) / 60 : undefined, 2),
  };
}

/** One night of `hrv-service/hrv/daily`: overnight average against the personal baseline band. */
export function summarizeHrv(summary: Row): Row {
  return {
    date: summary.calendarDate,
    hrv: summary.lastNightAvg,
    hrv7d: summary.weeklyAvg,
    hrvLow: path(summary, "baseline", "balancedLow"),
    hrvHigh: path(summary, "baseline", "balancedUpper"),
    hrvStatus: summary.status,
  };
}

/** One weigh-in (`weight-service/weight/all`), with masses in kilograms. */
export function summarizeWeighIn(entry: Row): Row {
  const kg = inKilograms(entry) as Row;
  return {
    date: kg.calendarDate,
    weightKg: round(kg.weight, 2),
    fatPct: round(kg.bodyFat, 1),
    muscleKg: round(kg.muscleMass, 2),
    waterPct: round(kg.bodyWater, 1),
    boneKg: round(kg.boneMass, 2),
    visceralFat: kg.visceralFat,
  };
}

/** Mass fields Garmin reports in grams, although its API reference says kilograms. */
const GRAM_FIELDS = new Set(["weight", "minWeight", "maxWeight", "boneMass", "muscleMass", "weightDelta"]);

/**
 * Convert mass fields to kilograms, so a model never reads 70000 as a weight.
 * Also drops `metabolicAge`, which Garmin fills with an epoch timestamp.
 */
export function inKilograms(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inKilograms);
  if (!value || typeof value !== "object") return value;
  const record = value as Row;
  const result: Row = {};
  for (const [key, item] of Object.entries(record)) {
    if (key === "metabolicAge" && typeof item === "number" && item > 1e11) continue;
    const isGrams = GRAM_FIELDS.has(key) || (key === "goalValue" && String(record.userGoalType ?? "").endsWith("GRAMS"));
    result[key] = typeof item === "number" && isGrams ? item / 1000 : inKilograms(item);
  }
  if (typeof record.userGoalType === "string") result.userGoalType = record.userGoalType.replace(/GRAMS$/, "KILOGRAMS");
  return result;
}

const typeKey = (value: unknown) => (value as { typeKey?: string } | undefined)?.typeKey;

function formatDuration(totalSeconds: number): string {
  const rounded = Math.round(totalSeconds);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")}`;
}

/** Pace per 100 m over moving time (rests excluded), as swimmers read it. */
export function swimPace(distanceMeters: unknown, movingSeconds: unknown): string | undefined {
  const distance = num(distanceMeters);
  const time = num(movingSeconds);
  return distance && time ? formatDuration((time / distance) * 100) : undefined;
}

/** One activity from the activity search, in a dozen short columns. */
export function summarizeActivity(activity: Row): Row {
  const distance = num(activity.distance);
  const type = typeKey(activity.activityType) ?? activity.activityType;
  const swim = sportOf(String(type ?? "")) === "swimming";
  return {
    id: activity.activityId,
    start: typeof activity.startTimeLocal === "string" ? activity.startTimeLocal.slice(0, 16) : activity.startTimeLocal,
    type,
    name: activity.activityName,
    distKm: distance ? round(distance / 1000, 2) : undefined,
    timeMin: round(num(activity.duration) !== undefined ? (activity.duration as number) / 60 : undefined, 1),
    ascentM: round(activity.elevationGain),
    avgHR: round(activity.averageHR),
    maxHR: round(activity.maxHR),
    avgW: round(activity.avgPower),
    normW: round(activity.normPower),
    load: round(activity.activityTrainingLoad),
    aeroTE: round(activity.aerobicTrainingEffect, 1),
    anaeTE: round(activity.anaerobicTrainingEffect, 1),
    vo2max: activity.vO2MaxValue,
    ...(swim && { pace100m: swimPace(activity.distance, activity.movingDuration), swolf: activity.averageSwolf }),
    startLocation: summaryStart(activity),
  };
}

/**
 * Average rows per week or month. Numeric fields become the mean over the
 * rows that have a value; text fields are dropped. `count` holds the number of
 * rows averaged.
 */
export function aggregate(rows: Row[], by: "day" | "week" | "month"): Row[] {
  if (by === "day") return rows;
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const date = String(row.date ?? "");
    if (!date) continue;
    const key = by === "month" ? date.slice(0, 7) : isoWeekStart(date);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, group]) => {
      const averaged: Row = { [by === "month" ? "month" : "week"]: key, days: group.length };
      const fields = new Set(group.flatMap((row) => Object.keys(row)));
      for (const field of fields) {
        const values = group.map((row) => row[field]).filter((value): value is number => typeof value === "number");
        if (values.length === 0) continue;
        averaged[field] = Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 100) / 100;
      }
      return averaged;
    });
}

export function isoWeekStart(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  const offset = (day.getUTCDay() + 6) % 7; // Monday = 0
  return new Date(day.getTime() - offset * 86_400_000).toISOString().slice(0, 10);
}

/** Activity types that only wrap the legs of a race (the legs are separate activities). */
const MULTISPORT = new Set(["multi_sport", "multisport", "triathlon", "duathlon", "aquathlon", "swimrun", "adventure_race"]);

export function isMultisport(typeKey: string): boolean {
  return MULTISPORT.has(normalize(typeKey));
}

const normalize = (typeKey: string) => typeKey.replace(/_v\d+$/, "").replace(/_ws$/, "");

/**
 * The sport family of an activity type key, so street, trail and treadmill
 * running all count as running. Ski touring is kept apart from resort skiing:
 * the training load is very different. Unknown keys stay as they are.
 */
export function sportOf(typeKey: string): string {
  const key = normalize(typeKey);
  if (/running$/.test(key)) return "running";
  if (/(cycling|biking|_ride|^ride)/.test(key)) return "cycling";
  if (/swimming$/.test(key)) return "swimming";
  if (/walking$/.test(key)) return "walking";
  if (/hiking$/.test(key)) return "hiking";
  if (/^(backcountry_skiing|ski_touring|splitboarding)/.test(key)) return "ski_touring";
  if (/^(cross_country_skiing|skate_skiing|classic_skiing)/.test(key)) return "xc_skiing";
  if (/^(resort_skiing|skiing|snowboarding)/.test(key)) return "resort_skiing";
  if (key.startsWith("strength")) return "strength";
  return key;
}

export type TotalsPeriod = "week" | "month" | "total";

/**
 * Activity totals per period and sport, plus an `all` row per period. Rows are
 * compact activities (summarizeActivity), passed through resolveMultisport
 * first. With a single sport, the repeated `all` rows are left out.
 */
export function activityTotals(activities: Row[], by: TotalsPeriod): Row[] {
  type Totals = { count: number; km: number; min: number; ascent: number; load: number; hrSum: number; hrMin: number };
  const empty = (): Totals => ({ count: 0, km: 0, min: 0, ascent: 0, load: 0, hrSum: 0, hrMin: 0 });
  const groups = new Map<string, Map<string, Totals>>();

  for (const activity of activities) {
    const date = String(activity.start ?? "").slice(0, 10);
    const period = by === "total" ? "total" : by === "month" ? date.slice(0, 7) : isoWeekStart(date);
    const sports = groups.get(period) ?? new Map<string, Totals>();
    groups.set(period, sports);
    for (const key of [sportOf(String(activity.type ?? "unknown")), "all"]) {
      const totals = sports.get(key) ?? empty();
      sports.set(key, totals);
      if (activity.loadOnly) {
        // A race wrapper: its legs are counted separately; only its load counts here.
        totals.load += num(activity.load) ?? 0;
        if (key !== "all") totals.count += 1;
        continue;
      }
      const minutes = num(activity.timeMin) ?? 0;
      totals.count += 1;
      totals.km += num(activity.distKm) ?? 0;
      totals.min += minutes;
      totals.ascent += num(activity.ascentM) ?? 0;
      totals.load += num(activity.load) ?? 0;
      if (num(activity.avgHR)) {
        totals.hrSum += (activity.avgHR as number) * minutes;
        totals.hrMin += minutes;
      }
    }
  }

  const periodFields = (period: string): Row => (by === "total" ? {} : by === "month" ? { month: period } : { week: period });
  // With one sport in the whole result, the `all` rows only repeat it.
  const sportsSeen = new Set([...groups.values()].flatMap((sports) => [...sports.keys()].filter((key) => key !== "all")));
  const showAll = sportsSeen.size > 1;
  return [...groups]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([period, sports]) =>
      [...sports]
        .filter(([sport]) => showAll || sport !== "all")
        .sort(([a], [b]) => (a === "all" ? 1 : b === "all" ? -1 : a.localeCompare(b)))
        .map(([sport, totals]) => ({
          ...periodFields(period),
          sport,
          count: totals.count,
          distKm: totals.km > 0 ? round(totals.km, 1) : undefined,
          hours: totals.min > 0 ? round(totals.min / 60, 2) : undefined,
          ascentM: totals.ascent > 0 ? Math.round(totals.ascent) : undefined,
          load: Math.round(totals.load),
          avgHR: totals.hrMin > 0 ? Math.round(totals.hrSum / totals.hrMin) : undefined,
        })),
    );
}

const minutesOf = (start: unknown) => {
  const time = Date.parse(`${String(start ?? "").replace(" ", "T").slice(0, 16)}:00Z`);
  return Number.isNaN(time) ? undefined : time / 60_000;
};

/**
 * Multisport races (triathlon…) come as a wrapper plus one activity per leg.
 * Legs keep their distance, time and heart rate under their own sport, but
 * Garmin's training load on legs is cumulative (the last leg carries the whole
 * race), so leg loads are cleared and the wrapper contributes only its load,
 * once, as a `multisport` row. A leg is any other activity that starts while
 * the wrapper runs. Wrappers without legs in the list stay as they are.
 */
export function resolveMultisport(activities: Row[]): Row[] {
  const legsOf = new Map<Row, Row[]>();
  for (const activity of activities) {
    if (!isMultisport(String(activity.type ?? ""))) continue;
    const from = minutesOf(activity.start);
    if (from === undefined) continue;
    const to = from + (num(activity.timeMin) ?? 0);
    const legs = activities.filter((other) => {
      if (other === activity) return false;
      const start = minutesOf(other.start);
      return start !== undefined && start >= from && start <= to;
    });
    if (legs.length > 0) legsOf.set(activity, legs);
  }
  const legs = new Set([...legsOf.values()].flat());
  return activities.map((activity) => {
    if (legsOf.has(activity)) return { start: activity.start, type: "multisport", load: activity.load, loadOnly: true };
    if (legs.has(activity)) return { ...activity, load: undefined };
    return activity;
  });
}

export const SPORT_FAMILIES = ["running", "cycling", "swimming", "strength", "hiking", "walking", "ski_touring", "resort_skiing", "xc_skiing"];

/**
 * Garmin's search filter only accepts parent categories, verified against a
 * real account: running, cycling, swimming, hiking, fitness_equipment and
 * multi_sport work; child keys such as road_biking, lap_swimming or
 * strength_training are rejected with HTTP 400.
 */
const PARENT_OF_FAMILY: Record<string, string> = {
  running: "running",
  cycling: "cycling",
  swimming: "swimming",
  hiking: "hiking",
  walking: "walking",
  strength: "fitness_equipment",
};
const PARENTS = new Set([...Object.values(PARENT_OF_FAMILY), "multi_sport"]);

export interface SportFilter {
  /** Parent category sent to Garmin, if there is one. */
  garminKey?: string;
  /** Local check on each activity's type key, when the parent is broader than what was asked. */
  matches?: (typeKey: string) => boolean;
}

/**
 * How to filter by `sport`: a family (running, strength, ski_touring…), a
 * Garmin parent category, or any Garmin type key (road_biking,
 * trail_running…). Garmin gets the parent category; anything narrower is
 * filtered locally.
 */
export function sportFilter(sport: string | undefined): SportFilter {
  if (!sport) return {};
  if (SPORT_FAMILIES.includes(sport)) {
    const garminKey = PARENT_OF_FAMILY[sport];
    // Families that are a whole Garmin parent need no local check.
    if (garminKey === sport) return { garminKey };
    return { garminKey, matches: (typeKey) => sportOf(typeKey) === sport };
  }
  if (PARENTS.has(sport)) return { garminKey: sport };
  const wanted = normalize(sport);
  return { garminKey: PARENT_OF_FAMILY[sportOf(sport)], matches: (typeKey) => normalize(typeKey) === wanted };
}
