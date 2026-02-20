# Mini-Me Database Diagram (Current from `myDocument/minime.sqlite`)

## Summary

Provide a Mermaid ER diagram that matches the current SQLite schema exactly (tables + FK relationships), plus notes for current runtime usage in Telegram flow.

## Public API / Interface Changes

No API/interface changes. This is documentation output only.

## Diagram

```mermaid
erDiagram
  schema_migrations {
    TEXT version PK
    INTEGER applied_at
  }

  workspaces {
    TEXT id PK
    INTEGER telegram_user_id UK
    INTEGER telegram_chat_id
    TEXT timezone
    TEXT tz_source
    TEXT status
    INTEGER created_at
    INTEGER updated_at
    INTEGER disabled_at
    INTEGER deleted_at
  }

  tasks {
    TEXT id PK
    TEXT workspace_id FK
    TEXT title
    TEXT notes
    INTEGER due_at
    INTEGER priority
    INTEGER estimate_min
    TEXT status
    TEXT tags_json
    TEXT project
    INTEGER is_important
    INTEGER started_at
    INTEGER ended_at
    INTEGER actual_min
    INTEGER created_at
    INTEGER updated_at
  }

  task_time_segments {
    TEXT id PK
    TEXT task_id FK
    TEXT workspace_id FK
    INTEGER segment_start
    INTEGER segment_end
    TEXT kind
  }

  timers {
    TEXT id PK
    TEXT workspace_id FK
    TEXT task_id FK
    TEXT state
    INTEGER started_at
    INTEGER next_checkin_at
    INTEGER interval_min
    INTEGER last_prompt_message_id
    INTEGER created_at
    INTEGER updated_at
  }

  events {
    TEXT id PK
    TEXT workspace_id FK
    TEXT task_id FK
    TEXT type
    TEXT context_json
    TEXT payload_json
    INTEGER created_at
  }

  personality_profiles {
    TEXT workspace_id PK
    TEXT weights_json
    TEXT preferences_json
    TEXT style_profile_json
    INTEGER updated_at
  }

  memories {
    TEXT id PK
    TEXT workspace_id FK
    TEXT path
    TEXT kind
    TEXT text
    TEXT tags_json
    BLOB embedding_blob
    REAL strength
    INTEGER created_at
    INTEGER updated_at
    INTEGER last_used_at
  }

  idempotency {
    TEXT key PK
    TEXT workspace_id FK
    TEXT source
    INTEGER created_at
  }

  pending_user_inputs {
    TEXT id PK
    TEXT workspace_id FK
    TEXT kind
    TEXT context_json
    INTEGER expires_at
    INTEGER created_at
  }

  briefing_settings {
    TEXT workspace_id PK
    INTEGER enabled
    TEXT time_local
    TEXT timezone
    REAL lat
    REAL lon
    TEXT location_label
    TEXT delivery_channel
    TEXT delivery_target
    TEXT agent_id
    TEXT cron_job_id
    INTEGER updated_at
  }

  briefing_runs {
    TEXT id PK
    TEXT workspace_id FK
    INTEGER scheduled_for
    INTEGER started_at
    INTEGER ended_at
    TEXT status
    TEXT summary_text
    TEXT weather_json
    TEXT error
    INTEGER created_at
  }

  decision_snapshots {
    TEXT id PK
    TEXT workspace_id FK
    TEXT task_id FK
    INTEGER telegram_message_id
    TEXT context_json
    TEXT option_a_text_redacted
    TEXT option_b_text_redacted
    TEXT option_c_text_redacted
    TEXT option_a_features_json
    TEXT option_b_features_json
    TEXT option_c_features_json
    INTEGER created_at
  }

  solution_memories {
    TEXT id PK
    TEXT workspace_id FK
    TEXT task_id FK
    TEXT decision_snapshot_id FK
    TEXT source
    TEXT solution_text_redacted
    TEXT features_json
    TEXT context_json
    INTEGER selected_at
    INTEGER applied_now
    REAL selection_confidence
    INTEGER used_count
    INTEGER last_used_at
  }

  solution_outcomes {
    TEXT id PK
    TEXT workspace_id FK
    TEXT solution_memory_id FK
    TEXT task_id FK
    INTEGER completed
    INTEGER on_time
    TEXT quality
    INTEGER duration_min
    REAL outcome_score
    INTEGER recorded_at
  }

  reasoning_runs {
    TEXT id PK
    TEXT workspace_id FK
    TEXT mode
    TEXT goal
    TEXT context_scope
    TEXT status
    INTEGER fallback_used
    INTEGER latency_ms
    INTEGER prompt_tokens
    INTEGER completion_tokens
    INTEGER created_at
  }

  reasoning_outputs {
    TEXT id PK
    TEXT workspace_id FK
    TEXT mode
    TEXT status
    TEXT output_text
    TEXT output_hash
    INTEGER created_at
    INTEGER expires_at
  }

  reasoning_action_proposals {
    TEXT id PK
    TEXT workspace_id FK
    TEXT run_id FK
    TEXT mode
    TEXT proposal_kind
    TEXT actions_json
    TEXT status
    INTEGER created_at
    INTEGER expires_at
    INTEGER decided_at
    INTEGER applied_at
  }

  workspace_schedule_prefs {
    TEXT workspace_id PK
    TEXT work_start_local
    TEXT work_end_local
    INTEGER buffer_min
    INTEGER replan_delay_threshold_min
    INTEGER updated_at
  }

  timeline_plans {
    TEXT id PK
    TEXT workspace_id FK
    TEXT date_local
    TEXT timezone
    TEXT source
    TEXT selected_option
    TEXT status
    INTEGER created_at
  }

  timeline_blocks {
    TEXT id PK
    TEXT timeline_plan_id FK
    TEXT workspace_id FK
    TEXT task_id FK
    TEXT title
    TEXT start_local
    TEXT end_local
    TEXT block_kind
    INTEGER priority_rank
    INTEGER is_important
    TEXT state
    TEXT overflow_reason
    INTEGER created_at
    INTEGER updated_at
  }

  timeline_replans {
    TEXT id PK
    TEXT workspace_id FK
    TEXT old_plan_id FK
    TEXT new_plan_id FK
    TEXT trigger
    INTEGER delay_min
    INTEGER created_at
  }

  workspaces ||--o{ tasks : owns
  workspaces ||--o{ task_time_segments : owns
  workspaces ||--o{ timers : owns
  workspaces ||--o{ events : logs
  workspaces ||--|| personality_profiles : has
  workspaces ||--o{ memories : stores
  workspaces ||--o{ idempotency : dedupe_keys
  workspaces ||--o{ pending_user_inputs : pending
  workspaces ||--|| briefing_settings : briefing_config
  workspaces ||--o{ briefing_runs : briefing_history
  workspaces ||--o{ decision_snapshots : snapshots
  workspaces ||--o{ solution_memories : learned
  workspaces ||--o{ solution_outcomes : outcomes
  workspaces ||--o{ reasoning_runs : telemetry
  workspaces ||--o{ reasoning_outputs : output_artifacts
  workspaces ||--o{ reasoning_action_proposals : pending_actions
  workspaces ||--|| workspace_schedule_prefs : schedule_prefs
  workspaces ||--o{ timeline_plans : plans
  workspaces ||--o{ timeline_blocks : blocks
  workspaces ||--o{ timeline_replans : replans

  tasks ||--o{ task_time_segments : has_segments
  tasks ||--o{ timers : tracked_by
  tasks ||--o{ events : related_events
  tasks ||--o{ decision_snapshots : decision_context
  tasks ||--o{ solution_memories : candidate_solution
  tasks ||--o{ solution_outcomes : scored_outcome
  tasks ||--o{ timeline_blocks : scheduled_as

  decision_snapshots ||--o{ solution_memories : source_snapshot
  solution_memories ||--o{ solution_outcomes : evaluated_by
  reasoning_runs ||--o| reasoning_outputs : has_output
  reasoning_runs ||--o{ reasoning_action_proposals : proposes_actions

  timeline_plans ||--o{ timeline_blocks : contains
  timeline_plans ||--o{ timeline_replans : old_plan
  timeline_plans ||--o{ timeline_replans : new_plan
```

`v_active_timeline_blocks` is a derived view over `timeline_plans` + `timeline_blocks` where `timeline_plans.status = 'active'`.

`memories` is the single unified memory store for both Mini-Me notes and DB-backed `db/memory/*` entries.
`memories` is consumed by:

- Mini-Me command path (`/remember`, `/memory`) via repositories.
- Free-text core path (phase 6.5) through `buildMinimeFreetextContextSection` before `runReplyAgent`.
- Core memory tools (`memory_search`, `memory_get`, `memory_put`) when session scope resolves to Mini-Me DB.

`uq_memories_workspace_path` is the key dedupe guard for upsert-style memory writes (`workspace_id` + `path`).

`reasoning_outputs` stores raw reasoning output artifacts for short-term internal debugging/analysis (TTL cleanup job).
`reasoning_action_proposals` currently stores:

- mutating action proposals generated by interactive reasoning (`/plan`) and confirmed via `/minime_approve` or `/minime_reject`.

`reasoning_action_proposals.proposal_kind` is the canonical discriminator:

- `reasoning_actions_v1`: structured mutating proposals from `/plan`.
- `timeline_reschedule_v1`: reserved for timeline proposal payload compatibility, but timeline proposal state is currently stored in-memory in command engine.

Current timeline runtime usage:

- `/plan` creates in-memory options (A/B/C); selected option is persisted to `timeline_plans` and `timeline_blocks` only after `/minime_plan_approve`.
- `services` loop checks active blocks every 30s and sends Start prompts only (deduped by `idempotency` key pattern `timeline:start:*`).
- `services` loop also sweeps expired `reasoning_outputs` and expired `reasoning_action_proposals` every 6h.
- `/start` marks matching block state to `started`; `/done` marks block state to `done`.
- If `/done` is late by `>= workspace_schedule_prefs.replan_delay_threshold_min`, command engine computes one replan draft and auto-applies immediately.
- Timeline schedule proposals for `/add` and `/plan` options are stored in-memory (not persisted to `reasoning_action_proposals`) and are applied via `/minime_plan_approve`.
- When a schedule update is applied, command engine inserts `timeline_replans` with trigger:
- `conflict` for `/add` sudden-task reschedule.
- `manual` for `/plan` option selection apply.
- `delay` for `/done` late-completion auto-replan.

## Test Cases / Validation

1. Mermaid renders without syntax errors.
2. Every FK in the current SQLite schema is represented in the ER diagram.
3. One-to-one tables (`personality_profiles`, `briefing_settings`, `workspace_schedule_prefs`) keep `workspace_id` as `PK` (FK is represented by relationship lines).

## Assumptions / Defaults

- Mermaid ER syntax is the target format.
- `myDocument/minime.sqlite` (validated against `extensions/minime/src/db/migrations.ts`) is the source of truth.
