export type MinimeListOptions = {
  limit?: number;
  offset?: number;
};

export type MinimeWorkspaceRow = {
  id: string;
  telegram_user_id: number;
  telegram_chat_id: number;
  timezone?: string | null;
  tz_source?: "default" | "location" | "manual";
  status?: "active" | "disabled";
  created_at: number;
  updated_at: number;
  disabled_at?: number | null;
  deleted_at?: number | null;
};

export type MinimeTaskRow = {
  id: string;
  workspace_id: string;
  title: string;
  notes?: string | null;
  due_at?: number | null;
  priority?: number;
  estimate_min?: number | null;
  status?: "todo" | "in_progress" | "done" | "cancelled";
  tags_json?: string;
  project?: string | null;
  is_important?: number;
  started_at?: number | null;
  ended_at?: number | null;
  actual_min?: number | null;
  created_at: number;
  updated_at: number;
};

export type MinimeTaskTimeSegmentRow = {
  id: string;
  task_id: string;
  workspace_id: string;
  segment_start: number;
  segment_end?: number | null;
  kind?: "work" | "pause";
};

export type MinimeTimerRow = {
  id: string;
  workspace_id: string;
  task_id?: string | null;
  state: "active" | "paused" | "completed" | "cancelled";
  started_at: number;
  next_checkin_at?: number | null;
  interval_min?: number;
  last_prompt_message_id?: number | null;
  created_at: number;
  updated_at: number;
};

export type MinimeEventRow = {
  id: string;
  workspace_id: string;
  task_id?: string | null;
  type: string;
  context_json?: string;
  payload_json?: string;
  created_at: number;
};

export type MinimePersonalityProfileRow = {
  workspace_id: string;
  weights_json?: string;
  preferences_json?: string;
  style_profile_json?: string;
  updated_at: number;
};

export type MinimeMemoryRow = {
  id: string;
  workspace_id: string;
  path: string;
  kind: "memory";
  text: string;
  tags_json?: string;
  embedding_blob?: Uint8Array | Buffer | null;
  strength?: number;
  created_at: number;
  updated_at?: number | null;
  last_used_at?: number | null;
};

export type MinimeIdempotencyRow = {
  key: string;
  workspace_id: string;
  source: string;
  created_at: number;
};

export type MinimePendingUserInputRow = {
  id: string;
  workspace_id: string;
  kind: "option_d_solution";
  context_json?: string;
  expires_at: number;
  created_at: number;
};

export type MinimeBriefingSettingRow = {
  workspace_id: string;
  enabled?: number;
  time_local?: string;
  timezone?: string | null;
  lat?: number | null;
  lon?: number | null;
  location_label?: string | null;
  delivery_channel?: string;
  delivery_target?: string | null;
  agent_id?: string | null;
  cron_job_id?: string | null;
  updated_at: number;
};

export type MinimeBriefingRunRow = {
  id: string;
  workspace_id: string;
  scheduled_for: number;
  started_at?: number | null;
  ended_at?: number | null;
  status: "running" | "success" | "degraded" | "failed";
  summary_text?: string | null;
  weather_json?: string | null;
  error?: string | null;
  created_at: number;
};

export type MinimeDecisionSnapshotRow = {
  id: string;
  workspace_id: string;
  task_id?: string | null;
  telegram_message_id: number;
  context_json?: string;
  option_a_text_redacted: string;
  option_b_text_redacted: string;
  option_c_text_redacted: string;
  option_a_features_json?: string;
  option_b_features_json?: string;
  option_c_features_json?: string;
  created_at: number;
};

export type MinimeSolutionMemoryRow = {
  id: string;
  workspace_id: string;
  task_id?: string | null;
  decision_snapshot_id?: string | null;
  source: "A" | "B" | "C" | "D";
  solution_text_redacted: string;
  features_json?: string;
  context_json?: string;
  selected_at: number;
  applied_now?: number;
  selection_confidence?: number;
  used_count?: number;
  last_used_at?: number | null;
};

export type MinimeSolutionOutcomeRow = {
  id: string;
  workspace_id: string;
  solution_memory_id: string;
  task_id: string;
  completed: number;
  on_time?: number | null;
  quality?: "ok" | "redo" | "unknown" | null;
  duration_min?: number | null;
  outcome_score: number;
  recorded_at: number;
};

export type MinimeReasoningRunRow = {
  id: string;
  workspace_id: string;
  mode: "interactive" | "learning" | "learning-batch";
  goal: string;
  context_scope: "minimal_redacted" | "full_workspace";
  status: "success" | "degraded" | "failed" | "timeout";
  fallback_used?: number;
  latency_ms?: number | null;
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  created_at: number;
};

export type MinimeReasoningOutputRow = {
  id: string;
  workspace_id: string;
  mode: "interactive" | "learning" | "learning-batch";
  status: "success" | "degraded" | "failed" | "timeout";
  output_text: string;
  output_hash: string;
  created_at: number;
  expires_at: number;
};

export type MinimeReasoningActionProposalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "applied"
  | "expired"
  | "failed";

export type MinimeReasoningActionProposalKind = "reasoning_actions_v1" | "timeline_reschedule_v1";

export type MinimeReasoningActionProposalRow = {
  id: string;
  workspace_id: string;
  run_id: string;
  mode: "interactive" | "learning" | "learning-batch";
  proposal_kind: MinimeReasoningActionProposalKind;
  actions_json: string;
  status: MinimeReasoningActionProposalStatus;
  created_at: number;
  expires_at: number;
  decided_at?: number | null;
  applied_at?: number | null;
};

export type MinimeWorkspaceSchedulePrefRow = {
  workspace_id: string;
  work_start_local?: string;
  work_end_local?: string;
  buffer_min?: number;
  replan_delay_threshold_min?: number;
  updated_at: number;
};

export type MinimeTimelinePlanRow = {
  id: string;
  workspace_id: string;
  date_local: string;
  timezone: string;
  source: "initial" | "replan" | "fallback";
  selected_option?: "A" | "B" | "C" | "D" | null;
  status: "active" | "superseded" | "completed";
  created_at: number;
};

export type MinimeTimelineBlockRow = {
  id: string;
  timeline_plan_id: string;
  workspace_id: string;
  task_id?: string | null;
  title: string;
  start_local: string;
  end_local: string;
  block_kind: "task" | "break" | "buffer" | "fixed_event";
  priority_rank?: number | null;
  is_important?: number;
  state?: "planned" | "started" | "done" | "skipped" | "missed";
  overflow_reason?: string | null;
  created_at: number;
  updated_at: number;
};

export type MinimeTimelineReplanRow = {
  id: string;
  workspace_id: string;
  old_plan_id?: string | null;
  new_plan_id?: string | null;
  trigger: "delay" | "manual" | "conflict";
  delay_min?: number | null;
  created_at: number;
};

export type MinimeWorkspacePatch = Partial<Omit<MinimeWorkspaceRow, "id">>;
export type MinimeWorkspaceScopedPatch<Row extends { id: string; workspace_id: string }> = Partial<
  Omit<Row, "id" | "workspace_id">
>;
export type MinimeWorkspaceSingletonPatch<Row extends { workspace_id: string }> = Partial<
  Omit<Row, "workspace_id">
>;

export type MinimeWorkspaceRepository = {
  insert: (row: MinimeWorkspaceRow) => void;
  getById: (workspaceId: string) => MinimeWorkspaceRow | null;
  getByTelegramUserId: (telegramUserId: number) => MinimeWorkspaceRow | null;
  list: (opts?: MinimeListOptions) => MinimeWorkspaceRow[];
  patchById: (workspaceId: string, patch: MinimeWorkspacePatch) => boolean;
  deleteById: (workspaceId: string) => boolean;
};

export type MinimeWorkspaceEntityRepository<Row extends { id: string; workspace_id: string }> = {
  insert: (row: Row) => void;
  getById: (workspaceId: string, id: string) => Row | null;
  listByWorkspace: (workspaceId: string, opts?: MinimeListOptions) => Row[];
  patchById: (workspaceId: string, id: string, patch: MinimeWorkspaceScopedPatch<Row>) => boolean;
  deleteById: (workspaceId: string, id: string) => boolean;
  deleteByWorkspace: (workspaceId: string) => number;
};

export type MinimeWorkspaceSingletonRepository<Row extends { workspace_id: string }> = {
  upsert: (row: Row) => void;
  getByWorkspace: (workspaceId: string) => Row | null;
  patchByWorkspace: (workspaceId: string, patch: MinimeWorkspaceSingletonPatch<Row>) => boolean;
  deleteByWorkspace: (workspaceId: string) => boolean;
};

export type MinimeIdempotencyRepository = {
  insert: (row: MinimeIdempotencyRow) => void;
  upsert: (row: MinimeIdempotencyRow) => void;
  getByKey: (workspaceId: string, key: string) => MinimeIdempotencyRow | null;
  exists: (workspaceId: string, key: string) => boolean;
  listByWorkspace: (workspaceId: string, opts?: MinimeListOptions) => MinimeIdempotencyRow[];
  deleteByKey: (workspaceId: string, key: string) => boolean;
  deleteByWorkspace: (workspaceId: string) => number;
};

export type MinimeCoreRepositories = {
  workspaces: MinimeWorkspaceRepository;
  tasks: MinimeWorkspaceEntityRepository<MinimeTaskRow>;
  taskTimeSegments: MinimeWorkspaceEntityRepository<MinimeTaskTimeSegmentRow>;
  timers: MinimeWorkspaceEntityRepository<MinimeTimerRow>;
  events: MinimeWorkspaceEntityRepository<MinimeEventRow>;
  personalityProfiles: MinimeWorkspaceSingletonRepository<MinimePersonalityProfileRow>;
  memories: MinimeWorkspaceEntityRepository<MinimeMemoryRow>;
  idempotency: MinimeIdempotencyRepository;
  pendingUserInputs: MinimeWorkspaceEntityRepository<MinimePendingUserInputRow>;
};

export type MinimeBriefingRepositories = {
  settings: MinimeWorkspaceSingletonRepository<MinimeBriefingSettingRow>;
  runs: MinimeWorkspaceEntityRepository<MinimeBriefingRunRow>;
};

export type MinimeLearningRepositories = {
  decisionSnapshots: MinimeWorkspaceEntityRepository<MinimeDecisionSnapshotRow>;
  solutionMemories: MinimeWorkspaceEntityRepository<MinimeSolutionMemoryRow>;
  solutionOutcomes: MinimeWorkspaceEntityRepository<MinimeSolutionOutcomeRow>;
};

export type MinimeReasoningRepositories = {
  runs: MinimeWorkspaceEntityRepository<MinimeReasoningRunRow>;
  outputs: MinimeWorkspaceEntityRepository<MinimeReasoningOutputRow>;
  actionProposals: MinimeReasoningActionProposalRepository;
};

export type MinimeReasoningActionProposalRepository =
  MinimeWorkspaceEntityRepository<MinimeReasoningActionProposalRow> & {
    deleteExpired: (nowEpochMs: number) => number;
  };

export type MinimeTimelineRepositories = {
  schedulePrefs: MinimeWorkspaceSingletonRepository<MinimeWorkspaceSchedulePrefRow>;
  plans: MinimeWorkspaceEntityRepository<MinimeTimelinePlanRow>;
  blocks: MinimeWorkspaceEntityRepository<MinimeTimelineBlockRow>;
  replans: MinimeWorkspaceEntityRepository<MinimeTimelineReplanRow>;
};

export type MinimeRepositories = {
  core: MinimeCoreRepositories;
  briefing: MinimeBriefingRepositories;
  learning: MinimeLearningRepositories;
  reasoning: MinimeReasoningRepositories;
  timeline: MinimeTimelineRepositories;
};
