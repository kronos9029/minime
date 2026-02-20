# Mini-Me Unified Final Implementation Plan

## Summary

This is the single canonical implementation plan for Mini-Me.

Mini-Me will be delivered as one OpenClaw extension (`extensions/minime`) with:

- Telegram DM assistant workflows
- A/B/C/D decision planning and learning
- Codex reasoning through OpenClaw backend
- Free-text chat path can inject Mini-Me memory + personality context into Codex CLI
- Daily timeline planning with concrete time blocks
- SQLite as the only system of record
- Daily briefing and weekly end-of-week learning batch automation
- Standalone management UI in `apps/minime-mvc`

Primary data contract source:

- `myDocument/FINAL_DATABASE_SCHEMA.sql`

## Locked Product and Technical Decisions

- Channel scope: Telegram DM only for MVP.
- Extension: `extensions/minime`.
- Storage: `STATE_DIR/minime/minime.sqlite`.
- Reasoning path: OpenClaw backend calls Codex CLI (no direct plugin shell-out).
- Free-text context source: workspace-scoped `memories` + `personality_profiles` from `minime.sqlite`.
- Core-first routing path:
  - Inbound: OpenClaw channel adapters -> `dispatchReplyFromConfig` -> `getReplyFromConfig`.
  - Free-text: must run through `runReplyAgent` (no custom Mini-Me agent runner).
  - Outbound: use OpenClaw `routeReply` and channel outbound adapters.
- Core-first command path:
  - Mini-Me commands must register via plugin `registerCommand`.
  - Plugin command priority follows OpenClaw core ordering (plugin before built-in).
  - No parallel custom command parser outside OpenClaw command pipeline.
- Core-first integration policy:
  - Reuse OpenClaw core capability before adding Mini-Me-specific infrastructure.
  - Mini-Me code owns domain logic; transport/routing/session/auth stays in OpenClaw core.
- Interactive context: minimal redacted context.
- Learning-batch context: full workspace context.
- Learning-batch cadence: weekly end-of-week (default Sunday night, local timezone).
- Timeout policy: adaptive up to 45 seconds.
- Failure policy: graceful deterministic fallback, never block user response.
- Scheduling: timeline-first planning with full-day blocks.
- Work window: workspace preference hours, fallback `09:00-21:00` local.
- Overflow policy: carry to next day with explicit reason; important tasks first.
- Replan policy:
  - `/done` late-threshold replan uses a single proposal and auto-applies immediately (no approve step).
  - `/add` sudden-task reschedule still uses approve/reject by user.
- Timeline proposal storage policy:
  - pending timeline proposals (`/plan` options and `/add` reschedule) live in in-memory command-engine store.
  - SQLite timeline tables persist only accepted or auto-applied schedules.
- Conversational planning policy:
  - `/plan` accepts free-form day brief from user (meetings, breaks, errands, constraints).
  - Planner must combine that brief with workspace `memories` + `personality_profiles` context.
  - `/add` for sudden tasks triggers a reschedule proposal flow with Telegram inline approve/reject.
  - Reject must generate an alternative proposal and keep waiting for approve/reject.
- Privacy policy:
  - `/forgetme disable`: pause reminders, timers, and learning writes.
  - `/forgetme delete`: hard purge all workspace-linked rows.

## Architecture at a Glance

- Inbound surfaces:
  - Telegram Bot API through OpenClaw Telegram channel adapter.
  - MVC app through plugin HTTP API (`/plugin/minime/*`, loopback + bearer token).
- Core components reused first:
  - Command registry and plugin command dispatch.
  - Auto-reply pipeline (`dispatchReplyFromConfig` -> `getReplyFromConfig` -> `runReplyAgent`).
  - Telegram callback ack/handler lifecycle.
  - Outbound routing adapters.
  - Plugin service lifecycle and gateway method registration.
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
  - OpenClaw cron: daily briefing + weekly learning batch.
  - Plugin service loop (30s): action-turn start reminders.

## Public Interfaces

### Commands

- `/add`, `/today`, `/week`, `/plan`, `/remember`, `/memory`, `/start`, `/done`, `/timezone`, `/forgetme`
- Internal callback commands:
  - Reasoning action proposals: `/minime_approve <proposalId>`, `/minime_reject <proposalId>`
  - Timeline reschedule proposals: `/minime_plan_approve <proposalId>`, `/minime_plan_reject <proposalId>`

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
6. `0006_agent_memory_entries`
7. `0007_unified_memory_store`
8. `0008_reasoning_outputs`
9. `0009_reasoning_action_proposals`
10. `0010_proposal_kind`

Core table groups:

- Core product: `workspaces`, `tasks`, `task_time_segments`, `timers`, `events`, `personality_profiles`, `memories`, `idempotency`, `pending_user_inputs`
- Learning: `decision_snapshots`, `solution_memories`, `solution_outcomes`
- Reasoning telemetry/artifacts: `reasoning_runs`, `reasoning_outputs`, `reasoning_action_proposals`
- Timeline planning: `workspace_schedule_prefs`, `timeline_plans`, `timeline_blocks`, `timeline_replans`
- Briefing: `briefing_settings`, `briefing_runs`

## Detailed Step-by-Step Implementation

### Core-first rules (applies to all phases)

1. Reuse OpenClaw core pipeline and extension points before introducing Mini-Me-specific runtime paths.
2. New Mini-Me code should focus on domain behavior and DB semantics, not duplicate transport/session/routing logic.
3. Any deviation from core-first must include explicit justification in this plan and tests for non-regression.

### Phase 0: Plugin skeleton and boundaries

1. Scaffold `extensions/minime` with plugin manifest and typed module structure.
2. Create module boundaries: `db`, `telegram`, `api`, `model`, `reasoning`, `learning`, `timeline`, `briefing`, `services`.
3. Add startup checks and health registration using plugin APIs (no custom bootstrap server).

### Phase 1: Telegram transport and metadata

1. Reuse Telegram core transport behavior: reply keyboard/removal, callback ack, and outbound adapters.
2. Use Telegram metadata pass-through (`lat`, `lon`, `source`) exposed by core.
3. Add Mini-Me DM-only guard and non-private rejection behavior at command layer.
4. Keep callback business logic in Mini-Me, but callback lifecycle/ack remains core-owned.

### Phase 2: DB layer and migration runner

1. Implement migration runner with `schema_migrations` tracking.
2. Apply migrations in strict order.
3. Implement repositories for all table groups.
4. Enforce workspace scoping in all read/write methods.

### Phase 3: Command and callback engine

1. Implement `/add`, `/today`, `/week`, `/plan`, `/remember`, `/memory`, `/start`, `/done`, `/timezone`, `/forgetme` via plugin command registry.
2. Add UUID prefix resolver with 0/1/many disambiguation behavior.
3. Add idempotency guard for Telegram updates and callback ids.
4. Implement timezone acquisition via one-time location request flow.
5. `/plan` must accept free-form args:
   - Example: meetings, lunch break, commute/errands, end-of-day constraints.
   - Convert user brief into planning goal and run reasoning.
6. `/add` must support in-day sudden task handling:
   - Detect active plan for local day.
   - Generate reschedule proposal (not auto-apply directly).
   - Return inline buttons approve/reject.
7. Rejection loop behavior:
   - Reject current proposal.
   - Generate alternative proposal immediately.
   - Continue waiting for approve/reject until approved or expired.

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
3. In `interactive` mode:
   - auto-apply safe actions (`memory.upsert`, `event.log`)
   - create pending proposal for mutating task actions with inline approve/reject buttons
4. In `learning` and `learning-batch` modes, execute accepted actions transactionally.
5. Log reasoning telemetry/events to `reasoning_runs` and `events`.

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

### Phase 6.5: Free-text context bridge for `runReplyAgent`

1. Resolve Mini-Me workspace from Telegram free-text session before command fallthrough calls `runReplyAgent`.
2. Build compact DB context pack from:
   - `memories` (recency + strength, redacted, token-limited)
   - `personality_profiles` (current trait weights and behavioral hints)
3. Inject this pack into Codex CLI run context through OpenClaw reply pipeline so free-text replies reason with Mini-Me long-term state.
4. Add guardrails:
   - strict workspace scoping
   - truncation/token budget limits
   - missing-profile fallback (memory-only)
5. Add non-regression tests for:
   - command path unchanged
   - free-text path includes DB context
   - no cross-workspace leakage

### Phase 6.6: Conversational `/plan` with personality-aware scheduling

1. Extend `/plan` goal builder to include:
   - user day brief (if provided),
   - open tasks from DB,
   - personality hints from `personality_profiles`.
2. Ensure planner still works when user provides brief but has few/no pre-created tasks.
3. Keep compatibility with existing `/plan` output format (`Summary/Actions/Notes`) and timeline persistence.
4. Add tests for:
   - `/plan <free-text>` path is matched and executed,
   - goal payload contains user brief + personality hints.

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
3. Build a single delay-replan draft and auto-apply immediately (no user confirm step).
4. Supersede old plan, activate new plan, record `timeline_replans` with `trigger='delay'`.
5. Add sudden-task reschedule branch from `/add`:
   - if active plan exists, build candidate plan proposal,
   - apply only after explicit approve,
   - reject generates new alternative proposal,
   - on approve, supersede old plan and activate approved plan.

### Phase 9: Timers, briefing, and learning-batch automation

1. Implement 30-second loop using plugin service lifecycle (`registerService`) for action-turn start reminders.
2. Implement briefing cron reconciliation at `0 6 * * *` local timezone via core scheduling patterns.
3. Implement weekly learning-batch cron reconciliation (default Sunday night, local timezone) via core scheduling patterns.
4. Trigger `learning-batch` reasoning run from scheduler using full workspace context.
5. Generate daily briefing using `minime_daily_context` + weather fallback.
6. Persist run status and payloads in `briefing_runs` and reasoning telemetry tables.

### Phase 10: HTTP API and security

1. Implement `/plugin/minime/*` handlers through plugin gateway/HTTP APIs (`registerGatewayMethod`/`registerHttpRoute`).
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
- Core-first remains mandatory: do not replace existing OpenClaw core flows when extension composition is sufficient.
