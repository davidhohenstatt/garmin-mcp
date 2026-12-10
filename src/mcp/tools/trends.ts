import { z } from "zod";
import { daysBetween } from "../../garmin/dates";
import { type ToolContext, READ_ONLY, dateRange, fetchInWindows, resolveRange } from "../context";
import { error, jsonResult, safely, table } from "../result";
import { aggregate, summarizeDay, summarizeHrv, summarizeSleep, summarizeWeighIn } from "../summaries";

type Row = Record<string, unknown>;
type Source = "daily" | "sleep" | "hrv" | "weight" | "vo2max";

/** Each metric is a few columns from one Garmin source; only the sources a request needs are fetched. */
const METRICS = {
  sleep: { source: "sleep", columns: ["sleepH", "sleepScore", "deepH", "remH"] },
  hrv: { source: "hrv", columns: ["hrv", "hrvLow", "hrvHigh", "hrvStatus"] },
  restingHR: { source: "daily", columns: ["restingHR"] },
  bodyBattery: { source: "daily", columns: ["bbMax", "bbMin"] },
  stress: { source: "daily", columns: ["avgStress"] },
  steps: { source: "daily", columns: ["steps"] },
  intensity: { source: "daily", columns: ["modMin", "vigMin"] },
  calories: { source: "daily", columns: ["activeKcal"] },
  spo2: { source: "daily", columns: ["avgSpO2"] },
  weight: { source: "weight", columns: ["weightKg", "fatPct", "muscleKg"] },
  bodyComposition: { source: "weight", columns: ["waterPct", "boneKg", "visceralFat"] },
  vo2max: { source: "vo2max", columns: ["vo2Run", "vo2Bike"] },
} as const satisfies Record<string, { source: Source; columns: readonly string[] }>;

type Metric = keyof typeof METRICS;
const METRIC_NAMES = Object.keys(METRICS) as [Metric, ...Metric[]];
const DEFAULT_METRICS: Metric[] = ["sleep", "hrv", "restingHR", "bodyBattery", "stress"];

/** Day rows for short ranges, weeks up to half a year, months beyond: keeps a year in one small table. */
const autoPeriod = (days: number) => (days <= 31 ? "day" : days <= 183 ? "week" : "month");

export function registerTrendsTool({ server, garmin, today }: ToolContext) {
  server.registerTool(
    "garmin_trends",
    {
      title: "Trends",
      description:
        "Health metrics over a date range as one table: a row per day, or per ISO week (Monday) or month with averages. Pick metrics; default is the recovery set (sleep, hrv, restingHR, bodyBattery, stress). vo2max gives Garmin's running and cycling VO2max on the days it was updated. Sleep and HRV belong to the wake-up date. Weight is in kg. Range defaults to the last 14 days, max 366; period defaults to day up to 31 days, week up to 183, month beyond.",
      inputSchema: z.object({
        metrics: z.array(z.enum(METRIC_NAMES)).min(1).optional(),
        ...dateRange,
        period: z.enum(["day", "week", "month"]).optional(),
      }),
      annotations: { title: "Trends", ...READ_ONLY },
    },
    ({ metrics = DEFAULT_METRICS, period, ...input }) =>
      safely(async () => {
        const range = resolveRange(today, input, { defaultDays: 14 });
        if ("error" in range) return error(range.error);
        const { start, end } = range;
        const sources = new Set<Source>(metrics.map((metric) => METRICS[metric].source));

        const fetchers: Record<Source, () => Promise<Row[]>> = {
          // Garmin answers 500 for daily summaries over more than ~264 days per request.
          daily: () =>
            fetchInWindows<Row>(start, end, 180, async (from, to) => {
              const page = await garmin.getJson<{ data?: Row[] }>("/usersummary-service/v2/dailysummaries", { startDate: from, endDate: to });
              return page?.data ?? [];
            }).then((days) => days.map(summarizeDay)),
          sleep: () =>
            fetchInWindows<Row>(start, end, 31, (from, to) =>
              garmin.getJson<Row[]>("/sleep-service/sleep/dailySleepSummariesByDate", { startDate: from, endDate: to }),
            ).then((nights) => nights.map(summarizeSleep)),
          hrv: () =>
            fetchInWindows<Row>(start, end, 31, async (from, to) => {
              const page = await garmin.getJson<{ hrvSummaries?: Row[] }>(`/hrv-service/hrv/daily/${from}/${to}`);
              return page?.hrvSummaries ?? [];
            }).then((nights) => nights.map(summarizeHrv)),
          // Running and cycling VO2max, on the days Garmin updated them.
          vo2max: () =>
            fetchInWindows<Row>(start, end, 180, async (from, to) => {
              const entries = (await garmin.getJson<Row[]>(`/metrics-service/metrics/maxmet/daily/${from}/${to}`)) ?? [];
              return entries.flatMap((entry) => {
                const cycling = entry.cycling as Row | undefined;
                const running = (entry.generic ?? entry.running) as Row | undefined;
                return [
                  ...(running ? [{ date: running.calendarDate, vo2Run: running.vo2MaxPreciseValue ?? running.vo2MaxValue }] : []),
                  ...(cycling ? [{ date: cycling.calendarDate, vo2Bike: cycling.vo2MaxPreciseValue ?? cycling.vo2MaxValue }] : []),
                ];
              });
            }),
          // One request covers a year; several weigh-ins a day keep the last one.
          weight: async () => {
            const entries = (await garmin.getJson<Row[]>(`/weight-service/weight/all/${start}/${end}`)) ?? [];
            const order = (entry: Row) => String(entry.timestampGMT ?? entry.samplePk ?? "");
            return [...entries].sort((a, b) => order(a).localeCompare(order(b))).map(summarizeWeighIn);
          },
        };

        // Sources run one after another: Garmin publishes no rate limits.
        const byDate = new Map<string, Row>();
        const columns = new Set(metrics.flatMap((metric) => METRICS[metric].columns as readonly string[]));
        for (const source of sources) {
          for (const row of await fetchers[source]()) {
            const date = String(row.date ?? "");
            if (!date) continue;
            const merged = byDate.get(date) ?? { date };
            for (const column of columns) if (row[column] !== undefined && row[column] !== null) merged[column] = row[column];
            byDate.set(date, merged);
          }
        }

        const rows = [...byDate.values()]
          .filter((row) => Object.keys(row).length > 1)
          .sort((a, b) => String(a.date).localeCompare(String(b.date)));
        const resolved = period ?? autoPeriod(daysBetween(start, end));
        if (rows.length === 0) return jsonResult(null);
        return jsonResult(table(aggregate(rows, resolved)), {
          note: `${start} to ${end}, per ${resolved}${resolved === "day" ? "" : " (averages; days = days with data)"}.`,
        });
      }),
  );
}
