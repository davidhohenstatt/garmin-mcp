import { describe, expect, it } from "vitest";
import { addDays, dateWindows, daysBetween, isValidDate, today } from "../src/garmin/dates";
import { downsample } from "../src/garmin/fit";
import { coarseLocation, recordsStart, summaryStart } from "../src/garmin/location";
import { MAX_RESULT_CHARS, jsonResult, table } from "../src/mcp/result";
import {
  activityTotals,
  aggregate,
  sportOf,
  summarizeActivity,
  summarizeSleep,
  resolveMultisport,
} from "../src/mcp/summaries";

const body = (result: ReturnType<typeof jsonResult>) => JSON.parse((result.content.at(-1) as { text: string }).text);

describe("dates", () => {
  it("resolves today in the configured time zone", () => {
    const lateEvening = new Date("2026-11-03T23:30:00Z");
    expect(today("Europe/Zurich", lateEvening)).toBe("2026-11-04");
    expect(today("America/New_York", lateEvening)).toBe("2026-11-03");
  });

  it("splits ranges into windows without gaps or overlaps", () => {
    expect(dateWindows("2026-01-01", "2026-02-15", 28)).toEqual([
      ["2026-01-01", "2026-01-28"],
      ["2026-01-29", "2026-02-15"],
    ]);
    expect(dateWindows("2026-03-01", "2026-03-01", 31)).toEqual([["2026-03-01", "2026-03-01"]]);
  });

  it("does date arithmetic across month and DST boundaries", () => {
    expect(addDays("2026-03-28", 2)).toBe("2026-03-30");
    expect(daysBetween("2026-10-24", "2026-10-26")).toBe(3);
    expect(isValidDate("2026-02-29")).toBe(false);
    expect(isValidDate("2028-02-29")).toBe(true);
  });
});

describe("jsonResult", () => {
  it("drops nulls and omitted keys", () => {
    const result = jsonResult({ a: 1, b: null, samples: [1, 2], nested: { c: null, d: 2 } }, { omit: ["samples"] });
    expect(result.content.at(-1)).toEqual({ type: "text", text: '{"a":1,"nested":{"d":2}}' });
  });

  it("removes every coordinate, at any depth", () => {
    const result = jsonResult({
      startLatitude: 47.37,
      startLongitude: 8.54,
      summaryDTO: { endLatitude: 47.4, endLongitude: 8.6, distance: 1000 },
      geoPolylineDTO: { polyline: [] },
      laps: [{ startPositionLat: 1, startPositionLong: 2, avgHR: 140 }],
      startLocation: "47.37,8.54",
    });
    expect(body(result)).toEqual({
      summaryDTO: { distance: 1000 },
      geoPolylineDTO: {},
      laps: [{ avgHR: 140 }],
      startLocation: "47.37,8.54",
    });
  });

  it("turns epoch timestamps into ISO strings and trims float noise", () => {
    const result = jsonResult({
      sleepStartTimestampGMT: 1767997800000,
      sleepEndTimestampLocal: 1768001400000,
      averageSpeed: 0.8330000162124634,
      steps: 12345,
    });
    expect(body(result)).toEqual({
      sleepStartTimestampGMT: "2026-01-09T22:30:00Z",
      sleepEndTimestampLocal: "2026-01-09T23:30:00",
      averageSpeed: 0.833,
      steps: 12345,
    });
  });

  it("keeps only the local twin of a GMT timestamp", () => {
    expect(body(jsonResult({ startTimeGMT: "2026-12-01 18:35", startTimeLocal: "2026-12-01 19:35" }))).toEqual({ startTimeLocal: "2026-12-01 19:35" });
  });

  it("explains an empty answer instead of returning null", () => {
    expect(jsonResult(null).content[0]).toMatchObject({ text: expect.stringContaining("no data") });
  });

  it("truncates the rows of a large table and says so", () => {
    const rows = Array.from({ length: 2000 }, (_, index) => ({ index, padding: "x".repeat(100) }));
    const result = jsonResult(table(rows));
    const text = (result.content.at(-1) as { text: string }).text;
    expect(text.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
    expect(JSON.parse(text).columns).toEqual(["index", "padding"]);
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Truncated") });
  });

  it("rejects large objects with an actionable error", () => {
    const result = jsonResult({ blob: "x".repeat(MAX_RESULT_CHARS + 1) });
    expect(result.isError).toBe(true);
  });
});

describe("table", () => {
  it("writes each column once and fills gaps with null", () => {
    expect(table([{ a: 1, b: undefined }, { a: 2, c: 3 }])).toEqual({ columns: ["a", "c"], rows: [[1, null], [2, 3]] });
  });
});

describe("downsample", () => {
  it("keeps the first and last items", () => {
    expect(downsample([...Array(1000).keys()], 5)).toEqual([0, 250, 500, 749, 999]);
  });
});

describe("location", () => {
  it("rounds to about 1 km", () => {
    expect(coarseLocation(47.376887, 8.541694)).toBe("47.38,8.54");
    expect(coarseLocation(0, 0)).toBeUndefined();
    expect(coarseLocation(undefined, 8)).toBeUndefined();
  });

  it("reads the start from a search row or an activity summary", () => {
    expect(summaryStart({ startLatitude: 47.371, startLongitude: 8.538 })).toBe("47.37,8.54");
    expect(summaryStart({ summaryDTO: { startLatitude: 46.5, startLongitude: 9.8 } })).toBe("46.50,9.80");
    expect(summaryStart({ summaryDTO: {} })).toBeUndefined();
  });

  it("falls back to the first position a minute in", () => {
    const t0 = Date.parse("2026-11-01T08:00:00Z");
    const records = [0, 30, 59, 60, 61].map((s) => ({
      timestamp: new Date(t0 + s * 1000),
      ...(s >= 30 && { positionLat: 47 + s / 1000, positionLong: 8 }),
    }));
    expect(recordsStart(records)).toBe("47.06,8.00");
    expect(recordsStart(records.slice(0, 3))).toBeUndefined();
  });
});

describe("summaries", () => {
  it("flattens a night of sleep into hours", () => {
    const row = summarizeSleep({
      calendarDate: "2026-01-10",
      sleepTimeSeconds: 27000,
      sleepScores: { overall: { value: 80, qualifierKey: "GOOD" } },
      sleepNeed: { actual: 480 },
    });
    expect(row).toMatchObject({ date: "2026-01-10", sleepH: 7.5, sleepScore: 80, sleepNeedH: 8 });
  });

  it("averages per ISO week and month, ignoring text", () => {
    const rows = [
      { date: "2026-11-01", restingHR: 50, hrvStatus: "BALANCED" }, // Sunday
      { date: "2026-11-02", restingHR: 52 }, // Monday
      { date: "2026-11-03", restingHR: 54 },
      { date: "2026-11-04" },
    ];
    expect(aggregate(rows, "week")).toEqual([
      { week: "2026-10-26", days: 1, restingHR: 50 },
      { week: "2026-11-02", days: 3, restingHR: 53 },
    ]);
    expect(aggregate(rows, "month")).toEqual([{ month: "2026-11", days: 4, restingHR: 52 }]);
  });

  it("keeps the coarse start point of a search row and nothing finer", () => {
    const row = summarizeActivity({
      activityId: 7,
      startTimeLocal: "2026-02-03 08:00:00",
      activityType: { typeKey: "trail_running" },
      distance: 12_345,
      duration: 3600,
      startLatitude: 47.3712,
      startLongitude: 8.5401,
    });
    expect(row).toMatchObject({ id: 7, start: "2026-02-03 08:00", type: "trail_running", distKm: 12.35, timeMin: 60, startLocation: "47.37,8.54" });
    expect(Object.keys(row).some((key) => /lat|lon/i.test(key))).toBe(false);
  });
});

describe("sports", () => {
  it("maps activity types to sport families", () => {
    const keys = {
      treadmill_running: "running",
      trail_running: "running",
      road_biking: "cycling",
      indoor_cycling: "cycling",
      virtual_ride: "cycling",
      lap_swimming: "swimming",
      open_water_swimming: "swimming",
      strength_training: "strength",
      backcountry_skiing: "ski_touring",
      backcountry_skiing_snowboarding_ws: "ski_touring",
      resort_skiing_snowboarding_ws: "resort_skiing",
      skiing: "resort_skiing",
      cross_country_skiing_ws: "xc_skiing",
      skate_skiing_ws: "xc_skiing",
      kayaking_v2: "kayaking",
      other: "other",
    };
    expect(Object.fromEntries(Object.keys(keys).map((key) => [key, sportOf(key)]))).toEqual(keys);
  });

  const triathlon = [
    { id: 1, start: "2026-06-07 07:00", type: "triathlon", distKm: 51.5, timeMin: 140 },
    { id: 2, start: "2026-06-07 07:00", type: "open_water_swimming", distKm: 1.5, timeMin: 30 },
    { id: 3, start: "2026-06-07 07:32", type: "road_biking", distKm: 40, timeMin: 70 },
    { id: 4, start: "2026-06-07 08:44", type: "running", distKm: 10, timeMin: 40 },
    { id: 5, start: "2026-06-08 07:00", type: "multi_sport", distKm: 20, timeMin: 60 },
  ];

  it("counts triathlon legs under their sport and the race load once", () => {
    const resolved = resolveMultisport(triathlon.map((row, index) => ({ ...row, load: [565, 36, 226, 565, 50][index] })));
    // The 8 June multisport has no legs in the list, so it stays as it is.
    expect(resolved.map((row) => [row.type, row.load ?? null])).toEqual([
      ["multisport", 565],
      ["open_water_swimming", null],
      ["road_biking", null],
      ["running", null],
      ["multi_sport", 50],
    ]);
    const totals = activityTotals(resolved, "total");
    expect(totals.map((row) => [row.sport, row.count, row.distKm ?? null, row.load])).toEqual([
      ["cycling", 1, 40, 0],
      ["multi_sport", 1, 20, 50],
      ["multisport", 1, null, 565],
      ["running", 1, 10, 0],
      ["swimming", 1, 1.5, 0],
      ["all", 4, 71.5, 615],
    ]);
  });

  it("totals per week with load and time-weighted heart rate", () => {
    const rows = activityTotals(
      [
        { start: "2026-02-03 08:00", type: "street_running", distKm: 10, timeMin: 50, load: 100, avgHR: 150 },
        { start: "2026-02-05 08:00", type: "trail_running", distKm: 5, timeMin: 50, load: 80, avgHR: 140 },
        { start: "2026-02-12 08:00", type: "strength_training", timeMin: 60, load: 40 },
      ],
      "week",
    );
    expect(rows).toEqual([
      expect.objectContaining({ week: "2026-02-02", sport: "running", count: 2, distKm: 15, hours: 1.67, load: 180, avgHR: 145 }),
      expect.objectContaining({ week: "2026-02-02", sport: "all", count: 2 }),
      expect.objectContaining({ week: "2026-02-09", sport: "strength", count: 1, hours: 1, load: 40 }),
      expect.objectContaining({ week: "2026-02-09", sport: "all", count: 1 }),
    ]);
  });
});
