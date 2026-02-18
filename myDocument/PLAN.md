# Mini-Me Unified Final Implementation Plan

## Summary
This is the single canonical implementation plan for Mini-Me.

Mini-Me will be delivered as one OpenClaw extension (`extensions/minime`) with:
- Telegram DM assistant workflows
- A/B/C/D decision planning and learning
- Codex reasoning through OpenClaw backend
- Daily timeline planning with concrete time blocks
- SQLite as the only system of record
- Daily briefing and nightly learning batch automation
- Standalone management UI in `apps/minime-mvc`

Primary data contract source:
- `myDocument/FINAL_DATABASE_SCHEMA.sql`

## Locked Product and Technical Decisions
- Channel scope: Telegram DM only for MVP.
- Extension: `extensions/minime`.
- Storage: `STATE_DIR/minime/minime.sqlite`.
- Reasoning path: OpenClaw backend calls Codex CLI (no direct plugin shell-out).
- Interactive context: minimal redacted context.
- Nightly learning context: full workspace context.
- Timeout policy: adaptive up to 45 seconds.
- Failure policy: graceful deterministic fallback, never block user response.
- Scheduling: timeline-first planning with full-day blocks.
- Work window: workspace preference hours, fallback `09:00-21:00` local.
- Overflow policy: carry to next day with explicit reason; important tasks first.
- Replan policy: auto-replan on delay threshold (default 20 min), user confirms updated plan.
- Privacy policy:
  - `/forgetme disable`: pause reminders, timers, and learning writes.
  - `/forgetme delete`: hard purge all workspace-linked rows.

## Architecture at a Glance
- Inbound surfaces:
  - Telegram Bot API through OpenClaw Telegram channel adapter.
  - MVC app through plugin HTTP API (`/plugin/minime/*`, loopback + bearer token).
- Core plugin modules:
  - `telegram`: command and callback routing, rendering, idempotency.
  - `model`: structured output contract validation.
  - `reasoning`: orchestrator, context builder, fallback handling.
  - `learning`: decision snapshots, solution memory/outcome scoring, profile updates.
  - `timeline`: daily block planning, delay detection, replan flow.
  - `briefing`: 06:00 daily summary generation.
  - `api`: management and health endpoints.
  - `db`: repositories and migration runner.
- Automation:
  - OpenClaw cron: daily briefing + nightly learning batch.
  - Plugin service loop (30s): Pomodoro and delay checks.

## Public Interfaces
### Commands
- `/add`, `/today`, `/week`, `/plan`, `/start`, `/done`, `/timezone`, `/forgetme`

### Decision and control callbacks
- Decision: `v1|dec|t=<taskPrefix>|c=<A|B|C|D>`
- Pomodoro: `v1|pomo|t=<taskPrefix>|a=<done|plus15|pause>`
- Quality: `v1|qual|t=<taskPrefix>|q=<ok|redo>`
- Always acknowledge callback immediately with `answerCallbackQuery`.

### API endpoints
- Tasks:
  - `GET /plugin/minime/tasks`
  - `POST /plugin/minime/tasks`
  - `PATCH /plugin/minime/tasks/:id`
  - `DELETE /plugin/minime/tasks/:id`
- Memories:
  - `GET /plugin/minime/memories`
  - `POST /plugin/minime/memories`
  - `PATCH /plugin/minime/memories/:id`
  - `DELETE /plugin/minime/memories/:id`
- Briefing:
  - `GET /plugin/minime/briefing`
  - `PUT /plugin/minime/briefing`
  - `POST /plugin/minime/briefing/preview`
  - `POST /plugin/minime/briefing/run-now`
- Timeline:
  - `GET /plugin/minime/timeline?date=YYYY-MM-DD`
  - `POST /plugin/minime/timeline/plan`
  - `POST /plugin/minime/timeline/replan`
  - `POST /plugin/minime/timeline/select`
- Learning/health:
  - `GET /plugin/minime/learning/profile`
  - `GET /plugin/minime/learning/solutions?taskId=<id>&limit=<n>`
  - `GET /plugin/minime/learning/stats`
  - `GET /plugin/minime/health`

### Agent tool
- `minime_daily_context`

## Database and Migration Baseline
Canonical schema:
- `myDocument/FINAL_DATABASE_SCHEMA.sql`

Migration order:
1. `0001_core_minime`
2. `0002_briefing`
3. `0003_learning_core`
4. `0004_reasoning_observability`
5. `0005_timeline_planning`

Core table groups:
- Core product: `workspaces`, `tasks`, `task_time_segments`, `timers`, `events`, `personality_profiles`, `memories`, `idempotency`, `pending_user_inputs`
- Learning: `decision_snapshots`, `solution_memories`, `solution_outcomes`
- Reasoning telemetry: `reasoning_runs`
- Timeline planning: `workspace_schedule_prefs`, `timeline_plans`, `timeline_blocks`, `timeline_replans`
- Briefing: `briefing_settings`, `briefing_runs`

## Detailed Step-by-Step Implementation
### Phase 0: Plugin skeleton and boundaries
1. Scaffold `extensions/minime` with plugin manifest and typed module structure.
2. Create module boundaries: `db`, `telegram`, `api`, `model`, `reasoning`, `learning`, `timeline`, `briefing`, `services`.
3. Add startup checks and health registration.

### Phase 1: Telegram transport and metadata
1. Add reply keyboard + keyboard removal pass-through in Telegram core.
2. Add location metadata pass-through (`lat`, `lon`, `source`).
3. Add DM-only guard and non-private rejection behavior.
4. Add callback ack guarantee for every callback path.

### Phase 2: DB layer and migration runner
1. Implement migration runner with `schema_migrations` tracking.
2. Apply migrations in strict order.
3. Implement repositories for all table groups.
4. Enforce workspace scoping in all read/write methods.

### Phase 3: Command and callback engine
1. Implement `/add`, `/today`, `/week`, `/plan`, `/start`, `/done`, `/timezone`, `/forgetme`.
2. Add UUID prefix resolver with 0/1/many disambiguation behavior.
3. Add idempotency guard for Telegram updates and callback ids.
4. Implement timezone acquisition via one-time location request flow.

### Phase 4: Reasoning orchestrator
1. Implement `reasoning-orchestrator` with modes:
   - `interactive`
   - `learning`
   - `learning-batch`
2. Add context builders:
   - minimal redacted interactive pack
   - full workspace batch pack
3. Route reasoning calls through OpenClaw backend only.
4. Add adaptive timeout controller (max 45s).
5. Add deterministic fallback generation and degraded flags.

### Phase 5: Structured model action pipeline
1. Define and validate model output schema with Ajv.
2. Add one repair retry on schema validation failure.
3. Execute accepted actions transactionally.
4. Log reasoning telemetry to `reasoning_runs` and `events`.

### Phase 6: A/B/C/D decision lifecycle
1. Before each decision prompt, persist `decision_snapshots`.
2. Send A/B/C/D options to user.
3. On A/B/C selection:
   - persist selected solution to `solution_memories`
   - emit `decision.option_selected`
4. On D selection:
   - create `pending_user_inputs`
   - request one-message user solution
   - persist to `solution_memories` with `source='D'`
5. Persist completion/quality outcomes to `solution_outcomes`.
6. Update `personality_profiles` using outcome-weighted learning.

### Phase 7: Timeline-first daily planning
1. Build timeline planning input:
   - work window
   - fixed events
   - tasks with importance, due, estimate, priority
2. Generate A/B/C timeline options via reasoning (`daily_timeline_plan`).
3. Validate no overlaps and insert buffers.
4. Persist selected timeline in `timeline_plans` and `timeline_blocks`.
5. Carry overflow with explicit reason.

### Phase 8: Delay detection and auto-replan
1. Compare current time and block state in active timeline.
2. If delay exceeds threshold, trigger `timeline_replan` reasoning call.
3. Return new A/B/C options, user confirms selection.
4. Supersede old plan, activate new plan, record `timeline_replans`.

### Phase 9: Timers and briefing automation
1. Implement 30-second loop for Pomodoro and delay checks.
2. Implement briefing cron reconciliation at `0 6 * * *` local timezone.
3. Generate daily briefing using `minime_daily_context` + weather fallback.
4. Persist run status and payloads in `briefing_runs`.

### Phase 10: HTTP API and security
1. Implement `/plugin/minime/*` handlers.
2. Enforce loopback-only and bearer token middleware.
3. Validate request payloads and return stable error shapes.
4. Expose health/telemetry status in `/plugin/minime/health`.

### Phase 11: MVC management UI
1. Scaffold `apps/minime-mvc` with API client.
2. Implement Tasks, Memories, Briefing, Timeline, and Learning views.
3. Add reliable token forwarding and user-visible error states.

### Phase 12: Privacy controls and purge behavior
1. Implement `/forgetme disable` state and write-gate behavior.
2. Implement `/forgetme delete` confirmation and full cascade purge.
3. Verify no learning/timer/briefing writes in disabled mode.

### Phase 13: QA, rollout, and observability
1. Unit tests for parsing, resolver logic, scoring, fallback, and timeline validation.
2. Integration tests for command->callback->DB->response flows.
3. Security tests for auth/loopback enforcement.
4. Rollout sequence:
   - local development
   - single-user dogfood
   - broader enablement
5. Monitor:
   - reasoning degrade rate
   - timeline replan frequency
   - briefing success/degraded rates
   - callback processing latency

## Test Matrix (Must Pass)
- Decision snapshot persistence and A/B/C selection linkage.
- D flow capture with TTL and validation.
- Outcome scoring and profile update determinism.
- Timeline generation validity (no overlap, in-window, buffers).
- Auto-replan trigger and supersession.
- Reasoning timeout fallback continuity.
- `/forgetme delete` complete removal across all table groups.

## Deliverables
- One canonical implementation plan (`myDocument/PLAN.md`).
- One canonical schema (`myDocument/FINAL_DATABASE_SCHEMA.sql`).
- Working extension architecture and migration path aligned with both documents.

## Assumptions
- No neuralMemory in this phase.
- Telegram remains the primary user surface.
- Users may not always have fixed-event data; planner degrades gracefully.
- All persisted learning is workspace-local and never cross-user.
