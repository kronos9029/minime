-- Mini-Me final SQLite schema (canonical)
-- Timestamp convention: unix epoch milliseconds (INTEGER), set by application code.
-- Local date/time conventions:
--   date_local: YYYY-MM-DD
--   time_local: HH:MM
--   datetime_local: YYYY-MM-DDTHH:MM

PRAGMA foreign_keys = ON;

-- Optional migration ledger for the plugin migration runner.
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

-- 0001_core_minime
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  timezone TEXT,
  tz_source TEXT NOT NULL DEFAULT 'default'
    CHECK (tz_source IN ('default', 'location', 'manual')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'disabled')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  disabled_at INTEGER,
  deleted_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_workspaces_status ON workspaces (status);
CREATE INDEX IF NOT EXISTS idx_workspaces_deleted_at ON workspaces (deleted_at);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  notes TEXT,
  due_at INTEGER,
  priority INTEGER NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 4),
  estimate_min INTEGER CHECK (estimate_min IS NULL OR estimate_min >= 0),
  status TEXT NOT NULL DEFAULT 'todo'
    CHECK (status IN ('todo', 'in_progress', 'done', 'cancelled')),
  tags_json TEXT NOT NULL DEFAULT '[]',
  project TEXT,
  is_important INTEGER NOT NULL DEFAULT 0 CHECK (is_important IN (0, 1)),
  started_at INTEGER,
  ended_at INTEGER,
  actual_min INTEGER CHECK (actual_min IS NULL OR actual_min >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_workspace_status ON tasks (workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_workspace_due_at ON tasks (workspace_id, due_at);
CREATE INDEX IF NOT EXISTS idx_tasks_workspace_updated_at ON tasks (workspace_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_tasks_workspace_important_due ON tasks (workspace_id, is_important, due_at);

CREATE TABLE IF NOT EXISTS task_time_segments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  segment_start INTEGER NOT NULL,
  segment_end INTEGER,
  kind TEXT NOT NULL DEFAULT 'work' CHECK (kind IN ('work', 'pause'))
);

CREATE INDEX IF NOT EXISTS idx_task_time_segments_task_start ON task_time_segments (task_id, segment_start);
CREATE INDEX IF NOT EXISTS idx_task_time_segments_workspace_start ON task_time_segments (workspace_id, segment_start);

CREATE TABLE IF NOT EXISTS timers (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'completed', 'cancelled')),
  started_at INTEGER NOT NULL,
  next_checkin_at INTEGER,
  interval_min INTEGER NOT NULL DEFAULT 25 CHECK (interval_min > 0),
  last_prompt_message_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_timers_workspace_state_next ON timers (workspace_id, state, next_checkin_at);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  type TEXT NOT NULL,
  context_json TEXT NOT NULL DEFAULT '{}',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_workspace_created ON events (workspace_id, created_at);
CREATE INDEX IF NOT EXISTS idx_events_workspace_type_created ON events (workspace_id, type, created_at);

CREATE TABLE IF NOT EXISTS personality_profiles (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  weights_json TEXT NOT NULL DEFAULT '{}',
  preferences_json TEXT NOT NULL DEFAULT '{}',
  style_profile_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'memory' CHECK (kind = 'memory'),
  text TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  embedding_blob BLOB,
  strength REAL NOT NULL DEFAULT 1.0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER,
  last_used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_memories_workspace_created ON memories (workspace_id, created_at);
CREATE INDEX IF NOT EXISTS idx_memories_workspace_last_used ON memories (workspace_id, last_used_at);
CREATE INDEX IF NOT EXISTS idx_memories_workspace_updated_at ON memories (workspace_id, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_memories_workspace_path ON memories (workspace_id, path);

CREATE TABLE IF NOT EXISTS idempotency (
  key TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_idempotency_workspace_created ON idempotency (workspace_id, created_at);

CREATE TABLE IF NOT EXISTS pending_user_inputs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('option_d_solution')),
  context_json TEXT NOT NULL DEFAULT '{}',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_inputs_workspace_expires ON pending_user_inputs (workspace_id, expires_at);

-- 0002_briefing
CREATE TABLE IF NOT EXISTS briefing_settings (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  time_local TEXT NOT NULL DEFAULT '06:00',
  timezone TEXT,
  lat REAL,
  lon REAL,
  location_label TEXT,
  delivery_channel TEXT NOT NULL DEFAULT 'telegram',
  delivery_target TEXT,
  agent_id TEXT,
  cron_job_id TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS briefing_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  scheduled_for INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'degraded', 'failed')),
  summary_text TEXT,
  weather_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_briefing_runs_workspace_scheduled ON briefing_runs (workspace_id, scheduled_for);
CREATE INDEX IF NOT EXISTS idx_briefing_runs_workspace_status_created ON briefing_runs (workspace_id, status, created_at);

-- 0003_learning_core (A/B/C/D memory loop)
CREATE TABLE IF NOT EXISTS decision_snapshots (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  telegram_message_id INTEGER NOT NULL,
  context_json TEXT NOT NULL DEFAULT '{}',
  option_a_text_redacted TEXT NOT NULL,
  option_b_text_redacted TEXT NOT NULL,
  option_c_text_redacted TEXT NOT NULL,
  option_a_features_json TEXT NOT NULL DEFAULT '{}',
  option_b_features_json TEXT NOT NULL DEFAULT '{}',
  option_c_features_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_decision_snapshot_workspace_msg
  ON decision_snapshots (workspace_id, telegram_message_id);
CREATE INDEX IF NOT EXISTS idx_decision_snapshot_workspace_task_created
  ON decision_snapshots (workspace_id, task_id, created_at);

CREATE TABLE IF NOT EXISTS solution_memories (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  decision_snapshot_id TEXT REFERENCES decision_snapshots(id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('A', 'B', 'C', 'D')),
  solution_text_redacted TEXT NOT NULL,
  features_json TEXT NOT NULL DEFAULT '{}',
  context_json TEXT NOT NULL DEFAULT '{}',
  selected_at INTEGER NOT NULL,
  applied_now INTEGER NOT NULL DEFAULT 1 CHECK (applied_now IN (0, 1)),
  selection_confidence REAL NOT NULL DEFAULT 1.0,
  used_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_solution_memories_workspace_task_selected
  ON solution_memories (workspace_id, task_id, selected_at);
CREATE INDEX IF NOT EXISTS idx_solution_memories_workspace_source_selected
  ON solution_memories (workspace_id, source, selected_at);
CREATE INDEX IF NOT EXISTS idx_solution_memories_workspace_last_used
  ON solution_memories (workspace_id, last_used_at);

CREATE TABLE IF NOT EXISTS solution_outcomes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  solution_memory_id TEXT NOT NULL REFERENCES solution_memories(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  completed INTEGER NOT NULL CHECK (completed IN (0, 1)),
  on_time INTEGER CHECK (on_time IN (0, 1)),
  quality TEXT CHECK (quality IN ('ok', 'redo', 'unknown')),
  duration_min INTEGER CHECK (duration_min IS NULL OR duration_min >= 0),
  outcome_score REAL NOT NULL,
  recorded_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_solution_outcomes_workspace_task_recorded
  ON solution_outcomes (workspace_id, task_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_solution_outcomes_workspace_memory_recorded
  ON solution_outcomes (workspace_id, solution_memory_id, recorded_at);

-- 0004_reasoning_observability
CREATE TABLE IF NOT EXISTS reasoning_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('interactive', 'learning', 'learning-batch')),
  goal TEXT NOT NULL,
  context_scope TEXT NOT NULL CHECK (context_scope IN ('minimal_redacted', 'full_workspace')),
  status TEXT NOT NULL CHECK (status IN ('success', 'degraded', 'failed', 'timeout')),
  fallback_used INTEGER NOT NULL DEFAULT 0 CHECK (fallback_used IN (0, 1)),
  latency_ms INTEGER,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reasoning_runs_workspace_mode_created
  ON reasoning_runs (workspace_id, mode, created_at);
CREATE INDEX IF NOT EXISTS idx_reasoning_runs_workspace_status_created
  ON reasoning_runs (workspace_id, status, created_at);

-- 0008_reasoning_outputs
CREATE TABLE IF NOT EXISTS reasoning_outputs (
  id TEXT PRIMARY KEY REFERENCES reasoning_runs(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('interactive', 'learning', 'learning-batch')),
  status TEXT NOT NULL CHECK (status IN ('success', 'degraded', 'failed', 'timeout')),
  output_text TEXT NOT NULL,
  output_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reasoning_outputs_workspace_created
  ON reasoning_outputs (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reasoning_outputs_expires_at
  ON reasoning_outputs (expires_at);
CREATE INDEX IF NOT EXISTS idx_reasoning_outputs_workspace_mode_created
  ON reasoning_outputs (workspace_id, mode, created_at DESC);

-- 0009_reasoning_action_proposals + 0010_proposal_kind
CREATE TABLE IF NOT EXISTS reasoning_action_proposals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES reasoning_runs(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('interactive', 'learning', 'learning-batch')),
  proposal_kind TEXT NOT NULL
    CHECK (proposal_kind IN ('reasoning_actions_v1', 'timeline_reschedule_v1')),
  actions_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'applied', 'expired', 'failed')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  applied_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_reasoning_action_proposals_workspace_status_created
  ON reasoning_action_proposals (workspace_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reasoning_action_proposals_workspace_kind_status_created
  ON reasoning_action_proposals (workspace_id, proposal_kind, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reasoning_action_proposals_expires_at
  ON reasoning_action_proposals (expires_at);

-- 0005_timeline_planning
CREATE TABLE IF NOT EXISTS workspace_schedule_prefs (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  work_start_local TEXT NOT NULL DEFAULT '09:00',
  work_end_local TEXT NOT NULL DEFAULT '21:00',
  buffer_min INTEGER NOT NULL DEFAULT 10 CHECK (buffer_min >= 0),
  replan_delay_threshold_min INTEGER NOT NULL DEFAULT 20 CHECK (replan_delay_threshold_min >= 0),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS timeline_plans (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  date_local TEXT NOT NULL,
  timezone TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('initial', 'replan', 'fallback')),
  selected_option TEXT CHECK (selected_option IN ('A', 'B', 'C', 'D')),
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'completed')),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_timeline_plans_workspace_date_created
  ON timeline_plans (workspace_id, date_local, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_timeline_plans_active_per_day
  ON timeline_plans (workspace_id, date_local)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS timeline_blocks (
  id TEXT PRIMARY KEY,
  timeline_plan_id TEXT NOT NULL REFERENCES timeline_plans(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  start_local TEXT NOT NULL,
  end_local TEXT NOT NULL,
  block_kind TEXT NOT NULL CHECK (block_kind IN ('task', 'break', 'buffer', 'fixed_event')),
  priority_rank INTEGER,
  is_important INTEGER NOT NULL DEFAULT 0 CHECK (is_important IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'planned'
    CHECK (state IN ('planned', 'started', 'done', 'skipped', 'missed')),
  overflow_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_timeline_blocks_plan_start
  ON timeline_blocks (timeline_plan_id, start_local);
CREATE INDEX IF NOT EXISTS idx_timeline_blocks_workspace_state_start
  ON timeline_blocks (workspace_id, state, start_local);
CREATE INDEX IF NOT EXISTS idx_timeline_blocks_workspace_task_start
  ON timeline_blocks (workspace_id, task_id, start_local);

CREATE TABLE IF NOT EXISTS timeline_replans (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  old_plan_id TEXT REFERENCES timeline_plans(id) ON DELETE SET NULL,
  new_plan_id TEXT REFERENCES timeline_plans(id) ON DELETE SET NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('delay', 'manual', 'conflict')),
  delay_min INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_timeline_replans_workspace_created
  ON timeline_replans (workspace_id, created_at);

-- Helpful view for UI and runtime querying.
CREATE VIEW IF NOT EXISTS v_active_timeline_blocks AS
SELECT
  tp.workspace_id,
  tp.id AS timeline_plan_id,
  tp.date_local,
  tp.timezone,
  tb.id AS timeline_block_id,
  tb.task_id,
  tb.title,
  tb.start_local,
  tb.end_local,
  tb.block_kind,
  tb.priority_rank,
  tb.is_important,
  tb.state
FROM timeline_plans tp
JOIN timeline_blocks tb ON tb.timeline_plan_id = tp.id
WHERE tp.status = 'active';

-- Unified memory store:
-- memory_search/memory_get/memory_put and Mini-Me /remember now share table `memories`.
