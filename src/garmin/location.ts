/**
 * The only location data tools return: where an activity started, rounded to
 * two decimals (about 1 km), as "lat,lon". Every other coordinate is removed
 * by jsonResult.
 */

const DECIMALS = 2;

/** Seconds into the activity to look for a position when the summary has no start point. */
export const START_FALLBACK_SECONDS = 60;

export function coarseLocation(lat: unknown, lon: unknown): string | undefined {
  if (typeof lat !== "number" || typeof lon !== "number" || !Number.isFinite(lat) || !Number.isFinite(lon)) return undefined;
  if (lat === 0 && lon === 0) return undefined;
  return `${lat.toFixed(DECIMALS)},${lon.toFixed(DECIMALS)}`;
}

/** The start point Garmin reports in an activity summary, if any. */
export function summaryStart(activity: Record<string, unknown>): string | undefined {
  const summary = (activity.summaryDTO ?? activity) as Record<string, unknown>;
  return coarseLocation(summary.startLatitude ?? activity.startLatitude, summary.startLongitude ?? activity.startLongitude);
}

/**
 * Fallback for activities whose summary has no start point (recording started
 * before the GPS fix): the first position at least `minSeconds` after the
 * first record. Records carry degrees (fit.ts converts semicircles).
 */
export function recordsStart(
  records: ReadonlyArray<Record<string, unknown>>,
  minSeconds = START_FALLBACK_SECONDS,
): string | undefined {
  const first = records[0]?.timestamp;
  if (!(first instanceof Date)) return undefined;
  for (const record of records) {
    const time = record.timestamp;
    if (!(time instanceof Date) || (time.getTime() - first.getTime()) / 1000 < minSeconds) continue;
    const location = coarseLocation(record.positionLat, record.positionLong);
    if (location) return location;
  }
  return undefined;
}
