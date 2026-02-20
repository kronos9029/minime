import type { OpenClawPluginService } from "openclaw/plugin-sdk";
import type { MinimeDbModule } from "../db/index.js";
import type { MinimeLifecycleModule, MinimeModuleContext } from "../types.js";

const REASONING_OUTPUT_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const ACTION_TURN_CHECK_INTERVAL_MS = 30_000;
const TASK_ID_PREFIX_LENGTH = 8;

type ActionTurnPromptType = "start";

export type MinimeServicesModule = MinimeLifecycleModule & {
  service: OpenClawPluginService;
};

function toSqliteChanges(value: unknown): number {
  if (!value || typeof value !== "object") {
    return 0;
  }
  const maybeChanges = (value as { changes?: number | bigint }).changes;
  if (typeof maybeChanges === "number") {
    return maybeChanges;
  }
  if (typeof maybeChanges === "bigint") {
    return Number(maybeChanges);
  }
  return 0;
}

function parseClockMinutes(value: string | null | undefined): number | null {
  const normalized = (value ?? "").trim();
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(normalized);
  if (!match) {
    return null;
  }
  const hour = Number.parseInt(match[1]!, 10);
  const minute = Number.parseInt(match[2]!, 10);
  return hour * 60 + minute;
}

function getLocalClock(timezone: string, epochMs: number): { dateLocal: string; minutes: number } {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(new Date(epochMs));
  const part = (type: string): string =>
    parts.find((entry) => entry.type === type)?.value?.trim() ?? "";
  const year = part("year");
  const month = part("month");
  const day = part("day");
  const hour = Number.parseInt(part("hour"), 10);
  const minute = Number.parseInt(part("minute"), 10);
  const safeHour = Number.isFinite(hour) ? Math.max(0, Math.min(23, hour)) : 0;
  const safeMinute = Number.isFinite(minute) ? Math.max(0, Math.min(59, minute)) : 0;
  return {
    dateLocal: `${year}-${month}-${day}`,
    minutes: safeHour * 60 + safeMinute,
  };
}

function taskPrefix(taskId: string): string {
  return taskId.slice(0, TASK_ID_PREFIX_LENGTH);
}

function buildPromptKey(params: {
  workspaceId: string;
  planId: string;
  blockId: string;
  promptType: ActionTurnPromptType;
}): string {
  return `timeline:${params.promptType}:${params.workspaceId}:${params.planId}:${params.blockId}`;
}

function buildPromptText(params: {
  promptType: ActionTurnPromptType;
  title: string;
  startLocal: string;
  endLocal: string;
  hasTask: boolean;
}): string {
  return params.hasTask
    ? `It's time for: ${params.title} (${params.startLocal}-${params.endLocal}). Use Start when you begin.`
    : `It's time for: ${params.title} (${params.startLocal}-${params.endLocal}).`;
}

function buildPromptButtons(params: {
  promptType: ActionTurnPromptType;
  taskId?: string | null;
}): Array<Array<{ text: string; callback_data: string }>> | undefined {
  if (!params.taskId) {
    return undefined;
  }
  const prefix = taskPrefix(params.taskId);
  return [[{ text: "Start", callback_data: `/start ${prefix}` }]];
}

export function createMinimeServicesModule(
  ctx: MinimeModuleContext,
  deps: {
    db: MinimeDbModule;
    now?: () => number;
    sweepIntervalMs?: number;
    actionCheckIntervalMs?: number;
  },
): MinimeServicesModule {
  const now = deps.now ?? (() => Date.now());
  const sweepIntervalMs = deps.sweepIntervalMs ?? REASONING_OUTPUT_SWEEP_INTERVAL_MS;
  const actionCheckIntervalMs = deps.actionCheckIntervalMs ?? ACTION_TURN_CHECK_INTERVAL_MS;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  let actionTurnTimer: ReturnType<typeof setInterval> | null = null;

  const sweepExpiredReasoningOutputs = async (): Promise<void> => {
    try {
      const result = deps.db
        .getDatabase()
        .prepare("DELETE FROM reasoning_outputs WHERE expires_at < ?")
        .run(now());
      const deleted = toSqliteChanges(result);
      if (deleted > 0) {
        ctx.logger.info(`[minime/services] cleaned ${deleted} expired reasoning outputs.`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.logger.warn(`[minime/services] failed reasoning output cleanup: ${message}`);
    }
  };

  const sweepExpiredActionProposals = async (): Promise<void> => {
    try {
      const deleted = deps.db.getRepositories().reasoning.actionProposals.deleteExpired(now());
      if (deleted > 0) {
        ctx.logger.info(`[minime/services] cleaned ${deleted} expired action proposals.`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.logger.warn(`[minime/services] failed action proposal cleanup: ${message}`);
    }
  };

  const sendActionTurnPrompt = async (params: {
    workspaceId: string;
    chatId: number;
    planId: string;
    blockId: string;
    promptType: ActionTurnPromptType;
    title: string;
    startLocal: string;
    endLocal: string;
    taskId?: string | null;
  }): Promise<void> => {
    const sender = ctx.runtime.channel?.telegram?.sendMessageTelegram;
    if (typeof sender !== "function") {
      return;
    }
    const repos = deps.db.getRepositories();
    const promptKey = buildPromptKey({
      workspaceId: params.workspaceId,
      planId: params.planId,
      blockId: params.blockId,
      promptType: params.promptType,
    });
    if (repos.core.idempotency.exists(params.workspaceId, promptKey)) {
      return;
    }

    const text = buildPromptText({
      promptType: params.promptType,
      title: params.title,
      startLocal: params.startLocal,
      endLocal: params.endLocal,
      hasTask: Boolean(params.taskId),
    });
    const buttons = buildPromptButtons({
      promptType: params.promptType,
      taskId: params.taskId,
    });

    await sender(`telegram:${params.chatId}`, text, {
      ...(buttons ? { buttons } : {}),
    });

    repos.core.idempotency.upsert({
      key: promptKey,
      workspace_id: params.workspaceId,
      source: "timeline_prompt",
      created_at: now(),
    });
  };

  const runActionTurnPrompts = async (): Promise<void> => {
    try {
      const repos = deps.db.getRepositories();
      const workspaces = repos.core.workspaces.list({ limit: 1000 });
      for (const workspace of workspaces) {
        if (workspace.status === "disabled" || typeof workspace.deleted_at === "number") {
          continue;
        }

        const timezone = workspace.timezone ?? "UTC";
        const local = getLocalClock(timezone, now());
        const activePlan = repos.timeline.plans
          .listByWorkspace(workspace.id, { limit: 80 })
          .find((plan) => plan.status === "active" && plan.date_local === local.dateLocal);
        if (!activePlan) {
          continue;
        }

        const blocks = repos.timeline.blocks
          .listByWorkspace(workspace.id, { limit: 600 })
          .filter(
            (block) =>
              block.timeline_plan_id === activePlan.id &&
              block.block_kind === "task" &&
              block.state !== "done",
          )
          .sort((a, b) => a.start_local.localeCompare(b.start_local));

        for (const block of blocks) {
          const startMin = parseClockMinutes(block.start_local);
          const endMin = parseClockMinutes(block.end_local);
          if (startMin === null || endMin === null || endMin <= startMin) {
            continue;
          }

          if (local.minutes >= startMin && local.minutes < endMin) {
            await sendActionTurnPrompt({
              workspaceId: workspace.id,
              chatId: workspace.telegram_chat_id,
              planId: activePlan.id,
              blockId: block.id,
              promptType: "start",
              title: block.title,
              startLocal: block.start_local,
              endLocal: block.end_local,
              taskId: block.task_id,
            });
          }
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.logger.warn(`[minime/services] action turn check failed: ${message}`);
    }
  };

  const service: OpenClawPluginService = {
    id: "minime-loop",
    async start() {
      await sweepExpiredReasoningOutputs();
      await sweepExpiredActionProposals();
      await runActionTurnPrompts();

      sweepTimer = setInterval(() => {
        void sweepExpiredReasoningOutputs();
        void sweepExpiredActionProposals();
      }, sweepIntervalMs);
      sweepTimer.unref?.();

      actionTurnTimer = setInterval(() => {
        void runActionTurnPrompts();
      }, actionCheckIntervalMs);
      actionTurnTimer.unref?.();
    },
    async stop() {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      if (actionTurnTimer) {
        clearInterval(actionTurnTimer);
        actionTurnTimer = null;
      }
    },
  };

  return {
    id: "services",
    service,
    init() {
      ctx.api.registerService(service);
    },
  };
}
