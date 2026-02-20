import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ReplyPayload } from "openclaw/plugin-sdk";
import type { MinimeDbModule } from "../db/index.js";
import type { MinimeTaskRow, MinimeWorkspaceRow } from "../db/types.js";
import type { MinimeLearningModule } from "../learning/index.js";
import type { MinimeReasoningModule } from "../reasoning/index.js";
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

      const idempotency = buildIdempotencyInfo({
        workspaceId: workspace.id,
        messageId: command.messageId,
      });
      if (idempotency) {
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
    handler: withGuards("add", ({ workspace, args }) => {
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
      const shortId = taskPrefix(taskId);
      return {
        text: `Added task [${shortId}] ${parsed.title}`,
        channelData: {
          telegram: {
            buttons: [[{ text: "Start now", callback_data: `/start ${shortId}` }]],
          },
        },
      };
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
    acceptsArgs: false,
    handler: withGuards("plan", async ({ workspace, command }) => {
      const tasks = listOpenTasks(dbModule.getDatabase(), workspace.id).slice(0, 5);
      if (tasks.length === 0) {
        return { text: "No open tasks to plan." };
      }
      const goalLines = tasks.map((task, index) => {
        const due =
          typeof task.due_at === "number" ? new Date(task.due_at).toISOString() : "unscheduled";
        const important = task.is_important === 1 ? "important" : "normal";
        const estimate =
          typeof task.estimate_min === "number" ? `${task.estimate_min}m` : "unknown";
        return `${index + 1}. [${taskPrefix(task.id)}] ${task.title} | p${task.priority ?? 3} | ${important} | due ${due} | est ${estimate}`;
      });
      const goal = [
        `Create a practical plan for today in timezone ${workspace.timezone ?? "UTC"}.`,
        "Prioritize in-progress, urgent, and important tasks.",
        "Open tasks:",
        ...goalLines,
      ].join("\n");
      const reasoning = await deps.reasoning.runInteractiveReasoning({
        workspaceId: workspace.id,
        goal,
      });
      const degradeSuffix = reasoning.degraded
        ? "\n\n[Reasoning degraded: deterministic fallback response.]"
        : "";
      const pendingProposalSuffix = reasoning.pendingActionCount
        ? `\n\nPending confirmation: ${reasoning.pendingActionCount} mutating action(s).`
        : "";
      const proposalButtons: Array<Array<{ text: string; callback_data: string }>> | undefined =
        reasoning.pendingActionProposalId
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
            runId: reasoning.runId,
            mode: reasoning.mode,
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
      const mergedButtons = [...(proposalButtons ?? []), ...(decisionButtons ?? [])];
      return {
        text: `${reasoning.outputText}${degradeSuffix}${pendingProposalSuffix}${decisionPromptSuffix}`.trim(),
        channelData: mergedButtons.length > 0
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

      const now = nowMs();
      for (const row of rows) {
        dbModule.getRepositories().core.memories.patchById(workspace.id, row.id, {
          last_used_at: now,
        });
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
    handler: withGuards("done", ({ workspace, args }) => {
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
      const scoreSuffix = outcomeScore === null ? "" : ` | learning score ${outcomeScore.toFixed(2)}`;
      return {
        text: `Completed [${taskPrefix(task.id)}] ${task.title} (${actualMin} min)${scoreSuffix}.`,
        channelData: {
          telegram: {
            buttons: [
              [
                { text: "Quality OK", callback_data: `/minime_quality ${taskPrefix(task.id)} ok` },
                {
                  text: "Need Redo",
                  callback_data: `/minime_quality ${taskPrefix(task.id)} redo`,
                },
              ],
              [{ text: "Today", callback_data: "/today" }],
            ],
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
            buttons: [[{ text: "Start task", callback_data: `/start ${taskPrefix(resolution.task.id)}` }]],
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
      return {
        text: "Proposal rejected.",
        channelData: { telegram: { removeKeyboard: true } },
      };
    }),
  };

  const commands: MinimeRegisteredCommand[] = [
    addCommand,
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
