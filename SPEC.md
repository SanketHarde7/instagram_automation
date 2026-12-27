# Instagram Comment Auto-Reply Tool: SPEC

Personal tool, single user, runs locally. Not open source for now (keep code clean so it can be later).
Goal: every top-level comment on my reels gets exactly one reply, sent slowly and with varied text.

## 1. Stack
- Node.js + TypeScript (strict)
- SQLite via better-sqlite3 + Drizzle ORM (migrations committed)
- Server: Fastify (REST API + serves built UI)
- UI: Vite + React + TypeScript (served by the server)
- Validation: zod
- Run: `npm start` -> server + engine process, UI opens in browser at localhost
- Engine lives in the server process. Closing the browser tab does NOT stop it. Only Stop button or process exit stops it.

## 2. Instagram API facts (verified manually)
- Base: `https://graph.facebook.com/{version}` (version in config, do not hardcode; responses have shown v21.0 and v27.0 paging links)
- Token type: `EAA...` (Facebook-type token), in `.env` as `IG_ACCESS_TOKEN`
- IG user id in `.env` as `IG_USER_ID`; own username as `IG_USERNAME`
- List media: `GET /{IG_USER_ID}/media?fields=id,caption,media_type,media_product_type,comments_count,permalink,timestamp&limit=100` (keep only `media_product_type = REELS`; store `timestamp` as `published_at`)
- List comments: `GET /{media-id}/comments?fields=id,text,username,timestamp,replies.limit(100){id,username}&limit=100` (paginate comments via `paging.next`, and paginate a comment's `replies.paging.next` when `IG_USERNAME` is not already in the expanded page)
- Send reply: `POST /{comment-id}/replies` body `message`, `access_token`
- Token health: `GET /debug_token?input_token=...&access_token=...` (uses optional `IG_APP_ID|IG_APP_SECRET` app access token when set; otherwise falls back to the user token, and on error `#100` logs `"expiry unknown"` once instead of repeating on every start)
- Never log or store the token. Strip `access_token=` from any logged URL.

## 3. Data flow
```
START
 -> token check (debug_token) -> show expiry
 -> discover reels (auto, new reels tracked=true)
 -> catch-up: fetch ALL comments (and expanded replies) of tracked reels (oldest first); if any reply is by `IG_USERNAME`, mark new or existing pending/queued/needs_review/unmatched/failed comments as `skipped` ("Already replied by you"); otherwise insert new ones as pending
 -> matcher: pending -> queued | needs_review | unmatched
 -> dispatcher: queued comments, oldest first, one at a time, random gap
 -> result: replied | failed
 -> poller repeats every poll_interval (default 5 min): discover reels, use comments_count fast-path (always retrying any reel whose last fetch failed), and run a full sweep of all tracked reels on every engine start and every full_sweep_interval (default 60 min)
STOP -> poller and dispatcher stop, queue stays in DB
```
No backlog skipping. No max-age. No first-run "mark as seen". Every comment gets a reply (daily cap exists in settings but default is OFF).

## 4. Tables
**reels**: id (IG media id, PK), caption, permalink, comments_count, tracked (bool, default true), published_at, last_synced_at

**rules**: id, name, reel_id (NULL = default rule), match_type (`any` | `keywords`), keywords (JSON array), fuzzy_limit (NULL = auto by keyword length), priority, enabled, rr_index (round-robin pointer)

**variations**: id, rule_id, text, position, enabled, use_count

**comments**: id (IG comment id, PK), reel_id, username, text, commented_at, status, matched_rule_id, matched_keyword, match_distance, variation_id, manual_reply_text, reply_id, replied_at, error, attempts
- status: `pending | queued | needs_review | unmatched | sending | replied | failed | skipped`

**settings** (key-value): gap_min=30, gap_max=150, poll_interval=5 (min), full_sweep_interval=60 (min), daily_cap (NULL = off), gap_growth=1.5, gap_max_cap=600, post_cooldown_replies=10, post_cooldown_multiplier=2, recovery_success_count=20, block_gap_multiplier=2, block_gap_hours=24, rate_limit_cooldown_default_min=15

**events**: id, at, level, message (activity log for UI)

**engine_state** (single row): status (`stopped | running | paused | cooldown | blocked`), paused_until, block_until, gap_multiplier, rate_limit_hits, success_streak, slow_replies_left, last_error

## 5. Matching rules
Order, first match wins, only one reply per comment:
1. this reel's rule with `keywords` that has multiple keywords
2. this reel's rule with a single keyword
3. this reel's rule with `any`
4. default rule (reel_id NULL)

Among equal level, higher priority first.

Text normalization: lowercase, strip emoji and punctuation, collapse spaces.
- Keyword found as substring anywhere (including inside a word) -> match
- Else edit distance (Levenshtein) of keyword vs each word in comment:
  - Auto limit by keyword length: 1-4 chars = 0, 5-8 chars = 1, 9+ chars = 2 (rule can override via fuzzy_limit)
  - distance <= limit -> match
  - distance = limit+1 -> `needs_review`
  - otherwise no match
- No rule matches -> `unmatched` (visible in UI)
- If a higher-level rule puts a comment in the review zone (`distance = limit+1`), it goes to `needs_review`; lower-level rules (including a reel or default `any` rule) must NOT override it.
- `needs_review` waits forever until approve/reject in UI. No auto-skip.
- Disabling, editing matching criteria, or deleting a rule immediately re-matches its `queued` and `needs_review` comments (deleting captures affected IDs before deletion so they never turn into `failed`). Manually approved comments remain queued when their rule's matching criteria are unchanged.

Round-robin: rule.rr_index picks the next enabled variation, then increments (wrap). Persist in DB so restart keeps the order. Update rr_index and comment status in one transaction.

## 6. Dispatcher
- One reply at a time, oldest eligible queued first.
- Gap: random between gap_min and gap_max (default 30-150 s) times current gap_multiplier. Every POST attempt, successful or failed, is followed by at least the normal gap. After 3 consecutive POST failures, pause the engine and alert the user until manual Resume. No time-of-day boundaries.
- **Crash safety (critical):** set status=`sending` in DB BEFORE the API call. A reply POST that fails with a network error, timeout, or error code 1/2 may still have been published and must NEVER be retried blindly. On startup and before any retry, check that comment's replies via API for an existing reply by `IG_USERNAME`: if found mark `replied`; if the check also fails leave it as `sending`; only if confirmed absent may it be queued/retried.
- **Pre-send reply check:** right before EVERY send (including `DRY_RUN`), check that comment's replies for one by `IG_USERNAME`. If found, mark it `skipped` with reason `"Already replied by you"` and do not send. Never send without a successful check:
  - System-wide errors (`InstagramNetworkError`, `InstagramTemporaryError`, timeouts, HTTP 5xx, codes 1/2, or malformed gateway responses) are NOT the comment's fault: never increment `attempts`, never mark it `failed`, keep it `queued`, pause all sending with growing backoff (`30s -> 60s -> 120s -> 240s -> 300s` max) until a call succeeds, and show **"Waiting for connection"** on the Dashboard.
  - Comment-specific API errors (e.g. code 100, comment deleted) are tracked in a separate per-comment check counter (never consuming the real send `attempts` counter), back off per comment while moving on to the next eligible queued comment (no head-of-line blocking), and mark that comment `failed` after `MAX_CHECK_ATTEMPTS` (3).
  - If **3 different comments in a row** fail the pre-send check with API errors, pause the engine and alert the user until manual Resume.
- **Disabled/deleted rule guard:** the dispatcher never sends using a disabled or deleted rule; it re-matches that comment against active rules instead of marking it `failed`.
- Ignore comments whose username == IG_USERNAME.
- Fetch only top-level comments for replying (use expanded `replies` solely to detect comments already answered by `IG_USERNAME`).

### Error handling
| Error code | Meaning | Action |
|---|---|---|
| 4, 17, 32, 613, 80002 | rate limit | Pause. Read `estimated_time_to_regain_access` from response if present, else 15 min, repeated hits escalate 30 -> 60 -> 120 min (max 240). Auto-resume. gap_multiplier *= gap_growth (cap gap_max_cap seconds). |
| 368 | action block | State `blocked`. NO auto-resume. UI alert. User presses Resume. After resume, gap x2 for 24 h (settings). |
| 190 | token invalid/expired | Pause, UI alert. |
| 1, 2, network, timeout | temporary | Never retry a reply POST blindly. Check that comment's replies for `IG_USERNAME` first: if found mark `replied`; if the check fails leave as `sending`; only if confirmed absent retry max 3 with backoff, then mark `failed`. Wait at least the normal gap after every POST attempt; pause after 3 consecutive send failures. |
| other API errors | unknown failure | Mark comment `failed`, wait the normal gap before sending the next comment, and pause the engine with an alert after 3 consecutive send failures. |

Gap recovery: after a cooldown the first 10 replies use 2x gap; after 20 consecutive successes the multiplier decays back toward 1.

## 7. Validations
1. comments.id is PRIMARY KEY (dedupe).
2. Variation text: non-empty, under 2200 chars, **reject if it contains a phone number pattern (10+ digits, with separators/spaces allowed) and reject plain links**. Comments never contain numbers. Reply text only asks to DM.
3. Variations must differ meaningfully: warn in UI if two variations in a rule are near-identical (similarity high).
4. Rule: `keywords` type needs at least 1 keyword; enabled rule needs at least 1 enabled variation.
5. No `@username` mention of commenter in replies.
6. Token never written to DB, events, or logs.

## 8. UI (5 pages)
1. **Dashboard**: Start/Stop, status badge (running / paused / cooldown / blocked), replies today, queue size, needs_review count, token expiry, current gap multiplier, last error. Resume button when blocked/paused. All 5 count cards are clickable and jump directly to their filtered view (`Sent today`, `Waiting`, `Needs review`, `Unmatched`, `Failed`).
2. **Rules**: pick reel (or Default), match type, keywords, fuzzy limit, variations (add/edit/enable), priority. Show phone-number/link/@mention validation errors inline. Rule drawer includes an optional **AI reply helper** to generate variations from a written reply or write replies from a topic/instruction as editable previews (never auto-saved).
3. **Review**: needs_review comments with matched keyword and distance, Approve (-> queued) / Reject (-> skipped). Pending count in nav.
4. **Comments**: all comments grouped by reel (collapsible groups with reel caption, publish date, and per-status counts). Reels ordered by publish date (newest first), comments inside each reel newest first by default with exact date & time (`When`) and `?status=...` deep linking. Manual reply composer inside the detail drawer lets the user reply safely to unmatched/non-replied comments (with `reply-validator`, pre-send reply check, `DRY_RUN` isolation, `sending` mark before POST, and optional **Improve with AI** preview). Sending order stays oldest first. Filters by status/reel, show skip reason (e.g. `"Already replied by you"`), retry failed, see which reply was sent.
5. **Settings**: simplified for non-technical use — **Reply speed** (`Normal`: 30–150s default, `Extra safe`: 90–240s), **Daily reply limit** (switch + number when on, off by default), **Reply on new reels automatically** (switch), **Alert me if something goes wrong** (switch), AI reply writer providers (enable + model ID + Test connection, no keys shown), one-time **Copy from test mode** action in LIVE mode (copies rules, replies, and non-advanced settings including AI provider settings from `data/dry-run.db`; never copies comments, events, or engine state), and Reels list (`On` / `Off`, sorted by publish date `Newest` / `Most comments`). Advanced safety settings stay fixed internal defaults (any stale DB overrides are deleted on startup).

## 9. API (server)
`POST /engine/start|stop|resume`, `GET /engine/state`, `GET/POST/PATCH/DELETE /rules`, `/rules/:id/variations`, `GET /comments?sort=newest|oldest&groupBy=none|reel`, `POST /comments/:id/approve|reject|retry|reply`, `GET/PATCH /settings`, `GET/POST /settings/copy-from-test`, `GET/PATCH /ai/providers`, `POST /ai/test`, `POST /ai/generate`, `POST /ai/improve`, `GET /events`, `GET /reels?sort=newest|most_comments`, `PATCH /reels/:id`.

## 10. Folder structure
```
insta-reply-bot/
  AGENTS.md
  SPEC.md
  .env.example
  package.json
  tsconfig.json
  drizzle.config.ts
  src/
    config/        env + settings loader (zod)
    db/            schema.ts, client.ts, migrations/
    instagram/     client.ts (HTTP), media.ts, comments.ts, replies.ts, token.ts, errors.ts
    engine/
      engine.ts        start/stop/state machine
      poller.ts        discover reels + fetch comments
      matcher.ts       rules + fuzzy
      dispatcher.ts    queue + gap + send
      cooldown.ts      error -> cooldown/gap logic
      variations.ts    round-robin (LLM generator plugs in here later)
    server/
      index.ts, routes/
    shared/        types, zod schemas used by server and web
  web/
    src/pages/ (Dashboard, Rules, Review, Comments, Settings)
  tests/
```

## 11. AI reply variations (manual drafting only)
- Providers (single shared OpenAI-compatible `POST {baseUrl}/chat/completions` adapter):
  - Google Gemini (`GEMINI_API_KEYS`, `https://generativelanguage.googleapis.com/v1beta/openai`)
  - OpenRouter (`OPENROUTER_API_KEYS`, `https://openrouter.ai/api/v1`)
  - Groq (`GROQ_API_KEYS`, `https://api.groq.com/openai/v1`)
  - xAI Grok (`XAI_API_KEYS`, `https://api.x.ai/v1`)
- Multiple comma-separated API keys per provider live ONLY in `.env`. Keys are never stored in SQLite, logged, or returned to the UI.
- Enabled flags and user-typed model IDs (no hardcoded models) are stored in `settings`.
- Round-robin rotates across all enabled provider keys. On rate limit (429, honoring `Retry-After` if present), auth error (401/403), network, timeout, or API error, that key enters cooldown and the next available key is tried; if all fail, a redacted error with per-attempt details is shown.
- Used ONLY inside the Rule Drawer (`Generate variations` or `Write with AI`) and inside the Comment Detail Drawer (`Improve with AI` grammar/wording polish on the user's manual draft). Never auto-saves, never auto-sends, and never runs during sending.
- Every AI suggestion must pass `reply-validator` (non-empty, <2200 chars, no phone numbers, no links, no `@mentions`), contain no digits, and pass the near-duplicate check against the source reply, existing rule replies, and already-accepted suggestions. Preserves the user's language style (Hinglish, Hindi, English).
- Commenter names and comment text are never sent to any AI endpoint (strict zod schema).

## 12. Build order
1. db schema + migrations
2. instagram client + token check + error classes
3. poller (discover + fetch + insert)
4. matcher (unit tested, includes fuzzy cases)
5. dispatcher + cooldown (use a mock Instagram client first, dry-run mode)
6. server routes
7. UI pages
8. real run on one test reel before enabling all reels

## Cloud hosting (in progress): database
- `src/db/open.ts`: local files use `better-sqlite3`; Turso uses `libsql` (same synchronous API). Do not use `libsql` for local files: its `close()` keeps the file open (fails on Windows).
- LIVE uses Turso when `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` are both set; DRY_RUN always uses local `data/dry-run.db`.
- `better-sqlite3` stays installed because Drizzle's driver imports it.
- Not yet verified against a real Turso database.
- Single send lock in `engine_state` (`src/engine/lock.ts`, TTL 90 s). It is re-checked right before every claim; a second copy waits.
- `AUTO_RESUME=true` (server only) restarts the engine after a restart if the user had not pressed Stop; never from paused or blocked.
- Unexpected errors (such as the database being unreachable) restart the loop with backoff, which re-checks `sending` comments.
- Next: login, PWA, deploy.

## Cloud hosting: login
- `APP_PASSWORD` (12+ chars) turns login on. Signed `HttpOnly`, `SameSite=Strict` cookie, 30 days; changing the password ends all sessions. Logout only clears this browser's cookie.
- Every route needs a session except the web files, `/auth/*` and `/healthz`.
- 10 wrong passwords lock new logins for 15 minutes (global; existing sessions keep working).
- `PUBLIC_URL` switches to hosted mode: listens on 0.0.0.0, allows only that host and origin, requires a password, and requires Turso in LIVE mode.

## Phone and install (PWA)
- At 720px and below: top status bar, bottom tabs, comment rows as cards, full-screen side panels.
- `web/public/`: manifest, icons, `sw.js`, `offline.html`; these are served without login.
- The service worker never caches data or app files; it only shows `offline.html` when a page cannot load. It is also required for Android notifications.
- Alerts work only while the app is open. Background push is not built.
- Every page reloads its data when the app returns to the foreground; unsaved Settings edits are kept.

## Manual sync
- `POST /engine/sync` (Sync button on Dashboard and Comments) fetches all tracked reels and matches, also while stopped. It never sends. Same rate-limit, block and token holds as the engine.
- Automatic fetching happens only while the engine runs.
- If nothing is running in this process, a stored `running` status is reported as `stopped`.
