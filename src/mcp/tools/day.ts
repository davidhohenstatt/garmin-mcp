import { z } from "zod";
import { GarminApiError } from "../../garmin/client";
import { type ToolContext, READ_ONLY, optionalDate } from "../context";
import { error, jsonResult, safely, table, text } from "../result";
import { summarizeActivity, summarizeDay, summarizeHrv, summarizeSleep } from "../summaries";

type Row = Record<string, unknown>;

/** Drop the repeated date and empty fields from a one-day row. */
const strip = (row: Row | undefined) =>
  row && Object.fromEntries(Object.entries(row).filter(([key, value]) => key !== "date" && value !== undefined && value !== null));

/** One day at a glance: wellness, last night's sleep, overnight HRV and the day's activities. */
export function registerDayTool({ server, garmin, today }: ToolContext) {
  server.registerTool(
    "garmin_day",
    {
      title: "Day snapshot",
      description:
        "One day at a glance: last night's sleep (bed/wake time, score, stages, Garmin's feedback, need for tonight), overnight HRV vs baseline band, resting HR, Body Battery (peak, low, charged, drained), naps, stress, steps, intensity minutes and the day's activities. Start here for 'how did I sleep', 'how recovered am I' or 'what did I do on <date>'.",
      inputSchema: z.object({ date: optionalDate() }),
      annotations: { title: "Day snapshot", ...READ_ONLY },
    },
    ({ date = today }) =>
      safely(async () => {
        if (date > today) return text(`${date} is in the future: there is no data yet (today is ${today}).`);
        const parts = await Promise.allSettled([
          garmin.getJson<{ data?: Row[] }>("/usersummary-service/v2/dailysummaries", { startDate: date, endDate: date }),
          garmin.getJson<Row[]>("/sleep-service/sleep/dailySleepSummariesByDate", { startDate: date, endDate: date }),
          garmin.getJson<{ hrvSummaries?: Row[] }>(`/hrv-service/hrv/daily/${date}/${date}`),
          garmin.getJson<Row[]>("/activitylist-service/activities/search/activities", {
            startDate: date,
            endDate: date,
            limit: 20,
            excludeChildren: true,
          }),
        ]);
        const failed = parts.filter((part): part is PromiseRejectedResult => part.status === "rejected");
        if (failed.length === parts.length) {
          const reason = failed[0]!.reason;
          return error(reason instanceof GarminApiError ? reason.message : "Could not reach Garmin. Retry later.");
        }
        const value = <T>(index: number) => (parts[index]!.status === "fulfilled" ? (parts[index] as PromiseFulfilledResult<T>).value : null);

        const day = value<{ data?: Row[] }>(0)?.data?.[0];
        const night = value<Row[]>(1)?.[0];
        const hrv = value<{ hrvSummaries?: Row[] }>(2)?.hrvSummaries?.[0];
        const activities = (value<Row[]>(3) ?? []).map(summarizeActivity).map(({ start, ...row }) => ({
          ...row,
          time: typeof start === "string" ? start.slice(11) : start,
        }));
        const missing = ["wellness", "sleep", "hrv", "activities"].filter((_, index) => parts[index]!.status === "rejected");
        if (!day && !night && !hrv && activities.length === 0 && missing.length === 0) {
          return text(`Garmin has no data for ${date}: the watch wasn't worn or synced that day, or it is before the account's first data.`);
        }

        return jsonResult(
          {
            date,
            ...(night && { sleep: strip(summarizeSleep(night)) }),
            ...(hrv && { hrv: strip(summarizeHrv(hrv)) }),
            ...(day && { wellness: strip(summarizeDay(day)) }),
            ...(activities.length > 0 && { activities: table(activities) }),
          },
          missing.length > 0 ? { note: `Garmin did not return: ${missing.join(", ")}.` } : {},
        );
      }),
  );
}
