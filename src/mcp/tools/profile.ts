import { z } from "zod";
import { type ToolContext, READ_ONLY } from "../context";
import { error, jsonResult, safely } from "../result";
import { inKilograms } from "../summaries";

/** Personal API paths: `/<name>-service/...`, letters, digits and `_ . / -` only. */
const SAFE_PATH = /^\/[a-z][a-z0-9-]*-service\/[A-Za-z0-9_./-]*$/;

export function registerProfileTools({ server, garmin, today }: ToolContext) {
  server.registerTool(
    "garmin_profile",
    {
      title: "Profile",
      description: "Heart rate zones per sport (method, zone floors, resting/max/threshold HR) and Garmin's fitness age.",
      inputSchema: z.object({}),
      annotations: { title: "Profile", ...READ_ONLY },
    },
    () =>
      safely(async () => {
        const [zones, fitnessAge] = await Promise.all([
          garmin.getJson("/biometric-service/heartRateZones/v2"),
          garmin.getJson(`/fitnessage-service/fitnessage/v2/${today}`, { fullHistoryScan: true }).catch(() => null),
        ]);
        return jsonResult({ heartRateZones: zones, fitnessAge });
      }),
  );

  server.registerTool(
    "garmin_raw",
    {
      title: "Raw Personal API read",
      description:
        "Read-only GET of any Garmin Personal API path, for data the other tools don't cover. Examples: /nutrition-service/food/logs/{date}, /usersummary-service/stats/hydration/daily/{from}/{to}, /wellness-service/wellness/daily/spo2acclimation/{date}, /goal-service/goal/user/effective/weightgoal/{from}/{to}, /userprofile-service/userprofile/settings, /activity-service/activity/{id}. Prefer the other tools: raw responses are large.",
      inputSchema: z.object({
        path: z.string().describe("Path starting with /<name>-service/."),
        query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      }),
      annotations: { title: "Raw Personal API read", ...READ_ONLY },
    },
    ({ path, query }) =>
      safely(async () => {
        if (!SAFE_PATH.test(path) || path.includes("..")) return error("path must look like /<name>-service/..., without '..'.");
        if (path.startsWith("/download-service/")) return error("Activity files are binary: use garmin_activity.");
        const data = await garmin.getJson(path, query);
        return jsonResult(/^\/(weight|goal)-service\//.test(path) ? inKilograms(data) : data);
      }),
  );
}
