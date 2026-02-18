# Mini-Me Project Architecture (Engineering Pack)

## Summary
This architecture uses a single OpenClaw extension (`minime`) as the application core, with Telegram DM and MVC as clients, SQLite as the source of truth, Codex reasoning through OpenClaw backend, and cron/service loops for automation.

```mermaid
flowchart LR
  U1[Telegram User] --> TGAPI[Telegram Bot API]
  U2[MVC User] --> MVC[apps/minime-mvc]

  TGAPI --> OC[OpenClaw Core]
  OC --> TGCHAN[Telegram Channel Adapter]
  TGCHAN --> PLUGIN[extensions/minime]

  MVC -->|Bearer + loopback| PLUGIN

  subgraph Minime Plugin
    CMD[Command/Callback Router]
    REASON[Reasoning Orchestrator]
    LEARN[Learning Engine]
    SCHED[Scheduler Services]
    API[HTTP API /plugin/minime/*]
    TIMELINE[Timeline Planner/Replanner]
  end

  PLUGIN --> CMD
  PLUGIN --> API
  CMD --> REASON
  CMD --> LEARN
  CMD --> TIMELINE
  SCHED --> TIMELINE
  SCHED --> LEARN

  REASON --> OCBACK[OpenClaw Model Backend]
  OCBACK --> CODEX[Codex CLI]

  TIMELINE --> WEATHER[Open-Meteo API]

  CMD --> DB[(SQLite: STATE_DIR/minime/minime.sqlite)]
  API --> DB
  LEARN --> DB
  SCHED --> DB
  TIMELINE --> DB
```

## Runtime Architecture (Planning + Learning Loop)
```mermaid
sequenceDiagram
  autonumber
  participant User as Telegram User
  participant TG as Telegram API
  participant OC as OpenClaw Telegram Adapter
  participant MM as minime plugin
  participant R as Reasoning Orchestrator
  participant MB as OpenClaw Model Backend
  participant C as Codex CLI
  participant DB as SQLite

  User->>TG: /plan
  TG->>OC: update(message)
  OC->>MM: command:/plan
  MM->>DB: load workspace/tasks/memories/context
  MM->>R: reasoning.request(interactive,minimal_redacted)
  R->>MB: model call
  MB->>C: codex reasoning
  C-->>MB: A/B/C candidates + actions
  MB-->>R: reasoning.response
  R-->>MM: structured result
  MM->>DB: save decision_snapshots
  MM-->>OC: send A/B/C/D prompt
  OC-->>TG: sendMessage
  TG-->>User: options A/B/C/D

  User->>TG: taps B (callback)
  TG->>OC: callback_query
  OC->>MM: callback c=B
  MM->>DB: save solution_memories(source=B)
  MM-->>OC: answerCallbackQuery + next step

  User->>TG: /done + quality
  TG->>OC: update
  OC->>MM: completion event
  MM->>DB: save solution_outcomes
  MM->>R: reasoning.request(learning)
  R->>MB: learning update call
  MB->>C: codex learning reasoning
  C-->>MB: profile update guidance
  MB-->>R: response
  R-->>MM: learning signals
  MM->>DB: update personality_profiles
```

## Data/Learning Architecture
```mermaid
erDiagram
  WORKSPACES ||--o{ TASKS : owns
  WORKSPACES ||--o{ EVENTS : logs
  WORKSPACES ||--|| PERSONALITY_PROFILES : has
  WORKSPACES ||--o{ MEMORIES : stores
  WORKSPACES ||--o{ TIMERS : runs
  WORKSPACES ||--o{ IDEMPOTENCY : dedupe
  WORKSPACES ||--o{ PENDING_USER_INPUTS : pending
  WORKSPACES ||--|| BRIEFING_SETTINGS : config
  WORKSPACES ||--o{ BRIEFING_RUNS : history
  WORKSPACES ||--o{ DECISION_SNAPSHOTS : emits
  WORKSPACES ||--o{ SOLUTION_MEMORIES : learns
  WORKSPACES ||--o{ SOLUTION_OUTCOMES : reinforces
  WORKSPACES ||--o{ REASONING_RUNS : telemetry
  WORKSPACES ||--|| WORKSPACE_SCHEDULE_PREFS : schedule
  WORKSPACES ||--o{ TIMELINE_PLANS : plans
  TIMELINE_PLANS ||--o{ TIMELINE_BLOCKS : blocks
  WORKSPACES ||--o{ TIMELINE_REPLANS : replans

  TASKS ||--o{ TASK_TIME_SEGMENTS : segments
  TASKS ||--o{ SOLUTION_OUTCOMES : outcomes
  DECISION_SNAPSHOTS ||--o{ SOLUTION_MEMORIES : source
  SOLUTION_MEMORIES ||--o{ SOLUTION_OUTCOMES : scored_by
```

## Important Interface Boundaries
- Telegram ingress/egress boundary: OpenClaw Telegram adapter + callback ack requirement.
- Reasoning boundary: `minime -> reasoning orchestrator -> OpenClaw model backend -> Codex CLI`.
- Data boundary: all persistent state in one SQLite file (no neuralMemory in this phase).
- API boundary: MVC only through `/plugin/minime/*` (loopback + bearer token).
- Scheduler boundary:
- OpenClaw cron for daily briefing and nightly batch learning.
- Plugin internal loop for Pomodoro and delay/replan checks.

## Test Scenarios for Architecture Validation
- `/plan` path creates `decision_snapshots` before sending A/B/C/D.
- Callback selection persists `solution_memories` and is linked to snapshot.
- Completion/quality writes `solution_outcomes` and updates profile.
- Reasoning timeout triggers deterministic fallback without breaking UX.
- Timeline replan path supersedes prior plan and records `timeline_replans`.
- MVC cannot access plugin API without valid loopback + bearer auth.
- `/forgetme delete` removes all workspace-linked rows across core + learning + timeline + telemetry tables.

## Assumptions and Defaults
- Telegram DM is the primary interaction channel in MVP.
- Work window defaults to `09:00-21:00` local if user prefs are missing.
- Reasoning uses minimal redacted context for interactive turns and full workspace context for nightly learning batch.
- Daily briefing runs at `06:00` local timezone.
- A/B/C/D appears on decision prompts; Pomodoro controls remain operational actions.
