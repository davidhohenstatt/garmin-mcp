# garmin-mcp

A remote MCP server that gives Claude (web, desktop, mobile and Claude Code), or any MCP client, read-only access to your Garmin Connect data. It uses Garmin's [official Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api): no Garmin password, no scraping. It runs on Cloudflare Workers with the [Agents SDK](https://developers.cloudflare.com/agents/) and is protected by OAuth 2.1.

Everyone deploys it to their own Cloudflare account with their own Garmin key: it is a single-user server (see [Deployment](#deployment)).

> **Fork of [barcia/garmin-mcp](https://github.com/barcia/garmin-mcp).** This fork trades one-tool-per-endpoint for six task-shaped tools, so it costs Claude far fewer tokens (~1,600 instead of ~8,300 for the tool definitions in every chat), returns compact tables, never sends GPS tracks (only a start point rounded to ~1 km), and understands triathlon legs, ski touring and strength sets.

## Contents

- [How it works](#how-it-works)
- [Tools and prompts](#tools-and-prompts)
- [Repository layout](#repository-layout)
- [Configuration](#configuration)
- [Local development](#local-development)
- [Tests, CI and evals](#tests-ci-and-evals)
- [Deployment](#deployment)
- [Connecting a client](#connecting-a-client)
- [Operations](#operations)
- [Security](#security)
- [Limits](#limits)
- [Troubleshooting](#troubleshooting)
- [License](#license)

## How it works

```
MCP client  ──OAuth 2.1──▶ garmin-mcp Worker ─┬─ /authorize       consent page, behind Cloudflare Access
(Claude, Cursor…)                              ├─ /token, /register, /.well-known/*   OAuth server (OAuthProvider)
                                               └─ /mcp            MCP server (Streamable HTTP, stateless)
                                                                   └─▶ personal.connectapi.garmin.com
```

1. **The client connects to `/mcp`.** Without a token it gets a `401` pointing to the OAuth metadata (`/.well-known/oauth-protected-resource/mcp`).
2. **The client registers itself**, through dynamic client registration (`/register`) or a Client ID Metadata Document, and opens `/authorize` in the browser.
3. **You sign in and approve.** [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/) protects `/authorize`: it asks for a one-time code sent to your email before the page loads, and only your address is allowed. The consent page then shows which application is asking and where the token will be sent, and you click *Allow*. The server has exactly one user: you.
4. **The client gets its tokens:** a 1-hour access token and a refresh token. The refresh token lasts as long as you use the client at least once a month, for up to a year.
5. **The server calls Garmin.** On each tool call it exchanges your Personal API key for a 24-hour Garmin token, caches it in memory and in KV, and calls the API.

The Garmin key never leaves the Worker: MCP clients only receive OAuth tokens issued by this server.

On top of forwarding API calls, the server shapes the responses so a model reads them well and cheaply:

- **Task-shaped tools:** six tools instead of 26 endpoints. A question like "how recovered am I?" is one call (`garmin_day`), not five.
- **Compact tables:** lists come back as `{columns, rows}` with units in the column names (`distKm`, `sleepH`, `avgHR`), so each key is written once. Results are capped at ~30,000 characters (~8k tokens) with a note when rows were cut.
- **Long ranges:** date ranges are split into the windows each endpoint allows and merged. `garmin_trends` picks day, week or month rows by range length, so a year is 12 rows.
- **Only the sources needed:** `garmin_trends` fetches sleep, HRV, daily or weight data only for the metrics asked for.
- **Location privacy:** every coordinate and polyline is removed. The only location returned is `startLocation`, rounded to two decimals (~1 km): from Garmin's summary, or, when the recording started before the GPS fix, the first position at least 60 s in.
- **Sports:** subtypes merge into families (road, trail and treadmill running are `running`); `ski_touring`, `resort_skiing` and `xc_skiing` are kept apart (including Garmin's `_ws` keys); triathlon legs count as swim, bike and run in totals, while the race's training load (cumulative on Garmin's legs) counts once as `multisport`.
- **Decoded FIT files:** `garmin_activity` decodes the original file with Garmin's [official FIT SDK](https://github.com/garmin/fit-javascript-sdk): laps, 1 km (5 km on the bike) splits, seconds in HR and power zones, strength sets with exercise names, reps and kg, and an optional ~120-row timeline.
- **Fixed units:** Garmin sends weight and body composition in grams although its reference says kilograms; the server returns kilograms.
- **Actionable errors:** Garmin failures (expired key, invalid range, 429…) reach the model as tool errors that say how to fix them. `garmin_day` still answers when one of its parts fails.
- **"Today" in your time zone:** set by `TIMEZONE`. The server instructions include today's date and weekday.

## Tools and prompts

All tools are read-only (`readOnlyHint`). Their definitions are kept under 2,500 tokens by a test.

| Tool | Returns | Garmin endpoints |
|---|---|---|
| `garmin_day` | One day: last night's sleep (bed/wake time, score, stages, feedback, need for tonight), overnight HRV vs baseline band, resting HR, Body Battery (incl. charged/drained), naps, stress, steps, intensity minutes and the day's activities | daily summaries, sleep, HRV, activity search (in parallel) |
| `garmin_trends` | A table per day, week or month for chosen metrics: `sleep`, `hrv`, `restingHR`, `bodyBattery`, `stress`, `steps`, `intensity`, `calories`, `spo2`, `weight`, `bodyComposition`, `vo2max` (running and cycling) | daily summaries, sleep, HRV, weigh-ins, VO2max |
| `garmin_activities` | Activities newest first, or with `groupBy` totals per week, month or range and sport (count, km, hours, ascent, load, avg HR). `sport` takes a family (`strength`, `ski_touring`…) or a Garmin type key; swim rows carry pace per 100 m and SWOLF | activity search |
| `garmin_activity` | One activity: summary (incl. training-effect label, TSS/IF/FTP, Body Battery impact), laps, splits (skipped for regular auto-laps; km/h on the bike), HR/power zones, strength sets, triathlon legs, swim laps with rests folded in and pace per 100 m, start location, optional timeline | activity summary + FIT download |
| `garmin_profile` | Heart rate zones per sport and fitness age | HR zones, fitness age |
| `garmin_raw` | Read-only GET of any other Personal API path (nutrition, hydration, SpO2 detail, weight goals, settings…), coordinates removed | any `/<name>-service/...` path |

Prompts (shortcuts that clients show as commands):

- `readiness_check`: how ready am I to train today? Uses `garmin_day`, a 14-day `garmin_trends` baseline and recent weekly load.
- `training_review`: a review of recent weeks of training (volume, intensity, recovery).

## Repository layout

```
src/
  index.ts              Entry point: OAuthProvider protects /mcp and serves /authorize
  env.d.ts              Types for the bindings OAuthProvider adds at runtime
  auth/authorize.ts     Consent page, served only to requests that passed Cloudflare Access
  garmin/
    client.ts           Personal API client: key exchange, token cache, errors
    dates.ts            Dates: "today" per time zone, range windows
    fit.ts              FIT unzipping and decoding: laps, splits, zones, sets, timeline
    location.ts         The coarse start point (summary, or first fix a minute in)
  mcp/
    server.ts           MCP server: instructions, tool and prompt registration
    context.ts          Shared schemas (dates, ranges) and range splitting
    result.ts           Response formatting: tables, cleanup, coordinate removal, size cap, errors
    summaries.ts        Compact rows, aggregation, sport families, activity totals
    tools/              day, trends, activities (list + detail), profile (+ raw)
test/                   Vitest suite running inside workerd (Garmin mocked)
evals/                  Prompts (German and English) and a runner to test with real Claude
.github/workflows/      CI: typecheck and tests on every push and PR
wrangler.jsonc          Worker configuration: bindings, variables, required secrets
worker-configuration.d.ts  Types generated with `pnpm cf-typegen`
```

## Configuration

### Secrets

They live in `.env` locally and as Worker secrets in production. They never go to git.

| Name | What it is | Where to get it |
|---|---|---|
| `GARMIN_API_KEY` | The Personal API key of your Garmin Connect account. The server exchanges it for 24-hour tokens. | In [Garmin Connect → Personal API](https://connect.garmin.com/app/settings/personalApiToken), signed in on the web: *Create Key*, accept the terms and pick an expiry (30, 90, 180 days or 1 year). It is shown **only once**. Only one key can be active: creating another requires deleting the current one. |
| `ACCESS_AUD` | Audience (AUD) tag of the Cloudflare Access application that protects `/authorize`. The Worker only serves the consent page to requests Access authenticated for this application, so nothing else can approve clients. It is not secret, but it is specific to your account. | Zero Trust → Access → Applications → your application → *Overview* (see [Cloudflare Access](#cloudflare-access)). Locally, keep `local-dev`. |

### Variables

Set in `wrangler.jsonc`, under `vars`. They are not secret.

| Name | Value | Purpose |
|---|---|---|
| `GARMIN_REGION` | `global` | `global` uses `personal.connectapi.garmin.com`; `cn` uses the Garmin Connect China endpoint. |
| `TIMEZONE` | `Europe/Zurich` | IANA time zone used to resolve "today" when a tool gets no date. |

### Bindings

| Binding | Type | Purpose |
|---|---|---|
| `OAUTH_KV` | KV namespace (`garmin-mcp-oauth-kv`) | OAuth state: registered clients, granted consents and tokens (stored only as hashes, with their data encrypted). It also caches the Garmin token so every Worker instance shares it. |

### Cloudflare Access

`/authorize` is protected by a self-hosted Access application, so only you can approve clients. It has no password to leak or brute-force: Access signs you in with a one-time code sent to your email.

1. In the Cloudflare dashboard, open **Zero Trust**. The first time, it asks you to pick a team name.
2. Go to **Access → Applications → Add an application → Self-hosted**:
   - **Domain:** `garmin-mcp.<your-subdomain>.workers.dev`, path `authorize`. Only that path is protected; `/mcp`, `/token`, `/register` and the metadata must stay reachable for MCP clients.
   - **Login method:** *One-time PIN*, the only one enabled, with *instant auth* so you skip the provider screen.
   - **Policy:** *Allow*, include *Emails* → your email address.
   - **Session duration:** 24 hours is a good default.
3. Copy the application's **Application Audience (AUD) tag** and store it as `ACCESS_AUD`.

`wrangler dev` simulates Access with the `access.dev` block in `wrangler.jsonc`, so locally `ACCESS_AUD=local-dev` and no sign-in is needed.

### Environment files

| File | In git | Contents |
|---|---|---|
| `.env.example` | yes | Template with the keys documented and empty |
| `.env` | no | Your local secrets. `wrangler dev` loads them and a deploy can upload them (`--secrets-file .env`). |

## Local development

You need Node 26 (`fnm use` reads `.node-version`) and pnpm, at the version pinned by `packageManager`.

```bash
pnpm install
```

```bash
cp .env.example .env
```

Fill in `GARMIN_API_KEY` in `.env` (`ACCESS_AUD` stays `local-dev`) and start the server. It runs at `http://localhost:8787/mcp`:

```bash
pnpm dev
```

To try it by hand you have two options:

- **MCP Inspector:** start it and connect to `http://localhost:8787/mcp`. It takes you to the consent page.

  ```bash
  pnpm dlx @modelcontextprotocol/inspector
  ```

- **Claude Code**, on the same machine:

  ```bash
  claude mcp add --transport http garmin-local http://localhost:8787/mcp
  ```

Locally, KV is simulated and stored in `.wrangler/state`, and Access is simulated by `access.dev` in `wrangler.jsonc`.

Scripts:

| Script | What it does |
|---|---|
| `pnpm dev` | Local server with hot reload |
| `pnpm check` | Typecheck and tests |
| `pnpm typecheck` | TypeScript for `src/` and `test/` |
| `pnpm test` | Vitest suite inside workerd |
| `pnpm run deploy` | Deploy to Cloudflare (plain `pnpm deploy` is a different pnpm command) |
| `pnpm cf-typegen` | Regenerate `worker-configuration.d.ts` after changing `wrangler.jsonc` |
| `pnpm evals` | Run the synthetic prompts against a running server |

## Tests, CI and evals

- **Tests (`test/`)** run inside the Workers runtime with `@cloudflare/vitest-plugin`, mocking Garmin's responses. They cover:
  - the Garmin client: key exchange, token cache, retry on 401 and errors;
  - the full OAuth flow, and that the consent page refuses requests without this Access application's identity;
  - range splitting and search filters;
  - compact views, aggregations and the kilogram conversion;
  - a real FIT file generated with the SDK's encoder.
- **CI:** [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs `pnpm typecheck` and `pnpm test` on every push to `main` and every pull request. It does not deploy.
- **Evals:** `evals/live-checks.md` lists 78 checks against a real account (consistency with Garmin's raw data, edge cases, privacy, result sizes, capability gaps); rerun them after changing the tools.

`evals/prompts.json` holds 16 realistic questions: sleep, recovery, trends, training, totals, strength, and cases that are out of scope. They mix German and English and cover running, cycling, swimming, ski touring and strength. `evals/run.mjs` runs them through Claude Code in headless mode against a running server, with no tools other than this MCP. It records which tools the model chose, errors, how many characters the tools returned (the token cost this server adds) and the answer. It needs the Claude CLI signed in. Results contain your data and go to `evals/results/`, which is git-ignored.

  ```bash
  pnpm evals --base http://localhost:8787 --model sonnet
  ```

## Deployment

### What gets deployed

| | |
|---|---|
| Worker | `garmin-mcp`, in your Cloudflare account |
| MCP URL | `https://garmin-mcp.<your-subdomain>.workers.dev/mcp` (the `workers.dev` subdomain of your account) |
| Root (`/`) | JSON with the name, version and MCP URL, handy as a health check |
| KV | `garmin-mcp-oauth-kv`, created by the first deploy and reused by later ones |
| Secrets | `GARMIN_API_KEY`, `ACCESS_AUD` (type `secret_text`) |
| Access | A self-hosted Access application on `/authorize` that only allows your email |
| Observability | Workers logs on (dashboard → Workers & Pages → garmin-mcp → Logs) |
| Preview URLs | Off: the production origin is the only OAuth issuer |
| How it's deployed | By hand from your machine with `pnpm run deploy`. CI only checks. |

### First deploy

1. Sign in to wrangler (if it hangs, see [Troubleshooting](#troubleshooting)):

   ```bash
   pnpm wrangler login
   ```

2. Create the [Cloudflare Access](#cloudflare-access) application for `/authorize` and put its AUD tag in `.env` as `ACCESS_AUD`, next to `GARMIN_API_KEY`. If you don't know your `workers.dev` subdomain yet, deploy first: until `ACCESS_AUD` matches, `/authorize` answers 403.
3. Deploy, uploading both secrets at the same time:

   ```bash
   pnpm wrangler deploy --secrets-file .env
   ```

4. Wrangler prints the Worker URL: add `/mcp` and [connect a client](#connecting-a-client).

### Deploying changes

Check and deploy. Secrets and KV are kept between deploys:

```bash
pnpm check && pnpm run deploy
```

## Connecting a client

- **Claude (web, desktop, mobile):** on [claude.ai](https://claude.ai), Settings → Connectors → Add custom connector, with the MCP URL. A connector added there is also available in the desktop and mobile apps.
- **Claude Code:**

  ```bash
  claude mcp add --transport http garmin https://garmin-mcp.<your-subdomain>.workers.dev/mcp
  ```

  Then authenticate it from `/mcp`.
- **Other clients (Cursor, VS Code…):** any MCP client with OAuth and Streamable HTTP transport. Add it with the same URL.

The client opens `/authorize` in your browser: sign in with the code Access emails you, check the application name and destination on the consent page, and click *Allow*. This flow has been tested end to end with Claude on the web.

## Operations

- **The Garmin key expires:** Garmin emails you a week before. Create a new key (deleting the old one) and update the secret. The cached Garmin token stops being used on its own, because the cache is tied to the key.

  ```bash
  pnpm wrangler secret put GARMIN_API_KEY
  ```

- **Change who can approve clients:** edit the policy of the Access application (Zero Trust → Access → Applications). Clients already connected keep working until their tokens expire.

- **Live logs:**

  ```bash
  pnpm wrangler tail garmin-mcp
  ```

- **Disconnect every client:** clear the `garmin-mcp-oauth-kv` namespace from the dashboard. Clients will have to authorize again.

## Security

- **Access to `/mcp`:** only with an OAuth token issued by this server for its own URL, with the `garmin:read` scope.
- **Consent page:**
  - It shows the application's name, whether it is verified and the host the token will be sent to, and warns when the destination is a local app.
  - The form carries a single-use handle bound to the browser and cannot be embedded in another site.
  - Only you reach it: Cloudflare Access signs you in with a one-time code to your email, and the Worker fails closed (403) unless the request carries this Access application's identity (`ctx.access`), so it can't be bypassed through another route.
- **Secrets:** the Garmin key only lives in the Worker's secrets. MCP clients never see it, and it never appears in logs or responses.
- **Read-only:** the Personal API cannot write, and the server only sends `GET` requests.
- **Personal use:** the Personal API is for the key's owner. This server is meant for a single user and should not be shared with others.

## Limits

- **What the Personal API doesn't offer:** Training Readiness, Training Status, race predictions, devices, gear, courses, or uploading workouts. It is read-only and on demand, with no webhooks. Activities may carry a per-activity `vo2max`; whether Garmin fills it varies.
- **Range limits:** daily summaries fail above ~264 days per request, so they are fetched in 180-day windows.
- **Rate limits:** Garmin publishes none. The server makes the requests for a range one after another, and `groupBy` scans at most 1,000 activities (10 requests).
- **CPU:** `garmin_activity` decodes the whole FIT file, which can take more than the 10 ms of CPU per request of the Workers Free plan (157 ms for the heaviest file tested upstream). Staying within the Free plan (caching, partial decoding) is deliberately left for later.
- **Cost:** a single user's KV and Workers usage fits comfortably in Cloudflare's free tier.

## Troubleshooting

- **`wrangler login` waits and times out:** use the device code flow. It doesn't need the browser to call back to `localhost`, and here it only asks for the permissions this project needs:

  ```bash
  pnpm wrangler login --device --scopes account:read user:read workers:write workers_kv:write workers_scripts:write workers_tail:read
  ```

- **`/authorize` answers 403 "Access required":** the request didn't come through the Access application, or `ACCESS_AUD` doesn't match its AUD tag. Check the application's domain and path and the secret.
- **Tools answer "Garmin rejected the Personal API key":** the key expired or was deleted. Create another and update `GARMIN_API_KEY`.
- **A client can't connect or asks to authorize again:** its refresh token expired (over a month without use) or the KV was cleared. Authorize it again from the client.
- **Two `wrangler dev` at once fail with `SQLITE_BUSY`:** they share `.wrangler/state`. Start the second one with its own state:

  ```bash
  pnpm dev --port 8788 --persist-to /tmp/garmin-mcp-state
  ```

## License

[MIT](LICENSE) © Iván Barcia. Fork changes by David Hohenstatt, under the same license.
