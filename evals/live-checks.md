# Live checks

Checks run against the deployed server and a real Garmin account (Fenix 8 / Forerunner 955 data, 2023–2026). Unlike `test/` (mocked Garmin) and `evals/prompts.json` (does Claude pick the right tool), these check that **the numbers are right, the edges behave, nothing private leaks and results stay small**. Rerun them after every change to the tools.

Runs: **baseline** 2026-12-10 on 0.2.0 (`lean-tools`) · **after** 2026-12-10 on the live-check fixes (commits 5606a52, 44f37e7 and the pool-length fix). Where a check changed, the cell shows *baseline → after*. ✅ pass · ❌ fail · ⚠️ works but should improve · ⏭️ not testable yet.

## 1. Consistency and ground truth

Values from one tool must match another tool, or Garmin's raw response.

| ID | Check | Result |
|---|---|---|
| C1 | `garmin_activity` summary equals raw `/activity-service/activity/{id}` (indoor ride: 43 km, 76.1 min, HR 148/191, 199/231 W, load 147, TE 3.8) | ✅ |
| C2 | List row equals detail for the same activity (run 5.82 km / 32.6 min / HR 122; ride 95.36 km / 232.7 min / load 199) | ✅ |
| C3 | Sum of laps = activity distance and time (run: 5.82 km, 1955 s) | ✅ |
| C4 | Sum of splits = activity distance (run 5,817 m; ride 95,357 m; hike 25,027 m) | ✅ |
| C5 | Sum of HR-zone seconds = activity duration (run 1955 s, ride 13,961 s, hike 26,808 s) | ✅ |
| C6 | Same, for a triathlon (Hagen 2024) | ❌ 1,211 of 9,168 s → ✅ 9,163 s, summed over legs |
| C7 | FIT zone limits = profile zone floors (96/115/134/154/173, max 192) | ✅ |
| C8 | Timeline ends at summary distance and duration (5,728 m, 1,802 s) | ✅ |
| C9 | Weekly trend average = mean of the daily rows (RHR 42.57, HRV 50.43, week of 30 Nov) | ✅ |
| C10 | Monthly activity totals add up to the yearly total (running: 22 runs, 113 km, load 1,344) | ✅ |
| C11 | Weekly totals = sum of that week's list rows (week of 30 Nov: load 264, strength 1.33 h) | ✅ |
| C12 | Weight in kg matches raw weigh-ins (76.059 → 76.06) | ✅ |
| C13 | Triathlon totals: per-sport distance and time | ✅ legs counted, wrapper dropped |
| C14 | Triathlon totals: training load | ❌ 1,089 → ✅ 565, once, as `multisport` |
| C15 | `day` snapshot = `trends` row for the same date (6 Dec) | ✅ |

## 2. Edge cases and robustness

| ID | Input | Expected | Result |
|---|---|---|---|
| E1 | `trends` over 365 days with any daily-summary metric | data | ❌ HTTP 500 → ✅ 180-day windows |
| E2 | `trends` over 365 days, sleep / HRV / weight | data | ✅ |
| E3 | `trends` over 368 days | clear error | ✅ "at most 366" |
| E4 | `day` with a future date (2026-12-20) | says there is no data yet | ⚠️ → ✅ "is in the future" |
| E5 | `day` before the account existed (2015) | says there is no data | ⚠️ → ✅ "no data for 2015-01-01" |
| E6 | `day` with 2026-02-30 | validation error | ✅ |
| E7 | `activity` with a non-existent id | "not found" | ⚠️ → ✅ "No activity with id 123" |
| E8 | `activities` with `sport: "strength"` / `"road_biking"` | those sessions | ❌ Garmin 400: its filter takes parent categories only → ✅ parent sent, exact type filtered locally |
| E9 | `activities` with an unknown sport | clear error | ⚠️ → ✅ lists the families |
| E10 | `activities` with offset past the end | empty, explained | ✅ |
| E11 | `search: "Zürich"` vs `"zurich"` | same results | ❌ → ✅ retries without accents |
| E12 | Search is case-insensitive | yes | ✅ |
| E13 | Trends across the DST change (27–31 Mar) | one row per day | ✅ |
| E14 | `timeline` on a strength session | HR only | ✅ |
| E15 | Activity without a start point in the summary (triathlon) | FIT fallback | ✅ 51.40,7.45 |
| E16 | Indoor activity | no start location | ✅ |
| E17 | Strength session without recorded sets | says so | ❌ → ✅ "Sets were not recorded"; blips and 0 kg dropped |
| E18 | Long FIT file (7.5 h hike, 25 km) | decodes | ✅ |
| E19 | `groupBy` over 3 years (307 activities) | totals | ✅ |
| E20 | Weigh-in from today | appears after sync | ✅ (delay is Garmin sync) |

## 3. Privacy

| ID | Check | Result |
|---|---|---|
| P1 | No coordinates finer than 2 decimals in any tool result | ✅ |
| P2 | Timeline has no positions | ✅ |
| P3 | Owner name / profile photo URLs / internal UUIDs absent from `day`, `trends`, `activities`, `activity` | ✅ |
| P4 | Same for `garmin_raw` | ❌ → ✅ stripped |
| P5 | Location only as city-level text (`place`, activity names like "Gérardmer Road Cycling") | ✅ by design |

## 4. Size (characters returned; ~3.5 characters per token)

| ID | Call | Chars | Verdict |
|---|---|---|---|
| S0 | Tool definitions (6 tools) | ~5,500 → ~5,800 (~1,670 tokens) | ✅ |
| S1 | `day` | ~600 | ✅ |
| S2 | `trends`, 14 days recovery | ~1,150 | ✅ |
| S3 | `trends`, a year per month | ~900 | ✅ |
| S4 | `activities`, 15 rows | ~2,100 | ✅ |
| S5 | `activities`, 24 rides | ~3,900 | ✅ |
| S6 | `activities groupBy week`, 7 weeks | ~1,150 | ✅ |
| S7 | `activities groupBy`, one sport | duplicate `all` row per period | ⚠️ → ✅ one row per period |
| S8 | `activity` run (auto-laps) | ~1,900 → ~1,350 | ⚠️ → ✅ splits skipped; kept for intervals |
| S9 | `activity` 95 km ride | ~2,600 → ~1,900 | ⚠️ → ✅ splits skipped (8 km auto-laps); km/h when computed |
| S10 | `activity` pool swim | ~3,300 → ~1,500 | ❌ → ✅ 22 laps, rests folded in, pace per 100 m |
| S11 | `activity` indoor ride | ~1,350 → ~1,100 | ⚠️ → ✅ no zero columns, no `movingMin` |
| S12 | `activity` run + timeline | ~6,000 | ✅ |
| S13 | `raw` HRV day | ~10,000 → ~6,500 | ⚠️ GMT twins removed; still large by nature |

## 5. Capability gaps (Personal API probes)

| ID | Data | Available? | In tools? |
|---|---|---|---|
| G1 | VO2max history, running and cycling (`/metrics-service/metrics/maxmet/daily/{from}/{to}`) | ✅ | ❌ → ✅ `trends` metric `vo2max` |
| G2 | Bed and wake time, sleep feedback, tonight's sleep need | ✅ | ❌ → ✅ in `day` |
| G3 | Swim pace per 100 m, SWOLF, pool length (in search rows) | ✅ | ❌ → ✅ list rows and detail |
| G4 | Time in HR zones per activity (in search rows, no FIT needed) | ✅ | ❌ not yet (candidate: zone minutes in weekly totals) |
| G5 | Training-effect label, TSS, IF, FTP, 20-min power, Body Battery impact | ✅ | ❌ → ✅ in `activity` |
| G6 | Body Battery charged / drained, naps | ✅ | ❌ → ✅ in `day` |
| G7 | Training readiness, training status, race predictions, endurance score, personal records | ❌ 404 | – |
| G8 | Workout steps of an activity, Garmin's exercise-set list | ❌ empty / 404 | – |
| G9 | Ski touring | ⏭️ no ski activities since 2023 | – |

## 6. End-to-end questions (calls needed today)

| ID | Question | Calls | Result |
|---|---|---|---|
| Q1 | How did I sleep, how recovered am I? | 1 (`day`) | ✅ |
| Q2 | Ready for intervals today? | 3 (`day`, `trends`, `activities`) | ✅ |
| Q3 | Resting HR over the year | 1 | ❌ → ✅ |
| Q4 | km run in the last 12 months | 1 | ✅ |
| Q5 | Longest ride this year | 1 | ✅ |
| Q6 | Weekly volume per sport | 1 | ✅ |
| Q7 | Weight and body fat since September | 1 | ✅ |
| Q8 | Splits of my last run | 2 | ✅ |
| Q9 | What did I lift? | 2 | ⚠️ the watch often doesn't recognise exercises; now labelled honestly |
| Q10 | Is my swim pace improving? | 1 + n → 1 | ❌ → ✅ pace per 100 m in the list |
| Q11 | VO2max trend | 1 | ⚠️ → ✅ `trends` |
| Q12 | When did I go to bed? | 1 | ⚠️ → ✅ `day` |
| Q13 | Race prediction / training readiness | 0 | ✅ correctly unavailable |
| Q14 | Strength sessions via `sport: "strength"` | 1 | ❌ → ✅ |
| Q15 | Triathlon race analysis | 1 | ❌ → ✅ legs table, laps tagged |

## New findings in the after run

| ID | Finding | Result |
|---|---|---|
| N1 | Garmin's search filter accepts only parent categories (`running`, `cycling`, `swimming`, `hiking`, `fitness_equipment`, `multi_sport`) | fixed with local filtering (E8) |
| N2 | Pool length: search rows report centimetres (2500), the activity summary metres (25) | ❌ `poolM: 0.25` → ✅ handled |
| N3 | Right after a deploy, calls can still reach the previous version for a few seconds | wait ~30 s before rerunning checks |

## Not covered here

- **Tool choice by a fresh Claude:** run `pnpm evals` (needs the Claude CLI on your machine).
- **Latency and CPU:** Workers dashboard → garmin-mcp → Metrics / Observability, filtered on `garmin_activity`.
