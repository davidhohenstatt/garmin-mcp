import { z } from "zod";
import { GarminApiError } from "../../garmin/client";
import { addDays } from "../../garmin/dates";
import { decodeActivity, isFit, unzipActivity } from "../../garmin/fit";
import { summaryStart } from "../../garmin/location";
import { type ToolContext, READ_ONLY, date } from "../context";
import { error, jsonResult, safely, table } from "../result";
import {
  SPORT_FAMILIES,
  activityTotals,
  resolveMultisport,
  sportFilter,
  sportOf,
  summarizeActivity,
  swimPace,
} from "../summaries";

type Row = Record<string, unknown>;

const PAGE_SIZE = 100;
/** Upper bound for groupBy and local sport filters, which page through every match: ten requests. */
const MAX_SCANNED_ACTIVITIES = 1000;
/** groupBy without a start date covers the last 12 weeks rather than all time. */
const DEFAULT_TOTALS_DAYS = 84;
const TIMELINE_ROWS = 120;

const num = (value: unknown) => (typeof value === "number" ? value : undefined);
const positive = (value: unknown) => (typeof value === "number" && value > 0 ? value : undefined);
const round = (value: unknown, digits = 0) => {
  const n = num(value);
  return n === undefined ? undefined : Math.round(n * 10 ** digits) / 10 ** digits;
};

/** "Zürich" → "Zurich": Garmin's automatic activity names have no accents. */
const withoutAccents = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "");

/** Split length by sport: kilometres on foot and on skis, 5 km on the bike, none elsewhere. */
function splitMetersFor(sport: string): number {
  if (["running", "walking", "hiking", "ski_touring", "xc_skiing"].includes(sport)) return 1000;
  if (sport === "cycling") return 5000;
  return 0;
}

/** Pool length: the activity search reports centimetres (2500), the activity summary metres (25). */
function poolMeters(value: unknown): number | undefined {
  const length = positive(value);
  return length === undefined ? undefined : length > 100 ? length / 100 : length;
}

/** The summary of `activity-service/activity/{id}`, in the same short columns as search rows. */
function summarizeDetail(detail: Row): Row {
  const s = (detail.summaryDTO ?? {}) as Row;
  const type = (detail.activityTypeDTO as { typeKey?: string } | undefined)?.typeKey;
  const pick = (...keys: string[]) => keys.map((key) => s[key]).find((value) => value !== undefined && value !== null);
  const speed = positive(pick("averageSpeed"));
  const swim = sportOf(String(type ?? "")) === "swimming";
  const minutes = (value: unknown) => (positive(value) !== undefined ? round((value as number) / 60, 1) : undefined);
  return {
    name: detail.activityName,
    type,
    start: typeof s.startTimeLocal === "string" ? s.startTimeLocal.slice(0, 16) : s.startTimeLocal,
    place: detail.locationName,
    distKm: positive(s.distance) !== undefined ? round((s.distance as number) / 1000, 2) : undefined,
    timeMin: minutes(s.duration),
    movingMin: minutes(s.movingDuration),
    ...(swim
      ? {
          pace100m: swimPace(s.distance, s.movingDuration),
          swolf: pick("averageSwolf"),
          poolM: poolMeters(pick("poolLength")),
          lengths: pick("activeLengths"),
        }
      : { kmh: speed !== undefined ? round(speed * 3.6, 1) : undefined }),
    ascentM: positive(round(s.elevationGain)),
    descentM: positive(round(s.elevationLoss)),
    avgHR: round(s.averageHR),
    maxHR: round(s.maxHR),
    avgW: positive(round(pick("averagePower", "avgPower"))),
    normW: positive(round(pick("normalizedPower", "normPower"))),
    best20W: positive(round(pick("maxPowerTwentyMinutes"))),
    ftp: positive(pick("functionalThresholdPower")),
    tss: round(pick("trainingStressScore")),
    if: round(pick("intensityFactor"), 2),
    // Summary cadence is per minute in steps (running) or revolutions (cycling).
    cadence: positive(round(pick("averageRunCadence", "averageBikeCadence", "averageSwimCadence"))),
    load: round(pick("activityTrainingLoad", "trainingLoad")),
    aeroTE: round(pick("trainingEffect", "aerobicTrainingEffect"), 1),
    anaeTE: round(pick("anaerobicTrainingEffect"), 1),
    teLabel: pick("trainingEffectLabel"),
    vo2max: pick("vO2MaxValue"),
    bbDelta: pick("differenceBodyBattery"),
    kcal: round(s.calories),
  };
}

const unknownSport = (sport: string) =>
  error(
    `Garmin doesn't know the sport "${sport}". Use a family (${SPORT_FAMILIES.join(", ")}) or a Garmin type key such as trail_running, road_biking, lap_swimming or indoor_cycling.`,
  );

export function registerActivityTools({ server, garmin, today }: ToolContext) {
  server.registerTool(
    "garmin_activities",
    {
      title: "Activities",
      description: `List activities newest first, or with groupBy totals per week, month or range and sport (count, km, hours, ascent, load, avg HR). sport takes a family (${SPORT_FAMILIES.join(", ")}) or a Garmin type key (road_biking, trail_running…). Triathlon legs count under their sport; the race load once as multisport. groupBy without startDate covers 12 weeks. Swim rows have pace per 100 m. Use an id with garmin_activity.`,
      inputSchema: z.object({
        startDate: date("Earliest start date").optional(),
        endDate: date("Latest start date").optional(),
        sport: z.string().optional(),
        search: z.string().optional().describe("Text in the activity name."),
        groupBy: z.enum(["week", "month", "total"]).optional(),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().nonnegative().default(0),
      }),
      annotations: { title: "Activities", ...READ_ONLY },
    },
    ({ startDate, endDate, sport, search, groupBy, limit, offset }) =>
      safely(async () => {
        const { garminKey, matches } = sportFilter(sport);
        const page = (start: number, size: number, excludeChildren: boolean, from: string | undefined, text: string | undefined) =>
          garmin.getJson<Row[]>("/activitylist-service/activities/search/activities", {
            start,
            limit: size,
            startDate: from,
            endDate,
            activityType: garminKey,
            search: text,
            excludeChildren,
          });
        /** Every match, page by page, up to MAX_SCANNED_ACTIVITIES. */
        const scan = async (excludeChildren: boolean, from: string | undefined, text: string | undefined) => {
          const all: Row[] = [];
          for (let start = 0; start < MAX_SCANNED_ACTIVITIES; start += PAGE_SIZE) {
            const rows = (await page(start, PAGE_SIZE, excludeChildren, from, text)) ?? [];
            all.push(...rows);
            if (rows.length < PAGE_SIZE) break;
          }
          return all;
        };
        /** Retry once without accents when an accented search finds nothing. */
        const withAccentFallback = async <T extends unknown[]>(run: (text: string | undefined) => Promise<T>) => {
          const first = await run(search);
          if (first.length > 0 || !search || withoutAccents(search) === search) return first;
          return run(withoutAccents(search));
        };
        const ofSport = (rows: Row[]) => (matches ? rows.filter((row) => row.loadOnly || matches(String(row.type ?? ""))) : rows);
        const noneFound = () =>
          error(
            `No ${sport} activities in this range. sport takes a family (${SPORT_FAMILIES.join(", ")}) or a Garmin type key such as trail_running, road_biking, lap_swimming, indoor_cycling or strength_training.`,
          );

        try {
          if (groupBy) {
            const from = startDate ?? addDays(endDate ?? today, -(DEFAULT_TOTALS_DAYS - 1));
            // Children included: multisport legs then count as swim, bike and run.
            const all = await withAccentFallback((text) => scan(false, from, text));
            const activities = ofSport(resolveMultisport(all.map(summarizeActivity)));
            if (sport && activities.length === 0) return noneFound();
            const capped = all.length >= MAX_SCANNED_ACTIVITIES;
            const races = activities.some((row) => row.loadOnly) ? " Race training load is in the multisport rows; legs carry distance and time." : "";
            return jsonResult(table(activityTotals(activities, groupBy)), {
              note:
                `${activities.filter((row) => !row.loadOnly).length} activities from ${from} to ${endDate ?? today}; periods without activities are not listed.${races}` +
                (capped ? ` Capped at ${MAX_SCANNED_ACTIVITIES}: narrow the range for complete totals.` : ""),
            });
          }

          if (matches) {
            // Narrower than Garmin's parent category: fetch the parent, filter locally, then page.
            const all = ofSport((await withAccentFallback((text) => scan(true, startDate, text))).map(summarizeActivity));
            const rows = all.slice(offset, offset + limit);
            if (rows.length === 0) return offset > 0 ? jsonResult(null) : noneFound();
            const more = all.length > offset + limit ? ` More: offset=${offset + limit}.` : "";
            return jsonResult(table(rows), { note: `${rows.length} ${sport} activities, newest first.${more}` });
          }

          const rows = (await withAccentFallback(async (text) => (await page(offset, limit, true, startDate, text)) ?? [])).map(summarizeActivity);
          if (rows.length === 0) return jsonResult(null);
          const more = rows.length === limit ? ` More may exist: offset=${offset + limit}.` : "";
          return jsonResult(table(rows), { note: `${rows.length} activities, newest first.${more}` });
        } catch (cause) {
          if (cause instanceof GarminApiError && cause.status === 400 && sport) return unknownSport(sport);
          throw cause;
        }
      }),
  );

  server.registerTool(
    "garmin_activity",
    {
      title: "Activity details",
      description:
        "One activity: summary (incl. training-effect label, TSS/IF/FTP on rides, Body Battery impact), laps, splits (1 km on foot and skis with pace, 5 km on the bike with km/h; skipped when laps are regular auto-laps), seconds in HR and power zones 0-5, strength sets (exercise, reps, kg), triathlon legs, coarse start location. Swims: laps with pace per 100 m and rests folded in. timeline adds ~120 samples (s, distance, km/h, HR, cadence per leg, power, altitude).",
      inputSchema: z.object({
        id: z.number().int().positive().describe("Activity id from garmin_activities or garmin_day."),
        timeline: z.boolean().default(false),
      }),
      annotations: { title: "Activity details", ...READ_ONLY },
    },
    ({ id, timeline }) =>
      safely(async () => {
        const [detail, file] = await Promise.allSettled([
          garmin.getJson<Row>(`/activity-service/activity/${id}`),
          garmin.getBytes(`/download-service/files/activity/${id}`),
        ]);
        if (detail.status === "rejected") {
          // Garmin answers 403 rather than 404 for an id that isn't in this account.
          if (detail.reason instanceof GarminApiError && [403, 404].includes(detail.reason.status)) {
            return error(`No activity with id ${id} in this account. Take ids from garmin_activities or garmin_day.`);
          }
          throw detail.reason;
        }
        if (!detail.value) return jsonResult(null);

        const summary = summarizeDetail(detail.value);
        const sport = sportOf(String(summary.type ?? ""));
        const fit = file.status === "fulfilled" ? unzipActivity(file.value).find(({ data }) => isFit(data)) : undefined;
        const decoded = fit
          ? decodeActivity(fit.data, {
              timeline,
              maxRows: TIMELINE_ROWS,
              splitMeters: splitMetersFor(sport),
              splitStyle: sport === "cycling" ? "speed" : "pace",
              swim: sport === "swimming",
            })
          : undefined;
        const { startLocation: fitStart, ...details } = decoded ?? {};
        const startLocation = summaryStart(detail.value) ?? fitStart;

        if (!fit && file.status === "rejected") console.error(JSON.stringify({ message: "FIT download failed", id }));
        return jsonResult(
          { id, ...summary, startLocation, ...details },
          fit ? {} : { note: "No FIT file for this activity: laps, splits, zones and sets are unavailable." },
        );
      }),
  );
}
