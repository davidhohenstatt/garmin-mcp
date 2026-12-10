import { Encoder, Profile } from "@garmin/fitsdk";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { zipSync } from "fflate";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import worker from "../src";
import { handleAuthorize } from "../src/auth/authorize";
import { mockGarmin } from "./helpers";

const BASE = "https://garmin-mcp.example.com";
const REDIRECT = "https://client.example.com/callback";

/**
 * An execution context as Cloudflare passes it once Access has signed the
 * owner in (`access.dev` in wrangler.jsonc only applies to `wrangler dev`).
 */
function contextWithAccess(ctx: ExecutionContext): ExecutionContext {
  const access = { aud: env.ACCESS_AUD, getIdentity: async () => ({ email: "owner@example.com" }) };
  return new Proxy(ctx, {
    get(target, property) {
      if (property === "access") return access;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function call(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  // Requests reaching a Worker carry incoming `cf` properties; these tests don't need any.
  const request = new Request(`${BASE}${path}`, init) as Request<unknown, IncomingRequestCfProperties>;
  const response = await worker.fetch(request, env, contextWithAccess(ctx));
  await waitOnExecutionContext(ctx);
  return response;
}
const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Run the whole OAuth flow (DCR, consent, PKCE token exchange) and return an access token. */
async function authorize(): Promise<string | Response> {
  const client = await (
    await call("/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Test client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    })
  ).json<{ client_id: string }>();

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "state-1",
    scope: "garmin:read",
    resource: `${BASE}/mcp`,
  });

  const consent = await call(`/authorize?${query}`);
  const html = await consent.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1] ?? "";
  const cookie = consent.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");

  const approval = await call(`/authorize?${query}`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  if (approval.status !== 302) return approval;

  const code = new URL(approval.headers.get("location")!).searchParams.get("code")!;
  const token = await (
    await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: client.client_id,
        code_verifier: verifier,
        resource: `${BASE}/mcp`,
      }),
    })
  ).json<{ access_token: string }>();
  return token.access_token;
}

let accessToken: string;
let rpcId = 0;

async function rpc<T = any>(method: string, params: object = {}): Promise<T> {
  const response = await call("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await response.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data:"))!.slice(5);
  return JSON.parse(json).result as T;
}

const callTool = (name: string, args: object = {}) =>
  rpc<{ content: Array<{ text: string }>; isError?: boolean }>("tools/call", { name, arguments: args });

describe("OAuth", () => {
  it("challenges unauthenticated MCP requests", async () => {
    const response = await call("/mcp", { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("serves the consent page only to requests that passed this Access application", async () => {
    const request = new Request(`${BASE}/authorize?client_id=x`);
    const withAccess = (aud: string) =>
      ({ access: { aud, getIdentity: async () => ({ email: "owner@example.com" }) } }) as unknown as ExecutionContext;

    expect((await handleAuthorize(request, env, {} as ExecutionContext)).status).toBe(403);
    expect((await handleAuthorize(request, env, withAccess("another-app"))).status).toBe(403);
    expect((await handleAuthorize(request, { ...env, ACCESS_AUD: "" }, withAccess(""))).status).toBe(403);
  });
});

describe("MCP server", () => {
  let garmin: ReturnType<typeof mockGarmin> | undefined;

  beforeAll(async () => {
    const token = await authorize();
    if (typeof token !== "string") throw new Error(`authorization failed: ${token.status}`);
    accessToken = token;
    await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  });

  afterEach(() => garmin?.restore());

  it("exposes six read-only tools within the token budget", async () => {
    const { tools } = await rpc<{ tools: Array<{ name: string; annotations: Record<string, boolean> }> }>("tools/list");
    expect(tools.map((tool) => tool.name)).toEqual([
      "garmin_day",
      "garmin_trends",
      "garmin_activities",
      "garmin_activity",
      "garmin_profile",
      "garmin_raw",
    ]);
    expect(tools.every((tool) => tool.annotations.readOnlyHint)).toBe(true);
    // Tool definitions load into every conversation: keep them under ~2,500 tokens (~3.5 characters each).
    expect(JSON.stringify(tools).length).toBeLessThan(2_500 * 3.5);
  });

  it("combines a day's sleep, HRV, wellness and activities", async () => {
    garmin = mockGarmin((url) => {
      if (url.pathname.includes("dailysummaries")) {
        return Response.json({ data: [{ calendarDate: "2026-11-01", heartRate: { restingValue: 44 }, bodyBattery: { maxValue: 90 } }] });
      }
      if (url.pathname.includes("dailySleepSummariesByDate")) {
        return Response.json([{ calendarDate: "2026-11-01", sleepTimeSeconds: 28_800, sleepScores: { overall: { value: 85 } } }]);
      }
      if (url.pathname.includes("/hrv/daily/")) {
        return Response.json({ hrvSummaries: [{ calendarDate: "2026-11-01", lastNightAvg: 70, baseline: { balancedLow: 60, balancedUpper: 80 }, status: "BALANCED" }] });
      }
      return Response.json([
        { activityId: 9, startTimeLocal: "2026-11-01 07:30:00", activityType: { typeKey: "running" }, distance: 10_000, duration: 2700, startLatitude: 47.3712, startLongitude: 8.5401 },
      ]);
    });
    const result = await callTool("garmin_day", { date: "2026-11-01" });
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual({
      date: "2026-11-01",
      sleep: { sleepH: 8, sleepScore: 85 },
      hrv: { hrv: 70, hrvLow: 60, hrvHigh: 80, hrvStatus: "BALANCED" },
      wellness: { restingHR: 44, bbMax: 90 },
      activities: { columns: ["id", "type", "distKm", "timeMin", "startLocation", "time"], rows: [[9, "running", 10, 45, "47.37,8.54", "07:30"]] },
    });
  });

  it("still answers when one part of the day fails", async () => {
    garmin = mockGarmin((url) =>
      url.pathname.includes("/hrv/") ? new Response(null, { status: 500 }) : Response.json(url.pathname.includes("dailysummaries") ? { data: [] } : []),
    );
    const result = await callTool("garmin_day", { date: "2026-11-01" });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain("did not return: hrv");
  });

  it("joins only the sources the requested metrics need, per week for long ranges", async () => {
    garmin = mockGarmin((url) => {
      if (url.pathname.includes("dailysummaries")) {
        const from = url.searchParams.get("startDate")!;
        return Response.json({ data: [{ calendarDate: from, heartRate: { restingValue: 46 } }, { calendarDate: "2026-01-06", heartRate: { restingValue: 48 } }] });
      }
      if (url.pathname.startsWith("/weight-service/")) {
        return Response.json([
          { calendarDate: "2026-01-06", timestampGMT: 2, weight: 78_000, bodyFat: 14.2 },
          { calendarDate: "2026-01-06", timestampGMT: 1, weight: 79_000 },
        ]);
      }
      return new Response("unexpected", { status: 500 });
    });
    const result = await callTool("garmin_trends", { metrics: ["restingHR", "weight"], startDate: "2026-01-05", endDate: "2026-03-01" });
    expect(garmin.calls.map((url) => url.pathname.split("/")[1])).toEqual(
      expect.not.arrayContaining(["sleep-service", "hrv-service"]),
    );
    expect(result.content[0]!.text).toContain("per week");
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual({
      columns: ["week", "days", "restingHR", "weightKg", "fatPct"],
      rows: [["2026-01-05", 2, 47, 78, 14.2]],
    });
  });

  it("splits long sleep ranges into Garmin's 31-day windows", async () => {
    garmin = mockGarmin((url) => Response.json([{ calendarDate: url.searchParams.get("startDate"), sleepTimeSeconds: 25_200 }]));
    await callTool("garmin_trends", { metrics: ["sleep"], startDate: "2026-01-01", endDate: "2026-02-15", period: "day" });
    expect(garmin.calls.filter((url) => url.pathname.includes("sleep")).map((url) => url.searchParams.get("startDate"))).toEqual([
      "2026-01-01",
      "2026-02-01",
    ]);
  });

  it("lists activities as a compact table", async () => {
    garmin = mockGarmin(() =>
      Response.json([{ activityId: 1, ownerFullName: "Me", startTimeLocal: "2026-02-01 09:00:00", activityType: { typeKey: "road_biking" }, distance: 80_000, duration: 9000 }]),
    );
    const result = await callTool("garmin_activities", { sport: "cycling", limit: 1 });
    const url = garmin.calls.find((call) => call.pathname.includes("/activities/search/"))!;
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ activityType: "cycling", excludeChildren: "true", limit: "1", start: "0" });
    expect(result.content[0]!.text).toContain("offset=1");
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual({
      columns: ["id", "start", "type", "distKm", "timeMin"],
      rows: [[1, "2026-02-01 09:00", "road_biking", 80, 150]],
    });
  });

  it("pages through every match to total activities, legs included", async () => {
    garmin = mockGarmin((url) => {
      const start = Number(url.searchParams.get("start"));
      const count = Math.max(0, Math.min(100, 150 - start));
      return Response.json(
        Array.from({ length: count }, (_, index) => ({
          activityId: start + index,
          startTimeLocal: "2026-01-15 08:00:00",
          activityType: { typeKey: "running" },
          distance: 5000,
          duration: 1500,
        })),
      );
    });
    const result = await callTool("garmin_activities", { startDate: "2026-01-01", endDate: "2026-01-31", groupBy: "month" });
    const searches = garmin.calls.filter((url) => url.pathname.includes("/search/"));
    expect(searches.map((url) => url.searchParams.get("start"))).toEqual(["0", "100"]);
    expect(searches[0]!.searchParams.get("excludeChildren")).toBe("false");
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual({
      columns: ["month", "sport", "count", "distKm", "hours", "load"],
      rows: [["2026-01", "running", 150, 750, 62.5, 0]],
    });
  });

  it("defaults totals to the last 12 weeks", async () => {
    garmin = mockGarmin(() => Response.json([]));
    await callTool("garmin_activities", { groupBy: "week", endDate: "2026-12-10" });
    expect(garmin.calls.at(-1)!.searchParams.get("startDate")).toBe("2026-09-18");
  });

  it("reads profile zones and fitness age", async () => {
    garmin = mockGarmin((url) => Response.json(url.pathname.includes("heartRateZones") ? [{ sport: "DEFAULT", zone1Floor: 120 }] : { fitnessAge: 25 }));
    const result = await callTool("garmin_profile");
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual({ heartRateZones: [{ sport: "DEFAULT", zone1Floor: 120 }], fitnessAge: { fitnessAge: 25 } });
  });

  it("reads raw paths, converting grams and refusing anything that isn't a service path", async () => {
    garmin = mockGarmin(() => Response.json([{ weight: 78_000, startLatitude: 1 }]));
    const result = await callTool("garmin_raw", { path: "/weight-service/weight/all/2026-01-01/2026-01-31" });
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([{ weight: 78 }]);

    for (const path of ["https://evil.example.com/x", "/weight-service/../token", "/download-service/files/activity/1"]) {
      expect((await callTool("garmin_raw", { path })).isError).toBe(true);
    }
  });

  it("returns Garmin errors as tool errors", async () => {
    garmin = mockGarmin(() => new Response(null, { status: 500 }));
    const result = await callTool("garmin_profile");
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/server error/);
  });

  it("says plainly when an activity id isn't in the account (Garmin answers 403)", async () => {
    garmin = mockGarmin(() => new Response("{}", { status: 403 }));
    const result = await callTool("garmin_activity", { id: 123 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/No activity with id 123/);
  });

  it("rejects ranges that run backwards", async () => {
    const result = await callTool("garmin_trends", { startDate: "2026-02-01", endDate: "2026-01-01" });
    expect(result.isError).toBe(true);
  });
});

describe("activity details", () => {
  let garmin: ReturnType<typeof mockGarmin> | undefined;
  afterEach(() => garmin?.restore());

  type MesgNames = "FILE_ID" | "RECORD" | "LAP" | "SESSION" | "ACTIVITY" | "SET" | "TIME_IN_ZONE";
  const mesgNum = Profile.MesgNum as Record<MesgNames, number>;
  const start = new Date("2026-11-01T08:00:00Z");
  const at = (seconds: number) => new Date(start.getTime() + seconds * 1000);
  const semicircles = (degrees: number) => Math.round(degrees * (2 ** 31 / 180));

  /** A 10-minute run at 3 m/s; no GPS fix for the first 45 s. */
  function runFit(): Uint8Array {
    const encoder = new Encoder();
    // Generic so each message literal keeps its own fields; onMesg() is typed with the base Mesg.
    const write = <T extends object>(num: number, mesg: T) => encoder.onMesg(num, mesg);
    write(mesgNum.FILE_ID, { type: "activity", manufacturer: "development", product: 1, timeCreated: start });
    for (let second = 0; second < 600; second++) {
      write(mesgNum.RECORD, {
        timestamp: at(second),
        heartRate: 140,
        distance: second * 3,
        ...(second >= 45 && { positionLat: semicircles(47.3769 + second / 1e5), positionLong: semicircles(8.5417) }),
      });
    }
    const half = { totalElapsedTime: 300, totalTimerTime: 300, totalDistance: 900, avgHeartRate: 140 };
    write(mesgNum.LAP, { timestamp: at(300), startTime: start, ...half });
    write(mesgNum.LAP, { timestamp: at(600), startTime: at(300), ...half });
    write(mesgNum.TIME_IN_ZONE, { timestamp: at(600), referenceMesg: "session", referenceIndex: 0, timeInHrZone: [0, 0, 600, 0, 0, 0], hrZoneHighBoundary: [100, 120, 140, 160, 180, 200] });
    write(mesgNum.SESSION, { timestamp: at(600), startTime: start, sport: "running", totalElapsedTime: 600, totalTimerTime: 600, totalDistance: 1800 });
    write(mesgNum.ACTIVITY, { timestamp: at(600), numSessions: 1, totalTimerTime: 600 });
    return encoder.close();
  }

  function strengthFit(): Uint8Array {
    const encoder = new Encoder();
    const write = <T extends object>(num: number, mesg: T) => encoder.onMesg(num, mesg);
    write(mesgNum.FILE_ID, { type: "activity", manufacturer: "development", product: 1, timeCreated: start });
    write(mesgNum.SET, { timestamp: at(60), startTime: start, duration: 40, repetitions: 5, weight: 100, setType: "active", category: ["benchPress"], categorySubtype: [1], messageIndex: 0 });
    write(mesgNum.SET, { timestamp: at(150), startTime: at(60), duration: 90, setType: "rest", messageIndex: 1 });
    write(mesgNum.SET, { timestamp: at(190), startTime: at(150), duration: 35, repetitions: 3, weight: 140, setType: "active", category: ["deadlift"], messageIndex: 2 });
    write(mesgNum.SESSION, { timestamp: at(600), startTime: start, sport: "training", totalElapsedTime: 600, totalTimerTime: 600 });
    return encoder.close();
  }

  const detail = (typeKey: string, summary: object = {}) =>
    Response.json({ activityId: 123, activityName: "Test", activityTypeDTO: { typeKey }, summaryDTO: { startTimeLocal: "2026-11-01T09:00:00.0", ...summary } });

  it("decodes laps, km splits, zones and a coarse start a minute in", async () => {
    const archive = zipSync({ "123_ACTIVITY.fit": runFit() });
    garmin = mockGarmin((url) => (url.pathname.startsWith("/download-service/") ? new Response(archive) : detail("running", { distance: 1800, duration: 600 })));

    const result = await callTool("garmin_activity", { id: 123, timeline: true });
    const decoded = JSON.parse(result.content.at(-1)!.text);

    expect(decoded).toMatchObject({ id: 123, type: "running", distKm: 1.8, timeMin: 10, startLocation: "47.38,8.54" });
    expect(decoded.laps.rows).toHaveLength(2);
    // 3 m/s for 600 s: one full kilometre and an 800 m remainder, at 5:33/km.
    expect(decoded.splits).toEqual({
      columns: ["distM", "timeS", "pace", "avgHR"],
      rows: [
        [1000, 333, "5:33", 140],
        [797, 266, "5:33", 140],
      ],
    });
    expect(decoded.hrZones).toEqual({ seconds: [0, 0, 600, 0, 0, 0], upperBpm: [100, 120, 140, 160, 180, 200] });
    expect(decoded.timeline.columns).toEqual(["s", "distM", "hr"]);
    expect(decoded.timeline.rows).toHaveLength(120);
    expect(result.content.at(-1)!.text).not.toMatch(/lat|lon/i);
  });

  it("prefers the summary's start point when Garmin has one", async () => {
    const archive = zipSync({ "123_ACTIVITY.fit": runFit() });
    garmin = mockGarmin((url) =>
      url.pathname.startsWith("/download-service/") ? new Response(archive) : detail("running", { startLatitude: 46.8, startLongitude: 9.83 }),
    );
    const decoded = JSON.parse((await callTool("garmin_activity", { id: 123 })).content.at(-1)!.text);
    expect(decoded.startLocation).toBe("46.80,9.83");
    expect(decoded).not.toHaveProperty("timeline");
  });

  it("lists strength sets with exercise names, reps and kilograms", async () => {
    garmin = mockGarmin((url) => (url.pathname.startsWith("/download-service/") ? new Response(strengthFit()) : detail("strength_training")));
    const decoded = JSON.parse((await callTool("garmin_activity", { id: 123 })).content.at(-1)!.text);
    expect(decoded.sets).toEqual({
      columns: ["exercise", "reps", "kg", "timeS"],
      rows: [
        ["barbellBenchPress", 5, 100, 40],
        ["deadlift", 3, 140, 35],
      ],
    });
    expect(decoded).not.toHaveProperty("splits");
  });

  it("still returns the summary when there is no FIT file", async () => {
    garmin = mockGarmin((url) =>
      url.pathname.startsWith("/download-service/") ? new Response(zipSync({ "activity.gpx": new TextEncoder().encode("<gpx/>") })) : detail("running"),
    );
    const result = await callTool("garmin_activity", { id: 123 });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toMatch(/No FIT file/);
  });
});

describe("live-check fixes", () => {
  let garmin: ReturnType<typeof mockGarmin> | undefined;
  afterEach(() => garmin?.restore());

  type MesgNames = "FILE_ID" | "RECORD" | "LAP" | "SESSION" | "ACTIVITY" | "SET" | "TIME_IN_ZONE";
  const mesgNum = Profile.MesgNum as Record<MesgNames, number>;
  const start = new Date("2026-11-01T08:00:00Z");
  const at = (seconds: number) => new Date(start.getTime() + seconds * 1000);
  const fit = (build: (write: <T extends object>(num: number, mesg: T) => void) => void) => {
    const encoder = new Encoder();
    const write = <T extends object>(num: number, mesg: T) => encoder.onMesg(num, mesg);
    write(mesgNum.FILE_ID, { type: "activity", manufacturer: "development", product: 1, timeCreated: start });
    build(write);
    return encoder.close();
  };
  const detail = (typeKey: string, summary: object = {}) =>
    Response.json({ activityId: 1, activityName: "Test", activityTypeDTO: { typeKey }, summaryDTO: { startTimeLocal: "2026-11-01T09:00:00.0", ...summary } });
  const activity = async (file: Uint8Array, typeKey: string, summary: object = {}) => {
    garmin = mockGarmin((url) => (url.pathname.startsWith("/download-service/") ? new Response(file) : detail(typeKey, summary)));
    return JSON.parse((await callTool("garmin_activity", { id: 1 })).content.at(-1)!.text);
  };
  /** Records at constant speed, one per second. */
  const ride = (write: <T extends object>(num: number, mesg: T) => void, seconds: number, speed: number) => {
    for (let second = 0; second <= seconds; second++) write(mesgNum.RECORD, { timestamp: at(second), distance: second * speed, heartRate: 130 });
  };

  it("fetches long daily-summary ranges in 180-day windows", async () => {
    garmin = mockGarmin(() => Response.json({ data: [] }));
    await callTool("garmin_trends", { metrics: ["restingHR"], startDate: "2025-12-11", endDate: "2026-12-10" });
    expect(garmin.calls.map((url) => url.searchParams.get("startDate"))).toEqual(["2025-12-11", "2026-06-09", "2026-12-06"]);
  });

  it("returns running and cycling VO2max as a trend", async () => {
    garmin = mockGarmin(() =>
      Response.json([
        { generic: { calendarDate: "2026-11-13", vo2MaxPreciseValue: 63.7, vo2MaxValue: 64 } },
        { cycling: { calendarDate: "2026-11-24", vo2MaxPreciseValue: 60.7, vo2MaxValue: 61 } },
      ]),
    );
    const result = await callTool("garmin_trends", { metrics: ["vo2max"], startDate: "2026-11-01", endDate: "2026-11-30" });
    expect(garmin.calls[0]!.pathname).toBe("/metrics-service/metrics/maxmet/daily/2026-11-01/2026-11-30");
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual({
      columns: ["date", "vo2Run", "vo2Bike"],
      rows: [
        ["2026-11-13", 63.7, null],
        ["2026-11-24", null, 60.7],
      ],
    });
  });

  it("explains future and empty days instead of returning an empty object", async () => {
    garmin = mockGarmin((url) => Response.json(url.pathname.includes("dailysummaries") ? { data: [] } : url.pathname.includes("/hrv/") ? {} : []));
    expect((await callTool("garmin_day", { date: "2099-01-01" })).content[0]!.text).toMatch(/in the future/);
    expect(garmin.calls).toHaveLength(0);
    expect((await callTool("garmin_day", { date: "2015-01-01" })).content[0]!.text).toMatch(/no data for 2015-01-01/);
  });

  it("adds bed and wake time, sleep feedback, Body Battery charge and naps to the day", async () => {
    garmin = mockGarmin((url) => {
      if (url.pathname.includes("dailysummaries")) {
        return Response.json({
          data: [
            {
              calendarDate: "2026-12-06",
              bodyBattery: {
                chargedValue: 57,
                drainedValue: 75,
                activityEvents: [
                  { eventType: "SLEEP", durationInMillis: 26_940_000 },
                  { eventType: "NAP", durationInMillis: 7_620_000 },
                  { eventType: "NAP", durationInMillis: 1_380_000 },
                ],
              },
            },
          ],
        });
      }
      if (url.pathname.includes("dailySleepSummariesByDate")) {
        return Response.json([
          {
            calendarDate: "2026-12-06",
            sleepStartTimestampLocal: "2026-12-06T01:01:14",
            sleepEndTimestampLocal: "2026-12-06T08:30:00",
            sleepScoreFeedback: "POSITIVE_OPTIMAL_STRUCTURE",
            nextSleepNeed: { actual: 480 },
          },
        ]);
      }
      return Response.json(url.pathname.includes("/hrv/") ? {} : []);
    });
    const day = JSON.parse((await callTool("garmin_day", { date: "2026-12-06" })).content.at(-1)!.text);
    expect(day.sleep).toEqual({ bed: "01:01", wake: "08:30", feedback: "POSITIVE_OPTIMAL_STRUCTURE", needTonightH: 8 });
    expect(day.wellness).toEqual({ bbCharged: 57, bbDrained: 75, napMin: 150 });
  });

  it("sends Garmin parent categories and filters narrower sports locally", async () => {
    garmin = mockGarmin(() =>
      Response.json([
        { activityId: 7, startTimeLocal: "2026-12-09 22:09:00", activityType: { typeKey: "strength_training" }, duration: 1990 },
        { activityId: 8, startTimeLocal: "2026-11-26 21:26:00", activityType: { typeKey: "indoor_rowing" }, duration: 600 },
      ]),
    );
    const strength = await callTool("garmin_activities", { sport: "strength" });
    expect(garmin.calls.at(-1)!.searchParams.get("activityType")).toBe("fitness_equipment");
    expect(JSON.parse(strength.content.at(-1)!.text).rows.map((row: unknown[]) => row[0])).toEqual([7]);

    garmin.restore();
    garmin = mockGarmin(() =>
      Response.json([
        { activityId: 1, startTimeLocal: "2026-09-28 12:20:00", activityType: { typeKey: "road_biking" }, duration: 9000 },
        { activityId: 2, startTimeLocal: "2026-12-01 19:35:00", activityType: { typeKey: "indoor_cycling" }, duration: 4500 },
      ]),
    );
    const road = await callTool("garmin_activities", { sport: "road_biking" });
    expect(garmin.calls.at(-1)!.searchParams.get("activityType")).toBe("cycling");
    expect(JSON.parse(road.content.at(-1)!.text).rows.map((row: unknown[]) => row[0])).toEqual([1]);

    garmin.restore();
    garmin = mockGarmin(() => Response.json([]));
    await callTool("garmin_activities", { sport: "swimming" });
    expect(garmin.calls.at(-1)!.searchParams.get("activityType")).toBe("swimming");

    garmin.restore();
    garmin = mockGarmin(() =>
      Response.json([
        { activityId: 1, startTimeLocal: "2026-01-10 09:00:00", activityType: { typeKey: "backcountry_skiing_snowboarding_ws" }, duration: 9000 },
        { activityId: 2, startTimeLocal: "2026-01-09 09:00:00", activityType: { typeKey: "resort_skiing_snowboarding_ws" }, duration: 9000 },
        { activityId: 3, startTimeLocal: "2026-01-08 09:00:00", activityType: { typeKey: "running" }, duration: 1800 },
      ]),
    );
    const result = await callTool("garmin_activities", { sport: "ski_touring" });
    expect(garmin.calls.at(-1)!.searchParams.has("activityType")).toBe(false);
    expect(JSON.parse(result.content.at(-1)!.text).rows.map((row: unknown[]) => row[0])).toEqual([1]);
  });

  it("explains an unknown sport", async () => {
    garmin = mockGarmin(() => Response.json([{ activityId: 1, activityType: { typeKey: "running" } }]));
    const result = await callTool("garmin_activities", { sport: "quidditch" });
    expect(garmin.calls.at(-1)!.searchParams.has("activityType")).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/No quidditch activities.*ski_touring/);
  });

  it("retries an accented search without accents", async () => {
    garmin = mockGarmin((url) =>
      Response.json(url.searchParams.get("search") === "Zurich" ? [{ activityId: 5, activityName: "Zurich Running", activityType: { typeKey: "running" } }] : []),
    );
    const result = await callTool("garmin_activities", { search: "Zürich" });
    expect(garmin.calls.map((url) => url.searchParams.get("search"))).toEqual(["Zürich", "Zurich"]);
    expect(JSON.parse(result.content.at(-1)!.text).rows).toHaveLength(1);
  });

  it("counts a triathlon's load once while legs keep their sport", async () => {
    const row = (activityId: number, time: string, typeKey: string, distance: number, duration: number, load: number) => ({
      activityId,
      startTimeLocal: `2024-06-02 ${time}:00`,
      activityType: { typeKey },
      distance,
      duration,
      activityTrainingLoad: load,
    });
    garmin = mockGarmin(() =>
      Response.json([
        row(1, "11:45", "multi_sport", 52_890, 9168, 565),
        row(2, "11:45", "open_water_swimming", 1000, 1224, 36),
        row(3, "12:06", "transition", 100, 60, 40),
        row(4, "12:07", "road_biking", 41_800, 5220, 226),
        row(5, "13:34", "transition", 100, 50, 222),
        row(6, "13:35", "running", 9900, 2664, 565),
      ]),
    );
    const result = await callTool("garmin_activities", { startDate: "2024-06-02", endDate: "2024-06-02", groupBy: "total" });
    const { columns, rows } = JSON.parse(result.content.at(-1)!.text);
    const bySport = Object.fromEntries(rows.map((r: unknown[]) => [r[0], Object.fromEntries(columns.map((c: string, i: number) => [c, r[i]]))]));
    expect(bySport.multisport).toMatchObject({ count: 1, load: 565 });
    expect(bySport.running).toMatchObject({ count: 1, distKm: 9.9, load: 0 });
    expect(bySport.all).toMatchObject({ count: 5, load: 565 });
    expect(result.content[0]!.text).toMatch(/multisport rows/);
  });

  it("shows bike splits in km/h", async () => {
    // 20 km at 8 m/s, with a single lap: splits are computed.
    const decoded = await activity(fit((write) => ride(write, 2500, 8)), "road_biking");
    expect(decoded.splits.columns).toEqual(["distM", "timeS", "kmh", "avgHR"]);
    expect(decoded.splits.rows[0]).toEqual([5000, 625, 28.8, 130]);
  });

  it("skips splits when laps are regular auto-laps, keeps them for intervals", async () => {
    const autoLaps = fit((write) => {
      ride(write, 1200, 3);
      for (let lap = 0; lap < 4; lap++) write(mesgNum.LAP, { timestamp: at((lap + 1) * 300), startTime: at(lap * 300), totalDistance: lap < 3 ? 1000 : 600, totalTimerTime: 300 });
    });
    expect(await activity(autoLaps, "running")).not.toHaveProperty("splits");

    const intervals = fit((write) => {
      ride(write, 1200, 3);
      [400, 1200, 400, 1600].forEach((distance, lap) =>
        write(mesgNum.LAP, { timestamp: at((lap + 1) * 300), startTime: at(lap * 300), totalDistance: distance, totalTimerTime: 300 }),
      );
    });
    expect(await activity(intervals, "running")).toHaveProperty("splits");
  });

  it("merges a tiny last split into the one before", async () => {
    // 3,027 m: the last 27 m join the third kilometre.
    const decoded = await activity(fit((write) => ride(write, 1009, 3)), "running");
    expect(decoded.splits.rows.map((row: unknown[]) => row[0])).toEqual([1000, 1000, 1027]);
  });

  it("folds swim rests into laps and gives pace per 100 m", async () => {
    const swim = fit((write) => {
      const laps: Array<[number, number]> = [
        [100, 116],
        [0, 223],
        [200, 217],
        [0, 43],
        [200, 228],
      ];
      let t = 0;
      for (const [distance, time] of laps) {
        write(mesgNum.LAP, { timestamp: at(t + time), startTime: at(t), totalDistance: distance, totalTimerTime: time, avgHeartRate: 120 });
        t += time;
      }
    });
    const decoded = await activity(swim, "lap_swimming", { distance: 500, duration: 827, movingDuration: 561, averageSwolf: 40, poolLength: 2500, activeLengths: 20 });
    expect(decoded).toMatchObject({ pace100m: "1:52", swolf: 40, poolM: 25, lengths: 20 });
    expect(decoded).not.toHaveProperty("kmh");
    expect(decoded.laps).toEqual({
      columns: ["lap", "distM", "timeS", "pace100m", "avgHR", "restS"],
      rows: [
        [1, 100, 116, "1:56", 120, 223],
        [2, 200, 217, "1:49", 120, 43],
        [3, 200, 228, "1:54", 120, null],
      ],
    });
  });

  it("trims Garmin's padding from power zones", async () => {
    const decoded = await activity(
      fit((write) =>
        write(mesgNum.TIME_IN_ZONE, {
          timestamp: at(600),
          referenceMesg: "session",
          referenceIndex: 0,
          timeInPowerZone: [313, 1059, 421, 136, 26, 0, 0, 0],
          powerZoneHighBoundary: [291, 359, 400, 447, 514, 4000, 0, 0],
        }),
      ),
      "running",
    );
    expect(decoded.powerZones).toEqual({ seconds: [313, 1059, 421, 136, 26], upperW: [291, 359, 400, 447, 514] });
  });

  it("says when strength sets weren't recorded, and drops empty weights and blips", async () => {
    const unrecorded = fit((write) =>
      write(mesgNum.SET, { timestamp: at(3600), startTime: start, duration: 3600, repetitions: 5, setType: "active", messageIndex: 0 }),
    );
    expect((await activity(unrecorded, "strength_training")).sets).toMatch(/not recorded/);

    const recorded = fit((write) => {
      write(mesgNum.SET, { timestamp: at(4), startTime: start, duration: 4, setType: "active", messageIndex: 0 });
      write(mesgNum.SET, { timestamp: at(60), startTime: at(4), duration: 43, repetitions: 10, weight: 0, setType: "active", category: ["squat"], messageIndex: 1 });
      write(mesgNum.SET, { timestamp: at(120), startTime: at(60), duration: 40, repetitions: 11, weight: 0, setType: "active", messageIndex: 2 });
    });
    expect((await activity(recorded, "strength_training")).sets).toEqual({
      columns: ["exercise", "reps", "timeS"],
      rows: [
        ["squat", 10, 43],
        ["unrecognised", 11, 40],
      ],
    });
  });

  it("splits a triathlon into legs, tags laps and sums zones over all legs", async () => {
    const race = fit((write) => {
      write(mesgNum.LAP, { timestamp: at(1200), startTime: start, totalDistance: 1000, totalTimerTime: 1200 });
      write(mesgNum.LAP, { timestamp: at(4800), startTime: at(1200), totalDistance: 40_000, totalTimerTime: 3600 });
      write(mesgNum.LAP, { timestamp: at(7200), startTime: at(4800), totalDistance: 10_000, totalTimerTime: 2400 });
      const zone = (index: number, seconds: number[]) =>
        write(mesgNum.TIME_IN_ZONE, { timestamp: at(7200), referenceMesg: "session", referenceIndex: index, timeInHrZone: seconds, hrZoneHighBoundary: [96, 115, 134, 154, 173, 192] });
      zone(0, [0, 600, 600, 0, 0, 0]);
      zone(1, [0, 0, 1800, 1800, 0, 0]);
      zone(2, [0, 0, 0, 1200, 1200, 0]);
      const session = (sport: string, first: number, distance: number, time: number) =>
        write(mesgNum.SESSION, { timestamp: at(7200), startTime: start, sport, firstLapIndex: first, numLaps: 1, totalDistance: distance, totalTimerTime: time, totalElapsedTime: time });
      session("swimming", 0, 1000, 1200);
      session("cycling", 1, 40_000, 3600);
      session("running", 2, 10_000, 2400);
    });
    const decoded = await activity(race, "multi_sport");
    expect(decoded.legs.rows.map((row: unknown[]) => row.slice(0, 3))).toEqual([
      ["swimming", 1, 20],
      ["cycling", 40, 60],
      ["running", 10, 40],
    ]);
    expect(decoded.laps.columns).toContain("leg");
    expect(decoded.laps.rows.map((row: unknown[]) => row[1])).toEqual(["swimming", "cycling", "running"]);
    expect(decoded.hrZones.seconds).toEqual([0, 600, 2400, 3000, 1200, 0]);
  });

  it("adds ride metrics and drops zero moving time", async () => {
    const decoded = await activity(fit(() => {}), "indoor_cycling", {
      duration: 4567,
      movingDuration: 0,
      trainingEffectLabel: "LACTATE_THRESHOLD",
      trainingStressScore: 86.9,
      intensityFactor: 0.837,
      functionalThresholdPower: 276,
      maxPowerTwentyMinutes: 216.48,
      differenceBodyBattery: -20,
    });
    expect(decoded).toMatchObject({ teLabel: "LACTATE_THRESHOLD", tss: 87, if: 0.84, ftp: 276, best20W: 216, bbDelta: -20 });
    expect(decoded).not.toHaveProperty("movingMin");
  });

  it("strips account noise and duplicate GMT timestamps from raw reads", async () => {
    garmin = mockGarmin(() =>
      Response.json({
        activityName: "Ride",
        ownerFullName: "Someone",
        ownerProfileImageUrlSmall: "https://example.com/a.png",
        activityUUID: { uuid: "x" },
        metadataDTO: { userInfoDto: { fullname: "Someone" } },
        startTimeGMT: "2026-12-01T18:35:56.0",
        startTimeLocal: "2026-12-01T19:35:56.0",
      }),
    );
    const result = await callTool("garmin_raw", { path: "/activity-service/activity/1" });
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual({ activityName: "Ride", metadataDTO: {}, startTimeLocal: "2026-12-01T19:35:56.0" });
  });
});
