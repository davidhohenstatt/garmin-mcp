import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { GarminClient } from "../garmin/client";
import { today } from "../garmin/dates";
import type { ToolContext } from "./context";
import { registerActivityTools } from "./tools/activities";
import { registerDayTool } from "./tools/day";
import { registerProfileTools } from "./tools/profile";
import { registerTrendsTool } from "./tools/trends";

export const SERVER_INFO = { name: "garmin-mcp", title: "Garmin Connect", version: "0.2.0" } as const;

function instructions(date: string, timeZone: string): string {
  const weekday = new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
  return `The user's own Garmin data, read-only. Today is ${weekday} ${date} (${timeZone}); today's data is partial until the watch syncs. Dates are YYYY-MM-DD; sleep and HRV belong to the wake-up date. Results are compact tables ({columns, rows}); units are in column names. Not available from Garmin: training readiness, training status, race predictions. Say so rather than estimating.`;
}

/** Build a fresh server per request (the handler is stateless). */
export function createServer(env: Env): McpServer {
  const timeZone = env.TIMEZONE || "UTC";
  const ctx: ToolContext = {
    server: new McpServer(SERVER_INFO, { instructions: instructions(today(timeZone), timeZone) }),
    garmin: new GarminClient({ apiKey: env.GARMIN_API_KEY, region: env.GARMIN_REGION, kv: env.OAUTH_KV }),
    today: today(timeZone),
  };

  registerDayTool(ctx);
  registerTrendsTool(ctx);
  registerActivityTools(ctx);
  registerProfileTools(ctx);
  registerPrompts(ctx.server);
  return ctx.server;
}

function registerPrompts(server: McpServer) {
  server.registerPrompt(
    "readiness_check",
    {
      title: "Readiness check",
      description: "How recovered am I today, and what kind of training fits?",
      argsSchema: z.object({ date: z.string().optional().describe("Day to assess (YYYY-MM-DD). Defaults to today.") }),
    },
    ({ date }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Assess my readiness to train ${date ? `on ${date}` : "today"}. Use garmin_day for today, garmin_trends for the last 14 days as a baseline, and garmin_activities with groupBy=week for recent load. Then recommend the kind and intensity of session that fits, and say which signal drives the recommendation.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "training_review",
    {
      title: "Training review",
      description: "Review my recent training: volume, intensity, recovery and trends.",
      argsSchema: z.object({ weeks: z.string().optional().describe("How many weeks to review. Defaults to 4.") }),
    },
    ({ weeks }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Review my last ${weeks || "4"} weeks of training. Use garmin_activities with groupBy=week for volume and load per sport, the activity list for key sessions, and garmin_trends with period=week for sleep, HRV and resting HR alongside. Point out risky ramps, missing recovery and what is going well.`,
          },
        },
      ],
    }),
  );
}
