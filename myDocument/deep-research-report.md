# Mini‑Me Task Assistant Project Plan

## Executive summary

This project builds a DM‑only Telegram task assistant that learns a user’s “mini‑me” preferences over time, while running locally on a always‑on PC using an entity["organization","OpenClaw","open source agent runtime"] runtime and entity["organization","OpenAI Codex CLI","command line agent"] authentication via ChatGPT (OAuth). The interaction layer long‑polls Telegram updates using `getUpdates` with `offset`/`timeout` and `allowed_updates`, and sends responses via `sendMessage` with inline keyboards for A/B/C choices and Pomodoro check‑ins. citeturn4view3turn20view0turn4view0

The “model calls” use Codex CLI sign‑in and non‑interactive execution with strict structured output: Codex can stream machine‑readable JSONL events with `--json`, and supports writing the final assistant message to a file via `--output-last-message` and validating the final response against a JSON Schema via `--output-schema`. citeturn2view2turn5view0turn2view3

Core product capabilities included in scope:

- Workspace per user (strict isolation) and DM‑only enforcement.
- UUID task IDs with prefix resolution for usability.
- Permanent memory + personality with hard delete (`/forgetme`).
- Start/end time tracking plus Pomodoro check‑ins (done / +15 / pause).
- A/B/C decision capture via inline buttons (callback queries), including the required `answerCallbackQuery` acknowledgement to stop Telegram’s progress UI. citeturn4view0turn4view4
- Timezone on demand via “share location” (`KeyboardButton.request_location`), which is private‑chat only. citeturn3view4
- Local SQLite database storage for tasks, events, preferences, and timers.

The plan below is designed so you can ship an MVP quickly (end‑to‑end messaging, task CRUD, and JSON‑validated Codex output), then iterate into learning and automation without rewriting foundations.

## Architecture and key modules

### High‑level runtime layout

Local PC runs three long‑lived components:

- **Telegram Wrapper Service** (your code): long‑polls Telegram, renders UI messages & buttons, updates SQLite, triggers Codex/OpenClaw calls, schedules reminders/check‑ins.
- **OpenClaw Gateway runtime**: provides a long‑lived local “agent host” and operational surface; local clients connect over WebSocket with a `connect` handshake frame. citeturn9view0turn10view3turn9view4
- **Codex CLI**: model executor authenticated via “Sign in with ChatGPT” which returns an access token to the CLI. Credential storage can be OS keyring or `~/.codex/auth.json` depending on config. citeturn2view3turn8search0turn8search2

OpenClaw’s Gateway is the control plane for clients and supports request/response/event framing and auth tokens. citeturn10view3turn10view1  
For MVP, you can call the Gateway through the OpenClaw CLI RPC helper (`openclaw gateway call <method>`) rather than implementing the whole WS protocol yourself. citeturn11search0turn9view4

### Key modules to implement

**Telegram wrapper (service)**
- `telegram.poller`: `getUpdates` loop, offset handling, dedupe store, DM‑only filter. citeturn4view3turn3view0
- `telegram.renderer`: message templates, inline keyboards, reply keyboards (location request), markdown/HTML escaping.
- `telegram.callbacks`: callback query router; always call `answerCallbackQuery` quickly. citeturn4view4
- `telegram.commands`: parsing `/add`, `/today`, `/start`, `/done`, `/forgetme`, and “A/B/C” callbacks.

**Core domain**
- `task.service`: create/update/list, due dates, snooze/reschedule, UUID prefix resolve.
- `time.tracking`: start/pause/resume/done; compute actual duration; Pomodoro timers.
- `learning.engine`: event ingestion, preference learning, weight updates, memory creation.
- `timezone.manager`: “need timezone?” gating; location → timezone mapping; store per user.

**Model integration**
- `codex.runner`: runs `codex exec` with `--json`, `--output-schema`, `--output-last-message`, timeouts and retries. citeturn2view2turn5view0
- `schema.validator`: validates “final JSON message” against your schema; if invalid, triggers repair reprompt.

**OpenClaw integration**
- `openclaw.rpc`: either:
  - v1 (fastest to build): shell out `openclaw gateway call ... --params '...'`
  - v2 (faster runtime): WS client using Gateway protocol handshake (`connect.challenge` → `connect` req). citeturn10view3turn9view0
- `openclaw.service`: start/stop/status checks; local bind + token handling. Gateway CLI has explicit `--token` overrides and will block unsafe binds without auth. citeturn9view4turn10view1

## Data model and SQLite tables

SQLite is the authoritative store for user workspaces, tasks, learning signals, and timers. OpenClaw may keep its own session logs separately; treat your SQLite as product state.

### Tables

The following schema is minimal but complete for your requirements.

**`workspaces`**
- `id` TEXT (UUID, PK)
- `telegram_user_id` INTEGER (UNIQUE, NOT NULL)
- `telegram_chat_id` INTEGER (NOT NULL)
- `timezone` TEXT (IANA name, nullable)
- `tz_source` TEXT (`"location"|"default"`, NOT NULL default `"default"`)
- `created_at` INTEGER (unix ms)
- `deleted_at` INTEGER (nullable)

Indexes:
- UNIQUE(`telegram_user_id`)
- INDEX(`deleted_at`)

**`tasks`**
- `id` TEXT (UUID, PK)
- `workspace_id` TEXT (FK)
- `title` TEXT (NOT NULL)
- `notes` TEXT
- `due_at` INTEGER (unix ms, nullable)
- `priority` INTEGER (1–4, default 3)
- `estimate_min` INTEGER (nullable)
- `status` TEXT (`todo|in_progress|done|cancelled`, default `todo`)
- `tags_json` TEXT (JSON array)
- `project` TEXT (nullable)
- `started_at` INTEGER (nullable)
- `ended_at` INTEGER (nullable)
- `actual_min` INTEGER (nullable; computed)
- `created_at` INTEGER
- `updated_at` INTEGER

Indexes:
- INDEX(`workspace_id`, `status`)
- INDEX(`workspace_id`, `due_at`)
- INDEX(`workspace_id`, `updated_at`)

**`task_time_segments`** (optional but recommended for pause/resume accuracy)
- `id` TEXT (UUID, PK)
- `task_id` TEXT (FK)
- `workspace_id` TEXT (FK)
- `segment_start` INTEGER
- `segment_end` INTEGER (nullable)
- `kind` TEXT (`work|pause`, default `work`)

**`timers`** (Pomodoro and follow‑ups)
- `id` TEXT (UUID, PK)
- `workspace_id` TEXT (FK)
- `task_id` TEXT (FK)
- `state` TEXT (`active|paused|completed|cancelled`)
- `started_at` INTEGER
- `next_checkin_at` INTEGER
- `interval_min` INTEGER (default 25)
- `last_prompt_message_id` INTEGER (Telegram message id, nullable)
- `created_at` INTEGER
- `updated_at` INTEGER

Indexes:
- INDEX(`workspace_id`, `state`, `next_checkin_at`)

**`events`** (append‑only learning log)
- `id` TEXT (UUID, PK)
- `workspace_id` TEXT (FK)
- `task_id` TEXT (nullable FK)
- `type` TEXT (NOT NULL)
- `context_json` TEXT (JSON)
- `payload_json` TEXT (JSON)
- `created_at` INTEGER

Indexes:
- INDEX(`workspace_id`, `created_at`)
- INDEX(`workspace_id`, `type`, `created_at`)

**`personality_profiles`**
- `workspace_id` TEXT (PK, FK)
- `weights_json` TEXT (JSON; scoring weights)
- `preferences_json` TEXT (JSON; A/B/C policy by context buckets)
- `updated_at` INTEGER

**`memories`**
- `id` TEXT (UUID, PK)
- `workspace_id` TEXT (FK)
- `kind` TEXT (`rule|pattern|fact|summary`)
- `text` TEXT (NOT NULL)
- `tags_json` TEXT (JSON array)
- `embedding_blob` BLOB (nullable; leave null in MVP)
- `strength` REAL (default 1.0)
- `created_at` INTEGER
- `last_used_at` INTEGER (nullable)

**`idempotency`** (Telegram dedupe ledger)
- `key` TEXT (PK)  
  Suggested: `tg:update:<update_id>` or `tg:cb:<callback_query_id>`
- `workspace_id` TEXT
- `created_at` INTEGER

### UUID prefix resolution design

- Store full UUID in DB.
- Display 8‑char prefix in UI, e.g. `6f2c9a1e`.
- When user provides a prefix, resolve by `WHERE workspace_id=? AND id LIKE '<prefix>%'`.
- If 0 matches: “not found”; if >1: show disambiguation list.

## Interaction flows and operational flows

### Telegram DM long‑polling flow

**Long polling**: use `getUpdates` with a positive `timeout` and maintain `offset` to avoid duplicates; Telegram explicitly notes duplicates can occur unless you recalculate `offset` after each response. citeturn4view3turn3view0  
Do not use webhooks in this architecture (or delete them), since `getUpdates` does not work while a webhook is set. citeturn3view0

Inbound update types to enable:
- `"message"` (commands, text, location)
- `"callback_query"` (inline A/B/C, done/+15/pause)

### User‑facing Telegram command examples

Task creation:
- `/add Finish CP610 assignment /due 2026-02-20 23:59 /p 1 /est 120 /tag school`
- Natural language: `add “write abstract” due tomorrow 9am` (requires timezone gate)

Planning:
- `/today`
- `/week`
- `/plan`

Time tracking:
- `/start 6f2c9a1e`
- `/done 6f2c9a1e`

Privacy:
- `/forgetme` then user replies `FORGET`

### A/B/C decision capture via inline keyboards

Telegram inline keyboard uses `InlineKeyboardButton.callback_data` (1–64 bytes) which arrives as an incoming `CallbackQuery`. citeturn4view0turn4view2  
After a user presses a callback button, Telegram clients show a progress indicator until you call `answerCallbackQuery`, so always ack immediately (even with empty text). citeturn4view4

**Sample `callback_data` payloads** (compact, versioned, ≤64 bytes)

- A/B/C choice on a task:
  - `v1|abc|t=6f2c9a1e|c=A`
- Pomodoro check‑in:
  - `v1|pomo|t=6f2c9a1e|a=done`
  - `v1|pomo|t=6f2c9a1e|a=+15`
  - `v1|pomo|t=6f2c9a1e|a=pause`
- Quality after done:
  - `v1|qual|t=6f2c9a1e|q=ok`
  - `v1|qual|t=6f2c9a1e|q=redo`

### Timezone on demand via location share

Telegram supports a reply keyboard button that requests the user’s current location: `KeyboardButton.request_location = true`, available in private chats only. citeturn3view4turn4view3

Flow:
1. User triggers a scheduling action needing timezone (first `/plan`, or `/add` with time of day).
2. If `workspaces.timezone IS NULL`, bot sends: “To schedule reminders correctly, share your location once.”
3. Bot attaches `ReplyKeyboardMarkup` with a single `KeyboardButton` configured for location request.
4. User shares location; the incoming message includes `location` info. citeturn19view3
5. Wrapper maps lat/long to IANA timezone and stores it; keyboard removed.

### OpenClaw operational flows (local PC)

Run local Gateway and keep it supervised:
- The Gateway CLI can run foreground (`openclaw gateway`) and has a managed service lifecycle via `openclaw gateway install/start/stop/restart/status`. citeturn9view4turn11search0turn11search2
- OpenClaw clients connect via WS and must send a `connect` request after a server `connect.challenge`. citeturn9view0turn10view3

For wrapper integration (MVP):
- Call OpenClaw RPC via CLI:
  - `openclaw gateway call <method> --params '<json>'` citeturn11search0turn9view4

## Codex prompt and schema strategy

### Codex CLI auth and machine‑readable output

- Signing in with ChatGPT from Codex CLI opens a browser login flow; after sign‑in, the browser returns an access token to the CLI. citeturn2view3
- Codex CLI supports non‑interactive automation: enabling `--json` turns stdout into JSONL events (e.g., `turn.started`, `turn.completed`). citeturn2view2
- Codex CLI supports:
  - `--output-last-message` to write the assistant’s final message to a file. citeturn5view0
  - `--output-schema` to validate the final response shape against a JSON Schema. citeturn5view0

### Credential handling for Codex CLI

Codex can store cached credentials in OS keyring or as a file:
- `file` stores tokens in `auth.json` under `CODEX_HOME` (default `~/.codex`)
- `keyring` stores tokens in OS credential store
- `auto` prefers keyring, else `auth.json`  
Treat `~/.codex/auth.json` like a password if you use file‑based storage. citeturn8search0turn8search2

### Recommended “JSON‑only final message” schema

Use a single “assistant final JSON” envelope everywhere to simplify parsing.

**Schema: `assistant_response.schema.json` (example)**

```json
{
  "type": "object",
  "required": ["answer", "actions", "ui", "followups"],
  "additionalProperties": false,
  "properties": {
    "answer": { "type": "string", "minLength": 1 },
    "actions": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["type", "params"],
        "additionalProperties": false,
        "properties": {
          "type": {
            "type": "string",
            "enum": [
              "task.create",
              "task.update",
              "task.done",
              "task.snooze",
              "task.start",
              "task.pause",
              "timer.schedule",
              "timezone.request_location",
              "memory.add",
              "personality.update"
            ]
          },
          "params": { "type": "object" }
        }
      }
    },
    "ui": {
      "type": "object",
      "required": ["kind"],
      "additionalProperties": false,
      "properties": {
        "kind": { "type": "string", "enum": ["text", "cards"] },
        "cards": {
          "type": "array",
          "items": {
            "type": "object",
            "required": ["title", "body"],
            "additionalProperties": false,
            "properties": {
              "title": { "type": "string" },
              "body": { "type": "string" },
              "buttons": {
                "type": "array",
                "items": {
                  "type": "object",
                  "required": ["text", "callback_data"],
                  "additionalProperties": false,
                  "properties": {
                    "text": { "type": "string" },
                    "callback_data": { "type": "string", "maxLength": 64 }
                  }
                }
              }
            }
          }
        }
      }
    },
    "followups": {
      "type": "array",
      "minItems": 3,
      "maxItems": 3,
      "items": { "type": "string" }
    }
  }
}
```

This schema explicitly respects Telegram’s 64‑byte `callback_data` limit. citeturn4view0

### Prompt template for Codex (stable, repairable)

Use a strict prompt wrapper:

- Tell Codex it must output valid JSON only (no prose, no code fences).
- Provide the exact JSON Schema (or reference it by name).
- Provide a compact context: user text, current tasks summary, and top memories.
- Include a “self‑repair” instruction: if validation fails, redo output.

**Codex prompt skeleton** (conceptual)

```text
You are a task assistant. Output ONLY valid JSON for the schema below.
No markdown. No commentary.

Schema: <assistant_response.schema.json content>

User input:
<raw user message>

Workspace context:
- timezone: America/Toronto (or null)
- tasks_due_next_48h: [...]
- active_timer: ...
- recent_patterns: [...]

Return JSON now.
```

### Invocation strategy options

**Option A (direct Codex CLI, strictest)**  
Wrapper runs:

- `codex exec --json --output-schema assistant_response.schema.json --output-last-message out.json "<prompt>"` citeturn2view2turn5view0  
Wrapper parses `out.json`, validates, then renders Telegram message.

**Option B (OpenClaw CLI backend codex‑cli, quickest integration)**  
OpenClaw ships a default codex‑cli backend that runs `codex exec --json ...` and parses JSONL output. citeturn23view0  
This is convenient, but you still need to add your own “final JSON schema enforcement” layer.

## Event logging, learning rules, and automation

### Event types to log

Log everything as an append‑only fact in `events` for replayable learning.

Recommended `events.type` list:

- `telegram.message_received` (text, chat_id, message_id)
- `telegram.callback_received` (callback_query_id, callback_data)
- `task.created`, `task.updated`, `task.started`, `task.done`, `task.snoozed`
- `timer.started`, `timer.checkin_sent`, `timer.extended`, `timer.paused`, `timer.completed`
- `decision.abc` (A/B/C + task_id + context)
- `outcome.quality` (`ok|redo`)
- `timezone.location_requested`, `timezone.location_received`, `timezone.set`
- `privacy.forgetme_requested`, `privacy.forgetme_confirmed`

Context payload buckets (small integers/strings) for learning:
- `time_bucket`: morning/afternoon/evening/night
- `deadline_bucket`: `<6h`, `<24h`, `<48h`, `>48h`, `none`
- `estimate_bucket`: `<=25`, `26-60`, `>60`, `unknown`
- `domain`: derived from tags/projects (`school`, `career`, `health`, etc.)
- `backlog_pressure`: e.g., count of P1 tasks due <48h

### Personality learning: practical, stable rules

Maintain two layers:

**1) Scoring weights** (initially deadline‑first)

Initialize weights in `personality_profiles.weights_json`, for example:

- `w_urgency` high
- `w_impact` medium
- `w_effort_fit` medium
- others low

**Update rule (simple, robust)**  
When user chooses A/B/C or selects a recommended task:

- Compute feature vector for the chosen option `x_chosen`
- Compute average vector over alternatives `x_avg`
- Update: `w := w + η * (x_chosen - x_avg)`

Use different `η` for “decision” vs “outcome”:
- decision: small step (η≈0.02)
- outcome (on‑time + ok quality): larger step (η≈0.05)
- outcome (late or redo): negative step (η≈‑0.05)

**2) A/B/C preference policy** (contextual counts)

Store per‑context counts in `preferences_json`:

- Key: `context_key = time_bucket|deadline_bucket|domain|estimate_bucket`
- Values: counts `{A, B, C}` and outcome‑weighted score sums.

Choice probability (Laplace smoothing):
- `P(A) = (countA + 1) / (countA+countB+countC + 3)` similarly for B/C

Outcome weighting:
- If completed on time + quality ok: add +2 to chosen count
- If late or redo: add +0 (or even +0.5) to reduce overfitting

### Memory system (permanent + forget me)

MVP memory can be **rule strings** and **summaries** without embeddings:

- When a pattern repeats (e.g., 5+ snoozes of >60 min tasks at night), write a memory:
  - “Tasks >60 min after 21:00 often get snoozed; propose 25‑min next steps.”

Later upgrade:
- Add embeddings calculated locally or via your chosen model surface, stored in `embedding_blob`.
- Retrieval: top‑K by cosine similarity + recency + strength.

`/forgetme` must hard delete:
- `workspaces` row
- all connected rows in `tasks`, `events`, `personality_profiles`, `memories`, `timers`, `idempotency`

### Pomodoro check‑in automation

- Default interval: 25 minutes
- On `/start`:
  - create `timers` row with `next_checkin_at = now + 25m`
- A background loop checks timers every 30–60 seconds and sends check‑in message when due.
- Check‑in message includes inline buttons:
  - done / +15 / pause
- On `+15`:
  - `next_checkin_at = now + 15m`
- On `pause`:
  - set timer state paused; end current time segment; optionally ask “resume when?”

### Daily/weekly automation schedule (local time)

For Waterloo/Brantford defaults (America/Toronto):
- 09:00 daily: `/plan` (top 3 + quick win)
- 13:00 daily: check high urgency items
- 20:30 daily: wrap‑up + start/stop status
- Sunday 17:00: weekly review

Timezone gating triggers location request before first scheduled delivery requiring local time.

## Security, credentials, and local deployment

### Telegram bot token and API usage

Sending messages uses `sendMessage` with `chat_id` and `text`, and can attach `reply_markup` including inline keyboards and reply keyboards. citeturn20view0turn4view0

Long polling uses `getUpdates` with `offset`, `limit`, `timeout`, and `allowed_updates`. citeturn4view3

Security controls you must implement in wrapper:
- DM‑only: ignore `chat.type != "private"`, do not process task content in groups.
- Dedupe: store/update `offset` plus `idempotency` ledger.
- Rate limit per `telegram_user_id` (simple token bucket).

### Codex credentials storage

Prefer OS credential store (`cli_auth_credentials_store="keyring"`) or `auto` (keyring if possible) to avoid leaving long‑lived tokens on disk; if file storage is used, `~/.codex/auth.json` contains access tokens and must be treated as sensitive. citeturn8search0turn8search2

### OpenClaw gateway token and local bind

OpenClaw Gateway protocol supports token auth in the `connect` request; if `OPENCLAW_GATEWAY_TOKEN` is set, `connect.params.auth.token` must match or the socket is closed. citeturn10view1turn10view3  
Gateway CLI documents token overrides and default local bind behaviour. citeturn9view4turn9view1

### Windows and macOS deployment checklist

**Codex CLI install & platform note**
- Codex CLI installs via npm (`npm i -g @openai/codex`) and prompts sign‑in on first run. citeturn6view0  
- Windows support for Codex CLI is described as experimental; best experience is in WSL. citeturn6view0

**OpenClaw runtime setup**
- OpenClaw quick setup uses `openclaw onboard --install-daemon`, then `openclaw gateway status` to verify. citeturn16search16turn18search15
- Gateway service management is supported through `openclaw gateway install/start/stop/restart/status`. citeturn11search0turn11search2  
- `gateway status` reports service state (including schtasks on Windows) and can probe RPC. citeturn9view4

**Wrapper service**
- macOS: a LaunchAgent that runs your wrapper at login and restarts on failure (keep logs under `~/Library/Logs/...`).
- Windows:
  - If running in native Python: create a scheduled task (“At log on”, “Restart on failure”)
  - If running in WSL2: use systemd user service in the WSL distro or Windows Task Scheduler to start WSL + service.

### Minimal run instructions (operator view)

1) Start OpenClaw Gateway (dev foreground)
```bash
openclaw gateway run
```
citeturn9view4

2) Verify gateway is healthy
```bash
openclaw gateway health --url ws://127.0.0.1:18789
```
citeturn9view4turn11search1

3) Ensure Codex CLI is signed in (one‑time)
- First run `codex`, complete browser login. citeturn6view0turn2view3

4) Start wrapper
- `python wrapper.py` (or your chosen service runner)

## Testing plan and sprint timeline

### Testing approach

**Unit tests (fast)**
- Command parsing:
  - `/add` tokenisation
  - UUID prefix resolve behaviour (0/1/many matches)
- Time tracking:
  - segment arithmetic
  - pause/resume correctness
- Learning:
  - deterministic update of preferences and weights given a fixed event stream
- Data deletion:
  - `/forgetme` wipes the entire workspace across all tables

**Contract tests (model interface)**
- Given a fixed prompt and schema, assert:
  - JSON parses
  - schema validates
  - `callback_data` length ≤64 (hard fail otherwise)

**Integration tests**
- Telegram fixtures:
  - message update
  - callback_query update
  - location message update
- End‑to‑end (local):
  - wrapper long‑polls (mocked Telegram server or recorded responses)
  - runs Codex (mocked runner returning fixture JSON)
  - writes SQLite updates
  - emits a sendMessage payload (assert shape)

If you adopt OpenClaw’s own test conventions later: OpenClaw documents multiple test suites (unit/integration, e2e, live). citeturn25search15

### Sprint plan (goals, acceptance criteria, effort)

| Sprint | Effort (days) | Goals | Acceptance criteria |
|---|---:|---|---|
| Sprint 0: Local foundations | 1–2 | Install/validate Codex CLI OAuth, OpenClaw Gateway running, wrapper skeleton | `codex` can sign in and run noninteractive; gateway health passes; wrapper can run a heartbeat loop without crashing citeturn2view3turn5view0turn9view4 |
| Sprint 1: Telegram DM wrapper MVP | 2–3 | Long polling, DM‑only, sendMessage, callback ack | `getUpdates` loop with offset; ignores non‑private; can send a message; callback clicks are acked via `answerCallbackQuery` citeturn4view3turn20view0turn4view4 |
| Sprint 2: SQLite task core + UUID prefix | 3–4 | Tasks CRUD, list/today/week, prefix resolve, snooze | `/add`, `/today`, `/done <prefix>` work for one user; prefix collisions handled; data persists across restarts |
| Sprint 3: Codex JSON output pipeline | 3–4 | JSON schema, codex runner, repair loop, UI rendering | Codex outputs validate against schema using `--output-schema`; wrapper parses final JSON; Telegram messages use inline keyboards for A/B/C citeturn5view0turn4view0turn20view0 |
| Sprint 4: Start/end + Pomodoro timers | 3–5 | `/start`, auto timers, check‑ins with done/+15/pause | Starting a task schedules a 25‑min check; 버튼 actions update timers/tasks; `/done` computes actual minutes and asks quality |
| Sprint 5: Timezone on demand + reminders | 2–4 | location request, timezone storage, daily schedule | If timezone missing, bot requests location via `request_location`; once set, scheduled messages fire at local time citeturn3view4turn19view3 |
| Sprint 6: Learning + memory + /forgetme | 4–6 | event logging, weights/policy updates, durable memory, wipe | A/B/C updates preferences; outcomes update weights; `/forgetme` fully deletes workspace and confirms; no cross‑user leakage |

### Mermaid timeline (example schedule)

```mermaid
gantt
  title Mini‑Me Task Assistant (Local) — Delivery Timeline
  dateFormat  YYYY-MM-DD
  axisFormat  %b %d

  section Foundations
  Sprint 0 (setup)              :a0, 2026-02-17, 2d

  section Telegram Wrapper
  Sprint 1 (DM wrapper MVP)     :a1, after a0, 3d

  section Core Data
  Sprint 2 (SQLite + tasks)     :a2, after a1, 4d

  section Model + JSON
  Sprint 3 (Codex JSON pipeline):a3, after a2, 4d

  section Tracking + Timers
  Sprint 4 (Pomodoro + start/end):a4, after a3, 5d

  section Timezone + Reminders
  Sprint 5 (location + schedule):a5, after a4, 4d

  section Learning + Privacy
  Sprint 6 (learning + /forgetme):a6, after a5, 6d
```

## Priority sources to use during implementation

- entity["organization","OpenAI Codex CLI","command line agent"] authentication and credential storage citeturn2view3turn8search0turn8search2  
- Codex CLI non‑interactive JSON output and automation flags (`--json`, `--output-schema`, `--output-last-message`) citeturn2view2turn5view0  
- entity["organization","Telegram Bot API","official HTTP API"]: `getUpdates`, `sendMessage`, inline keyboards, callback queries, location request, and callback acknowledgement citeturn4view3turn20view0turn4view0turn4view4turn3view4  
- entity["organization","OpenClaw","open source agent runtime"] Gateway protocol and local gateway operations (`openclaw gateway …`, `gateway call <method>`) citeturn9view0turn9view4turn11search0  
- OpenClaw CLI backend defaults for Codex CLI and JSONL extraction (useful if you delegate Codex calls to OpenClaw) citeturn23view0  

**Q1:** Should A/B/C be treated as “solution style” (fast/safe/quality) globally, or should it be domain‑specific (school vs career) from day one?  
**Q2:** Do you want reminders to be strictly time‑based (09:00/13:00/20:30) or adaptive based on observed completion patterns (for example, fewer prompts on high‑stress days)?  
**Q3:** Should `/forgetme` also delete OpenClaw session transcripts (if you store any via OpenClaw), or only the SQLite state owned by the mini‑me assistant?