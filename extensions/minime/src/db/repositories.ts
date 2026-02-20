import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type {
  MinimeReasoningActionProposalRepository,
  MinimeReasoningActionProposalRow,
  MinimeBriefingRunRow,
  MinimeBriefingSettingRow,
  MinimeCoreRepositories,
  MinimeDecisionSnapshotRow,
  MinimeEventRow,
  MinimeIdempotencyRepository,
  MinimeIdempotencyRow,
  MinimeLearningRepositories,
  MinimeListOptions,
  MinimeMemoryRow,
  MinimePendingUserInputRow,
  MinimePersonalityProfileRow,
  MinimeReasoningOutputRow,
  MinimeReasoningRepositories,
  MinimeReasoningRunRow,
  MinimeRepositories,
  MinimeSolutionMemoryRow,
  MinimeSolutionOutcomeRow,
  MinimeTaskRow,
  MinimeTaskTimeSegmentRow,
  MinimeTimelineBlockRow,
  MinimeTimelinePlanRow,
  MinimeTimelineReplanRow,
  MinimeTimelineRepositories,
  MinimeTimerRow,
  MinimeWorkspaceEntityRepository,
  MinimeWorkspacePatch,
  MinimeWorkspaceRepository,
  MinimeWorkspaceRow,
  MinimeWorkspaceSchedulePrefRow,
  MinimeWorkspaceSingletonRepository,
} from "./types.js";

const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 1000;

function assertNonEmpty(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`[minime/db] ${label} is required.`);
  }
  return normalized;
}

function assertWorkspaceId(workspaceId: string): string {
  return assertNonEmpty(workspaceId, "workspace_id");
}

function resolveListOptions(opts?: MinimeListOptions): { limit: number; offset: number } {
  const rawLimit = opts?.limit ?? DEFAULT_LIST_LIMIT;
  const rawOffset = opts?.offset ?? 0;
  const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(rawLimit)));
  const offset = Math.max(0, Math.floor(rawOffset));
  return { limit, offset };
}

function toChanges(result: unknown): number {
  if (!result || typeof result !== "object") {
    return 0;
  }
  const maybeChanges = (result as { changes?: number | bigint }).changes;
  if (typeof maybeChanges === "number") {
    return maybeChanges;
  }
  if (typeof maybeChanges === "bigint") {
    return Number(maybeChanges);
  }
  return 0;
}

function toSqliteInputValue(value: unknown): SQLInputValue {
  if (value === null) {
    return null;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return value;
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  throw new Error(`[minime/db] Unsupported SQLite value type: ${typeof value}`);
}

function collectColumnEntries(
  payload: Record<string, unknown>,
  allowedColumns: readonly string[],
): Array<[string, SQLInputValue]> {
  const allowed = new Set(allowedColumns);
  const entries: Array<[string, SQLInputValue]> = [];

  for (const [column, value] of Object.entries(payload)) {
    if (value === undefined) {
      continue;
    }
    if (!allowed.has(column)) {
      throw new Error(`[minime/db] Column "${column}" is not supported in this repository.`);
    }
    entries.push([column, toSqliteInputValue(value)]);
  }

  return entries;
}

function ensureRequiredColumns(
  entries: Array<[string, SQLInputValue]>,
  requiredColumns: readonly string[],
): void {
  const present = new Set(entries.map(([column]) => column));
  for (const requiredColumn of requiredColumns) {
    if (!present.has(requiredColumn)) {
      throw new Error(`[minime/db] Missing required column "${requiredColumn}".`);
    }
  }
}

function insertRow(
  db: DatabaseSync,
  params: {
    table: string;
    allowedColumns: readonly string[];
    requiredColumns: readonly string[];
    row: Record<string, unknown>;
  },
): void {
  const entries = collectColumnEntries(params.row, params.allowedColumns);
  ensureRequiredColumns(entries, params.requiredColumns);
  if (entries.length === 0) {
    throw new Error(`[minime/db] Cannot insert empty row into ${params.table}.`);
  }
  const columns = entries.map(([column]) => column);
  const placeholders = columns.map(() => "?").join(", ");
  const values = entries.map(([, value]) => value);
  db.prepare(`INSERT INTO ${params.table} (${columns.join(", ")}) VALUES (${placeholders})`).run(
    ...values,
  );
}

function patchScopedRow(
  db: DatabaseSync,
  params: {
    table: string;
    patch: Record<string, unknown>;
    allowedColumns: readonly string[];
    whereSql: string;
    whereArgs: SQLInputValue[];
  },
): boolean {
  const entries = collectColumnEntries(params.patch, params.allowedColumns);
  if (entries.length === 0) {
    return false;
  }
  const setSql = entries.map(([column]) => `${column} = ?`).join(", ");
  const values = entries.map(([, value]) => value);
  const result = db
    .prepare(`UPDATE ${params.table} SET ${setSql} WHERE ${params.whereSql}`)
    .run(...values, ...params.whereArgs);
  return toChanges(result) > 0;
}

function createWorkspaceEntityRepository<Row extends { id: string; workspace_id: string }>(
  db: DatabaseSync,
  params: {
    table: string;
    columns: readonly string[];
    requiredInsertColumns: readonly string[];
    orderBy: string;
  },
): MinimeWorkspaceEntityRepository<Row> {
  return {
    insert(row: Row): void {
      assertNonEmpty(row.id, "id");
      assertWorkspaceId(row.workspace_id);
      insertRow(db, {
        table: params.table,
        allowedColumns: params.columns,
        requiredColumns: params.requiredInsertColumns,
        row: row as Record<string, unknown>,
      });
    },
    getById(workspaceId: string, id: string): Row | null {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      const normalizedId = assertNonEmpty(id, "id");
      const row = db
        .prepare(`SELECT * FROM ${params.table} WHERE workspace_id = ? AND id = ?`)
        .get(normalizedWorkspaceId, normalizedId) as Row | undefined;
      return row ?? null;
    },
    listByWorkspace(workspaceId: string, opts?: MinimeListOptions): Row[] {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      const paging = resolveListOptions(opts);
      return db
        .prepare(
          `SELECT * FROM ${params.table} WHERE workspace_id = ? ORDER BY ${params.orderBy} LIMIT ? OFFSET ?`,
        )
        .all(normalizedWorkspaceId, paging.limit, paging.offset) as Row[];
    },
    patchById(workspaceId: string, id: string, patch): boolean {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      const normalizedId = assertNonEmpty(id, "id");
      return patchScopedRow(db, {
        table: params.table,
        patch: patch as Record<string, unknown>,
        allowedColumns: params.columns.filter(
          (column) => column !== "id" && column !== "workspace_id",
        ),
        whereSql: "workspace_id = ? AND id = ?",
        whereArgs: [normalizedWorkspaceId, normalizedId],
      });
    },
    deleteById(workspaceId: string, id: string): boolean {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      const normalizedId = assertNonEmpty(id, "id");
      const result = db
        .prepare(`DELETE FROM ${params.table} WHERE workspace_id = ? AND id = ?`)
        .run(normalizedWorkspaceId, normalizedId);
      return toChanges(result) > 0;
    },
    deleteByWorkspace(workspaceId: string): number {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      const result = db
        .prepare(`DELETE FROM ${params.table} WHERE workspace_id = ?`)
        .run(normalizedWorkspaceId);
      return toChanges(result);
    },
  };
}

function createWorkspaceSingletonRepository<Row extends { workspace_id: string }>(
  db: DatabaseSync,
  params: {
    table: string;
    columns: readonly string[];
    requiredUpsertColumns: readonly string[];
  },
): MinimeWorkspaceSingletonRepository<Row> {
  return {
    upsert(row: Row): void {
      const normalizedWorkspaceId = assertWorkspaceId(row.workspace_id);
      const entries = collectColumnEntries(row as Record<string, unknown>, params.columns);
      ensureRequiredColumns(entries, params.requiredUpsertColumns);

      const columns = entries.map(([column]) => column);
      const values = entries.map(([, value]) => value);
      const nonWorkspaceColumns = entries.filter(([column]) => column !== "workspace_id");
      const placeholders = columns.map(() => "?").join(", ");
      const updateSql =
        nonWorkspaceColumns.length > 0
          ? `DO UPDATE SET ${nonWorkspaceColumns
              .map(([column]) => `${column} = excluded.${column}`)
              .join(", ")}`
          : "DO NOTHING";

      db.prepare(
        `INSERT INTO ${params.table} (${columns.join(", ")}) VALUES (${placeholders}) ON CONFLICT(workspace_id) ${updateSql}`,
      ).run(...values);

      if (columns.includes("workspace_id") && normalizedWorkspaceId !== row.workspace_id) {
        throw new Error("[minime/db] workspace_id normalization mismatch.");
      }
    },
    getByWorkspace(workspaceId: string): Row | null {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      const row = db
        .prepare(`SELECT * FROM ${params.table} WHERE workspace_id = ?`)
        .get(normalizedWorkspaceId) as Row | undefined;
      return row ?? null;
    },
    patchByWorkspace(workspaceId: string, patch): boolean {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      return patchScopedRow(db, {
        table: params.table,
        patch: patch as Record<string, unknown>,
        allowedColumns: params.columns.filter((column) => column !== "workspace_id"),
        whereSql: "workspace_id = ?",
        whereArgs: [normalizedWorkspaceId],
      });
    },
    deleteByWorkspace(workspaceId: string): boolean {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      const result = db
        .prepare(`DELETE FROM ${params.table} WHERE workspace_id = ?`)
        .run(normalizedWorkspaceId);
      return toChanges(result) > 0;
    },
  };
}

function createWorkspaceRepository(db: DatabaseSync): MinimeWorkspaceRepository {
  const columns = [
    "id",
    "telegram_user_id",
    "telegram_chat_id",
    "timezone",
    "tz_source",
    "status",
    "created_at",
    "updated_at",
    "disabled_at",
    "deleted_at",
  ] as const;

  return {
    insert(row: MinimeWorkspaceRow): void {
      assertNonEmpty(row.id, "workspace.id");
      insertRow(db, {
        table: "workspaces",
        allowedColumns: columns,
        requiredColumns: ["id", "telegram_user_id", "telegram_chat_id", "created_at", "updated_at"],
        row: row as Record<string, unknown>,
      });
    },
    getById(workspaceId: string): MinimeWorkspaceRow | null {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(normalizedWorkspaceId) as
        | MinimeWorkspaceRow
        | undefined;
      return row ?? null;
    },
    getByTelegramUserId(telegramUserId: number): MinimeWorkspaceRow | null {
      const row = db
        .prepare("SELECT * FROM workspaces WHERE telegram_user_id = ?")
        .get(telegramUserId) as MinimeWorkspaceRow | undefined;
      return row ?? null;
    },
    list(opts?: MinimeListOptions): MinimeWorkspaceRow[] {
      const paging = resolveListOptions(opts);
      return db
        .prepare("SELECT * FROM workspaces ORDER BY updated_at DESC LIMIT ? OFFSET ?")
        .all(paging.limit, paging.offset) as MinimeWorkspaceRow[];
    },
    patchById(workspaceId: string, patch: MinimeWorkspacePatch): boolean {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      return patchScopedRow(db, {
        table: "workspaces",
        patch: patch as Record<string, unknown>,
        allowedColumns: columns.filter((column) => column !== "id"),
        whereSql: "id = ?",
        whereArgs: [normalizedWorkspaceId],
      });
    },
    deleteById(workspaceId: string): boolean {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      const result = db.prepare("DELETE FROM workspaces WHERE id = ?").run(normalizedWorkspaceId);
      return toChanges(result) > 0;
    },
  };
}

function createIdempotencyRepository(db: DatabaseSync): MinimeIdempotencyRepository {
  const columns = ["key", "workspace_id", "source", "created_at"] as const;

  return {
    insert(row: MinimeIdempotencyRow): void {
      assertNonEmpty(row.key, "idempotency.key");
      assertWorkspaceId(row.workspace_id);
      insertRow(db, {
        table: "idempotency",
        allowedColumns: columns,
        requiredColumns: columns,
        row: row as Record<string, unknown>,
      });
    },
    upsert(row: MinimeIdempotencyRow): void {
      assertNonEmpty(row.key, "idempotency.key");
      assertWorkspaceId(row.workspace_id);
      db.prepare(
        `INSERT INTO idempotency (key, workspace_id, source, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           workspace_id = excluded.workspace_id,
           source = excluded.source,
           created_at = excluded.created_at`,
      ).run(row.key, row.workspace_id, row.source, row.created_at);
    },
    getByKey(workspaceId: string, key: string): MinimeIdempotencyRow | null {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      const normalizedKey = assertNonEmpty(key, "idempotency.key");
      const row = db
        .prepare("SELECT * FROM idempotency WHERE workspace_id = ? AND key = ?")
        .get(normalizedWorkspaceId, normalizedKey) as MinimeIdempotencyRow | undefined;
      return row ?? null;
    },
    exists(workspaceId: string, key: string): boolean {
      return this.getByKey(workspaceId, key) !== null;
    },
    listByWorkspace(workspaceId: string, opts?: MinimeListOptions): MinimeIdempotencyRow[] {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      const paging = resolveListOptions(opts);
      return db
        .prepare(
          "SELECT * FROM idempotency WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?",
        )
        .all(normalizedWorkspaceId, paging.limit, paging.offset) as MinimeIdempotencyRow[];
    },
    deleteByKey(workspaceId: string, key: string): boolean {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      const normalizedKey = assertNonEmpty(key, "idempotency.key");
      const result = db
        .prepare("DELETE FROM idempotency WHERE workspace_id = ? AND key = ?")
        .run(normalizedWorkspaceId, normalizedKey);
      return toChanges(result) > 0;
    },
    deleteByWorkspace(workspaceId: string): number {
      const normalizedWorkspaceId = assertWorkspaceId(workspaceId);
      const result = db
        .prepare("DELETE FROM idempotency WHERE workspace_id = ?")
        .run(normalizedWorkspaceId);
      return toChanges(result);
    },
  };
}

function createReasoningActionProposalRepository(
  db: DatabaseSync,
): MinimeReasoningActionProposalRepository {
  const base = createWorkspaceEntityRepository<MinimeReasoningActionProposalRow>(db, {
    table: "reasoning_action_proposals",
    columns: [
      "id",
      "workspace_id",
      "run_id",
      "mode",
      "proposal_kind",
      "actions_json",
      "status",
      "created_at",
      "expires_at",
      "decided_at",
      "applied_at",
    ],
    requiredInsertColumns: [
      "id",
      "workspace_id",
      "run_id",
      "mode",
      "proposal_kind",
      "actions_json",
      "status",
      "created_at",
      "expires_at",
    ],
    orderBy: "created_at DESC",
  });

  return {
    ...base,
    deleteExpired(nowEpochMs: number): number {
      const result = db
        .prepare("DELETE FROM reasoning_action_proposals WHERE expires_at < ?")
        .run(nowEpochMs);
      return toChanges(result);
    },
  };
}

export function createMinimeRepositories(db: DatabaseSync): MinimeRepositories {
  const core: MinimeCoreRepositories = {
    workspaces: createWorkspaceRepository(db),
    tasks: createWorkspaceEntityRepository<MinimeTaskRow>(db, {
      table: "tasks",
      columns: [
        "id",
        "workspace_id",
        "title",
        "notes",
        "due_at",
        "priority",
        "estimate_min",
        "status",
        "tags_json",
        "project",
        "is_important",
        "started_at",
        "ended_at",
        "actual_min",
        "created_at",
        "updated_at",
      ],
      requiredInsertColumns: ["id", "workspace_id", "title", "created_at", "updated_at"],
      orderBy: "updated_at DESC",
    }),
    taskTimeSegments: createWorkspaceEntityRepository<MinimeTaskTimeSegmentRow>(db, {
      table: "task_time_segments",
      columns: ["id", "task_id", "workspace_id", "segment_start", "segment_end", "kind"],
      requiredInsertColumns: ["id", "task_id", "workspace_id", "segment_start"],
      orderBy: "segment_start DESC",
    }),
    timers: createWorkspaceEntityRepository<MinimeTimerRow>(db, {
      table: "timers",
      columns: [
        "id",
        "workspace_id",
        "task_id",
        "state",
        "started_at",
        "next_checkin_at",
        "interval_min",
        "last_prompt_message_id",
        "created_at",
        "updated_at",
      ],
      requiredInsertColumns: [
        "id",
        "workspace_id",
        "state",
        "started_at",
        "created_at",
        "updated_at",
      ],
      orderBy: "updated_at DESC",
    }),
    events: createWorkspaceEntityRepository<MinimeEventRow>(db, {
      table: "events",
      columns: [
        "id",
        "workspace_id",
        "task_id",
        "type",
        "context_json",
        "payload_json",
        "created_at",
      ],
      requiredInsertColumns: ["id", "workspace_id", "type", "created_at"],
      orderBy: "created_at DESC",
    }),
    personalityProfiles: createWorkspaceSingletonRepository<MinimePersonalityProfileRow>(db, {
      table: "personality_profiles",
      columns: [
        "workspace_id",
        "weights_json",
        "preferences_json",
        "style_profile_json",
        "updated_at",
      ],
      requiredUpsertColumns: ["workspace_id", "updated_at"],
    }),
    memories: createWorkspaceEntityRepository<MinimeMemoryRow>(db, {
      table: "memories",
      columns: [
        "id",
        "workspace_id",
        "path",
        "kind",
        "text",
        "tags_json",
        "embedding_blob",
        "strength",
        "created_at",
        "updated_at",
        "last_used_at",
      ],
      requiredInsertColumns: ["id", "workspace_id", "path", "kind", "text", "created_at"],
      orderBy: "created_at DESC",
    }),
    idempotency: createIdempotencyRepository(db),
    pendingUserInputs: createWorkspaceEntityRepository<MinimePendingUserInputRow>(db, {
      table: "pending_user_inputs",
      columns: ["id", "workspace_id", "kind", "context_json", "expires_at", "created_at"],
      requiredInsertColumns: ["id", "workspace_id", "kind", "expires_at", "created_at"],
      orderBy: "created_at DESC",
    }),
  };

  const briefing = {
    settings: createWorkspaceSingletonRepository<MinimeBriefingSettingRow>(db, {
      table: "briefing_settings",
      columns: [
        "workspace_id",
        "enabled",
        "time_local",
        "timezone",
        "lat",
        "lon",
        "location_label",
        "delivery_channel",
        "delivery_target",
        "agent_id",
        "cron_job_id",
        "updated_at",
      ],
      requiredUpsertColumns: ["workspace_id", "updated_at"],
    }),
    runs: createWorkspaceEntityRepository<MinimeBriefingRunRow>(db, {
      table: "briefing_runs",
      columns: [
        "id",
        "workspace_id",
        "scheduled_for",
        "started_at",
        "ended_at",
        "status",
        "summary_text",
        "weather_json",
        "error",
        "created_at",
      ],
      requiredInsertColumns: ["id", "workspace_id", "scheduled_for", "status", "created_at"],
      orderBy: "created_at DESC",
    }),
  };

  const learning: MinimeLearningRepositories = {
    decisionSnapshots: createWorkspaceEntityRepository<MinimeDecisionSnapshotRow>(db, {
      table: "decision_snapshots",
      columns: [
        "id",
        "workspace_id",
        "task_id",
        "telegram_message_id",
        "context_json",
        "option_a_text_redacted",
        "option_b_text_redacted",
        "option_c_text_redacted",
        "option_a_features_json",
        "option_b_features_json",
        "option_c_features_json",
        "created_at",
      ],
      requiredInsertColumns: [
        "id",
        "workspace_id",
        "telegram_message_id",
        "option_a_text_redacted",
        "option_b_text_redacted",
        "option_c_text_redacted",
        "created_at",
      ],
      orderBy: "created_at DESC",
    }),
    solutionMemories: createWorkspaceEntityRepository<MinimeSolutionMemoryRow>(db, {
      table: "solution_memories",
      columns: [
        "id",
        "workspace_id",
        "task_id",
        "decision_snapshot_id",
        "source",
        "solution_text_redacted",
        "features_json",
        "context_json",
        "selected_at",
        "applied_now",
        "selection_confidence",
        "used_count",
        "last_used_at",
      ],
      requiredInsertColumns: [
        "id",
        "workspace_id",
        "source",
        "solution_text_redacted",
        "selected_at",
      ],
      orderBy: "selected_at DESC",
    }),
    solutionOutcomes: createWorkspaceEntityRepository<MinimeSolutionOutcomeRow>(db, {
      table: "solution_outcomes",
      columns: [
        "id",
        "workspace_id",
        "solution_memory_id",
        "task_id",
        "completed",
        "on_time",
        "quality",
        "duration_min",
        "outcome_score",
        "recorded_at",
      ],
      requiredInsertColumns: [
        "id",
        "workspace_id",
        "solution_memory_id",
        "task_id",
        "completed",
        "outcome_score",
        "recorded_at",
      ],
      orderBy: "recorded_at DESC",
    }),
  };

  const reasoning: MinimeReasoningRepositories = {
    runs: createWorkspaceEntityRepository<MinimeReasoningRunRow>(db, {
      table: "reasoning_runs",
      columns: [
        "id",
        "workspace_id",
        "mode",
        "goal",
        "context_scope",
        "status",
        "fallback_used",
        "latency_ms",
        "prompt_tokens",
        "completion_tokens",
        "created_at",
      ],
      requiredInsertColumns: [
        "id",
        "workspace_id",
        "mode",
        "goal",
        "context_scope",
        "status",
        "created_at",
      ],
      orderBy: "created_at DESC",
    }),
    outputs: createWorkspaceEntityRepository<MinimeReasoningOutputRow>(db, {
      table: "reasoning_outputs",
      columns: [
        "id",
        "workspace_id",
        "mode",
        "status",
        "output_text",
        "output_hash",
        "created_at",
        "expires_at",
      ],
      requiredInsertColumns: [
        "id",
        "workspace_id",
        "mode",
        "status",
        "output_text",
        "output_hash",
        "created_at",
        "expires_at",
      ],
      orderBy: "created_at DESC",
    }),
    actionProposals: createReasoningActionProposalRepository(db),
  };

  const timeline: MinimeTimelineRepositories = {
    schedulePrefs: createWorkspaceSingletonRepository<MinimeWorkspaceSchedulePrefRow>(db, {
      table: "workspace_schedule_prefs",
      columns: [
        "workspace_id",
        "work_start_local",
        "work_end_local",
        "buffer_min",
        "replan_delay_threshold_min",
        "updated_at",
      ],
      requiredUpsertColumns: ["workspace_id", "updated_at"],
    }),
    plans: createWorkspaceEntityRepository<MinimeTimelinePlanRow>(db, {
      table: "timeline_plans",
      columns: [
        "id",
        "workspace_id",
        "date_local",
        "timezone",
        "source",
        "selected_option",
        "status",
        "created_at",
      ],
      requiredInsertColumns: [
        "id",
        "workspace_id",
        "date_local",
        "timezone",
        "source",
        "status",
        "created_at",
      ],
      orderBy: "created_at DESC",
    }),
    blocks: createWorkspaceEntityRepository<MinimeTimelineBlockRow>(db, {
      table: "timeline_blocks",
      columns: [
        "id",
        "timeline_plan_id",
        "workspace_id",
        "task_id",
        "title",
        "start_local",
        "end_local",
        "block_kind",
        "priority_rank",
        "is_important",
        "state",
        "overflow_reason",
        "created_at",
        "updated_at",
      ],
      requiredInsertColumns: [
        "id",
        "timeline_plan_id",
        "workspace_id",
        "title",
        "start_local",
        "end_local",
        "block_kind",
        "created_at",
        "updated_at",
      ],
      orderBy: "start_local ASC",
    }),
    replans: createWorkspaceEntityRepository<MinimeTimelineReplanRow>(db, {
      table: "timeline_replans",
      columns: [
        "id",
        "workspace_id",
        "old_plan_id",
        "new_plan_id",
        "trigger",
        "delay_min",
        "created_at",
      ],
      requiredInsertColumns: ["id", "workspace_id", "trigger", "created_at"],
      orderBy: "created_at DESC",
    }),
  };

  return {
    core,
    briefing,
    learning,
    reasoning,
    timeline,
  };
}
