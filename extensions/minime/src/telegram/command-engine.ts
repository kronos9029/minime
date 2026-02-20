import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ReplyPayload } from "openclaw/plugin-sdk";
import type { MinimeDbModule } from "../db/index.js";
import type {
  MinimePersonalityProfileRow,
  MinimeTaskRow,
  MinimeWorkspaceRow,
} from "../db/types.js";
import type { MinimeLearningModule } from "../learning/index.js";
import type { MinimeReasoningModule } from "../reasoning/index.js";
import {
  applyTimelineDraftAsActivePlan as applyTimelineDraftAsActivePlanInTimeline,
  buildTimelineDraftFromPlanText as buildTimelineDraftFromPlanTextInTimeline,
  formatClockMinutes as formatClockMinutesInTimeline,
  getLocalClock as getLocalClockInTimeline,
  markTaskTimelineDone as markTaskTimelineDoneInTimeline,
  markTaskTimelineStarted as markTaskTimelineStartedInTimeline,
  parseClockMinutes as parseClockMinutesInTimeline,
  resolveActivePlanForDate as resolveActivePlanForDateInTimeline,
} from "../timeline/service.js";
import type { MinimeTimelineDraft, MinimeTimelineDraftBlock } from "../timeline/service.js";
import type { MinimeModuleContext } from "../types.js";
import { MINIME_DM_ONLY_REJECTION_TEXT, ensureMinimeDmOnly } from "./dm-guard.js";

const TASK_ID_PREFIX_LENGTH = 8;
const MAX_TASKS_PREVIEW = 12;
const MAX_PREFIX_MATCHES = 5;
const MAX_MEMORY_PREVIEW = 12;
const MAX_MEMORY_TEXT_PREVIEW = 180;
const LOCATION_TIMEOUT_MS = 8_000;
const DECISION_OPTION_D_TTL_MS = 20 * 60 * 1000;
const MAX_TELEGRAM_MESSAGE_ID = 2_147_483_647;
const RESCHEDULE_PROPOSAL_TTL_MS = 15 * 60 * 1000;
const TIMELINE_PROPOSAL_HISTORY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TIMELINE_REPLAN_ATTEMPTS = 3;
const DEFAULT_REPLAN_DELAY_THRESHOLD_MINUTES = 20;
const PLAN_REASONING_CACHE_TTL_MS = 90 * 1000;
const MAX_PERSONALITY_HINTS = 6;
const MAX_PERSONALITY_VALUE_LENGTH = 180;
const MIN_TIMELINE_BLOCK_MINUTES = 15;
const DISABLED_READ_ONLY_COMMANDS = new Set<string>(["today", "week", "memory"]);
const DISABLED_BYPASS_COMMANDS = new Set<string>(["forgetme"]);
const DISABLED_COMMAND_BLOCK_TEXT =
  "Mini-Me is disabled. Data-changing commands are blocked. Use /forgetme disable to re-enable or /forgetme delete to remove all data.";

type MinimeRegisteredCommand = Parameters<MinimeModuleContext["api"]["registerCommand"]>[0];
type MinimeCommandContext = Parameters<MinimeRegisteredCommand["handler"]>[0];

type ParsedAddArgs = {
  title: string;
  dueAt?: number;
  priority: number;
  estimateMin?: number;
  tagsJson: string;
};

type ParsedRememberArgs = {
  text: string;
  tagsJson: string;
  strength: number;
};

type ParsedMemoryLookupArgs = {
  query?: string;
  limit: number;
};

type ParsedDecisionArgs = {
  taskPrefix: string;
  choice: "A" | "B" | "C" | "D";
  snapshotId?: string;
};

type ParsedQualityArgs = {
  taskPrefix: string;
  quality: "ok" | "redo" | "unknown";
};

type TaskPrefixResolution =
  | { status: "not_found"; prefix: string }
  | { status: "matched"; prefix: string; task: Pick<MinimeTaskRow, "id" | "title" | "status"> }
  | {
      status: "ambiguous";
      prefix: string;
      matches: Array<Pick<MinimeTaskRow, "id" | "title" | "status">>;
    };

type TimelineRescheduleTrigger = "sudden_task" | "delay_replan";
type TimelinePlanOptionLabel = "A" | "B" | "C";
type TimelineProposalStatus = "pending" | "applied" | "rejected" | "expired" | "failed";

type TimelineDraftOption = {
  option: TimelinePlanOptionLabel;
  title: string;
  outputText: string;
  source: "replan" | "fallback";
  draft: MinimeTimelineDraft;
};

type PendingTimelineRescheduleProposal = {
  id: string;
  workspaceId: string;
  basePlanId: string;
  addedTaskId: string;
  addedTaskTitle: string;
  trigger: TimelineRescheduleTrigger;
  lateByMin?: number;
  outputText: string;
  source: "replan" | "fallback";
  draft: MinimeTimelineDraft;
  draftOptions?: TimelineDraftOption[];
  planGoal?: string;
  attempt: number;
  createdAt: number;
  expiresAt: number;
};

type TimelineRescheduleProposalPayload = {
  kind: "timeline_reschedule_v1";
  basePlanId: string;
  addedTaskId: string;
  addedTaskTitle: string;
  trigger: TimelineRescheduleTrigger;
  lateByMin?: number;
  source: "replan" | "fallback";
  outputText: string;
  draft: MinimeTimelineDraft;
  attempt: number;
};

type TimelinePlanOptionsProposalPayload = {
  kind: "timeline_plan_options_v1";
  basePlanId: string;
  goal: string;
  timezone: string;
  options: TimelineDraftOption[];
  attempt: number;
};

type TimelineProposalPayload = TimelineRescheduleProposalPayload | TimelinePlanOptionsProposalPayload;

type TimelineProposalRecord = {
  id: string;
  workspaceId: string;
  runId: string;
  payload: TimelineProposalPayload;
  status: TimelineProposalStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  appliedAt: number | null;
};

type InteractiveReasoningResult = Awaited<
  ReturnType<MinimeReasoningModule["runInteractiveReasoning"]>
>;

type PlanReasoningCacheEntry = {
  goal: string;
  result: InteractiveReasoningResult;
  cachedAt: number;
};

function nowMs(): number {
  return Date.now();
}

function taskPrefix(taskId: string): string {
  return taskId.slice(0, TASK_ID_PREFIX_LENGTH);
}

function normalizeTaskPrefix(input: string): string | null {
  const normalized = input.trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!/^[a-z0-9-]{1,36}$/.test(normalized)) {
    return null;
  }
  return normalized;
}

function isValidTimezone(timezone: string): boolean {
  try {
    void new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function parseInteger(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return parsed;
}

function parseTelegramMessageId(value: string | undefined): number {
  const parsed = parseInteger(value);
  if (parsed !== null && parsed > 0) {
    return parsed;
  }
  const normalized = (value ?? "").trim();
  if (!normalized) {
    return Math.floor(nowMs() / 1_000);
  }
  let hash = 0;
  for (const char of normalized) {
    hash = (hash * 31 + char.charCodeAt(0)) & 0x7fffffff;
  }
  return Math.max(1, Math.min(MAX_TELEGRAM_MESSAGE_ID, hash));
}

function parseTelegramRouteChatId(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (/^-?\d+$/.test(normalized)) {
    return Number.parseInt(normalized, 10);
  }
  const dmPrefix = "telegram:";
  const groupPrefix = "telegram:group:";
  if (normalized.startsWith(groupPrefix)) {
    const body = normalized.slice(groupPrefix.length);
    const [chatId] = body.split(":");
    return /^-?\d+$/.test(chatId ?? "") ? Number.parseInt(chatId!, 10) : null;
  }
  if (normalized.startsWith(dmPrefix)) {
    const body = normalized.slice(dmPrefix.length);
    const [chatId] = body.split(":");
    return /^-?\d+$/.test(chatId ?? "") ? Number.parseInt(chatId!, 10) : null;
  }
  return null;
}

function parseDueAt(raw: string): number | undefined {
  const normalized = raw.trim();
  if (!normalized) {
    return undefined;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    const parsed = Date.parse(`${normalized}T23:59:00`);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(normalized)) {
    const parsed = Date.parse(`${normalized}:00`);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseAddArgs(rawArgs: string | undefined): ParsedAddArgs | null {
  const tokens = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return null;
  }
  const titleParts: string[] = [];
  const tags: string[] = [];
  let dueRaw: string | undefined;
  let priority = 3;
  let estimateMin: number | undefined;

  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (!token.startsWith("/")) {
      titleParts.push(token);
      index += 1;
      continue;
    }
    const flag = token.toLowerCase();
    if (flag === "/due") {
      const first = tokens[index + 1];
      if (!first) {
        break;
      }
      const second = tokens[index + 2];
      if (second && /^\d{2}:\d{2}$/.test(second)) {
        dueRaw = `${first}T${second}`;
        index += 3;
      } else {
        dueRaw = first;
        index += 2;
      }
      continue;
    }
    if (flag === "/p") {
      const value = parseInteger(tokens[index + 1]);
      if (value !== null && value >= 1 && value <= 4) {
        priority = value;
      }
      index += 2;
      continue;
    }
    if (flag === "/est") {
      const value = parseInteger(tokens[index + 1]);
      if (value !== null && value >= 0) {
        estimateMin = value;
      }
      index += 2;
      continue;
    }
    if (flag === "/tag") {
      const value = tokens[index + 1]?.trim();
      if (value) {
        tags.push(value);
      }
      index += 2;
      continue;
    }
    titleParts.push(token);
    index += 1;
  }

  const title = titleParts.join(" ").trim();
  if (!title) {
    return null;
  }

  return {
    title,
    dueAt: dueRaw ? parseDueAt(dueRaw) : undefined,
    priority,
    estimateMin,
    tagsJson: JSON.stringify(tags),
  };
}

function parseRememberArgs(rawArgs: string | undefined): ParsedRememberArgs | null {
  const tokens = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return null;
  }

  const textParts: string[] = [];
  const tags: string[] = [];
  let strength = 1;

  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (!token.startsWith("/")) {
      textParts.push(token);
      index += 1;
      continue;
    }
    const flag = token.toLowerCase();
    if (flag === "/kind") {
      // Keep backward compatibility with old syntax, but ignore custom kinds.
      index += 2;
      continue;
    }
    if (flag === "/tag") {
      const value = tokens[index + 1]?.trim();
      if (value) {
        tags.push(value);
      }
      index += 2;
      continue;
    }
    if (flag === "/strength") {
      const raw = tokens[index + 1];
      const parsed = typeof raw === "string" ? Number.parseFloat(raw) : Number.NaN;
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 5) {
        strength = parsed;
      }
      index += 2;
      continue;
    }
    textParts.push(token);
    index += 1;
  }

  const text = textParts.join(" ").trim();
  if (!text) {
    return null;
  }

  return {
    text,
    tagsJson: JSON.stringify(tags),
    strength,
  };
}

function parseMemoryLookupArgs(rawArgs: string | undefined): ParsedMemoryLookupArgs {
  const tokens = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
  const queryParts: string[] = [];
  let limit = 8;

  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (!token.startsWith("/")) {
      queryParts.push(token);
      index += 1;
      continue;
    }
    const flag = token.toLowerCase();
    if (flag === "/kind") {
      // Keep backward compatibility with old syntax, but ignore custom kinds.
      index += 2;
      continue;
    }
    if (flag === "/limit") {
      const value = parseInteger(tokens[index + 1]);
      if (value !== null) {
        limit = Math.max(1, Math.min(MAX_MEMORY_PREVIEW, value));
      }
      index += 2;
      continue;
    }
    queryParts.push(token);
    index += 1;
  }

  const query = queryParts.join(" ").trim();
  return {
    ...(query ? { query } : {}),
    limit,
  };
}

function parseDecisionArgs(rawArgs: string | undefined): ParsedDecisionArgs | null {
  const tokens = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) {
    return null;
  }
  const taskPrefix = normalizeTaskPrefix(tokens[0] ?? "");
  const choiceRaw = (tokens[1] ?? "").trim().toUpperCase();
  const choice =
    choiceRaw === "A" || choiceRaw === "B" || choiceRaw === "C" || choiceRaw === "D"
      ? choiceRaw
      : null;
  if (!taskPrefix || !choice) {
    return null;
  }
  const snapshotId = tokens[2]?.trim();
  return snapshotId
    ? {
        taskPrefix,
        choice,
        snapshotId,
      }
    : {
        taskPrefix,
        choice,
      };
}

function parseQualityArgs(rawArgs: string | undefined): ParsedQualityArgs | null {
  const tokens = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) {
    return null;
  }
  const taskPrefix = normalizeTaskPrefix(tokens[0] ?? "");
  const qualityRaw = (tokens[1] ?? "").trim().toLowerCase();
  const quality =
    qualityRaw === "ok" || qualityRaw === "redo" || qualityRaw === "unknown" ? qualityRaw : null;
  if (!taskPrefix || !quality) {
    return null;
  }
  return {
    taskPrefix,
    quality,
  };
}

function buildDecisionOptionTexts(task: MinimeTaskRow): {
  optionA: string;
  optionB: string;
  optionC: string;
} {
  const title = task.title.trim() || "this task";
  return {
    optionA: `Execute the plan exactly as suggested for "${title}".`,
    optionB: `Start with the smallest high-value chunk of "${title}" to build momentum.`,
    optionC: `Start with the highest-impact hard chunk of "${title}" first.`,
  };
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function safeParseJsonObject(value: string | null | undefined): Record<string, unknown> | null {
  const normalized = (value ?? "").trim();
  if (!normalized) {
    return null;
  }
  try {
    const parsed = JSON.parse(normalized);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function stringifyPersonalityValue(value: unknown): string | null {
  if (typeof value === "string") {
    return truncateText(value.replace(/\s+/g, " ").trim(), MAX_PERSONALITY_VALUE_LENGTH);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value.toFixed(2);
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (Array.isArray(value)) {
    const compact = value
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .filter(Boolean)
      .join(", ");
    return compact ? truncateText(compact, MAX_PERSONALITY_VALUE_LENGTH) : null;
  }
  if (value && typeof value === "object") {
    const compact = JSON.stringify(value);
    return compact ? truncateText(compact, MAX_PERSONALITY_VALUE_LENGTH) : null;
  }
  return null;
}

function buildPersonalityHintLines(profile: MinimePersonalityProfileRow | null): string[] {
  if (!profile) {
    return [];
  }
  const hints: string[] = [];

  const weights = safeParseJsonObject(profile.weights_json);
  if (weights) {
    const topWeights = Object.entries(weights)
      .filter(([, value]) => typeof value === "number" && Number.isFinite(value))
      .sort((a, b) => (b[1] as number) - (a[1] as number))
      .slice(0, MAX_PERSONALITY_HINTS);
    for (const [key, value] of topWeights) {
      hints.push(`weight:${key}=${(value as number).toFixed(2)}`);
    }
  }

  const preferences = safeParseJsonObject(profile.preferences_json);
  if (preferences) {
    for (const [key, value] of Object.entries(preferences)) {
      const rendered = stringifyPersonalityValue(value);
      if (rendered) {
        hints.push(`pref:${key}=${rendered}`);
      }
      if (hints.length >= MAX_PERSONALITY_HINTS * 2) {
        break;
      }
    }
  }

  const styleProfile = safeParseJsonObject(profile.style_profile_json);
  if (styleProfile) {
    for (const [key, value] of Object.entries(styleProfile)) {
      const rendered = stringifyPersonalityValue(value);
      if (rendered) {
        hints.push(`style:${key}=${rendered}`);
      }
      if (hints.length >= MAX_PERSONALITY_HINTS * 3) {
        break;
      }
    }
  }

  return hints.slice(0, MAX_PERSONALITY_HINTS * 3);
}

function formatMemoryLine(params: {
  id: string;
  path: string;
  text: string;
  createdAt: number;
  timezone?: string | null;
}): string {
  const prefix = taskPrefix(params.id);
  const createdAt = new Date(params.createdAt).toLocaleString(
    "en-US",
    params.timezone ? { timeZone: params.timezone } : undefined,
  );
  return `- [${prefix}] ${truncateText(params.text, MAX_MEMORY_TEXT_PREVIEW)} | ${params.path} | ${createdAt}`;
}

function formatTaskLine(task: MinimeTaskRow, timezone?: string | null): string {
  const prefix = taskPrefix(task.id);
  const status = task.status ?? "todo";
  const due =
    typeof task.due_at === "number"
      ? new Date(task.due_at).toLocaleString("en-US", timezone ? { timeZone: timezone } : undefined)
      : null;
  const duePart = due ? ` | due ${due}` : "";
  return `- [${prefix}] ${task.title} (${status})${duePart}`;
}

function toDateKey(epochMs: number, timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(epochMs));
}

function plusDaysDateKey(timezone: string, days: number): string {
  const now = nowMs() + days * 24 * 60 * 60 * 1000;
  return toDateKey(now, timezone);
}

function buildLocationKeyboardMarkup(): Record<string, unknown> {
  return {
    keyboard: [
      [{ text: "Share location (one-time)", request_location: true }],
      [{ text: "/timezone cancel" }],
    ],
    resize_keyboard: true,
    one_time_keyboard: true,
  };
}

function readNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function resolveTimezoneFromCoordinates(lat: number, lon: number): Promise<string | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, LOCATION_TIMEOUT_MS);
  try {
    const url = new URL("https://api.open-meteo.com/v1/forecast");
    url.searchParams.set("latitude", String(lat));
    url.searchParams.set("longitude", String(lon));
    url.searchParams.set("current", "temperature_2m");
    url.searchParams.set("timezone", "auto");
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      return null;
    }
    const payload = (await response.json()) as { timezone?: unknown };
    const timezone = readString(payload.timezone);
    if (!timezone || !isValidTimezone(timezone)) {
      return null;
    }
    return timezone;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function buildIdempotencyInfo(params: {
  workspaceId: string;
  messageId?: string;
}): { key: string; source: string } | null {
  const messageId = params.messageId?.trim();
  if (!messageId) {
    return null;
  }
  const isNumeric = /^-?\d+$/.test(messageId);
  const prefix = isNumeric ? "tg:update" : "tg:cb";
  return {
    key: `${prefix}:${params.workspaceId}:${messageId}`,
    source: isNumeric ? "telegram_update" : "telegram_callback",
  };
}

function resolveTaskPrefix(
  db: DatabaseSync,
  workspaceId: string,
  rawPrefix: string,
): TaskPrefixResolution {
  const prefix = normalizeTaskPrefix(rawPrefix);
  if (!prefix) {
    return { status: "not_found", prefix: rawPrefix };
  }
  const rows = db
    .prepare(
      `SELECT id, title, status
       FROM tasks
       WHERE workspace_id = ? AND id LIKE ?
       ORDER BY updated_at DESC
       LIMIT ?`,
    )
    .all(workspaceId, `${prefix}%`, MAX_PREFIX_MATCHES + 1) as Array<
    Pick<MinimeTaskRow, "id" | "title" | "status">
  >;
  if (rows.length === 0) {
    return { status: "not_found", prefix };
  }
  if (rows.length === 1) {
    return { status: "matched", prefix, task: rows[0]! };
  }
  return {
    status: "ambiguous",
    prefix,
    matches: rows.slice(0, MAX_PREFIX_MATCHES),
  };
}

function buildPrefixResolutionError(result: TaskPrefixResolution): ReplyPayload {
  if (result.status === "not_found") {
    return { text: `Task prefix "${result.prefix}" not found.` };
  }
  if (result.status !== "ambiguous") {
    return { text: `Task prefix "${result.prefix}" is already resolved.` };
  }
  const lines = result.matches.map((task) => `- [${taskPrefix(task.id)}] ${task.title}`);
  return {
    text: `Task prefix "${result.prefix}" is ambiguous. Be more specific:\n${lines.join("\n")}`,
  };
}

function listOpenTasks(db: DatabaseSync, workspaceId: string): MinimeTaskRow[] {
  return db
    .prepare(
      `SELECT * FROM tasks
       WHERE workspace_id = ? AND status IN ('todo', 'in_progress')
       ORDER BY is_important DESC, priority ASC, due_at ASC, updated_at DESC
       LIMIT ?`,
    )
    .all(workspaceId, MAX_TASKS_PREVIEW) as MinimeTaskRow[];
}

function buildTaskGoalLines(tasks: MinimeTaskRow[]): string[] {
  return tasks.map((task, index) => {
    const due =
      typeof task.due_at === "number" ? new Date(task.due_at).toISOString() : "unscheduled";
    const important = task.is_important === 1 ? "important" : "normal";
    const estimate = typeof task.estimate_min === "number" ? `${task.estimate_min}m` : "unknown";
    return `${index + 1}. [${taskPrefix(task.id)}] ${task.title} | p${task.priority ?? 3} | ${important} | due ${due} | est ${estimate}`;
  });
}

function buildPersonalityGoalSection(profile: MinimePersonalityProfileRow | null): string[] {
  const hints = buildPersonalityHintLines(profile);
  if (hints.length === 0) {
    return [];
  }
  return ["Personality guidance:", ...hints.map((hint) => `- ${hint}`)];
}

function toTimelineReschedulePayload(
  proposal: PendingTimelineRescheduleProposal,
): TimelineRescheduleProposalPayload {
  return {
    kind: "timeline_reschedule_v1",
    basePlanId: proposal.basePlanId,
    addedTaskId: proposal.addedTaskId,
    addedTaskTitle: proposal.addedTaskTitle,
    trigger: proposal.trigger,
    ...(typeof proposal.lateByMin === "number" ? { lateByMin: proposal.lateByMin } : {}),
    source: proposal.source,
    outputText: proposal.outputText,
    draft: proposal.draft,
    attempt: proposal.attempt,
  };
}

function toTimelinePlanOptionsPayload(params: {
  basePlanId: string;
  goal: string;
  timezone: string;
  options: TimelineDraftOption[];
  attempt: number;
}): TimelinePlanOptionsProposalPayload {
  return {
    kind: "timeline_plan_options_v1",
    basePlanId: params.basePlanId,
    goal: params.goal,
    timezone: params.timezone,
    options: params.options,
    attempt: params.attempt,
  };
}

function normalizeTimelineOptionLabel(value: unknown): TimelinePlanOptionLabel | null {
  if (value === "A" || value === "B" || value === "C") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toUpperCase();
    return normalized === "A" || normalized === "B" || normalized === "C" ? normalized : null;
  }
  return null;
}

function ensureWorkspace(
  dbModule: MinimeDbModule,
  command: MinimeCommandContext,
): MinimeWorkspaceRow | null {
  const repos = dbModule.getRepositories();
  const userId = parseInteger(command.senderId);
  if (userId === null) {
    return null;
  }
  const routeChatId =
    parseTelegramRouteChatId(command.to) ?? parseTelegramRouteChatId(command.from) ?? userId;
  const now = nowMs();
  let workspace = repos.core.workspaces.getByTelegramUserId(userId);
  if (!workspace) {
    const workspaceId = randomUUID();
    repos.core.workspaces.insert({
      id: workspaceId,
      telegram_user_id: userId,
      telegram_chat_id: routeChatId,
      timezone: null,
      tz_source: "default",
      status: "active",
      created_at: now,
      updated_at: now,
      disabled_at: null,
      deleted_at: null,
    });
    workspace = repos.core.workspaces.getById(workspaceId);
  }
  if (!workspace) {
    return null;
  }
  if (workspace.telegram_chat_id !== routeChatId) {
    repos.core.workspaces.patchById(workspace.id, {
      telegram_chat_id: routeChatId,
      updated_at: now,
    });
    workspace = repos.core.workspaces.getById(workspace.id) ?? workspace;
  }
  return workspace;
}

type MinimeCommandHandler = (params: {
  command: MinimeCommandContext;
  workspace: MinimeWorkspaceRow;
  args: string;
}) => Promise<ReplyPayload> | ReplyPayload;

type MinimeCommandEngineDeps = {
  db: MinimeDbModule;
  reasoning: Pick<
    MinimeReasoningModule,
    "runInteractiveReasoning" | "approveActionProposal" | "rejectActionProposal"
  >;
  learning: Pick<
    MinimeLearningModule,
    | "createDecisionSnapshot"
    | "getDecisionSnapshot"
    | "recordDecisionSelection"
    | "createOptionDRequest"
    | "captureOptionDSolution"
    | "recordTaskOutcome"
  >;
};

export function createMinimeCommandEngine(ctx: MinimeModuleContext, deps: MinimeCommandEngineDeps) {
  const dbModule = deps.db;
  const pendingTimezoneByWorkspace = new Set<string>();
  const planReasoningCacheByWorkspace = new Map<string, PlanReasoningCacheEntry>();
  const timelineProposalStoreByWorkspace = new Map<string, Map<string, TimelineProposalRecord>>();

  const getTimelineProposalStore = (workspaceId: string): Map<string, TimelineProposalRecord> => {
    let store = timelineProposalStoreByWorkspace.get(workspaceId);
    if (!store) {
      store = new Map<string, TimelineProposalRecord>();
      timelineProposalStoreByWorkspace.set(workspaceId, store);
    }
    return store;
  };

  const sweepTimelineProposalStore = (workspaceId: string, current: number): void => {
    const store = timelineProposalStoreByWorkspace.get(workspaceId);
    if (!store) {
      return;
    }
    for (const [id, row] of store.entries()) {
      if (row.status === "pending" && row.expiresAt <= current) {
        store.set(id, {
          ...row,
          status: "expired",
          decidedAt: current,
        });
        continue;
      }
      const decidedAt = row.decidedAt ?? row.appliedAt;
      if (decidedAt !== null && current - decidedAt > TIMELINE_PROPOSAL_HISTORY_TTL_MS) {
        store.delete(id);
      }
    }
    if (store.size === 0) {
      timelineProposalStoreByWorkspace.delete(workspaceId);
    }
  };

  const upsertTimelineProposal = (record: TimelineProposalRecord): void => {
    const store = getTimelineProposalStore(record.workspaceId);
    store.set(record.id, record);
  };

  const getTimelineProposal = (
    workspaceId: string,
    proposalId: string,
    current: number,
  ): TimelineProposalRecord | null => {
    sweepTimelineProposalStore(workspaceId, current);
    const store = timelineProposalStoreByWorkspace.get(workspaceId);
    if (!store) {
      return null;
    }
    return store.get(proposalId) ?? null;
  };

  const patchTimelineProposalStatus = (
    workspaceId: string,
    proposalId: string,
    patch: {
      status?: TimelineProposalStatus;
      decidedAt?: number | null;
      appliedAt?: number | null;
    },
  ): TimelineProposalRecord | null => {
    const store = timelineProposalStoreByWorkspace.get(workspaceId);
    if (!store) {
      return null;
    }
    const row = store.get(proposalId);
    if (!row) {
      return null;
    }
    const next: TimelineProposalRecord = {
      ...row,
      ...(patch.status ? { status: patch.status } : {}),
      ...(patch.decidedAt !== undefined ? { decidedAt: patch.decidedAt } : {}),
      ...(patch.appliedAt !== undefined ? { appliedAt: patch.appliedAt } : {}),
    };
    store.set(proposalId, next);
    return next;
  };

  const listPendingTimelineProposals = (
    workspaceId: string,
    current: number,
  ): TimelineProposalRecord[] => {
    sweepTimelineProposalStore(workspaceId, current);
    const store = timelineProposalStoreByWorkspace.get(workspaceId);
    if (!store) {
      return [];
    }
    return [...store.values()].filter((row) => row.status === "pending" && row.expiresAt > current);
  };

  const getPlanReasoningFromCache = (
    workspaceId: string,
    goal: string,
    current: number,
  ): InteractiveReasoningResult | null => {
    const cached = planReasoningCacheByWorkspace.get(workspaceId);
    if (!cached) {
      return null;
    }
    if (cached.goal !== goal) {
      return null;
    }
    if (current - cached.cachedAt > PLAN_REASONING_CACHE_TTL_MS) {
      planReasoningCacheByWorkspace.delete(workspaceId);
      return null;
    }
    return cached.result;
  };

  const setPlanReasoningCache = (
    workspaceId: string,
    goal: string,
    result: InteractiveReasoningResult,
    current: number,
  ): void => {
    planReasoningCacheByWorkspace.set(workspaceId, {
      goal,
      result,
      cachedAt: current,
    });
  };

  const invalidatePlanReasoningCache = (workspaceId: string): void => {
    planReasoningCacheByWorkspace.delete(workspaceId);
  };

  const buildTimelineProposalButtons = (
    proposalId: string,
    options?: { includeToday?: boolean; optionLabels?: TimelinePlanOptionLabel[] },
  ): Array<Array<{ text: string; callback_data: string }>> => {
    const optionLabels = (options?.optionLabels ?? [])
      .map((label) => normalizeTimelineOptionLabel(label))
      .filter((label): label is TimelinePlanOptionLabel => Boolean(label));
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    if (optionLabels.length > 0) {
      rows.push(
        optionLabels.map((label) => ({
          text: `Apply ${label}`,
          callback_data: `/minime_plan_approve ${proposalId} ${label}`,
        })),
      );
      rows.push([{ text: "Reject and replan", callback_data: `/minime_plan_reject ${proposalId}` }]);
    } else {
      rows.push([
        { text: "Approve schedule", callback_data: `/minime_plan_approve ${proposalId}` },
        { text: "Reject and replan", callback_data: `/minime_plan_reject ${proposalId}` },
      ]);
    }
    if (options?.includeToday ?? true) {
      rows.push([{ text: "Today", callback_data: "/today" }]);
    }
    return rows;
  };

  const rejectPendingTimelineProposalsByBasePlan = (params: {
    workspaceId: string;
    basePlanId: string | null;
    keepProposalId: string;
    decidedAt: number;
  }): void => {
    const basePlanId = params.basePlanId?.trim() ?? "";
    if (!basePlanId) {
      return;
    }
    const pendingRows = listPendingTimelineProposals(params.workspaceId, params.decidedAt).filter(
      (row) => row.id !== params.keepProposalId,
    );
    for (const row of pendingRows) {
      if (row.payload.basePlanId !== basePlanId) {
        continue;
      }
      patchTimelineProposalStatus(params.workspaceId, row.id, {
        status: "rejected",
        decidedAt: params.decidedAt,
      });
    }
  };

  const renderTimelineDraftAsOptionText = (params: {
    option: TimelinePlanOptionLabel;
    title: string;
    draft: MinimeTimelineDraft;
  }): string => {
    const actionLines = params.draft.blocks.map(
      (block) => `- ${block.startLocal}-${block.endLocal} ${block.title}`,
    );
    return [
      `Summary: Option ${params.option} - ${params.title}.`,
      "Actions:",
      ...(actionLines.length > 0 ? actionLines : ["- No actions available."]),
      "Notes:",
      `- Generated for ${params.draft.dateLocal} (${params.draft.timezone}).`,
    ].join("\n");
  };

  const reshapeTimelineDraft = (
    baseDraft: MinimeTimelineDraft,
    params: { durationScale: number; gapMin: number },
  ): MinimeTimelineDraft => {
    if (baseDraft.blocks.length === 0) {
      return baseDraft;
    }
    const firstStart =
      parseClockMinutesInTimeline(baseDraft.blocks[0]?.startLocal) ??
      parseClockMinutesInTimeline("09:00") ??
      9 * 60;
    let cursor = firstStart;
    const blocks: MinimeTimelineDraftBlock[] = baseDraft.blocks.map((block, index) => {
      const startRaw = parseClockMinutesInTimeline(block.startLocal);
      const endRaw = parseClockMinutesInTimeline(block.endLocal);
      const rawDuration =
        startRaw !== null && endRaw !== null && endRaw > startRaw
          ? endRaw - startRaw
          : MIN_TIMELINE_BLOCK_MINUTES;
      const scaledDuration = Math.max(
        MIN_TIMELINE_BLOCK_MINUTES,
        Math.round(rawDuration * params.durationScale),
      );
      const startMin = index === 0 ? firstStart : cursor + params.gapMin;
      const safeStart = Math.max(0, Math.min(23 * 60 + 44, startMin));
      const safeEnd = Math.max(
        safeStart + MIN_TIMELINE_BLOCK_MINUTES,
        Math.min(23 * 60 + 59, safeStart + scaledDuration),
      );
      cursor = safeEnd;
      return {
        ...block,
        startLocal: formatClockMinutesInTimeline(safeStart),
        endLocal: formatClockMinutesInTimeline(safeEnd),
        priorityRank: index + 1,
      };
    });
    return {
      ...baseDraft,
      blocks,
    };
  };

  const buildDailyTimelineOptions = (params: {
    draft: MinimeTimelineDraft;
    outputText: string;
    source: "replan" | "fallback";
  }): TimelineDraftOption[] => {
    const optionA: TimelineDraftOption = {
      option: "A",
      title: "balanced",
      outputText: params.outputText.trim()
        ? params.outputText
        : renderTimelineDraftAsOptionText({
            option: "A",
            title: "balanced",
            draft: params.draft,
          }),
      source: params.source,
      draft: params.draft,
    };
    const optionBDraft = reshapeTimelineDraft(params.draft, {
      durationScale: 0.85,
      gapMin: 5,
    });
    const optionCDraft = reshapeTimelineDraft(params.draft, {
      durationScale: 1.15,
      gapMin: 10,
    });
    const optionB: TimelineDraftOption = {
      option: "B",
      title: "focused",
      outputText: renderTimelineDraftAsOptionText({
        option: "B",
        title: "focused",
        draft: optionBDraft,
      }),
      source: params.source,
      draft: optionBDraft,
    };
    const optionC: TimelineDraftOption = {
      option: "C",
      title: "buffered",
      outputText: renderTimelineDraftAsOptionText({
        option: "C",
        title: "buffered",
        draft: optionCDraft,
      }),
      source: params.source,
      draft: optionCDraft,
    };
    return [optionA, optionB, optionC];
  };

  const formatTimelineOptionListText = (
    options: TimelineDraftOption[],
    attempt: number,
    heading = "Plan options",
  ): string => {
    const sections = options.map((option) =>
      [`Option ${option.option} (${option.title}):`, option.outputText].join("\n"),
    );
    return [
      `${heading} (attempt ${attempt}):`,
      "",
      ...sections.flatMap((section, index) => (index > 0 ? ["", section] : [section])),
      "",
      "Select one option to apply. Only the selected option will be saved to timeline tables.",
    ].join("\n");
  };

  const createTimelinePlanOptionsProposal = (params: {
    workspace: MinimeWorkspaceRow;
    basePlanId: string;
    goal: string;
    reasoning: InteractiveReasoningResult;
    draft: MinimeTimelineDraft;
    attempt: number;
    createdAt: number;
  }): PendingTimelineRescheduleProposal => {
    const options = buildDailyTimelineOptions({
      draft: params.draft,
      outputText: params.reasoning.outputText,
      source: params.reasoning.degraded ? "fallback" : "replan",
    });
    const proposal: PendingTimelineRescheduleProposal = {
      id: randomUUID(),
      workspaceId: params.workspace.id,
      basePlanId: params.basePlanId,
      addedTaskId: "daily-plan",
      addedTaskTitle: "Daily planning options",
      trigger: "sudden_task",
      outputText: options[0]?.outputText ?? params.reasoning.outputText,
      source: params.reasoning.degraded ? "fallback" : "replan",
      draft: options[0]?.draft ?? params.draft,
      draftOptions: options,
      planGoal: params.goal,
      attempt: params.attempt,
      createdAt: params.createdAt,
      expiresAt: params.createdAt + RESCHEDULE_PROPOSAL_TTL_MS,
    };
    const payload = toTimelinePlanOptionsPayload({
      basePlanId: proposal.basePlanId,
      goal: params.goal,
      timezone: params.workspace.timezone ?? "UTC",
      options,
      attempt: params.attempt,
    });
    const reasoningRuns = dbModule.getRepositories().reasoning.runs;
    if (!reasoningRuns.getById(params.workspace.id, params.reasoning.runId)) {
      reasoningRuns.insert({
        id: params.reasoning.runId,
        workspace_id: params.workspace.id,
        mode: "interactive",
        goal: params.goal,
        context_scope: "minimal_redacted",
        status: params.reasoning.degraded ? "degraded" : "success",
        fallback_used: params.reasoning.fallbackUsed ? 1 : 0,
        latency_ms: typeof params.reasoning.latencyMs === "number" ? params.reasoning.latencyMs : null,
        prompt_tokens: null,
        completion_tokens: null,
        created_at: params.createdAt,
      });
    }
    upsertTimelineProposal({
      id: proposal.id,
      workspaceId: proposal.workspaceId,
      runId: params.reasoning.runId,
      payload,
      status: "pending",
      createdAt: proposal.createdAt,
      expiresAt: proposal.expiresAt,
      decidedAt: null,
      appliedAt: null,
    });
    return proposal;
  };

  const createTimelineRescheduleProposal = async (params: {
    workspace: MinimeWorkspaceRow;
    basePlanId: string;
    addedTask: MinimeTaskRow;
    tasks: MinimeTaskRow[];
    attempt: number;
    trigger: TimelineRescheduleTrigger;
    lateByMin?: number;
    rejectedProposalId?: string;
    persistProposal?: boolean;
  }): Promise<PendingTimelineRescheduleProposal | null> => {
    const timezone = params.workspace.timezone ?? "UTC";
    const current = nowMs();
    const localClock = getLocalClockInTimeline(timezone, current);
    const profile = dbModule
      .getRepositories()
      .core.personalityProfiles.getByWorkspace(params.workspace.id);
    const personalitySection = buildPersonalityGoalSection(profile);
    const taskLines = buildTaskGoalLines(params.tasks);
    const rejectionHint = params.rejectedProposalId
      ? `The user rejected proposal ${params.rejectedProposalId}. Build a meaningfully different alternative.`
      : "";
    const triggerLines =
      params.trigger === "delay_replan"
        ? [
            `Re-plan today's remaining schedule in timezone ${timezone}.`,
            `Current local time: ${formatClockMinutesInTimeline(localClock.minutes)}.`,
            `Delay trigger task: [${taskPrefix(params.addedTask.id)}] ${params.addedTask.title}.`,
            typeof params.lateByMin === "number"
              ? `Delay amount: ${params.lateByMin} minutes.`
              : "",
            rejectionHint,
            "Keep the day realistic and practical. Preserve fixed constraints if present.",
          ]
        : [
            `Reschedule today's plan in timezone ${timezone}.`,
            `Current local time: ${formatClockMinutesInTimeline(localClock.minutes)}.`,
            `New sudden task: [${taskPrefix(params.addedTask.id)}] ${params.addedTask.title}.`,
            rejectionHint,
            "Keep the day realistic and practical. Preserve fixed constraints if present.",
          ];
    const goal = [...triggerLines, ...personalitySection, "Open tasks:", ...taskLines]
      .filter(Boolean)
      .join("\n");
    const reasoning = await deps.reasoning.runInteractiveReasoning({
      workspaceId: params.workspace.id,
      goal,
    });
    const draft = buildTimelineDraftFromPlanTextInTimeline({
      dbModule,
      workspace: params.workspace,
      tasks: params.tasks,
      outputText: reasoning.outputText,
      createdAt: current,
    });
    if (!draft) {
      return null;
    }
    const proposalId = randomUUID();
    const proposal: PendingTimelineRescheduleProposal = {
      id: proposalId,
      workspaceId: params.workspace.id,
      basePlanId: params.basePlanId,
      addedTaskId: params.addedTask.id,
      addedTaskTitle: params.addedTask.title,
      trigger: params.trigger,
      ...(typeof params.lateByMin === "number" ? { lateByMin: params.lateByMin } : {}),
      outputText: reasoning.outputText,
      source: reasoning.degraded ? "fallback" : "replan",
      draft,
      attempt: params.attempt,
      createdAt: current,
      expiresAt: current + RESCHEDULE_PROPOSAL_TTL_MS,
    };
    const reasoningRuns = dbModule.getRepositories().reasoning.runs;
    if (!reasoningRuns.getById(params.workspace.id, reasoning.runId)) {
      reasoningRuns.insert({
        id: reasoning.runId,
        workspace_id: params.workspace.id,
        mode: "interactive",
        goal,
        context_scope: "minimal_redacted",
        status: reasoning.degraded ? "degraded" : "success",
        fallback_used: reasoning.fallbackUsed ? 1 : 0,
        latency_ms: typeof reasoning.latencyMs === "number" ? reasoning.latencyMs : null,
        prompt_tokens: null,
        completion_tokens: null,
        created_at: current,
      });
    }
    if (params.persistProposal !== false) {
      upsertTimelineProposal({
        id: proposal.id,
        workspaceId: proposal.workspaceId,
        runId: reasoning.runId,
        payload: toTimelineReschedulePayload(proposal),
        status: "pending",
        createdAt: proposal.createdAt,
        expiresAt: proposal.expiresAt,
        decidedAt: null,
        appliedAt: null,
      });
    }
    return proposal;
  };

  const withGuards = (
    name: string,
    handler: MinimeCommandHandler,
  ): MinimeRegisteredCommand["handler"] => {
    return async (command) => {
      const dmGuard = ensureMinimeDmOnly({
        channel: command.channel,
        from: command.from,
        to: command.to,
      });
      if (!dmGuard.ok) {
        return { text: MINIME_DM_ONLY_REJECTION_TEXT };
      }
      const workspace = ensureWorkspace(dbModule, command);
      if (!workspace) {
        return { text: "Cannot resolve Telegram workspace context for this command." };
      }

      const normalizedCommandName = name.trim().toLowerCase();
      const workspaceDisabled = workspace.status === "disabled";
      if (
        workspaceDisabled &&
        !DISABLED_READ_ONLY_COMMANDS.has(normalizedCommandName) &&
        !DISABLED_BYPASS_COMMANDS.has(normalizedCommandName)
      ) {
        return { text: DISABLED_COMMAND_BLOCK_TEXT };
      }

      const shouldTrackIdempotency =
        !workspaceDisabled || DISABLED_BYPASS_COMMANDS.has(normalizedCommandName);

      const idempotency = buildIdempotencyInfo({
        workspaceId: workspace.id,
        messageId: command.messageId,
      });
      if (idempotency && shouldTrackIdempotency) {
        const repos = dbModule.getRepositories();
        if (repos.core.idempotency.exists(workspace.id, idempotency.key)) {
          return {};
        }
        repos.core.idempotency.upsert({
          key: idempotency.key,
          workspace_id: workspace.id,
          source: idempotency.source,
          created_at: nowMs(),
        });
      }

      const args = command.args?.trim() ?? "";
      try {
        return await handler({ command, workspace, args });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.logger.error(`[minime] /${name} failed: ${message}`);
        return { text: "Mini-Me command failed. Please try again." };
      }
    };
  };

  const addCommand: MinimeRegisteredCommand = {
    name: "add",
    description:
      "Create a task. Example: /add Finish report /due 2026-02-20 /p 1 /est 90 /tag work",
    acceptsArgs: true,
    handler: withGuards("add", async ({ workspace, args }) => {
      const parsed = parseAddArgs(args);
      if (!parsed) {
        return {
          text: "Usage: /add <title> [/due YYYY-MM-DD|ISO] [/p 1..4] [/est minutes] [/tag value]",
        };
      }
      const taskId = randomUUID();
      const now = nowMs();
      dbModule.getRepositories().core.tasks.insert({
        id: taskId,
        workspace_id: workspace.id,
        title: parsed.title,
        due_at: parsed.dueAt ?? null,
        priority: parsed.priority,
        estimate_min: parsed.estimateMin ?? null,
        tags_json: parsed.tagsJson,
        status: "todo",
        created_at: now,
        updated_at: now,
      });
      invalidatePlanReasoningCache(workspace.id);
      const shortId = taskPrefix(taskId);
      const baseReply: ReplyPayload = {
        text: `Added task [${shortId}] ${parsed.title}`,
        channelData: {
          telegram: {
            buttons: [[{ text: "Start now", callback_data: `/start ${shortId}` }]],
          },
        },
      };

      const timezone = workspace.timezone ?? "UTC";
      const local = getLocalClockInTimeline(timezone, now);
      const activePlan = resolveActivePlanForDateInTimeline(
        dbModule,
        workspace.id,
        local.dateLocal,
      );
      if (!activePlan) {
        return baseReply;
      }

      const addedTask = dbModule.getRepositories().core.tasks.getById(workspace.id, taskId);
      if (!addedTask) {
        return baseReply;
      }
      const openTasks = listOpenTasks(dbModule.getDatabase(), workspace.id).slice(
        0,
        MAX_TASKS_PREVIEW,
      );
      if (openTasks.length === 0) {
        return baseReply;
      }

      const existingPendingTimelineProposal = listPendingTimelineProposals(workspace.id, now).find(
        (row) =>
          row.payload.kind === "timeline_reschedule_v1" &&
          row.payload.basePlanId === activePlan.id &&
          row.payload.addedTaskId === taskId,
      );
      if (existingPendingTimelineProposal) {
        const payload = existingPendingTimelineProposal.payload;
        if (payload.kind === "timeline_reschedule_v1") {
          return {
            text: [
              `Added task [${shortId}] ${parsed.title}.`,
              "",
              `Pending schedule proposal already exists (attempt ${payload.attempt}):`,
              payload.outputText,
              "",
              "Approve to apply this schedule update, or reject to generate another alternative.",
            ].join("\n"),
            channelData: {
              telegram: {
                buttons: buildTimelineProposalButtons(existingPendingTimelineProposal.id),
              },
            },
          };
        }
      }

      try {
        const proposal = await createTimelineRescheduleProposal({
          workspace,
          basePlanId: activePlan.id,
          addedTask,
          tasks: openTasks,
          attempt: 1,
          trigger: "sudden_task",
        });
        if (!proposal) {
          return {
            ...baseReply,
            text: `${baseReply.text}\n\nNo reschedule proposal could be generated right now.`,
          };
        }
        const sourceNote =
          proposal.source === "fallback" ? "\n[Reschedule used degraded fallback reasoning.]" : "";
        return {
          text: [
            `Added task [${shortId}] ${parsed.title}.`,
            "",
            `Proposed schedule update (attempt ${proposal.attempt}):`,
            proposal.outputText,
            sourceNote,
            "",
            "Approve to apply this schedule update, or reject to generate another alternative.",
          ]
            .filter(Boolean)
            .join("\n"),
          channelData: {
            telegram: {
              buttons: buildTimelineProposalButtons(proposal.id),
            },
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.logger.warn(
          `[minime] failed to generate reschedule proposal after /add ${taskId}: ${message}`,
        );
        return baseReply;
      }
    }),
  };

  const applyTimelineProposalCommand: MinimeRegisteredCommand = {
    name: "minime_plan_approve",
    description: "Internal Mini-Me command for schedule proposal approval",
    acceptsArgs: true,
    handler: withGuards("minime_plan_approve", ({ workspace, args }) => {
      const parts = args
        .trim()
        .split(/\s+/)
        .map((part) => part.trim())
        .filter(Boolean);
      const proposalId = parts[0] ?? "";
      const selectedOption = normalizeTimelineOptionLabel(parts[1]);
      if (!proposalId) {
        return { text: "Missing schedule proposal id." };
      }
      const now = nowMs();
      const proposal = getTimelineProposal(workspace.id, proposalId, now);
      if (!proposal) {
        return { text: "Schedule proposal not found. Please run /add or /plan again." };
      }
      if (proposal.status === "applied") {
        return { text: "This schedule proposal was already applied." };
      }
      if (proposal.status === "rejected") {
        return { text: "This schedule proposal was already rejected." };
      }
      if (proposal.status === "expired") {
        return { text: "Schedule proposal expired. Please generate a new one." };
      }
      if (proposal.status !== "pending") {
        return { text: "Schedule proposal is no longer actionable. Please generate a new one." };
      }
      if (proposal.expiresAt <= now) {
        patchTimelineProposalStatus(workspace.id, proposalId, {
          status: "expired",
          decidedAt: now,
        });
        return { text: "Schedule proposal expired. Please generate a new one." };
      }
      const payload = proposal.payload;

      if (payload.kind === "timeline_plan_options_v1") {
        const referenceDraftDate = payload.options[0]?.draft.dateLocal;
        if (payload.basePlanId && referenceDraftDate) {
          const activePlan = resolveActivePlanForDateInTimeline(
            dbModule,
            workspace.id,
            referenceDraftDate,
          );
          if (activePlan && activePlan.id !== payload.basePlanId) {
            patchTimelineProposalStatus(workspace.id, proposalId, {
              status: "rejected",
              decidedAt: now,
            });
            return {
              text: "This plan proposal is stale because your active plan already changed. Please run /plan again.",
            };
          }
        }
        const option =
          (selectedOption
            ? payload.options.find((entry) => entry.option === selectedOption)
            : payload.options[0]) ?? null;
        if (!option) {
          return { text: "Invalid plan option. Choose A, B, or C." };
        }
        const applied = applyTimelineDraftAsActivePlanInTimeline({
          dbModule,
          workspaceId: workspace.id,
          source: option.source === "fallback" ? "fallback" : "initial",
          draft: option.draft,
          createdAt: now,
        });
        dbModule.getRepositories().timeline.plans.patchById(workspace.id, applied.planId, {
          selected_option: option.option,
        });
        invalidatePlanReasoningCache(workspace.id);
        patchTimelineProposalStatus(workspace.id, proposalId, {
          status: "applied",
          decidedAt: now,
          appliedAt: now,
        });
        const oldPlanId = applied.supersededPlanId ?? payload.basePlanId;
        rejectPendingTimelineProposalsByBasePlan({
          workspaceId: workspace.id,
          basePlanId: oldPlanId,
          keepProposalId: proposalId,
          decidedAt: now,
        });
        if (oldPlanId) {
          try {
            dbModule.getRepositories().timeline.replans.insert({
              id: randomUUID(),
              workspace_id: workspace.id,
              old_plan_id: oldPlanId,
              new_plan_id: applied.planId,
              trigger: "manual",
              delay_min: null,
              created_at: now,
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            ctx.logger.warn(`[minime] failed to write timeline_replans on plan apply: ${message}`);
          }
        }
        return {
          text: `Applied option ${option.option} with ${applied.blockCount} block(s) for ${applied.dateLocal}.`,
          channelData: {
            telegram: {
              buttons: [[{ text: "Today", callback_data: "/today" }]],
            },
          },
        };
      }

      if (payload.basePlanId) {
        const activePlan = resolveActivePlanForDateInTimeline(
          dbModule,
          workspace.id,
          payload.draft.dateLocal,
        );
        if (activePlan && activePlan.id !== payload.basePlanId) {
          patchTimelineProposalStatus(workspace.id, proposalId, {
            status: "rejected",
            decidedAt: now,
          });
          return {
            text: "This schedule proposal is stale because your active plan already changed. Please run /plan or /add again.",
          };
        }
      }

      const applied = applyTimelineDraftAsActivePlanInTimeline({
        dbModule,
        workspaceId: workspace.id,
        source: payload.source,
        draft: payload.draft,
        createdAt: now,
      });
      invalidatePlanReasoningCache(workspace.id);
      patchTimelineProposalStatus(workspace.id, proposalId, {
        status: "applied",
        decidedAt: now,
        appliedAt: now,
      });
      const oldPlanId = applied.supersededPlanId ?? payload.basePlanId;
      rejectPendingTimelineProposalsByBasePlan({
        workspaceId: workspace.id,
        basePlanId: oldPlanId,
        keepProposalId: proposalId,
        decidedAt: now,
      });
      try {
        dbModule.getRepositories().timeline.replans.insert({
          id: randomUUID(),
          workspace_id: workspace.id,
          old_plan_id: oldPlanId,
          new_plan_id: applied.planId,
          trigger: payload.trigger === "delay_replan" ? "delay" : "conflict",
          delay_min: null,
          created_at: now,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.logger.warn(`[minime] failed to write timeline_replans on approve: ${message}`);
      }
      return {
        text: `Applied schedule update with ${applied.blockCount} block(s) for ${applied.dateLocal}.`,
        channelData: {
          telegram: {
            buttons: [[{ text: "Today", callback_data: "/today" }]],
          },
        },
      };
    }),
  };

  const rejectTimelineProposalCommand: MinimeRegisteredCommand = {
    name: "minime_plan_reject",
    description: "Internal Mini-Me command for schedule proposal rejection",
    acceptsArgs: true,
    handler: withGuards("minime_plan_reject", async ({ workspace, args }) => {
      const proposalId = args.trim();
      if (!proposalId) {
        return { text: "Missing schedule proposal id." };
      }
      const now = nowMs();
      const proposal = getTimelineProposal(workspace.id, proposalId, now);
      if (!proposal) {
        return { text: "Schedule proposal not found. Please run /add or /plan again." };
      }
      if (proposal.status === "applied") {
        return { text: "This schedule proposal was already applied." };
      }
      if (proposal.status === "rejected") {
        return { text: "This schedule proposal was already rejected." };
      }
      if (proposal.status === "expired") {
        return { text: "Schedule proposal expired. Please generate a new one." };
      }
      if (proposal.status !== "pending") {
        return { text: "Schedule proposal is no longer actionable. Please generate a new one." };
      }
      if (proposal.expiresAt <= now) {
        patchTimelineProposalStatus(workspace.id, proposalId, {
          status: "expired",
          decidedAt: now,
        });
        return { text: "Schedule proposal expired. Please generate a new one." };
      }
      patchTimelineProposalStatus(workspace.id, proposalId, {
        status: "rejected",
        decidedAt: now,
      });
      const payload = proposal.payload;

      if (payload.kind === "timeline_plan_options_v1") {
        if (payload.attempt >= MAX_TIMELINE_REPLAN_ATTEMPTS) {
          return {
            text: `Reached ${MAX_TIMELINE_REPLAN_ATTEMPTS} alternatives. Please update constraints and run /plan again.`,
          };
        }
        const tasks = listOpenTasks(dbModule.getDatabase(), workspace.id).slice(0, MAX_TASKS_PREVIEW);
        if (!payload.goal || tasks.length === 0) {
          return { text: "Cannot generate another plan option set right now. Please run /plan." };
        }
        const regeneratedGoal = [
          payload.goal,
          `The user rejected proposal ${proposalId}. Build a meaningfully different schedule.`,
        ].join("\n");
        try {
          const reasoning = await deps.reasoning.runInteractiveReasoning({
            workspaceId: workspace.id,
            goal: regeneratedGoal,
          });
          const draft = buildTimelineDraftFromPlanTextInTimeline({
            dbModule,
            workspace,
            tasks,
            outputText: reasoning.outputText,
            createdAt: now,
          });
          if (!draft) {
            return { text: "Could not generate a new plan option set. Please run /plan again." };
          }
          const nextProposal = createTimelinePlanOptionsProposal({
            workspace,
            basePlanId: payload.basePlanId,
            goal: payload.goal,
            reasoning,
            draft,
            attempt: payload.attempt + 1,
            createdAt: now,
          });
          const options = nextProposal.draftOptions ?? [];
          return {
            text: [
              "Previous plan option set rejected.",
              "",
              formatTimelineOptionListText(options, nextProposal.attempt, "New plan options"),
            ].join("\n"),
            channelData: {
              telegram: {
                buttons: buildTimelineProposalButtons(nextProposal.id, {
                  optionLabels: options.map((entry) => entry.option),
                }),
              },
            },
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          ctx.logger.warn(`[minime] failed to regenerate plan options: ${message}`);
          return { text: "Failed to generate another plan option set. Please run /plan." };
        }
      }

      const activePlan = dbModule
        .getRepositories()
        .timeline.plans.getById(workspace.id, payload.basePlanId);
      const tasks = listOpenTasks(dbModule.getDatabase(), workspace.id).slice(0, MAX_TASKS_PREVIEW);
      const addedTask = dbModule
        .getRepositories()
        .core.tasks.getById(workspace.id, payload.addedTaskId);
      if (!activePlan || !addedTask || tasks.length === 0) {
        return { text: "Cannot generate another schedule proposal right now. Please run /plan." };
      }
      if (payload.attempt >= MAX_TIMELINE_REPLAN_ATTEMPTS) {
        return {
          text: `Reached ${MAX_TIMELINE_REPLAN_ATTEMPTS} alternatives. Please update constraints and run /plan again.`,
        };
      }

      try {
        const nextProposal = await createTimelineRescheduleProposal({
          workspace,
          basePlanId: activePlan.id,
          addedTask,
          tasks,
          attempt: payload.attempt + 1,
          trigger: payload.trigger,
          ...(typeof payload.lateByMin === "number" ? { lateByMin: payload.lateByMin } : {}),
          rejectedProposalId: proposalId,
        });
        if (!nextProposal) {
          return { text: "Could not generate a new schedule alternative. Please run /plan." };
        }
        const sourceNote =
          nextProposal.source === "fallback"
            ? "\n[Alternative used degraded fallback reasoning.]"
            : "";
        return {
          text: [
            `Previous schedule proposal rejected.`,
            "",
            `New schedule update (attempt ${nextProposal.attempt}):`,
            nextProposal.outputText,
            sourceNote,
            "",
            "Approve to apply, or reject again to generate another alternative.",
          ]
            .filter(Boolean)
            .join("\n"),
          channelData: {
            telegram: {
              buttons: buildTimelineProposalButtons(nextProposal.id),
            },
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.logger.warn(`[minime] failed to regenerate schedule proposal: ${message}`);
        return { text: "Failed to generate another schedule proposal. Please run /plan." };
      }
    }),
  };

  const todayCommand: MinimeRegisteredCommand = {
    name: "today",
    description: "List today's tasks",
    acceptsArgs: false,
    handler: withGuards("today", ({ workspace }) => {
      const timezone = workspace.timezone ?? "UTC";
      const todayKey = plusDaysDateKey(timezone, 0);
      const tasks = listOpenTasks(dbModule.getDatabase(), workspace.id);
      const selected = tasks.filter((task) => {
        if (task.status === "in_progress") {
          return true;
        }
        if (typeof task.due_at !== "number") {
          return false;
        }
        return toDateKey(task.due_at, timezone) === todayKey;
      });
      const view = (selected.length > 0 ? selected : tasks).slice(0, MAX_TASKS_PREVIEW);
      if (view.length === 0) {
        return { text: "No active tasks for today." };
      }
      const lines = view.map((task) => formatTaskLine(task, workspace.timezone));
      return {
        text: `Today (${timezone})\n${lines.join("\n")}`,
      };
    }),
  };

  const weekCommand: MinimeRegisteredCommand = {
    name: "week",
    description: "List tasks due this week",
    acceptsArgs: false,
    handler: withGuards("week", ({ workspace }) => {
      const timezone = workspace.timezone ?? "UTC";
      const start = plusDaysDateKey(timezone, 0);
      const end = plusDaysDateKey(timezone, 6);
      const tasks = listOpenTasks(dbModule.getDatabase(), workspace.id).filter(
        (task) => typeof task.due_at === "number",
      );
      const weekly = tasks.filter((task) => {
        const dueKey = toDateKey(task.due_at!, timezone);
        return dueKey >= start && dueKey <= end;
      });
      if (weekly.length === 0) {
        return { text: "No tasks due in the next 7 days." };
      }
      const lines = weekly.map((task) => formatTaskLine(task, workspace.timezone));
      return {
        text: `Week (${timezone})\n${lines.join("\n")}`,
      };
    }),
  };

  const planCommand: MinimeRegisteredCommand = {
    name: "plan",
    description: "Generate a daily execution plan from reasoning orchestrator",
    acceptsArgs: true,
    handler: withGuards("plan", async ({ workspace, command, args }) => {
      const userBrief = args.trim();
      const tasks = listOpenTasks(dbModule.getDatabase(), workspace.id).slice(0, 8);
      if (!userBrief && tasks.length === 0) {
        return {
          text: "No open tasks to plan. Provide a day brief with /plan <your day constraints> or add tasks first with /add.",
        };
      }
      const profile = dbModule
        .getRepositories()
        .core.personalityProfiles.getByWorkspace(workspace.id);
      const personalitySection = buildPersonalityGoalSection(profile);
      const goalLines = buildTaskGoalLines(tasks);
      const goal = [
        `Create a practical plan for today in timezone ${workspace.timezone ?? "UTC"}.`,
        "Prioritize in-progress, urgent, and important tasks.",
        userBrief ? `User day brief: ${userBrief}` : "",
        ...personalitySection,
        tasks.length > 0
          ? "Open tasks:\n" + goalLines.join("\n")
          : "No pre-created open tasks. Build plan from user day brief only.",
      ].join("\n");
      const current = nowMs();
      const timezone = workspace.timezone ?? "UTC";
      const local = getLocalClockInTimeline(timezone, current);
      const activePlan = resolveActivePlanForDateInTimeline(dbModule, workspace.id, local.dateLocal);

      const existingPendingPlanProposal = listPendingTimelineProposals(workspace.id, current).find(
        (row) => row.payload.kind === "timeline_plan_options_v1" && row.payload.goal === goal,
      );
      const existingPendingPlanPayload = existingPendingPlanProposal?.payload ?? null;

      let reasoning: InteractiveReasoningResult | null = null;
      let timelineProposal: PendingTimelineRescheduleProposal | null = null;
      if (existingPendingPlanPayload?.kind === "timeline_plan_options_v1" && existingPendingPlanProposal) {
        timelineProposal = {
          id: existingPendingPlanProposal.id,
          workspaceId: workspace.id,
          basePlanId: existingPendingPlanPayload.basePlanId,
          addedTaskId: "daily-plan",
          addedTaskTitle: "Daily planning options",
          trigger: "sudden_task",
          outputText: existingPendingPlanPayload.options[0]?.outputText ?? "",
          source: existingPendingPlanPayload.options[0]?.source ?? "replan",
          draft: existingPendingPlanPayload.options[0]?.draft ?? {
            dateLocal: local.dateLocal,
            timezone,
            blocks: [],
          },
          draftOptions: existingPendingPlanPayload.options,
          planGoal: existingPendingPlanPayload.goal,
          attempt: existingPendingPlanPayload.attempt,
          createdAt: existingPendingPlanProposal.createdAt,
          expiresAt: existingPendingPlanProposal.expiresAt,
        };
      } else {
        const cached = getPlanReasoningFromCache(workspace.id, goal, current);
        const fromCache = Boolean(cached);
        reasoning = cached ?? null;
        if (!reasoning) {
          reasoning = await deps.reasoning.runInteractiveReasoning({
            workspaceId: workspace.id,
            goal,
          });
          setPlanReasoningCache(workspace.id, goal, reasoning, current);
        }
        if (fromCache && reasoning.pendingActionProposalId) {
          const pending = dbModule
            .getRepositories()
            .reasoning.actionProposals.getById(workspace.id, reasoning.pendingActionProposalId);
          if (!pending || pending.status !== "pending") {
            reasoning = {
              ...reasoning,
              pendingActionProposalId: undefined,
              pendingActionCount: 0,
            };
            setPlanReasoningCache(workspace.id, goal, reasoning, current);
          }
        }

        const draft = buildTimelineDraftFromPlanTextInTimeline({
          dbModule,
          workspace,
          tasks,
          outputText: reasoning.outputText,
          createdAt: current,
        });
        if (!draft) {
          return {
            text: `${reasoning.outputText}\n\nCould not generate timeline options. Please refine constraints and run /plan again.`.trim(),
          };
        }

        timelineProposal = createTimelinePlanOptionsProposal({
          workspace,
          basePlanId: activePlan?.id ?? "",
          goal,
          reasoning,
          draft,
          attempt: 1,
          createdAt: current,
        });
      }

      if (!timelineProposal || !timelineProposal.draftOptions || timelineProposal.draftOptions.length === 0) {
        return { text: "Could not generate plan options. Please run /plan again." };
      }

      const degradeSuffix = reasoning?.degraded
        ? "\n\n[Reasoning degraded: deterministic fallback response.]"
        : "";
      const pendingProposalSuffix =
        reasoning && reasoning.pendingActionCount
          ? `\n\nPending confirmation: ${reasoning.pendingActionCount} mutating action(s).`
          : "";
      const proposalButtons: Array<Array<{ text: string; callback_data: string }>> | undefined =
        reasoning?.pendingActionProposalId
          ? [
              [
                {
                  text: "Confirm changes",
                  callback_data: `/minime_approve ${reasoning.pendingActionProposalId}`,
                },
                {
                  text: "Reject",
                  callback_data: `/minime_reject ${reasoning.pendingActionProposalId}`,
                },
              ],
            ]
          : undefined;
      const timelineButtons = buildTimelineProposalButtons(timelineProposal.id, {
        optionLabels: timelineProposal.draftOptions.map((entry) => entry.option),
      });
      const timelineOptionsText = formatTimelineOptionListText(
        timelineProposal.draftOptions,
        timelineProposal.attempt,
      );
      const decisionTask = tasks[0];
      let decisionPromptSuffix = "";
      let decisionButtons: Array<Array<{ text: string; callback_data: string }>> | undefined;
      if (decisionTask) {
        const optionTexts = buildDecisionOptionTexts(decisionTask);
        const decisionSnapshot = deps.learning.createDecisionSnapshot({
          workspaceId: workspace.id,
          taskId: decisionTask.id,
          telegramMessageId: parseTelegramMessageId(command.messageId),
          context: {
            runId: reasoning?.runId ?? existingPendingPlanProposal?.runId ?? "timeline-plan",
            mode: reasoning?.mode ?? "interactive",
          },
          optionA: {
            text: optionTexts.optionA,
            features: { strategy: "execute_as_is" },
          },
          optionB: {
            text: optionTexts.optionB,
            features: { strategy: "quick_win_first" },
          },
          optionC: {
            text: optionTexts.optionC,
            features: { strategy: "hardest_first" },
          },
        });
        const taskIdPrefix = taskPrefix(decisionTask.id);
        decisionButtons = [
          [
            {
              text: "A",
              callback_data: `/minime_decide ${taskIdPrefix} A ${decisionSnapshot.id}`,
            },
            {
              text: "B",
              callback_data: `/minime_decide ${taskIdPrefix} B ${decisionSnapshot.id}`,
            },
            {
              text: "C",
              callback_data: `/minime_decide ${taskIdPrefix} C ${decisionSnapshot.id}`,
            },
            {
              text: "D",
              callback_data: `/minime_decide ${taskIdPrefix} D ${decisionSnapshot.id}`,
            },
          ],
        ];
        decisionPromptSuffix = `\n\nChoose decision strategy for [${taskIdPrefix}] ${decisionTask.title}: A / B / C / D`;
      }
      const mergedButtons = [...(proposalButtons ?? []), ...timelineButtons, ...(decisionButtons ?? [])];
      return {
        text: `${timelineOptionsText}${degradeSuffix}${pendingProposalSuffix}${decisionPromptSuffix}`.trim(),
        channelData:
          mergedButtons.length > 0
            ? {
                telegram: {
                  buttons: mergedButtons,
                },
              }
            : undefined,
      };
    }),
  };

  const rememberCommand: MinimeRegisteredCommand = {
    name: "remember",
    description: "Save memory to Mini-Me DB. Example: /remember Team standup at 09:30 /tag work",
    acceptsArgs: true,
    handler: withGuards("remember", ({ workspace, args }) => {
      const parsed = parseRememberArgs(args);
      if (!parsed) {
        return {
          text: "Usage: /remember <text> [/tag value] [/strength 0..5]",
        };
      }
      const now = nowMs();
      const memoryId = randomUUID();
      dbModule.getRepositories().core.memories.insert({
        id: memoryId,
        workspace_id: workspace.id,
        path: `db/memory/minime/${memoryId}.md`,
        kind: "memory",
        text: parsed.text,
        tags_json: parsed.tagsJson,
        strength: parsed.strength,
        created_at: now,
        updated_at: now,
        last_used_at: null,
      });
      invalidatePlanReasoningCache(workspace.id);
      return {
        text: `Saved memory [${taskPrefix(memoryId)}].`,
      };
    }),
  };

  const memoryCommand: MinimeRegisteredCommand = {
    name: "memory",
    description: "Read memories from Mini-Me DB. Example: /memory deep work /limit 5",
    acceptsArgs: true,
    handler: withGuards("memory", ({ workspace, args }) => {
      const parsed = parseMemoryLookupArgs(args);
      const db = dbModule.getDatabase();
      const where: string[] = ["workspace_id = ?"];
      const values: Array<string | number> = [workspace.id];
      if (parsed.query) {
        where.push("LOWER(text) LIKE ?");
        values.push(`%${parsed.query.toLowerCase()}%`);
      }

      const rows = db
        .prepare(
          `SELECT id, path, text, created_at
           FROM memories
           WHERE ${where.join(" AND ")}
           ORDER BY COALESCE(last_used_at, created_at) DESC, created_at DESC
           LIMIT ?`,
        )
        .all(...values, parsed.limit) as Array<{
        id: string;
        path: string;
        text: string;
        created_at: number;
      }>;

      if (rows.length === 0) {
        return {
          text: "No memories found in DB. Use /remember <text> to save one.",
        };
      }

      if (workspace.status !== "disabled") {
        const now = nowMs();
        for (const row of rows) {
          dbModule.getRepositories().core.memories.patchById(workspace.id, row.id, {
            last_used_at: now,
          });
        }
      }

      const lines = rows.map((row) =>
        formatMemoryLine({
          id: row.id,
          path: row.path,
          text: row.text,
          createdAt: row.created_at,
          timezone: workspace.timezone,
        }),
      );
      const headerParts = ["Memories from DB"];
      if (parsed.query) {
        headerParts.push(`query="${parsed.query}"`);
      }
      return {
        text: `${headerParts.join(" | ")}\n${lines.join("\n")}`,
      };
    }),
  };

  const startCommand: MinimeRegisteredCommand = {
    name: "start",
    description: "Start a task by UUID prefix (e.g. /start 6f2c9a1e)",
    acceptsArgs: true,
    handler: withGuards("start", ({ workspace, args }) => {
      const db = dbModule.getDatabase();
      const resolution = resolveTaskPrefix(db, workspace.id, args);
      if (resolution.status !== "matched") {
        return buildPrefixResolutionError(resolution);
      }
      const task = dbModule.getRepositories().core.tasks.getById(workspace.id, resolution.task.id);
      if (!task) {
        return { text: "Task not found." };
      }
      const now = nowMs();
      dbModule.withTransaction(() => {
        dbModule.getRepositories().core.tasks.patchById(workspace.id, task.id, {
          status: "in_progress",
          started_at: task.started_at ?? now,
          updated_at: now,
        });
        dbModule.getRepositories().core.taskTimeSegments.insert({
          id: randomUUID(),
          task_id: task.id,
          workspace_id: workspace.id,
          segment_start: now,
          segment_end: null,
          kind: "work",
        });
      });
      invalidatePlanReasoningCache(workspace.id);
      markTaskTimelineStartedInTimeline({
        dbModule,
        workspace,
        taskId: task.id,
        at: now,
      });
      return {
        text: `Started [${taskPrefix(task.id)}] ${task.title}`,
        channelData: {
          telegram: {
            buttons: [[{ text: "Done", callback_data: `/done ${taskPrefix(task.id)}` }]],
          },
        },
      };
    }),
  };

  const doneCommand: MinimeRegisteredCommand = {
    name: "done",
    description: "Complete a task by UUID prefix (e.g. /done 6f2c9a1e)",
    acceptsArgs: true,
    handler: withGuards("done", async ({ workspace, args }) => {
      const db = dbModule.getDatabase();
      const resolution = resolveTaskPrefix(db, workspace.id, args);
      if (resolution.status !== "matched") {
        return buildPrefixResolutionError(resolution);
      }
      const task = dbModule.getRepositories().core.tasks.getById(workspace.id, resolution.task.id);
      if (!task) {
        return { text: "Task not found." };
      }
      const now = nowMs();
      const baseStart = task.started_at ?? task.created_at;
      const actualMin = Math.max(0, Math.round((now - baseStart) / 60_000));
      dbModule.withTransaction(() => {
        dbModule.getRepositories().core.tasks.patchById(workspace.id, task.id, {
          status: "done",
          ended_at: now,
          actual_min: actualMin,
          updated_at: now,
        });
        const openSegments = db
          .prepare(
            `SELECT id
             FROM task_time_segments
             WHERE workspace_id = ? AND task_id = ? AND segment_end IS NULL`,
          )
          .all(workspace.id, task.id) as Array<{ id: string }>;
        const closeSegment = db.prepare(
          "UPDATE task_time_segments SET segment_end = ? WHERE id = ?",
        );
        for (const segment of openSegments) {
          closeSegment.run(now, segment.id);
        }
      });
      invalidatePlanReasoningCache(workspace.id);
      let outcomeScore: number | null = null;
      try {
        const outcome = deps.learning.recordTaskOutcome({
          workspaceId: workspace.id,
          taskId: task.id,
          quality: "unknown",
          completed: true,
          recordedAt: now,
        });
        outcomeScore = outcome.outcome_score;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.logger.warn(`[minime] outcome capture failed for task ${task.id}: ${message}`);
      }
      const timelineResult = markTaskTimelineDoneInTimeline({
        dbModule,
        workspace,
        taskId: task.id,
        at: now,
      });
      let pendingReplanSuffix = "";
      const replanDelayThreshold = Math.max(
        0,
        dbModule.getRepositories().timeline.schedulePrefs.getByWorkspace(workspace.id)
          ?.replan_delay_threshold_min ?? DEFAULT_REPLAN_DELAY_THRESHOLD_MINUTES,
      );
      if (timelineResult && timelineResult.lateByMin >= replanDelayThreshold) {
        const remainingTasks = listOpenTasks(dbModule.getDatabase(), workspace.id)
          .filter((row) => row.id !== task.id)
          .slice(0, 6);
        const timezone = workspace.timezone ?? "UTC";
        const localClock = getLocalClockInTimeline(timezone, now);
        const activePlan = resolveActivePlanForDateInTimeline(
          dbModule,
          workspace.id,
          localClock.dateLocal,
        );
        if (activePlan && remainingTasks.length > 0) {
          try {
            const proposal = await createTimelineRescheduleProposal({
              workspace,
              basePlanId: activePlan.id,
              addedTask: task,
              tasks: remainingTasks,
              attempt: 1,
              trigger: "delay_replan",
              lateByMin: timelineResult.lateByMin,
              persistProposal: false,
            });
            if (proposal) {
              const applied = applyTimelineDraftAsActivePlanInTimeline({
                dbModule,
                workspaceId: workspace.id,
                source: proposal.source,
                draft: proposal.draft,
                createdAt: now,
              });
              const oldPlanId = applied.supersededPlanId ?? proposal.basePlanId;
              rejectPendingTimelineProposalsByBasePlan({
                workspaceId: workspace.id,
                basePlanId: oldPlanId,
                keepProposalId: proposal.id,
                decidedAt: now,
              });
              try {
                dbModule.getRepositories().timeline.replans.insert({
                  id: randomUUID(),
                  workspace_id: workspace.id,
                  old_plan_id: oldPlanId,
                  new_plan_id: applied.planId,
                  trigger: "delay",
                  delay_min: timelineResult.lateByMin,
                  created_at: now,
                });
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                ctx.logger.warn(`[minime] failed to write timeline_replans on auto-delay apply: ${message}`);
              }
              invalidatePlanReasoningCache(workspace.id);
              const sourceNote =
                proposal.source === "fallback"
                  ? "\n[Auto-replan used degraded fallback reasoning.]"
                  : "";
              pendingReplanSuffix = [
                `Schedule was delayed by ${timelineResult.lateByMin} minute(s).`,
                "",
                `Auto-applied schedule update (attempt ${proposal.attempt}):`,
                proposal.outputText,
                sourceNote,
                "",
                `New active plan has ${applied.blockCount} block(s) for ${applied.dateLocal}.`,
              ].join("\n");
            } else {
              pendingReplanSuffix = `Schedule was delayed by ${timelineResult.lateByMin} minute(s), but no reschedule proposal could be generated right now.`;
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            ctx.logger.warn(`[minime] auto-reschedule failed after /done ${task.id}: ${message}`);
            pendingReplanSuffix = `Schedule was delayed by ${timelineResult.lateByMin} minute(s), but auto-replan failed.`;
          }
        }
      }
      const scoreSuffix =
        outcomeScore === null ? "" : ` | learning score ${outcomeScore.toFixed(2)}`;
      const replanTextSuffix = pendingReplanSuffix ? `\n\n${pendingReplanSuffix}` : "";
      const qualityButtons: Array<Array<{ text: string; callback_data: string }>> = [
        [
          { text: "Quality OK", callback_data: `/minime_quality ${taskPrefix(task.id)} ok` },
          {
            text: "Need Redo",
            callback_data: `/minime_quality ${taskPrefix(task.id)} redo`,
          },
        ],
        [{ text: "Today", callback_data: "/today" }],
      ];
      return {
        text: `Completed [${taskPrefix(task.id)}] ${task.title} (${actualMin} min)${scoreSuffix}.${replanTextSuffix}`.trim(),
        channelData: {
          telegram: {
            buttons: qualityButtons,
          },
        },
      };
    }),
  };

  const timezoneCommand: MinimeRegisteredCommand = {
    name: "timezone",
    description: "Set timezone manually or request one-time location",
    acceptsArgs: true,
    handler: withGuards("timezone", ({ workspace, args }) => {
      const repositories = dbModule.getRepositories();
      const now = nowMs();
      const normalized = args.trim();
      if (
        !normalized ||
        normalized.toLowerCase() === "request" ||
        normalized.toLowerCase() === "loc"
      ) {
        pendingTimezoneByWorkspace.add(workspace.id);
        return {
          text: [
            "Share your location once to auto-detect timezone.",
            "Or set manually: /timezone Asia/Ho_Chi_Minh",
          ].join("\n"),
          channelData: {
            telegram: {
              replyMarkup: buildLocationKeyboardMarkup(),
            },
          },
        };
      }
      if (normalized.toLowerCase() === "cancel") {
        pendingTimezoneByWorkspace.delete(workspace.id);
        return {
          text: "Timezone location request cancelled.",
          channelData: { telegram: { removeKeyboard: true } },
        };
      }
      if (normalized.toLowerCase() === "status") {
        return {
          text: `Current timezone: ${workspace.timezone ?? "unset"} (${workspace.tz_source ?? "default"})`,
        };
      }
      if (!isValidTimezone(normalized)) {
        return {
          text: `Invalid timezone "${normalized}". Example: /timezone Asia/Ho_Chi_Minh`,
        };
      }
      repositories.core.workspaces.patchById(workspace.id, {
        timezone: normalized,
        tz_source: "manual",
        updated_at: now,
      });
      invalidatePlanReasoningCache(workspace.id);
      pendingTimezoneByWorkspace.delete(workspace.id);
      return {
        text: `Timezone updated to ${normalized}.`,
        channelData: { telegram: { removeKeyboard: true } },
      };
    }),
  };

  const forgetmeCommand: MinimeRegisteredCommand = {
    name: "forgetme",
    description: "Privacy controls: /forgetme disable or /forgetme delete",
    acceptsArgs: true,
    handler: withGuards("forgetme", ({ workspace, args }) => {
      const action = args.trim().toLowerCase();
      const repositories = dbModule.getRepositories();
      const now = nowMs();
      if (action === "disable") {
        const nextStatus = workspace.status === "disabled" ? "active" : "disabled";
        repositories.core.workspaces.patchById(workspace.id, {
          status: nextStatus,
          updated_at: now,
          disabled_at: nextStatus === "disabled" ? now : null,
        });
        return {
          text:
            nextStatus === "disabled"
              ? "Mini-Me disabled: reminders/timers/learning writes are paused."
              : "Mini-Me re-enabled.",
        };
      }
      if (action === "delete") {
        repositories.core.workspaces.deleteById(workspace.id);
        pendingTimezoneByWorkspace.delete(workspace.id);
        invalidatePlanReasoningCache(workspace.id);
        return {
          text: "All Mini-Me data for this workspace was deleted.",
          channelData: { telegram: { removeKeyboard: true } },
        };
      }
      return {
        text: "Usage: /forgetme disable | /forgetme delete",
      };
    }),
  };

  const decideCommand: MinimeRegisteredCommand = {
    name: "minime_decide",
    description: "Internal Mini-Me command for A/B/C/D decision callbacks",
    acceptsArgs: true,
    handler: withGuards("minime_decide", ({ workspace, args }) => {
      const parsed = parseDecisionArgs(args);
      if (!parsed) {
        return {
          text: "Usage: /minime_decide <taskPrefix> <A|B|C|D> [snapshotId]",
        };
      }
      const db = dbModule.getDatabase();
      const resolution = resolveTaskPrefix(db, workspace.id, parsed.taskPrefix);
      if (resolution.status !== "matched") {
        return buildPrefixResolutionError(resolution);
      }
      const snapshot = deps.learning.getDecisionSnapshot({
        workspaceId: workspace.id,
        taskId: resolution.task.id,
        snapshotId: parsed.snapshotId,
      });
      if (!snapshot) {
        return { text: "Decision snapshot not found. Please run /plan again." };
      }
      if (parsed.choice === "D") {
        const request = deps.learning.createOptionDRequest({
          workspaceId: workspace.id,
          taskId: resolution.task.id,
          decisionSnapshotId: snapshot.id,
          context: {
            taskPrefix: taskPrefix(resolution.task.id),
          },
          createdAt: nowMs(),
          expiresAt: nowMs() + DECISION_OPTION_D_TTL_MS,
        });
        const expiryText = new Date(request.expires_at).toLocaleTimeString(
          "en-US",
          workspace.timezone ? { timeZone: workspace.timezone } : undefined,
        );
        return {
          text: `Send one message with your own solution for [${taskPrefix(resolution.task.id)}]. I will save it as option D (expires at ${expiryText}).`,
        };
      }

      const optionText =
        parsed.choice === "A"
          ? snapshot.option_a_text_redacted
          : parsed.choice === "B"
            ? snapshot.option_b_text_redacted
            : snapshot.option_c_text_redacted;
      deps.learning.recordDecisionSelection({
        workspaceId: workspace.id,
        taskId: resolution.task.id,
        decisionSnapshotId: snapshot.id,
        source: parsed.choice,
        solutionText: optionText,
        context: {
          selectedVia: "telegram_callback",
        },
        appliedNow: true,
        selectionConfidence: 1,
        selectedAt: nowMs(),
      });
      return {
        text: `Selected option ${parsed.choice} for [${taskPrefix(resolution.task.id)}] ${resolution.task.title}.`,
        channelData: {
          telegram: {
            buttons: [
              [{ text: "Start task", callback_data: `/start ${taskPrefix(resolution.task.id)}` }],
            ],
          },
        },
      };
    }),
  };

  const qualityCommand: MinimeRegisteredCommand = {
    name: "minime_quality",
    description: "Internal Mini-Me command for quality callbacks after task completion",
    acceptsArgs: true,
    handler: withGuards("minime_quality", ({ workspace, args }) => {
      const parsed = parseQualityArgs(args);
      if (!parsed) {
        return {
          text: "Usage: /minime_quality <taskPrefix> <ok|redo|unknown>",
        };
      }
      const db = dbModule.getDatabase();
      const resolution = resolveTaskPrefix(db, workspace.id, parsed.taskPrefix);
      if (resolution.status !== "matched") {
        return buildPrefixResolutionError(resolution);
      }
      const task = dbModule.getRepositories().core.tasks.getById(workspace.id, resolution.task.id);
      if (!task) {
        return { text: "Task not found." };
      }
      if (task.status !== "done") {
        return { text: "Quality can be recorded after task is done." };
      }
      const outcome = deps.learning.recordTaskOutcome({
        workspaceId: workspace.id,
        taskId: task.id,
        quality: parsed.quality,
        completed: true,
        recordedAt: nowMs(),
      });
      return {
        text: `Saved quality "${parsed.quality}" for [${taskPrefix(task.id)}] ${task.title} (score ${outcome.outcome_score.toFixed(2)}).`,
      };
    }),
  };

  const approveProposalCommand: MinimeRegisteredCommand = {
    name: "minime_approve",
    description: "Internal Mini-Me command for Telegram callback approval",
    acceptsArgs: true,
    handler: withGuards("minime_approve", async ({ workspace, args }) => {
      const proposalId = args.trim();
      if (!proposalId) {
        return { text: "Missing proposal id." };
      }
      const result = await deps.reasoning.approveActionProposal({
        workspaceId: workspace.id,
        proposalId,
      });
      if (result.status === "not_found") {
        return { text: "Proposal not found. Please run /plan again." };
      }
      if (result.status === "expired") {
        return { text: "Proposal expired. Please run /plan again." };
      }
      if (result.status === "already_applied") {
        return { text: "This proposal was already applied." };
      }
      if (result.status === "already_rejected") {
        return { text: "This proposal was already rejected." };
      }
      if (result.status === "rejected") {
        return { text: "This proposal was already rejected." };
      }
      if (result.status === "failed") {
        return {
          text: `Failed to apply proposal: ${result.error}`,
        };
      }
      invalidatePlanReasoningCache(workspace.id);
      return {
        text: `Applied ${result.appliedActionCount} action(s) from proposal.`,
        channelData: { telegram: { removeKeyboard: true } },
      };
    }),
  };

  const rejectProposalCommand: MinimeRegisteredCommand = {
    name: "minime_reject",
    description: "Internal Mini-Me command for Telegram callback rejection",
    acceptsArgs: true,
    handler: withGuards("minime_reject", async ({ workspace, args }) => {
      const proposalId = args.trim();
      if (!proposalId) {
        return { text: "Missing proposal id." };
      }
      const result = await deps.reasoning.rejectActionProposal({
        workspaceId: workspace.id,
        proposalId,
      });
      if (result.status === "not_found") {
        return { text: "Proposal not found. Please run /plan again." };
      }
      if (result.status === "expired") {
        return { text: "Proposal expired. Please run /plan again." };
      }
      if (result.status === "already_applied") {
        return { text: "This proposal was already applied." };
      }
      if (result.status === "already_rejected") {
        return { text: "This proposal was already rejected." };
      }
      invalidatePlanReasoningCache(workspace.id);
      return {
        text: "Proposal rejected.",
        channelData: { telegram: { removeKeyboard: true } },
      };
    }),
  };

  const commands: MinimeRegisteredCommand[] = [
    addCommand,
    applyTimelineProposalCommand,
    rejectTimelineProposalCommand,
    todayCommand,
    weekCommand,
    planCommand,
    rememberCommand,
    memoryCommand,
    startCommand,
    doneCommand,
    timezoneCommand,
    forgetmeCommand,
    decideCommand,
    qualityCommand,
    approveProposalCommand,
    rejectProposalCommand,
  ];

  type MinimeMessageReceivedEvent = {
    from?: string;
    content?: string;
    metadata?: Record<string, unknown>;
  };

  const handleLocationMessage = async (
    event: MinimeMessageReceivedEvent,
    hookCtx: { channelId?: string; accountId?: string },
  ): Promise<void> => {
    if (hookCtx.channelId !== "telegram") {
      return;
    }
    const metadata = event.metadata ?? {};
    const lat = readNumber(metadata.locationLat);
    const lon = readNumber(metadata.locationLon);
    if (lat === null || lon === null) {
      return;
    }

    const senderId = parseInteger(readString(metadata.senderId) ?? undefined);
    if (senderId === null) {
      return;
    }
    const repositories = dbModule.getRepositories();
    const workspace = repositories.core.workspaces.getByTelegramUserId(senderId);
    if (!workspace || !pendingTimezoneByWorkspace.has(workspace.id)) {
      return;
    }

    const idempotency = buildIdempotencyInfo({
      workspaceId: workspace.id,
      messageId: readString(metadata.messageId),
    });
    if (idempotency && repositories.core.idempotency.exists(workspace.id, idempotency.key)) {
      return;
    }
    if (idempotency) {
      repositories.core.idempotency.upsert({
        key: idempotency.key,
        workspace_id: workspace.id,
        source: idempotency.source,
        created_at: nowMs(),
      });
    }

    const timezone = await resolveTimezoneFromCoordinates(lat, lon);
    if (!timezone) {
      await ctx.runtime.channel.telegram.sendMessageTelegram(
        `telegram:${workspace.telegram_chat_id}`,
        "Could not auto-detect timezone from this location. Please set manually with /timezone <IANA>.",
        {
          accountId: hookCtx.accountId,
          removeKeyboard: true,
        },
      );
      pendingTimezoneByWorkspace.delete(workspace.id);
      return;
    }

    repositories.core.workspaces.patchById(workspace.id, {
      timezone,
      tz_source: "location",
      updated_at: nowMs(),
    });
    invalidatePlanReasoningCache(workspace.id);
    pendingTimezoneByWorkspace.delete(workspace.id);

    await ctx.runtime.channel.telegram.sendMessageTelegram(
      `telegram:${workspace.telegram_chat_id}`,
      `Timezone auto-set to ${timezone}.`,
      {
        accountId: hookCtx.accountId,
        removeKeyboard: true,
      },
    );
  };

  const handlePendingOptionDMessage = async (
    event: MinimeMessageReceivedEvent,
    hookCtx: { channelId?: string; accountId?: string },
  ): Promise<void> => {
    if (hookCtx.channelId !== "telegram") {
      return;
    }
    const content = readString(event.content);
    if (!content || content.startsWith("/")) {
      return;
    }
    const metadata = event.metadata ?? {};
    const senderId = parseInteger(readString(metadata.senderId) ?? undefined);
    if (senderId === null) {
      return;
    }
    const repositories = dbModule.getRepositories();
    const workspace = repositories.core.workspaces.getByTelegramUserId(senderId);
    if (!workspace || workspace.status === "disabled") {
      return;
    }
    const dmGuard = ensureMinimeDmOnly({
      channel: "telegram",
      from: readString(event.from) ?? `telegram:${senderId}`,
      to: readString(metadata.to) ?? `telegram:${workspace.telegram_chat_id}`,
    });
    if (!dmGuard.ok) {
      return;
    }
    const idempotency = buildIdempotencyInfo({
      workspaceId: workspace.id,
      messageId: readString(metadata.messageId),
    });
    if (idempotency && repositories.core.idempotency.exists(workspace.id, idempotency.key)) {
      return;
    }
    if (idempotency) {
      repositories.core.idempotency.upsert({
        key: idempotency.key,
        workspace_id: workspace.id,
        source: idempotency.source,
        created_at: nowMs(),
      });
    }

    const captured = deps.learning.captureOptionDSolution({
      workspaceId: workspace.id,
      text: content,
      capturedAt: nowMs(),
    });
    if (captured.status !== "captured") {
      return;
    }
    await ctx.runtime.channel.telegram.sendMessageTelegram(
      `telegram:${workspace.telegram_chat_id}`,
      `Saved option D solution [${taskPrefix(captured.solutionMemory.id)}].`,
      {
        accountId: hookCtx.accountId,
      },
    );
  };

  return {
    registerHandlers() {
      for (const command of commands) {
        ctx.api.registerCommand(command);
      }
      ctx.api.on("message_received", async (event, hookCtx) => {
        try {
          await handleLocationMessage(event, hookCtx);
          await handlePendingOptionDMessage(event, hookCtx);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          ctx.logger.warn(`[minime] message hook failed: ${message}`);
        }
      });
    },
  };
}
