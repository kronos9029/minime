import { randomUUID } from "node:crypto";
import type { MinimeDbModule } from "../db/index.js";
import type {
  MinimeDecisionSnapshotRow,
  MinimePendingUserInputRow,
  MinimePersonalityProfileRow,
  MinimeSolutionMemoryRow,
  MinimeSolutionOutcomeRow,
} from "../db/types.js";
import type { MinimeLifecycleModule, MinimeModuleContext } from "../types.js";

const OPTION_D_PENDING_TTL_MS = 20 * 60 * 1000;
const PROFILE_EMA_ALPHA = 0.2;
const PROFILE_MIN_SCORE = 0;
const PROFILE_MAX_SCORE = 1;

type MinimeDecisionSource = "A" | "B" | "C" | "D";
type MinimeOutcomeQuality = "ok" | "redo" | "unknown";

export type MinimeDecisionOptionPayload = {
  text: string;
  features?: Record<string, unknown>;
};

export type MinimeDecisionSnapshotInput = {
  workspaceId: string;
  taskId?: string | null;
  telegramMessageId: number;
  context?: Record<string, unknown>;
  optionA: MinimeDecisionOptionPayload;
  optionB: MinimeDecisionOptionPayload;
  optionC: MinimeDecisionOptionPayload;
  createdAt?: number;
};

export type MinimeDecisionSelectionInput = {
  workspaceId: string;
  taskId?: string | null;
  decisionSnapshotId?: string | null;
  source: MinimeDecisionSource;
  solutionText: string;
  features?: Record<string, unknown>;
  context?: Record<string, unknown>;
  appliedNow?: boolean;
  selectionConfidence?: number;
  selectedAt?: number;
};

export type MinimeOptionDRequestInput = {
  workspaceId: string;
  taskId?: string | null;
  decisionSnapshotId?: string | null;
  context?: Record<string, unknown>;
  createdAt?: number;
  expiresAt?: number;
};

export type MinimeCaptureOptionDInput = {
  workspaceId: string;
  text: string;
  capturedAt?: number;
};

export type MinimeCaptureOptionDResult =
  | { status: "none" }
  | { status: "empty" }
  | { status: "captured"; solutionMemory: MinimeSolutionMemoryRow; pendingInputId: string };

export type MinimeOutcomeInput = {
  workspaceId: string;
  taskId: string;
  quality?: MinimeOutcomeQuality;
  completed?: boolean;
  onTime?: boolean | null;
  durationMin?: number | null;
  recordedAt?: number;
};

function nowMs(): number {
  return Date.now();
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return "{}";
  }
}

function safeParseObject(value: string | undefined | null): Record<string, unknown> {
  if (!value) {
    return {};
  }
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  return {};
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function normalizeQuality(value: unknown): MinimeOutcomeQuality {
  if (value === "ok" || value === "redo" || value === "unknown") {
    return value;
  }
  return "unknown";
}

function computeOutcomeScore(params: {
  completed: boolean;
  onTime: boolean | null;
  quality: MinimeOutcomeQuality;
}): number {
  let score = params.completed ? 0.6 : 0.2;
  if (params.onTime === true) {
    score += 0.2;
  } else if (params.onTime === false) {
    score -= 0.1;
  }
  if (params.quality === "ok") {
    score += 0.2;
  } else if (params.quality === "redo") {
    score -= 0.2;
  }
  return clamp(Number(score.toFixed(4)), PROFILE_MIN_SCORE, PROFILE_MAX_SCORE);
}

function resolveLatestDecisionSnapshot(
  db: MinimeDbModule,
  params: {
    workspaceId: string;
    taskId?: string | null;
    snapshotId?: string | null;
  },
): MinimeDecisionSnapshotRow | null {
  const repos = db.getRepositories();
  const snapshotId = params.snapshotId?.trim();
  if (snapshotId) {
    const row = repos.learning.decisionSnapshots.getById(params.workspaceId, snapshotId);
    if (row) {
      return row;
    }
  }
  const rows = repos.learning.decisionSnapshots.listByWorkspace(params.workspaceId, { limit: 50 });
  const taskId = params.taskId ?? null;
  if (!taskId) {
    return rows[0] ?? null;
  }
  return rows.find((row) => row.task_id === taskId) ?? null;
}

function resolveOptionTextFromSnapshot(
  snapshot: MinimeDecisionSnapshotRow | null,
  source: MinimeDecisionSource,
): string | null {
  if (!snapshot) {
    return null;
  }
  if (source === "A") {
    return snapshot.option_a_text_redacted;
  }
  if (source === "B") {
    return snapshot.option_b_text_redacted;
  }
  if (source === "C") {
    return snapshot.option_c_text_redacted;
  }
  return null;
}

function resolveOptionFeaturesFromSnapshot(
  snapshot: MinimeDecisionSnapshotRow | null,
  source: MinimeDecisionSource,
): Record<string, unknown> {
  if (!snapshot) {
    return {};
  }
  if (source === "A") {
    return safeParseObject(snapshot.option_a_features_json);
  }
  if (source === "B") {
    return safeParseObject(snapshot.option_b_features_json);
  }
  if (source === "C") {
    return safeParseObject(snapshot.option_c_features_json);
  }
  return {};
}

function updatePersonalityProfile(
  db: MinimeDbModule,
  params: {
    workspaceId: string;
    quality: MinimeOutcomeQuality;
    outcomeScore: number;
    onTime: boolean | null;
    updatedAt: number;
  },
): void {
  const repos = db.getRepositories();
  const existing = repos.core.personalityProfiles.getByWorkspace(params.workspaceId);
  const weights = safeParseObject(existing?.weights_json);
  const preferences = safeParseObject(existing?.preferences_json);
  const style = safeParseObject(existing?.style_profile_json);

  const previousCount = Math.max(0, Math.floor(toFiniteNumber(weights.outcomes_total) ?? 0));
  const previousEma = toFiniteNumber(weights.outcome_score_ema);
  const nextCount = previousCount + 1;
  const nextEma =
    previousEma === null
      ? params.outcomeScore
      : clamp(
          previousEma * (1 - PROFILE_EMA_ALPHA) + params.outcomeScore * PROFILE_EMA_ALPHA,
          PROFILE_MIN_SCORE,
          PROFILE_MAX_SCORE,
        );

  const okCount = Math.max(0, Math.floor(toFiniteNumber(weights.quality_ok_count) ?? 0));
  const redoCount = Math.max(0, Math.floor(toFiniteNumber(weights.quality_redo_count) ?? 0));
  const unknownCount = Math.max(0, Math.floor(toFiniteNumber(weights.quality_unknown_count) ?? 0));
  const onTimeCount = Math.max(0, Math.floor(toFiniteNumber(weights.on_time_count) ?? 0));

  const nextWeights: Record<string, unknown> = {
    ...weights,
    outcomes_total: nextCount,
    outcome_score_ema: Number(nextEma.toFixed(4)),
    quality_ok_count: params.quality === "ok" ? okCount + 1 : okCount,
    quality_redo_count: params.quality === "redo" ? redoCount + 1 : redoCount,
    quality_unknown_count: params.quality === "unknown" ? unknownCount + 1 : unknownCount,
    on_time_count: params.onTime === true ? onTimeCount + 1 : onTimeCount,
  };

  const nextPreferences: Record<string, unknown> = {
    ...preferences,
    last_quality: params.quality,
    last_outcome_score: params.outcomeScore,
    last_outcome_at: params.updatedAt,
  };

  const nextStyle: Record<string, unknown> = {
    ...style,
    learning_stage:
      nextEma >= 0.75 ? "stable" : nextEma >= 0.5 ? "improving" : "needs_adjustment",
    updated_from: "solution_outcomes",
  };

  repos.core.personalityProfiles.upsert({
    workspace_id: params.workspaceId,
    weights_json: safeJsonStringify(nextWeights),
    preferences_json: safeJsonStringify(nextPreferences),
    style_profile_json: safeJsonStringify(nextStyle),
    updated_at: params.updatedAt,
  });
}

function findOrCreateOutcomeSolutionMemory(
  db: MinimeDbModule,
  params: {
    workspaceId: string;
    taskId: string;
    selectedAt: number;
  },
): MinimeSolutionMemoryRow {
  const repos = db.getRepositories();
  const direct = db
    .getDatabase()
    .prepare(
      `SELECT *
       FROM solution_memories
       WHERE workspace_id = ? AND task_id = ?
       ORDER BY selected_at DESC
       LIMIT 1`,
    )
    .get(params.workspaceId, params.taskId) as MinimeSolutionMemoryRow | undefined;
  if (direct) {
    return direct;
  }
  const fallback: MinimeSolutionMemoryRow = {
    id: randomUUID(),
    workspace_id: params.workspaceId,
    task_id: params.taskId,
    decision_snapshot_id: null,
    source: "C",
    solution_text_redacted: "Auto-captured completion without explicit decision selection.",
    features_json: "{}",
    context_json: safeJsonStringify({ source: "auto_completion" }),
    selected_at: params.selectedAt,
    applied_now: 1,
    selection_confidence: 0.4,
    used_count: 0,
    last_used_at: null,
  };
  repos.learning.solutionMemories.insert(fallback);
  return fallback;
}

export type MinimeLearningModule = MinimeLifecycleModule & {
  createDecisionSnapshot: (input: MinimeDecisionSnapshotInput) => MinimeDecisionSnapshotRow;
  getDecisionSnapshot: (params: {
    workspaceId: string;
    taskId?: string | null;
    snapshotId?: string | null;
  }) => MinimeDecisionSnapshotRow | null;
  recordDecisionSelection: (input: MinimeDecisionSelectionInput) => MinimeSolutionMemoryRow;
  createOptionDRequest: (input: MinimeOptionDRequestInput) => MinimePendingUserInputRow;
  captureOptionDSolution: (input: MinimeCaptureOptionDInput) => MinimeCaptureOptionDResult;
  recordTaskOutcome: (input: MinimeOutcomeInput) => MinimeSolutionOutcomeRow;
};

export function createMinimeLearningModule(
  _ctx: MinimeModuleContext,
  deps: {
    db: MinimeDbModule;
    now?: () => number;
  },
): MinimeLearningModule {
  const now = deps.now ?? nowMs;
  const recordDecisionSelection = (
    input: MinimeDecisionSelectionInput,
  ): MinimeSolutionMemoryRow => {
    const selectedAt = input.selectedAt ?? now();
    const snapshot = resolveLatestDecisionSnapshot(deps.db, {
      workspaceId: input.workspaceId,
      taskId: input.taskId ?? null,
      snapshotId: input.decisionSnapshotId ?? null,
    });
    const snapshotId = input.decisionSnapshotId ?? snapshot?.id ?? null;
    const fallbackText = resolveOptionTextFromSnapshot(snapshot, input.source);
    const solutionText = input.solutionText.trim() || fallbackText?.trim() || "No solution text.";
    const fallbackFeatures = resolveOptionFeaturesFromSnapshot(snapshot, input.source);
    const row: MinimeSolutionMemoryRow = {
      id: randomUUID(),
      workspace_id: input.workspaceId,
      task_id: input.taskId ?? snapshot?.task_id ?? null,
      decision_snapshot_id: snapshotId,
      source: input.source,
      solution_text_redacted: solutionText,
      features_json: safeJsonStringify({
        ...fallbackFeatures,
        ...(input.features ?? {}),
      }),
      context_json: safeJsonStringify(input.context ?? {}),
      selected_at: selectedAt,
      applied_now: input.appliedNow === false ? 0 : 1,
      selection_confidence: clamp(input.selectionConfidence ?? 1, 0, 1),
      used_count: 0,
      last_used_at: null,
    };
    const repos = deps.db.getRepositories();
    repos.learning.solutionMemories.insert(row);
    repos.core.events.insert({
      id: randomUUID(),
      workspace_id: input.workspaceId,
      task_id: row.task_id ?? null,
      type: "decision.option_selected",
      context_json: safeJsonStringify({
        source: input.source,
        decisionSnapshotId: row.decision_snapshot_id,
      }),
      payload_json: safeJsonStringify({
        solutionMemoryId: row.id,
      }),
      created_at: selectedAt,
    });
    return row;
  };

  return {
    id: "learning",
    init() {},
    createDecisionSnapshot(input: MinimeDecisionSnapshotInput): MinimeDecisionSnapshotRow {
      const createdAt = input.createdAt ?? now();
      const row: MinimeDecisionSnapshotRow = {
        id: randomUUID(),
        workspace_id: input.workspaceId,
        task_id: input.taskId ?? null,
        telegram_message_id: Math.max(1, Math.floor(input.telegramMessageId)),
        context_json: safeJsonStringify(input.context ?? {}),
        option_a_text_redacted: input.optionA.text.trim(),
        option_b_text_redacted: input.optionB.text.trim(),
        option_c_text_redacted: input.optionC.text.trim(),
        option_a_features_json: safeJsonStringify(input.optionA.features ?? {}),
        option_b_features_json: safeJsonStringify(input.optionB.features ?? {}),
        option_c_features_json: safeJsonStringify(input.optionC.features ?? {}),
        created_at: createdAt,
      };
      deps.db.getRepositories().learning.decisionSnapshots.insert(row);
      return row;
    },
    getDecisionSnapshot(params) {
      return resolveLatestDecisionSnapshot(deps.db, params);
    },
    recordDecisionSelection(input: MinimeDecisionSelectionInput): MinimeSolutionMemoryRow {
      return recordDecisionSelection(input);
    },
    createOptionDRequest(input: MinimeOptionDRequestInput): MinimePendingUserInputRow {
      const createdAt = input.createdAt ?? now();
      const expiresAt = input.expiresAt ?? createdAt + OPTION_D_PENDING_TTL_MS;
      const row: MinimePendingUserInputRow = {
        id: randomUUID(),
        workspace_id: input.workspaceId,
        kind: "option_d_solution",
        context_json: safeJsonStringify({
          ...(input.context ?? {}),
          taskId: input.taskId ?? null,
          decisionSnapshotId: input.decisionSnapshotId ?? null,
        }),
        expires_at: Math.max(expiresAt, createdAt + 1),
        created_at: createdAt,
      };
      deps.db.getRepositories().core.pendingUserInputs.insert(row);
      return row;
    },
    captureOptionDSolution(input: MinimeCaptureOptionDInput): MinimeCaptureOptionDResult {
      const capturedAt = input.capturedAt ?? now();
      const text = input.text.trim();
      if (!text) {
        return { status: "empty" };
      }
      const repos = deps.db.getRepositories();
      const pendingRows = repos.core.pendingUserInputs.listByWorkspace(input.workspaceId, {
        limit: 20,
      });
      const activeRow = pendingRows.find(
        (row) => row.kind === "option_d_solution" && row.expires_at >= capturedAt,
      );
      if (!activeRow) {
        return { status: "none" };
      }
      for (const row of pendingRows) {
        if (row.expires_at < capturedAt) {
          repos.core.pendingUserInputs.deleteById(input.workspaceId, row.id);
        }
      }

      const context = safeParseObject(activeRow.context_json);
      const taskId = typeof context.taskId === "string" ? context.taskId.trim() : "";
      const decisionSnapshotId =
        typeof context.decisionSnapshotId === "string" ? context.decisionSnapshotId.trim() : "";
      const solutionMemory = recordDecisionSelection({
        workspaceId: input.workspaceId,
        taskId: taskId || null,
        decisionSnapshotId: decisionSnapshotId || null,
        source: "D",
        solutionText: text,
        features: { source: "user_message" },
        context: {
          pendingInputId: activeRow.id,
        },
        appliedNow: true,
        selectionConfidence: 1,
        selectedAt: capturedAt,
      });
      repos.core.pendingUserInputs.deleteById(input.workspaceId, activeRow.id);
      return {
        status: "captured",
        pendingInputId: activeRow.id,
        solutionMemory,
      };
    },
    recordTaskOutcome(input: MinimeOutcomeInput): MinimeSolutionOutcomeRow {
      const recordedAt = input.recordedAt ?? now();
      const quality = normalizeQuality(input.quality);
      const completedBool = input.completed ?? true;
      const completed = completedBool ? 1 : 0;
      const task = deps.db.getRepositories().core.tasks.getById(input.workspaceId, input.taskId);
      const onTime =
        typeof input.onTime === "boolean"
          ? input.onTime
            ? 1
            : 0
          : completed === 1 && typeof task?.due_at === "number"
            ? recordedAt <= task.due_at
              ? 1
              : 0
            : null;
      const durationMin =
        typeof input.durationMin === "number"
          ? Math.max(0, Math.floor(input.durationMin))
          : typeof task?.actual_min === "number"
            ? task.actual_min
            : null;
      const solutionMemory = findOrCreateOutcomeSolutionMemory(deps.db, {
        workspaceId: input.workspaceId,
        taskId: input.taskId,
        selectedAt: recordedAt,
      });
      const outcomeScore = computeOutcomeScore({
        completed: completed === 1,
        onTime: onTime === null ? null : onTime === 1,
        quality,
      });

      const row: MinimeSolutionOutcomeRow = {
        id: randomUUID(),
        workspace_id: input.workspaceId,
        solution_memory_id: solutionMemory.id,
        task_id: input.taskId,
        completed,
        on_time: onTime,
        quality,
        duration_min: durationMin,
        outcome_score: outcomeScore,
        recorded_at: recordedAt,
      };

      const repos = deps.db.getRepositories();
      deps.db.withTransaction(() => {
        repos.learning.solutionOutcomes.insert(row);
        repos.learning.solutionMemories.patchById(input.workspaceId, solutionMemory.id, {
          used_count: (solutionMemory.used_count ?? 0) + 1,
          last_used_at: recordedAt,
        });
        repos.core.events.insert({
          id: randomUUID(),
          workspace_id: input.workspaceId,
          task_id: input.taskId,
          type: quality === "unknown" ? "decision.outcome_recorded" : "decision.quality_recorded",
          context_json: safeJsonStringify({
            solutionMemoryId: solutionMemory.id,
            quality,
          }),
          payload_json: safeJsonStringify({
            completed,
            onTime,
            durationMin,
            outcomeScore,
          }),
          created_at: recordedAt,
        });
        updatePersonalityProfile(deps.db, {
          workspaceId: input.workspaceId,
          quality,
          outcomeScore,
          onTime: onTime === null ? null : onTime === 1,
          updatedAt: recordedAt,
        });
      });

      return row;
    },
  };
}
