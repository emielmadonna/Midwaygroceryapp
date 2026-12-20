# Midway: Website, Assistant & Integrations Plan

_Written 2026-12-19, from a full audit of `main` @ `9a4b91b`. Read alongside `docs/HANDOFF.md`._

## Status (2026-12-19)
- [x] Phase 0 baseline · [x] Phase 1 assistant · [x] Phase 2 site content + admin Website page
- [x] Phase 3 Instagram (needs Meta app + env vars) · [x] Phase 4 Google hours sync (needs Google API access + env vars)
- [~] Phase 5 design: hero re-framed for the snow photo; full design pass next on the canvas
- [x] Phase 6 live cam (needs the camera's stream link — see docs/LIVE-CAM.md) · [x] Phase 7 health/cron/docs

## Goal

The owner should be able to run midwayplain.com by talking to **Ask Midway**: change photos, hours, page text, Instagram and the live cam, and check the site is healthy. Store hours stay in sync with Google Maps, the Instagram feed shows on the site, a live cam is hosted, and the design gets a refresh.

## Where things stand

| Area | State | Key evidence |
|---|---|---|
| Assistant chat | Probably fails on every turn with tools | `toResponsesTool` (`src/lib/ai-providers/openai-provider.js:245`) never sets `strict`. Responses API defaults `strict: true`, and 47 of 56 tool schemas are not strict-compliant (optional props missing from `required`, `additionalProperties: true`, `minLength`, null unions). |
| Assistant reliability | Intermittent failures | Supabase sometimes returns `JWT issued at future` (seen live on `/api/health`). Only `instagram-api.js:262` retries it. |
| Connection test | Misleading | `testOpenAiConnection` (`provider-connections.js:214`) only does `GET /models/{model}`, so it shows green while real chats fail. |
| Model params | Fragile | Any model not matching `^gpt-5\.6` gets `temperature: 0.2` (`openai-provider.js:30`), which reasoning models reject. |
| Website tools | Mostly missing | 57 tools, nearly all ops/accounting. No hours, photo, section, Instagram, site-health or cam tools. `list_settings` claims to return hours but doesn't (`registered-tools.js:9`, `tenant-config.js:142`). |
| Hours | API exists, no UI, no tool, no Google | `GET/PATCH /admin/hours` (`routes.js:920-948`), `store_hours` table (text times, no tenant scope, no holiday hours). The public site uses the **visitor's** weekday, not Pacific time (`midway.jsx:147`). `SEASON_OPEN_DATE` is hardcoded and stale (`midway.jsx:55`). |
| Photos | Hardcoded | `public/images/*` referenced in `midway.jsx:341,1727`, `rv-park.html`, `tent-camping.html`, `index.html` OG/JSON-LD. No bucket, table or route for site media. |
| Instagram | Code exists, unreachable | OAuth and refresh routes exist (`routes.js:2060-2176`), but the Connect UI was only in the dead legacy `src/admin.js`. With no feed the section auto-hides (`midway.jsx:1689,1912`). The env config overrides a DB OAuth token with a `graph.facebook.com` base (`midway-harness.js:597`). Fetched live on every bootstrap, no cache. |
| Crons | Possibly all 401 | Vercel sends `Bearer $CRON_SECRET` only if `CRON_SECRET` is set. Code also accepts `MIDWAY_CRON_SECRET`, but Vercel won't send that one. Needs a check against prod env. |
| Live cam | Nothing | No code at all. |
| Design | Dark theme in root `styles.css` | `src/styles/{variables,base,components,sections,animations}.css`, `src/main.js`, `src/admin.js`, `src/styles/admin.css` and `src/data.js` are dead legacy code. Hero, services and find copy are hardcoded in JSX. |
| Tests | 1 env-dependent failure | `test/vendor-mcp.test.js` "named local MCP servers…" needs `HARBOR_MCP_SERVER_PATH`. |

## What the owner needs to provide

| # | Item | Needed for | Notes |
|---|---|---|---|
| O1 | Admin login on midwayplain.com in Chrome | Live assistant testing (Phase 1) | Use Chrome, not Dia. |
| O2 | Run `vercel env pull .env.local` in the repo | Seeing prod config: crons, Instagram, OpenAI model | Blocked for Claude in this harness. |
| O3 | Confirm the OpenAI key is saved under Connections, or `OPENAI_API_KEY` is set in Vercel | Phase 1 | See HANDOFF open item 1. |
| O4 | Google account that manages the Midway Business Profile, plus a Google Cloud project | Phase 4 | The Business Profile API needs an **access request to Google**, which can take days. Submit early. |
| O5 | Instagram Business/Creator account, plus a Meta developer app (App ID, secret, redirect URI) | Phase 3 | Claude can walk through creating the app. |
| O6 | Camera make/model, network (store Wi-Fi?), upload bandwidth | Phase 6 | Decides the streaming route. |
| O7 | New photos, and a design change list or references | Phases 2 and 5 | |
| O8 | Run SQL migrations in the Supabase dashboard (project `psvqtjaoaambyuugrtbo`) | Phases 2, 4, 6 | Or Claude runs them via supabase-js with `.env.local`. **Never use the connected Supabase MCP: wrong project.** |

## Phase 0: Baseline (½ day)

- [ ] Branch per phase off `main` (e.g. `fix/assistant-openai`, `feat/site-media`, …). One PR each.
- [ ] Copy `.env.local` (O2). Check `CRON_SECRET`, `OPENAI_MODEL`, `INSTAGRAM_*`, `SUPABASE_*` key format (legacy JWT vs `sb_secret_`).
- [ ] Make `test/vendor-mcp.test.js` skip when `HARBOR_MCP_SERVER_PATH` is unset, so `npm test` is green.
- [ ] Delete the dead legacy code (`src/main.js`, `src/admin.js`, `src/data.js`, `src/styles/{variables,base,components,sections,animations,admin}.css`) after a grep confirms no imports. This cuts confusion for later agents.

## Phase 1: Make the assistant work (1–2 days, highest priority)

**1a. Fix the OpenAI request**
- [ ] Reproduce first: one live `npm run api:admin` turn (or a prod turn with O1). Capture the exact OpenAI error.
- [ ] `toResponsesTool`: send `strict: false` (quick unblock). Longer term, make schemas strict-compliant and switch to `strict: true` for reliable arguments.
- [ ] Send `temperature` only to models that accept it. Send `reasoning.effort` to all gpt-5*/o-series models, not just `gpt-5.6*`.
- [ ] Replay reasoning items: add `include: ['reasoning.encrypted_content']` and pass them back, so multi-step tool use stays coherent with `store: false`.
- [ ] `testOpenAiConnection`: do a real minimal `responses.create` **with the tool list**, so "Connected" means chat works.
- [ ] Regression test: a schema-validation test that runs every registered tool through `toResponsesTool` and asserts it's valid for the chosen strict mode.

**1b. Reliability**
- [ ] Wrap the Supabase client (`src/lib/supabase-server.js`) with a retry (2 retries, 300–800 ms backoff) on `JWT issued at future` / `PGRST301`-style auth-clock errors and 5xx.
- [ ] Surface agent failures in the chat UI with the real reason (key missing / OpenAI rejected / DB) instead of a generic failure.
- [ ] Persist `pendingConfirmation` server-side (on the conversation row), so approvals survive reload. Re-verify approved calls against the stored model call instead of trusting the client copy (`agent.js:94-135`).
- [ ] Fix the `parseEnvFlagKeys` `__` → `.` mapping (`feature-flags.js`).

**1c. Website tools for the agent** (new file `src/lib/site-tools.js`, registered with the others)

| Tool | Side effect | Backed by |
|---|---|---|
| `get_site_overview` | read | `publicBootstrap` + `/api/health` data: what's live, what's hidden, warnings |
| `list_store_hours` | read | `store.listStoreHours` |
| `update_store_hours` | **destructive** (approval) | `store.updateStoreHours`, then Google push (Phase 4) |
| `set_special_hours` / `list_special_hours` | destructive / read | new `special_hours` table (Phase 2) |
| `list_site_photos` | read | `site_media` (Phase 2) |
| `set_site_photo` | destructive | assign an uploaded image to a slot |
| `update_section` | destructive | patch **one** section by key (fixes the whole-array replace bug at `tenant-config.js:192`) |
| `update_contact_info` | destructive | phone, email, address, `googleMapsUrl`, `logoUrl` (currently unwritable) |
| `set_announcement` | destructive | site-wide banner text + expiry |
| `set_section_visibility` | destructive | DB-backed overrides for public section flags |
| `instagram_status` / `refresh_instagram` | read / write | `providerConnections` Instagram |
| `get_live_cam_status` / `set_live_cam` | read / destructive | Phase 6 |

- [ ] Make chat attachments usable as site photos. Store chat images (even small ones) as uploads and tell the model the `uploadId`, so "use this photo as the hero" works end to end.
- [ ] Fix `list_settings` to actually include hours. Update `DEFAULT_SYSTEM_PROMPT` (`agent.js:3`) to describe the real website powers.
- [ ] Tests: `test/site-tools.test.js` (memory store), plus agent tests for approval on destructive site tools.

**Done when:** on prod, the owner can ask "what are our hours", "close early Christmas Eve at 3", and "make this photo the homepage picture", approve, and see the change live within a minute.

## Phase 2: Site content model: photos, hours, copy (2–3 days)

**Schema** (append to `supabase_command_center_migration.sql`, apply via dashboard):
- [ ] `site_media`: `id, tenant_id, slot (hero|rv_hero|tent_hero|og|gallery|logo), storage_path, public_url, alt, width, height, sort, created_by, created_at`.
- [ ] Public storage bucket `midway-site-media` (images only, 15 MB cap). Uploads are resized server-side to web sizes (e.g. 2400w and 1200w, WebP + JPEG).
- [ ] `special_hours`: `date, open_time, close_time, closed bool, note`.
- [ ] `store_hours`: add `tenant_id/location_id`. Migrate text times ("8:00 AM") to `HH:MM` 24h, keeping a display formatter.
- [ ] `site_settings`: `announcement jsonb`, `section_overrides jsonb`, hero/services/find copy fields.

**Admin UI** (`src/command-center.jsx`, new "Website" nav item):
- [ ] Photos: grid of slots, drag-drop upload (reuse signed-URL direct upload), replace/alt-text.
- [ ] Hours: weekly editor + special/holiday hours + "Google sync" status chip (Phase 4).
- [ ] Page text: hero, services, find, announcement.
- [ ] Instagram card (Phase 3) and live cam card (Phase 6).

**Public site:**
- [ ] `midway.jsx` reads hero/gallery/logo/copy from bootstrap, with current files as fallback.
- [ ] Hours: compute "today / open now" in **America/Los_Angeles**, show special hours, drop or make configurable `SEASON_OPEN_DATE`.
- [ ] `rv-park.html` / `tent-camping.html`: move hero image and OG tags to data. Either convert them to small Vite entries or inject them at build/request time. Keep them crawlable.
- [ ] Add `openingHoursSpecification` to the JSON-LD in `index.html`, generated from the DB.
- [ ] Replace the hardcoded photos with the owner's new ones (O7). Delete the unused `public/images/logo.png`.

## Phase 3: Instagram (½–1 day + Meta app setup)

- [ ] Owner creates a Meta app (Instagram API with Instagram Login), redirect URI `https://www.midwayplain.com/admin.html?provider=instagram`. Set `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET` and `INSTAGRAM_REDIRECT_URI` in Vercel (O5).
- [ ] Add an Instagram card to `ConnectionsView` that calls the existing `/admin/providers/instagram/oauth/start` and handles the callback. Show account, token expiry and the last refresh.
- [ ] Fix `mergeInstagramProviderConfig` so a DB OAuth connection wins over env defaults, and the API base follows the token type (`graph.instagram.com` for Instagram Login).
- [ ] Cache the feed (Supabase row or in-memory with a 15-minute TTL), refreshed by cron, instead of calling Meta on every page load.
- [ ] Optionally render `instagram_posts` (manual pins) when the API is down. Always show the profile link fallback (bug 006).
- [ ] Verify the daily `instagram-refresh` cron authenticates (see Phase 0 `CRON_SECRET`).

**Done when:** the feed shows on the homepage, the token auto-refreshes, and the assistant can report Instagram status.

## Phase 4: Two-way hours sync with Google Business Profile (2 days + Google approval wait)

- [ ] **Start day 1:** owner submits the Business Profile API access request in Google Cloud (O4). Enable the My Business Business Information API and Account Management API.
- [ ] New provider `google_business` in `provider-connections.js` (`provider_kind: 'maps'`). OAuth with scope `https://www.googleapis.com/auth/business.manage`. Refresh token encrypted like QuickBooks/Xero. Connections card with location picker (`accounts.list` → `locations.list`).
- [ ] `src/lib/google-business.js`:
  - `getHours()`: `GET locations/{id}?readMask=regularHours,specialHours`
  - `pushHours()`: `PATCH locations/{id}?updateMask=regularHours,specialHours`
- [ ] **Backend → Google:** after a successful `updateStoreHours` or special-hours change (UI or agent), push to Google. Record the result in the audit log and show it in the UI ("Synced to Google 2 min ago" or the error).
- [ ] **Google → backend:** new cron `/api/cron/google-hours-sync` (e.g. hourly). If Google differs and Google's update is newer than our `updated_at`, pull it in and notify the owner. Conflict rule: last writer wins, and every overwrite is logged.
- [ ] Agent tools: `google_hours_status`, `sync_hours_now`.
- [ ] Tests with mocked Google API (`test/google-business.test.js`).

**Done when:** changing hours in the admin or chat updates Google Maps, and a change made in Google shows on the site within an hour.

## Phase 5: Design adjustments (scope from O7)

- [ ] Collect the owner's change list and references. Produce a quick mock or before/after for sign-off before coding.
- [ ] Consolidate inline JSX styles into `styles.css` tokens. Keep the dark theme unless the owner wants otherwise.
- [ ] Mobile pass (hero, ticker, site plan, find section), Lighthouse performance (responsive images from Phase 2, lazy-load the Instagram and cam sections), and accessibility (alt text from `site_media`).
- [ ] `npm run smoke:visual` before and after.

## Phase 6: Live cam (1–2 days, depends on the camera)

Browsers can't play the camera's RTSP feed directly. Pick a route from O6:

| Option | How | Cost / effort | Best when |
|---|---|---|---|
| **A. YouTube Live (unlisted or public)** | Camera or a small encoder pushes RTMP to YouTube; the site embeds the player | Free, easiest, YouTube handles scale | Camera supports RTMP, or a cheap box (Pi / old PC) runs ffmpeg |
| **B. Managed streaming (Cloudflare Stream Live / Mux)** | RTMP/SRT in, HLS out, embed their player | ~$5–20/mo, no YouTube branding | Want a clean player and analytics |
| **C. Camera vendor's cloud share** | e.g. a public share link or embed from the camera's app | Free, limited control | Camera ecosystem offers embeds |
| **D. Snapshot "cam" (fallback)** | Camera or a Pi uploads a JPEG every 30–60 s to `midway-site-media`; the site shows the latest | Near-free, works on weak upload | Store internet upload is slow |

- [ ] Store `live_cam` config in `site_settings` (provider, embed/stream URL, enabled, schedule e.g. "only during open hours", offline image).
- [ ] New `LiveCam` section in `midway.jsx` behind flag `public.section.livecam`, lazy-loaded, with an offline state.
- [ ] Health: a cron or `get_live_cam_status` checks the stream is up. The assistant can turn the cam on or off and report status.
- [ ] Privacy: aim the camera at public areas only. Add a small "live view" notice.

## Phase 7: Hardening & handoff

- [ ] Fix the cron auth for all 3 crons: set `CRON_SECRET` in Vercel (owner) and confirm 200s in the Vercel cron logs.
- [ ] `/api/health` gains instagram, google_business, live_cam and last-cron-run fields. The assistant's `get_site_overview` reads it.
- [ ] Update `docs/HANDOFF.md`, `docs/bugs.md` (close 006, add new items) and `.env.example` (all `INSTAGRAM_*`, `GOOGLE_*`, `CRON_SECRET`, cam vars).
- [ ] Owner walkthrough: a 10-minute script of chat commands to change a photo, hours, a holiday, the announcement, check Instagram and turn the cam on/off.

## Sequencing

```
Day 1   Phase 0 + Phase 1a/1b      (owner: O1, O2, O3; submit Google API request O4)
Day 2-3 Phase 1c + Phase 2         (owner: send photos O7)
Day 4   Phase 3 Instagram          (owner: Meta app O5)
Day 5-6 Phase 4 Google hours       (once Google grants API access)
Day 6-7 Phase 5 design             (after owner sign-off on mock)
Day 7-8 Phase 6 live cam           (owner: camera details O6)
Day 8   Phase 7
```

Phases 3, 5 and 6 are independent and can run in parallel sessions once Phase 2's content model lands.

## Deploy & verification rules (from HANDOFF)

- `npm test` and `npm run build` must pass before push. Pushing to `main` auto-deploys on Vercel.
- Confirm the deploy by matching the hashed bundle name in `dist/admin.html` against live. Check `/api/health`.
- Hard-refresh the admin after deploys.
- Every phase ends with a **live** check on midwayplain.com in Chrome, not just unit tests.
