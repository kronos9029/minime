import { createHash, randomUUID } from "node:crypto";
import { callGateway } from "openclaw/plugin-sdk";
import type { MinimeDbModule } from "../db/index.js";
import type {
  MinimeDecisionSnapshotRow,
  MinimeMemoryRow,
  MinimeReasoningRunRow,
  MinimeSolutionMemoryRow,
  MinimeSolutionOutcomeRow,
  MinimeTaskRow,
  MinimeWorkspaceRow,
} from "../db/types.js";
import type { MinimeLifecycleModule, MinimeModuleContext } from "../types.js";

const MIN_REASONING_TIMEOUT_MS = 8_000;
const MAX_REASONING_TIMEOUT_MS = 45_000;
const AGENT_ACCEPT_TIMEOUT_MS = 12_000;
const AGENT_WAIT_PADDING_MS = 2_000;
const CHAT_HISTORY_LIMIT = 80;
const MAX_GOAL_LENGTH = 600;
const MAX_TITLE_LENGTH = 220;
const MAX_NOTES_LENGTH = 300;
const MAX_MEMORY_TEXT_LENGTH = 280;
const MAX_EVENT_TYPE_LENGTH = 80;
const REASONING_OUTPUT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DISTILL_MAX_OUTPUT_CHARS = 12_000;
const DISTILL_MIN_CANDIDATE_CHARS = 24;
const DISTILL_MAX_CANDIDATE_CHARS = 240;
const DISTILL_MAX_CANDIDATES = 8;
const DISTILL_STRENGTH_INCREMENT = 0.2;
const DISTILL_MIN_NEW_STRENGTH = 1.2;
const DISTILL_MAX_STRENGTH = 5.0;
const MEMORY_REASONING_PATH_PREFIX = "db/memory/reasoning";

const DISTILL_INCLUDE_KEYWORDS = [
  "prioritize",
  "always",
  "avoid",
  "routine",
  "weekly",
  "buffer",
  "estimate",
  "deadline",
  "focus",
  "constraint",
  "policy",
  "habit",
  "uu tien",
  "tranh",
  "thoi quen",
] as const;

const DISTILL_EXCLUDE_PATTERNS = [
  /\b(today|tomorrow|yesterday|tonight|this week|next week)\b/i,
  /\b(hom nay|ngay mai|hom qua|toi nay|tuan nay|tuan sau)\b/i,
  /\b(message|msg)\s*id\b/i,
  /\b\d{4}-\d{2}-\d{2}(?:[ t]\d{2}:\d{2}(?::\d{2})?)?\b/i,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i,
  /backend unavailable/i,
  /deterministic fallback/i,
  /goal received/i,
] as const;

export type MinimeReasoningMode = "interactive" | "learning" | "learning-batch";
export type MinimeReasoningContextScope = "minimal_redacted" | "full_workspace";
export type MinimeReasoningStatus = "success" | "degraded" | "failed" | "timeout";

export type MinimeReasoningRequest = {
  workspaceId: string;
  mode: MinimeReasoningMode;
  goal: string;
  contextScope?: MinimeReasoningContextScope;
};

type MinimeContextWorkspace = {
  id: string;
  timezone: string | null;
  status: string;
};

type MinimeContextTask = {
  idPrefix: string;
  title: string;
  notes?: string;
  status: string;
  priority: number;
  dueAt: number | null;
  estimateMin: number | null;
  isImportant: boolean;
  updatedAt: number;
};

type MinimeContextMemory = {
  path: string;
  text: string;
  strength: number;
  createdAt: number;
};

type MinimeContextEvent = {
  type: string;
  createdAt: number;
};

type MinimeContextOutcome = {
  taskId: string;
  completed: boolean;
  quality: string;
  outcomeScore: number;
  recordedAt: number;
};

type MinimeContextDecision = {
  createdAt: number;
  taskId: string | null;
};

type MinimeContextSolution = {
  source: string;
  selectedAt: number;
  appliedNow: boolean;
  confidence: number;
};

type MinimeInteractiveContextPack = {
  scope: "minimal_redacted";
  generatedAt: number;
  workspace: MinimeContextWorkspace;
  openTasks: MinimeContextTask[];
  memories: MinimeContextMemory[];
  recentEvents: MinimeContextEvent[];
  recentReasoning: Array<{
    mode: MinimeReasoningMode;
    status: MinimeReasoningStatus;
    createdAt: number;
  }>;
};

type MinimeFullWorkspaceContextPack = {
  scope: "full_workspace";
  generatedAt: number;
  workspace: MinimeContextWorkspace;
  tasks: MinimeContextTask[];
  memories: MinimeContextMemory[];
  recentEvents: MinimeContextEvent[];
  decisionSnapshots: MinimeContextDecision[];
  solutionMemories: MinimeContextSolution[];
  solutionOutcomes: MinimeContextOutcome[];
  recentReasoning: Array<{
    mode: MinimeReasoningMode;
    status: MinimeReasoningStatus;
    createdAt: number;
  }>;
};

type MinimeReasoningContextPack = MinimeInteractiveContextPack | MinimeFullWorkspaceContextPack;

export type MinimeReasoningBackendRequest = {
  workspaceId: string;
  mode: MinimeReasoningMode;
  goal: string;
  contextScope: MinimeReasoningContextScope;
  timeoutMs: number;
  sessionKey: string;
  prompt: string;
  contextPack: MinimeReasoningContextPack;
};

export type MinimeReasoningBackendResult = {
  text: string;
  promptTokens?: number | null;
  completionTokens?: number | null;
};

export type MinimeReasoningResult = {
  runId: string;
  workspaceId: string;
  mode: MinimeReasoningMode;
  contextScope: MinimeReasoningContextScope;
  status: MinimeReasoningStatus;
  degraded: boolean;
  fallbackUsed: boolean;
  timeoutMs: number;
  latencyMs: number;
  backend: "openclaw" | "fallback";
  outputText: string;
};

export type MinimeReasoningModule = MinimeLifecycleModule & {
  runReasoning: (request: MinimeReasoningRequest) => Promise<MinimeReasoningResult>;
  runInteractiveReasoning: (params: {
    workspaceId: string;
    goal: string;
  }) => Promise<MinimeReasoningResult>;
  runLearningReasoning: (params: {
    workspaceId: string;
    goal: string;
  }) => Promise<MinimeReasoningResult>;
  runLearningBatchReasoning: (params: {
    workspaceId: string;
    goal: string;
  }) => Promise<MinimeReasoningResult>;
};

type MinimeReasoningDeps = {
  db: MinimeDbModule;
  backend?: (request: MinimeReasoningBackendRequest) => Promise<MinimeReasoningBackendResult>;
  now?: () => number;
};

class MinimeReasoningTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MinimeReasoningTimeoutError";
  }
}

function nowMs(now: (() => number) | undefined): number {
  return now ? now() : Date.now();
}

function normalizeGoal(goal: string): string {
  const normalized = goal.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "Provide practical next actions.";
  }
  return normalized.slice(0, MAX_GOAL_LENGTH);
}

function compactWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function redactSensitiveText(value: string, maxLength: number): string {
  const compact = compactWhitespace(value);
  const redacted = compact
    .replace(/\bhttps?:\/\/\S+/gi, "[url]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email]")
    .replace(/\b\d{4,}\b/g, "#");
  return truncateText(redacted, maxLength);
}

function normalizePlainText(value: string, maxLength: number): string {
  return truncateText(compactWhitespace(value), maxLength);
}

function taskPrefix(taskId: string): string {
  return taskId.slice(0, 8);
}

function toContextWorkspace(workspace: MinimeWorkspaceRow): MinimeContextWorkspace {
  return {
    id: workspace.id,
    timezone: workspace.timezone ?? null,
    status: workspace.status ?? "active",
  };
}

function toContextTask(params: { task: MinimeTaskRow; redact: boolean }): MinimeContextTask {
  const title = params.redact
    ? redactSensitiveText(params.task.title, MAX_TITLE_LENGTH)
    : normalizePlainText(params.task.title, MAX_TITLE_LENGTH);
  const notesSource =
    typeof params.task.notes === "string" && params.task.notes.trim()
      ? params.task.notes
      : undefined;
  const notes = notesSource
    ? params.redact
      ? redactSensitiveText(notesSource, MAX_NOTES_LENGTH)
      : normalizePlainText(notesSource, MAX_NOTES_LENGTH)
    : undefined;
  return {
    idPrefix: taskPrefix(params.task.id),
    title,
    ...(notes ? { notes } : {}),
    status: params.task.status ?? "todo",
    priority: params.task.priority ?? 3,
    dueAt: typeof params.task.due_at === "number" ? params.task.due_at : null,
    estimateMin: typeof params.task.estimate_min === "number" ? params.task.estimate_min : null,
    isImportant: params.task.is_important === 1,
    updatedAt: params.task.updated_at,
  };
}

function toContextMemory(params: {
  memory: MinimeMemoryRow;
  redact: boolean;
}): MinimeContextMemory {
  const normalized = params.redact
    ? redactSensitiveText(params.memory.text, MAX_MEMORY_TEXT_LENGTH)
    : normalizePlainText(params.memory.text, MAX_MEMORY_TEXT_LENGTH);
  return {
    path: params.memory.path,
    text: normalized,
    strength: typeof params.memory.strength === "number" ? params.memory.strength : 1,
    createdAt: params.memory.created_at,
  };
}

function toContextEvent(event: { type: string; created_at: number }): MinimeContextEvent {
  return {
    type: normalizePlainText(event.type, MAX_EVENT_TYPE_LENGTH),
    createdAt: event.created_at,
  };
}

function sortTasksForReasoning(tasks: MinimeTaskRow[]): MinimeTaskRow[] {
  const sorted = [...tasks];
  sorted.sort((a, b) => {
    const importantDelta = (b.is_important ?? 0) - (a.is_important ?? 0);
    if (importantDelta !== 0) {
      return importantDelta;
    }
    const statusRank = (task: MinimeTaskRow) => {
      const status = task.status ?? "todo";
      if (status === "in_progress") {
        return 0;
      }
      if (status === "todo") {
        return 1;
      }
      if (status === "done") {
        return 2;
      }
      return 3;
    };
    const statusDelta = statusRank(a) - statusRank(b);
    if (statusDelta !== 0) {
      return statusDelta;
    }
    const dueA = typeof a.due_at === "number" ? a.due_at : Number.POSITIVE_INFINITY;
    const dueB = typeof b.due_at === "number" ? b.due_at : Number.POSITIVE_INFINITY;
    if (dueA !== dueB) {
      return dueA - dueB;
    }
    const priorityA = a.priority ?? 3;
    const priorityB = b.priority ?? 3;
    if (priorityA !== priorityB) {
      return priorityA - priorityB;
    }
    return b.updated_at - a.updated_at;
  });
  return sorted;
}

function resolveContextScope(mode: MinimeReasoningMode, explicit?: MinimeReasoningContextScope) {
  if (explicit) {
    return explicit;
  }
  return mode === "learning-batch" ? "full_workspace" : "minimal_redacted";
}

function resolveAdaptiveTimeoutMs(params: {
  mode: MinimeReasoningMode;
  goal: string;
  contextPack: MinimeReasoningContextPack;
}) {
  const baseMs =
    params.mode === "interactive" ? 12_000 : params.mode === "learning" ? 20_000 : 28_000;
  const goalMs = Math.min(8_000, params.goal.length * 12);
  const contextBytes = Buffer.byteLength(JSON.stringify(params.contextPack), "utf8");
  const contextMs = Math.min(15_000, Math.floor(contextBytes / 6));
  const computed = baseMs + goalMs + contextMs;
  return Math.max(MIN_REASONING_TIMEOUT_MS, Math.min(MAX_REASONING_TIMEOUT_MS, computed));
}

function buildReasoningPrompt(params: {
  mode: MinimeReasoningMode;
  goal: string;
  contextScope: MinimeReasoningContextScope;
  contextPack: MinimeReasoningContextPack;
}) {
  return [
    "You are the Mini-Me reasoning backend.",
    "Output plain text only. No markdown tables.",
    "Use this exact structure:",
    "Summary: <one short paragraph>",
    "Actions:",
    "- <action 1>",
    "- <action 2>",
    "Notes:",
    "- <note 1>",
    "",
    `Mode: ${params.mode}`,
    `ContextScope: ${params.contextScope}`,
    `Goal: ${params.goal}`,
    "",
    "Context JSON:",
    "```json",
    JSON.stringify(params.contextPack, null, 2),
    "```",
  ].join("\n");
}

function extractTextFromChatContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const chunks: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") {
      continue;
    }
    const textCandidate = (part as { text?: unknown; input_text?: unknown }).text;
    if (typeof textCandidate === "string" && textCandidate.trim()) {
      chunks.push(textCandidate);
      continue;
    }
    const inputTextCandidate = (part as { input_text?: unknown }).input_text;
    if (typeof inputTextCandidate === "string" && inputTextCandidate.trim()) {
      chunks.push(inputTextCandidate);
    }
  }
  return chunks.join("\n");
}

function extractLastAssistantText(messages: unknown[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || typeof message !== "object") {
      continue;
    }
    const role = (message as { role?: unknown }).role;
    if (role !== "assistant") {
      continue;
    }
    const contentText = extractTextFromChatContent(
      (message as { content?: unknown }).content,
    ).trim();
    if (contentText) {
      return contentText;
    }
    const textValue = (message as { text?: unknown }).text;
    if (typeof textValue === "string" && textValue.trim()) {
      return textValue.trim();
    }
  }
  return null;
}

function isTimeoutError(err: unknown): boolean {
  if (err instanceof MinimeReasoningTimeoutError) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return /timeout|timed out|abort/i.test(message);
}

function buildReasoningSessionKey(params: {
  workspaceId: string;
  mode: MinimeReasoningMode;
  runId: string;
}): string {
  const safeWorkspace = encodeSessionToken(params.workspaceId, "ws");
  const safeRun = encodeSessionToken(params.runId, "run");
  return `agent:main:minime-reason:${params.mode}:${safeWorkspace}:${safeRun}`;
}

function encodeSessionToken(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return fallback;
  }
  return encodeURIComponent(trimmed);
}

function normalizeHashInput(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function hashSha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeOutputForDistillation(value: string): string {
  return value.replace(/\r\n/g, "\n").trim().slice(0, DISTILL_MAX_OUTPUT_CHARS);
}

function extractSectionLines(outputText: string): string[] {
  const lines = outputText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const extracted: string[] = [];
  let activeSection: "summary" | "actions" | "notes" | null = null;

  for (const line of lines) {
    const summaryMatch = /^summary\s*:\s*(.*)$/i.exec(line);
    if (summaryMatch) {
      activeSection = "summary";
      if (summaryMatch[1]) {
        extracted.push(summaryMatch[1].trim());
      }
      continue;
    }

    const actionsMatch = /^actions\s*:\s*(.*)$/i.exec(line);
    if (actionsMatch) {
      activeSection = "actions";
      if (actionsMatch[1]) {
        extracted.push(actionsMatch[1].trim());
      }
      continue;
    }

    const notesMatch = /^notes\s*:\s*(.*)$/i.exec(line);
    if (notesMatch) {
      activeSection = "notes";
      if (notesMatch[1]) {
        extracted.push(notesMatch[1].trim());
      }
      continue;
    }

    if (!activeSection) {
      continue;
    }
    const cleaned = line.replace(/^[-*]\s+/, "").trim();
    if (cleaned) {
      extracted.push(cleaned);
    }
  }

  if (extracted.length > 0) {
    return extracted;
  }

  return lines
    .map((line) => line.replace(/^[-*]\s+/, "").trim())
    .filter((line) => line.length > 0);
}

function includesDistillKeyword(value: string): boolean {
  const lower = value.toLowerCase();
  return DISTILL_INCLUDE_KEYWORDS.some((keyword) => lower.includes(keyword));
}

function isExcludedDistillLine(value: string): boolean {
  return DISTILL_EXCLUDE_PATTERNS.some((pattern) => pattern.test(value));
}

function buildCriticalMemoryCandidates(outputText: string): string[] {
  const source = normalizeOutputForDistillation(outputText);
  if (!source) {
    return [];
  }
  if (/backend unavailable|deterministic fallback/i.test(source)) {
    return [];
  }

  const candidates: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of extractSectionLines(source)) {
    const compact = compactWhitespace(rawLine);
    if (!compact) {
      continue;
    }
    if (compact.length < DISTILL_MIN_CANDIDATE_CHARS) {
      continue;
    }
    if (!includesDistillKeyword(compact)) {
      continue;
    }
    if (isExcludedDistillLine(compact)) {
      continue;
    }

    const redacted = redactSensitiveText(compact, DISTILL_MAX_CANDIDATE_CHARS).trim();
    if (redacted.length < DISTILL_MIN_CANDIDATE_CHARS) {
      continue;
    }
    if (isExcludedDistillLine(redacted)) {
      continue;
    }

    const key = normalizeHashInput(redacted);
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    candidates.push(redacted);
    if (candidates.length >= DISTILL_MAX_CANDIDATES) {
      break;
    }
  }

  return candidates;
}

function resolveNextMemoryStrength(existingStrength: number | null): number {
  if (typeof existingStrength === "number" && Number.isFinite(existingStrength)) {
    return Math.min(DISTILL_MAX_STRENGTH, existingStrength + DISTILL_STRENGTH_INCREMENT);
  }
  return DISTILL_MIN_NEW_STRENGTH;
}

function buildReasoningMemoryTags(params: {
  mode: MinimeReasoningMode;
  runId: string;
}): string {
  return JSON.stringify([
    "source:reasoning",
    `mode:${params.mode}`,
    "critical",
    `run:${params.runId}`,
  ]);
}

function reasoningMemoryPathForCandidate(candidate: string): string {
  const candidateHash = hashSha256(normalizeHashInput(candidate));
  return `${MEMORY_REASONING_PATH_PREFIX}/${candidateHash}.md`;
}

function persistReasoningArtifacts(params: {
  dbModule: MinimeDbModule;
  workspaceId: string;
  runId: string;
  mode: MinimeReasoningMode;
  status: MinimeReasoningStatus;
  createdAt: number;
  outputText: string;
  logger: MinimeModuleContext["logger"];
}): void {
  const outputText = params.outputText.trim();
  if (!outputText) {
    return;
  }

  const repositories = params.dbModule.getRepositories();
  const db = params.dbModule.getDatabase();
  const outputHash = hashSha256(normalizeHashInput(outputText));
  const expiresAt = params.createdAt + REASONING_OUTPUT_TTL_MS;
  const candidates = buildCriticalMemoryCandidates(outputText);
  const tagsJson = buildReasoningMemoryTags({
    mode: params.mode,
    runId: params.runId,
  });

  params.dbModule.withTransaction(() => {
    repositories.reasoning.outputs.insert({
      id: params.runId,
      workspace_id: params.workspaceId,
      mode: params.mode,
      status: params.status,
      output_text: outputText,
      output_hash: outputHash,
      created_at: params.createdAt,
      expires_at: expiresAt,
    });

    for (const candidate of candidates) {
      const memoryPath = reasoningMemoryPathForCandidate(candidate);
      const existing = db
        .prepare("SELECT id, strength FROM memories WHERE workspace_id = ? AND path = ?")
        .get(params.workspaceId, memoryPath) as
        | { id: string; strength: number | null }
        | undefined;

      if (existing) {
        repositories.core.memories.patchById(params.workspaceId, existing.id, {
          text: candidate,
          tags_json: tagsJson,
          strength: resolveNextMemoryStrength(existing.strength),
          updated_at: params.createdAt,
        });
        continue;
      }

      repositories.core.memories.insert({
        id: randomUUID(),
        workspace_id: params.workspaceId,
        path: memoryPath,
        kind: "memory",
        text: candidate,
        tags_json: tagsJson,
        strength: DISTILL_MIN_NEW_STRENGTH,
        created_at: params.createdAt,
        updated_at: params.createdAt,
        last_used_at: null,
      });
    }
  });

  params.logger.debug?.(
    `[minime/reasoning] persisted output ${params.runId} and distilled ${candidates.length} critical memories.`,
  );
}

async function runOpenClawBackend(
  request: MinimeReasoningBackendRequest,
): Promise<MinimeReasoningBackendResult> {
  const idempotencyKey = randomUUID();
  const accepted = await callGateway<{ runId?: string }>({
    method: "agent",
    params: {
      message: request.prompt,
      sessionKey: request.sessionKey,
      idempotencyKey,
      deliver: false,
      channel: "webchat",
      timeout: 0,
    },
    timeoutMs: Math.min(AGENT_ACCEPT_TIMEOUT_MS, request.timeoutMs),
    expectFinal: false,
  });

  const runId = typeof accepted?.runId === "string" ? accepted.runId : idempotencyKey;
  const wait = await callGateway<{ status?: string; error?: string }>({
    method: "agent.wait",
    params: { runId, timeoutMs: request.timeoutMs },
    timeoutMs: request.timeoutMs + AGENT_WAIT_PADDING_MS,
  });

  const waitStatus = typeof wait?.status === "string" ? wait.status : "unknown";
  if (waitStatus === "timeout") {
    throw new MinimeReasoningTimeoutError(
      `OpenClaw backend timed out after ${request.timeoutMs}ms (run ${runId}).`,
    );
  }
  if (waitStatus === "error") {
    const message = typeof wait?.error === "string" ? wait.error : "unknown error";
    throw new Error(`OpenClaw backend returned error for run ${runId}: ${message}`);
  }

  const history = await callGateway<{ messages?: unknown[] }>({
    method: "chat.history",
    params: { sessionKey: request.sessionKey, limit: CHAT_HISTORY_LIMIT },
    timeoutMs: 10_000,
  });
  const messages = Array.isArray(history?.messages) ? history.messages : [];
  const text = extractLastAssistantText(messages);
  if (!text) {
    throw new Error("OpenClaw backend returned no assistant text.");
  }
  return { text };
}

function buildInteractiveFallback(params: {
  goal: string;
  contextPack: MinimeInteractiveContextPack;
}): string {
  const prioritized = [...params.contextPack.openTasks]
    .sort((a, b) => {
      const importantDelta = Number(b.isImportant) - Number(a.isImportant);
      if (importantDelta !== 0) {
        return importantDelta;
      }
      if (a.priority !== b.priority) {
        return a.priority - b.priority;
      }
      const dueA = a.dueAt ?? Number.POSITIVE_INFINITY;
      const dueB = b.dueAt ?? Number.POSITIVE_INFINITY;
      if (dueA !== dueB) {
        return dueA - dueB;
      }
      return b.updatedAt - a.updatedAt;
    })
    .slice(0, 3);

  const actionLines =
    prioritized.length === 0
      ? ["- Review inbox and add one concrete task with /add."]
      : prioritized.map((task, index) => {
          const duePart =
            typeof task.dueAt === "number" ? `, due ${new Date(task.dueAt).toISOString()}` : "";
          return `- ${index + 1}. Focus [${task.idPrefix}] ${task.title} (p${task.priority}${duePart}).`;
        });

  return [
    "Summary: Backend unavailable, using deterministic fallback planning.",
    "Actions:",
    ...actionLines,
    "Notes:",
    `- Goal received: ${params.goal}`,
    `- Timezone: ${params.contextPack.workspace.timezone ?? "UTC"}`,
  ].join("\n");
}

function buildLearningFallback(params: {
  goal: string;
  contextPack: MinimeInteractiveContextPack | MinimeFullWorkspaceContextPack;
}): string {
  const openTasks =
    "openTasks" in params.contextPack
      ? params.contextPack.openTasks
      : params.contextPack.tasks.filter(
          (task) => task.status !== "done" && task.status !== "cancelled",
        );
  const firstTask = openTasks[0];
  return [
    "Summary: Backend unavailable, using deterministic learning fallback.",
    "Actions:",
    firstTask
      ? `- Re-check task [${firstTask.idPrefix}] ${firstTask.title} and record outcome quality explicitly.`
      : "- Record one completed task outcome to keep learning signals fresh.",
    "- Keep the next task estimate conservative and compare planned vs actual.",
    "Notes:",
    `- Goal received: ${params.goal}`,
    "- This fallback does not modify personality weights automatically.",
  ].join("\n");
}

function buildLearningBatchFallback(params: {
  goal: string;
  contextPack: MinimeFullWorkspaceContextPack;
}): string {
  const completedOutcomes = params.contextPack.solutionOutcomes.filter(
    (outcome) => outcome.completed,
  );
  const averageScore =
    completedOutcomes.length === 0
      ? null
      : completedOutcomes.reduce((sum, item) => sum + item.outcomeScore, 0) /
        completedOutcomes.length;
  const scoreText = averageScore === null ? "n/a" : averageScore.toFixed(2);
  return [
    "Summary: Backend unavailable, using deterministic batch-learning fallback.",
    "Actions:",
    "- Keep top recurring successful patterns and retire low-score approaches.",
    "- Schedule one small experiment tomorrow with a tighter estimate.",
    "Notes:",
    `- Goal received: ${params.goal}`,
    `- Completed outcomes sampled: ${completedOutcomes.length}`,
    `- Average outcome score: ${scoreText}`,
  ].join("\n");
}

function buildDeterministicFallback(params: {
  mode: MinimeReasoningMode;
  goal: string;
  contextPack: MinimeReasoningContextPack;
}): string {
  if (params.mode === "interactive" && params.contextPack.scope === "minimal_redacted") {
    return buildInteractiveFallback({
      goal: params.goal,
      contextPack: params.contextPack,
    });
  }
  if (params.mode === "learning-batch" && params.contextPack.scope === "full_workspace") {
    return buildLearningBatchFallback({
      goal: params.goal,
      contextPack: params.contextPack,
    });
  }
  return buildLearningFallback({
    goal: params.goal,
    contextPack: params.contextPack,
  });
}

function toReasoningHistoryRow(row: MinimeReasoningRunRow) {
  return {
    mode: row.mode,
    status: row.status,
    createdAt: row.created_at,
  };
}

function toDecisionSummary(row: MinimeDecisionSnapshotRow): MinimeContextDecision {
  return {
    createdAt: row.created_at,
    taskId: row.task_id ?? null,
  };
}

function toSolutionSummary(row: MinimeSolutionMemoryRow): MinimeContextSolution {
  return {
    source: row.source,
    selectedAt: row.selected_at,
    appliedNow: row.applied_now !== 0,
    confidence: typeof row.selection_confidence === "number" ? row.selection_confidence : 1,
  };
}

function toOutcomeSummary(row: MinimeSolutionOutcomeRow): MinimeContextOutcome {
  return {
    taskId: row.task_id,
    completed: row.completed === 1,
    quality: row.quality ?? "unknown",
    outcomeScore: row.outcome_score,
    recordedAt: row.recorded_at,
  };
}

function buildInteractiveContextPack(params: {
  db: MinimeDbModule;
  workspace: MinimeWorkspaceRow;
  generatedAt: number;
}): MinimeInteractiveContextPack {
  const repos = params.db.getRepositories();
  const tasks = sortTasksForReasoning(
    repos.core.tasks
      .listByWorkspace(params.workspace.id, { limit: 60 })
      .filter(
        (task) => (task.status ?? "todo") === "todo" || (task.status ?? "todo") === "in_progress",
      ),
  )
    .slice(0, 16)
    .map((task) => toContextTask({ task, redact: true }));
  const memories = repos.core.memories
    .listByWorkspace(params.workspace.id, { limit: 16 })
    .map((memory) => toContextMemory({ memory, redact: true }))
    .slice(0, 10);
  const recentEvents = repos.core.events
    .listByWorkspace(params.workspace.id, { limit: 16 })
    .map((event) => toContextEvent(event))
    .slice(0, 12);
  const recentReasoning = repos.reasoning.runs
    .listByWorkspace(params.workspace.id, { limit: 12 })
    .map((row) => toReasoningHistoryRow(row));

  return {
    scope: "minimal_redacted",
    generatedAt: params.generatedAt,
    workspace: toContextWorkspace(params.workspace),
    openTasks: tasks,
    memories,
    recentEvents,
    recentReasoning,
  };
}

function buildFullWorkspaceContextPack(params: {
  db: MinimeDbModule;
  workspace: MinimeWorkspaceRow;
  generatedAt: number;
}): MinimeFullWorkspaceContextPack {
  const repos = params.db.getRepositories();
  const tasks = sortTasksForReasoning(
    repos.core.tasks.listByWorkspace(params.workspace.id, { limit: 220 }),
  )
    .slice(0, 120)
    .map((task) => toContextTask({ task, redact: false }));
  const memories = repos.core.memories
    .listByWorkspace(params.workspace.id, { limit: 120 })
    .slice(0, 80)
    .map((memory) => toContextMemory({ memory, redact: false }));
  const recentEvents = repos.core.events
    .listByWorkspace(params.workspace.id, { limit: 140 })
    .slice(0, 100)
    .map((event) => toContextEvent(event));
  const decisionSnapshots = repos.learning.decisionSnapshots
    .listByWorkspace(params.workspace.id, { limit: 120 })
    .slice(0, 80)
    .map((row) => toDecisionSummary(row));
  const solutionMemories = repos.learning.solutionMemories
    .listByWorkspace(params.workspace.id, { limit: 160 })
    .slice(0, 120)
    .map((row) => toSolutionSummary(row));
  const solutionOutcomes = repos.learning.solutionOutcomes
    .listByWorkspace(params.workspace.id, { limit: 180 })
    .slice(0, 140)
    .map((row) => toOutcomeSummary(row));
  const recentReasoning = repos.reasoning.runs
    .listByWorkspace(params.workspace.id, { limit: 120 })
    .slice(0, 80)
    .map((row) => toReasoningHistoryRow(row));

  return {
    scope: "full_workspace",
    generatedAt: params.generatedAt,
    workspace: toContextWorkspace(params.workspace),
    tasks,
    memories,
    recentEvents,
    decisionSnapshots,
    solutionMemories,
    solutionOutcomes,
    recentReasoning,
  };
}

function buildContextPack(params: {
  db: MinimeDbModule;
  workspace: MinimeWorkspaceRow;
  contextScope: MinimeReasoningContextScope;
  generatedAt: number;
}): MinimeReasoningContextPack {
  if (params.contextScope === "full_workspace") {
    return buildFullWorkspaceContextPack(params);
  }
  return buildInteractiveContextPack(params);
}

export function createMinimeReasoningModule(
  ctx: MinimeModuleContext,
  deps: MinimeReasoningDeps,
): MinimeReasoningModule {
  const now = deps.now;
  const backend: NonNullable<MinimeReasoningDeps["backend"]> = deps.backend ?? runOpenClawBackend;

  const runReasoning = async (request: MinimeReasoningRequest): Promise<MinimeReasoningResult> => {
    const workspaceId = request.workspaceId.trim();
    if (!workspaceId) {
      throw new Error("[minime/reasoning] workspaceId is required.");
    }
    const mode = request.mode;
    const contextScope = resolveContextScope(mode, request.contextScope);
    const goal = normalizeGoal(request.goal);
    const startedAt = nowMs(now);
    const repositories = deps.db.getRepositories();
    const workspace = repositories.core.workspaces.getById(workspaceId);
    if (!workspace) {
      throw new Error(`[minime/reasoning] Workspace not found: ${workspaceId}`);
    }

    const contextPack = buildContextPack({
      db: deps.db,
      workspace,
      contextScope,
      generatedAt: startedAt,
    });
    const timeoutMs = resolveAdaptiveTimeoutMs({ mode, goal, contextPack });
    const runId = randomUUID();
    const sessionKey = buildReasoningSessionKey({ workspaceId, mode, runId });
    const prompt = buildReasoningPrompt({ mode, goal, contextScope, contextPack });

    let status: MinimeReasoningStatus = "success";
    let fallbackUsed = false;
    let backendName: "openclaw" | "fallback" = "openclaw";
    let outputText = "";
    let promptTokens: number | null = null;
    let completionTokens: number | null = null;

    try {
      const backendResult = await backend({
        workspaceId,
        mode,
        goal,
        contextScope,
        timeoutMs,
        sessionKey,
        prompt,
        contextPack,
      });
      outputText = backendResult.text.trim();
      promptTokens =
        typeof backendResult.promptTokens === "number" ? backendResult.promptTokens : null;
      completionTokens =
        typeof backendResult.completionTokens === "number" ? backendResult.completionTokens : null;
      if (!outputText) {
        throw new Error("Backend returned empty reasoning text.");
      }
    } catch (err) {
      fallbackUsed = true;
      backendName = "fallback";
      status = isTimeoutError(err) ? "timeout" : "degraded";
      outputText = buildDeterministicFallback({ mode, goal, contextPack });
      const message = err instanceof Error ? err.message : String(err);
      ctx.logger.warn(`[minime/reasoning] backend failed (${mode}): ${message}`);
    }

    const latencyMs = Math.max(0, nowMs(now) - startedAt);
    const degraded = status !== "success";
    let runPersisted = false;

    try {
      repositories.reasoning.runs.insert({
        id: runId,
        workspace_id: workspaceId,
        mode,
        goal,
        context_scope: contextScope,
        status,
        fallback_used: fallbackUsed ? 1 : 0,
        latency_ms: latencyMs,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        created_at: startedAt,
      });
      runPersisted = true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.logger.warn(`[minime/reasoning] failed to persist run ${runId}: ${message}`);
      if (!outputText) {
        status = "failed";
      }
    }

    if (runPersisted && outputText) {
      try {
        persistReasoningArtifacts({
          dbModule: deps.db,
          workspaceId,
          runId,
          mode,
          status,
          createdAt: startedAt,
          outputText,
          logger: ctx.logger,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.logger.warn(`[minime/reasoning] failed to persist reasoning artifacts ${runId}: ${message}`);
      }
    }

    return {
      runId,
      workspaceId,
      mode,
      contextScope,
      status,
      degraded,
      fallbackUsed,
      timeoutMs,
      latencyMs,
      backend: backendName,
      outputText,
    };
  };

  return {
    id: "reasoning",
    init() {},
    runReasoning,
    runInteractiveReasoning(params) {
      return runReasoning({
        workspaceId: params.workspaceId,
        mode: "interactive",
        goal: params.goal,
        contextScope: "minimal_redacted",
      });
    },
    runLearningReasoning(params) {
      return runReasoning({
        workspaceId: params.workspaceId,
        mode: "learning",
        goal: params.goal,
        contextScope: "minimal_redacted",
      });
    },
    runLearningBatchReasoning(params) {
      return runReasoning({
        workspaceId: params.workspaceId,
        mode: "learning-batch",
        goal: params.goal,
        contextScope: "full_workspace",
      });
    },
  };
}
