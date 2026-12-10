import { z } from "zod";
import { addDays } from "../../garmin/dates";
import { decodeActivity, isFit, unzipActivity } from "../../garmin/fit";
import { summaryStart } from "../../garmin/location";
import { type ToolContext, READ_ONLY, date } from "../context";
import { jsonResult, safely, table } from "../result";
import { activityTotals, sportOf, summarizeActivity, withoutMultisportWrappers } from "../summaries";

type Row = Record<string, unknown>;

const PAGE_SIZE = 100;
/** Upper bound for groupBy, which pages through every match: ten requests. */
const MAX_GROUPED_ACTIVITIES = 1000;
/** groupBy without a start date covers the last 12 weeks rather than all time. */
const DEFAULT_TOTALS_DAYS = 84;
const TIMELINE_ROWS = 120;

const num = (value: unknown) => (typeof value === "number" ? value : undefined);
const round = (value: unknown, digits = 0) => {
  const n = num(value);
  return n === undefined ? undefined : Math.round(n * 10 ** digits) / 10 ** digits;
};

/** Split length by sport: kilometres on foot and on skis, 5 km on the bike, none elsewhere. */
function splitMetersFor(sport: string): number {
  if (["running", "walking", "hiking", "ski_touring", "xc_skiing"].includes(sport)) return 1000;
  if (sport === "cycling") return 5000;
  return 0;
}

/** The summary of `activity-service/activity/{id}`, in the same short columns as search rows. */
function summarizeDetail(detail: Row): Row {
  const s = (detail.summaryDTO ?? {}) as Row;
  const type = (detail.activityTypeDTO as { typeKey?: string } | undefined)?.typeKey;
  const pick = (...keys: string[]) => keys.map((key) => s[key]).find((value) => value !== undefined && value !== null);
  const speed = num(pick("averageSpeed"));
  return {
    name: detail.activityName,
    type,
    start: typeof s.startTimeLocal === "string" ? s.startTimeLocal.slice(0, 16) : s.startTimeLocal,
    place: detail.locationName,
    distKm: num(s.distance) ? round((s.distance as number) / 1000, 2) : undefined,
    timeMin: round(num(s.duration) !== undefined ? (s.duration as number) / 60 : undefined, 1),
    movingMin: round(num(s.movingDuration) !== undefined ? (s.movingDuration as number) / 60 : undefined, 1),
    kmh: speed !== undefined ? round(speed * 3.6, 1) : undefined,
    ascentM: round(s.elevationGain),
    descentM: round(s.elevationLoss),
    avgHR: round(s.averageHR),
    maxHR: round(s.maxHR),
    avgW: round(pick("averagePower", "avgPower")),
    normW: round(pick("normalizedPower", "normPower")),
    cadence: round(pick("averageRunCadence", "averageBikeCadence", "averageSwimCadence")),
    load: round(pick("activityTrainingLoad", "trainingLoad")),
    aeroTE: round(pick("trainingEffect", "aerobicTrainingEffect"), 1),
    anaeTE: round(pick("anaerobicTrainingEffect"), 1),
    vo2max: pick("vO2MaxValue"),
    kcal: round(s.calories),
  };
}

export function registerActivityTools({ server, garmin, today }: ToolContext) {
  server.registerTool(
    "garmin_activities",
    {
      title: "Activities",
      description:
        "List activities newest first, or with groupBy return totals per week, month or range and sport (count, km, hours, ascent, training load, avg HR). Sports merge subtypes (running = road+trail+treadmill; ski_touring is separate from resort_skiing; triathlon legs count as swim/bike/run). groupBy without startDate covers 12 weeks. Use an id with garmin_activity.",
      inputSchema: z.object({
        startDate: date("Earliest start date").optional(),
        endDate: date("Latest start date").optional(),
        sport: z.string().optional().describe("Garmin type key, e.g. running, cycling, swimming, strength_training, backcountry_skiing."),
        search: z.string().optional().describe("Text in the activity name."),
        groupBy: z.enum(["week", "month", "total"]).optional(),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().nonnegative().default(0),
      }),
      annotations: { title: "Activities", ...READ_ONLY },
    },
    ({ startDate, endDate, sport, search, groupBy, limit, offset }) =>
      safely(async () => {
        const page = (start: number, size: number, excludeChildren: boolean, from = startDate) =>
          garmin.getJson<Row[]>("/activitylist-service/activities/search/activities", {
            start,
            limit: size,
            startDate: from,
            endDate,
            activityType: sport,
            search,
            excludeChildren,
          });

        if (groupBy) {
          const from = startDate ?? addDays(endDate ?? today, -(DEFAULT_TOTALS_DAYS - 1));
          const all: Row[] = [];
          for (let start = 0; start < MAX_GROUPED_ACTIVITIES; start += PAGE_SIZE) {
            // Children included: multisport legs then count as swim, bike and run.
            const rows = (await page(start, PAGE_SIZE, false, from)) ?? [];
            all.push(...rows);
            if (rows.length < PAGE_SIZE) break;
          }
          const activities = withoutMultisportWrappers(all.map(summarizeActivity));
          const capped = all.length >= MAX_GROUPED_ACTIVITIES;
          return jsonResult(table(activityTotals(activities, groupBy)), {
            note:
              `${activities.length} activities from ${from} to ${endDate ?? today}; periods without activities are not listed.` +
              (capped ? ` Capped at ${MAX_GROUPED_ACTIVITIES}: narrow the range for complete totals.` : ""),
          });
        }

        const rows = ((await page(offset, limit, true)) ?? []).map(summarizeActivity);
        if (rows.length === 0) return jsonResult(null);
        const more = rows.length === limit ? ` More may exist: offset=${offset + limit}.` : "";
        return jsonResult(table(rows), { note: `${rows.length} activities, newest first.${more}` });
      }),
  );

  server.registerTool(
    "garmin_activity",
    {
      title: "Activity details",
      description:
        "One activity: summary, laps, splits (1 km on foot and skis, 5 km on the bike) with pace and HR, seconds in HR and power zones 0-5, strength sets (exercise, reps, kg) and coarse start location. timeline adds ~120 evenly spaced samples (s, distance, km/h, HR, cadence, power, altitude). Running cadence is per leg: double it for steps/min.",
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
        if (detail.status === "rejected") throw detail.reason;
        if (!detail.value) return jsonResult(null);

        const summary = summarizeDetail(detail.value);
        const sport = sportOf(String(summary.type ?? ""));
        const fit =
          file.status === "fulfilled"
            ? unzipActivity(file.value).find(({ data }) => isFit(data))
            : undefined;
        const decoded = fit
          ? decodeActivity(fit.data, { timeline, maxRows: TIMELINE_ROWS, splitMeters: splitMetersFor(sport) })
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

