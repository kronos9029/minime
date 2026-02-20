import { randomUUID } from "node:crypto";
import type { MinimeDbModule } from "../db/index.js";
import type {
  MinimeTaskRow,
  MinimeTimelineBlockRow,
  MinimeTimelinePlanRow,
  MinimeWorkspaceRow,
} from "../db/types.js";

const DEFAULT_WORK_START_MINUTES = 9 * 60;
const DEFAULT_WORK_END_MINUTES = 21 * 60;
const DEFAULT_ACTION_DURATION_MINUTES = 45;
const MIN_ACTION_DURATION_MINUTES = 15;
const TASK_ID_PREFIX_LENGTH = 8;

export type MinimeTimelineDraftBlock = {
  title: string;
  taskId: string | null;
  startLocal: string;
  endLocal: string;
  blockKind: "task" | "break" | "fixed_event";
  priorityRank: number;
  isImportant: number;
};

export type MinimeTimelineDraft = {
  dateLocal: string;
  timezone: string;
  blocks: MinimeTimelineDraftBlock[];
};

function taskPrefix(taskId: string): string {
  return taskId.slice(0, TASK_ID_PREFIX_LENGTH);
}

export function parseClockMinutes(value: string | null | undefined): number | null {
  const normalized = (value ?? "").trim();
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(normalized);
  if (!match) {
    return null;
  }
  const hour = Number.parseInt(match[1]!, 10);
  const minute = Number.parseInt(match[2]!, 10);
  return hour * 60 + minute;
}

export function formatClockMinutes(minutes: number): string {
  const normalized = Math.max(0, Math.min(23 * 60 + 59, Math.floor(minutes)));
  const hour = Math.floor(normalized / 60);
  const minute = normalized % 60;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export function getLocalClock(
  timezone: string,
  epochMs: number,
): { dateLocal: string; minutes: number } {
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

function normalizeForMatching(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function extractActionLines(outputText: string): string[] {
  const lines = outputText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const actions: string[] = [];
  let inActions = false;
  for (const line of lines) {
    const actionsHeader = /^actions\s*:\s*(.*)$/i.exec(line);
    if (actionsHeader) {
      inActions = true;
      const inline = actionsHeader[1]?.trim();
      if (inline) {
        actions.push(inline.replace(/^[-*]\s+/, "").trim());
      }
      continue;
    }
    if (/^notes\s*:/i.test(line)) {
      break;
    }
    if (!inActions) {
      continue;
    }
    const cleaned = line
      .replace(/^[-*]\s+/, "")
      .replace(/^\d+[.)]\s+/, "")
      .trim();
    if (cleaned) {
      actions.push(cleaned);
    }
  }
  return actions;
}

function parseActionLine(line: string): {
  title: string;
  startMin?: number;
  endMin?: number;
} {
  const rangeMatch =
    /(^|[^0-9])([01]?\d|2[0-3]):([0-5]\d)\s*(?:-|to|\u2013|\u2014)\s*([01]?\d|2[0-3]):([0-5]\d)(.*)$/i.exec(
      line,
    );
  if (!rangeMatch) {
    return { title: line.trim() };
  }
  const startHour = Number.parseInt(rangeMatch[2]!, 10);
  const startMinute = Number.parseInt(rangeMatch[3]!, 10);
  const endHour = Number.parseInt(rangeMatch[4]!, 10);
  const endMinute = Number.parseInt(rangeMatch[5]!, 10);
  const startMin = startHour * 60 + startMinute;
  const endMin = endHour * 60 + endMinute;
  const rawTitle = rangeMatch[6]?.replace(/^[-:|]\s*/, "").trim() ?? "";
  const title = rawTitle || line.trim();
  if (endMin <= startMin) {
    return { title };
  }
  return {
    title,
    startMin,
    endMin,
  };
}

function resolveTaskForActionLine(
  actionTitle: string,
  tasks: MinimeTaskRow[],
): MinimeTaskRow | null {
  const prefixMatch = /\[([a-z0-9-]{4,36})\]/i.exec(actionTitle);
  if (prefixMatch?.[1]) {
    const prefix = prefixMatch[1].toLowerCase();
    const byPrefix = tasks.find((task) => task.id.toLowerCase().startsWith(prefix));
    if (byPrefix) {
      return byPrefix;
    }
  }

  const comparableAction = normalizeForMatching(actionTitle);
  if (!comparableAction) {
    return null;
  }

  const byTitle = [...tasks]
    .sort((a, b) => b.title.length - a.title.length)
    .find((task) => comparableAction.includes(normalizeForMatching(task.title)));
  return byTitle ?? null;
}

function resolveBlockKind(title: string, taskId: string | null): "task" | "break" | "fixed_event" {
  if (taskId) {
    return "task";
  }
  const lower = title.toLowerCase();
  if (/\b(lunch|break)\b/.test(lower)) {
    return "break";
  }
  return "fixed_event";
}

export function resolveActivePlanForDate(
  dbModule: MinimeDbModule,
  workspaceId: string,
  dateLocal: string,
): MinimeTimelinePlanRow | null {
  const plans = dbModule
    .getRepositories()
    .timeline.plans.listByWorkspace(workspaceId, { limit: 80 });
  return plans.find((plan) => plan.status === "active" && plan.date_local === dateLocal) ?? null;
}

export function buildTimelineDraftFromPlanText(params: {
  dbModule: MinimeDbModule;
  workspace: MinimeWorkspaceRow;
  tasks: MinimeTaskRow[];
  outputText: string;
  createdAt: number;
}): MinimeTimelineDraft | null {
  const timezone = params.workspace.timezone ?? "UTC";
  const local = getLocalClock(timezone, params.createdAt);
  const schedule = params.dbModule
    .getRepositories()
    .timeline.schedulePrefs.getByWorkspace(params.workspace.id);
  const workStart = parseClockMinutes(schedule?.work_start_local) ?? DEFAULT_WORK_START_MINUTES;
  const workEnd = parseClockMinutes(schedule?.work_end_local) ?? DEFAULT_WORK_END_MINUTES;
  let cursor = Math.max(workStart, Math.min(workEnd, local.minutes));

  const parsedActions = extractActionLines(params.outputText).map(parseActionLine);
  const actionRows =
    parsedActions.length > 0
      ? parsedActions
      : params.tasks.map((task) => ({
          title: `[${taskPrefix(task.id)}] ${task.title}`,
          startMin: undefined,
          endMin: undefined,
        }));

  const drafts: MinimeTimelineDraftBlock[] = [];

  for (let index = 0; index < actionRows.length; index += 1) {
    const action = actionRows[index]!;
    const task = resolveTaskForActionLine(action.title, params.tasks);
    const duration = Math.max(
      MIN_ACTION_DURATION_MINUTES,
      task?.estimate_min ?? DEFAULT_ACTION_DURATION_MINUTES,
    );

    const startMin =
      typeof action.startMin === "number" ? action.startMin : Math.max(cursor, workStart);
    const endMin =
      typeof action.endMin === "number" ? action.endMin : Math.min(workEnd, startMin + duration);
    if (endMin <= startMin) {
      continue;
    }
    cursor = Math.max(cursor, endMin);

    const cleanTitle =
      action.title.replace(/\[[a-z0-9-]{4,36}\]/gi, "").trim() || task?.title || action.title;
    drafts.push({
      title: cleanTitle,
      taskId: task?.id ?? null,
      startLocal: formatClockMinutes(startMin),
      endLocal: formatClockMinutes(endMin),
      blockKind: resolveBlockKind(cleanTitle, task?.id ?? null),
      priorityRank: index + 1,
      isImportant: task?.is_important === 1 ? 1 : 0,
    });
  }

  if (drafts.length === 0) {
    return null;
  }

  return {
    dateLocal: local.dateLocal,
    timezone,
    blocks: drafts,
  };
}

export function applyTimelineDraftAsActivePlan(params: {
  dbModule: MinimeDbModule;
  workspaceId: string;
  source: "initial" | "replan" | "fallback";
  draft: MinimeTimelineDraft;
  createdAt: number;
}): {
  planId: string;
  blockCount: number;
  dateLocal: string;
  supersededPlanId: string | null;
} {
  const planId = randomUUID();
  let supersededPlanId: string | null = null;
  params.dbModule.withTransaction(() => {
    const activePlan = resolveActivePlanForDate(
      params.dbModule,
      params.workspaceId,
      params.draft.dateLocal,
    );
    if (activePlan) {
      supersededPlanId = activePlan.id;
      params.dbModule
        .getRepositories()
        .timeline.plans.patchById(params.workspaceId, activePlan.id, {
          status: "superseded",
        });
    }

    params.dbModule.getRepositories().timeline.plans.insert({
      id: planId,
      workspace_id: params.workspaceId,
      date_local: params.draft.dateLocal,
      timezone: params.draft.timezone,
      source: params.source,
      selected_option: null,
      status: "active",
      created_at: params.createdAt,
    });

    for (const draftBlock of params.draft.blocks) {
      params.dbModule.getRepositories().timeline.blocks.insert({
        id: randomUUID(),
        timeline_plan_id: planId,
        workspace_id: params.workspaceId,
        task_id: draftBlock.taskId,
        title: draftBlock.title,
        start_local: draftBlock.startLocal,
        end_local: draftBlock.endLocal,
        block_kind: draftBlock.blockKind,
        priority_rank: draftBlock.priorityRank,
        is_important: draftBlock.isImportant,
        state: "planned",
        overflow_reason: null,
        created_at: params.createdAt,
        updated_at: params.createdAt,
      });
    }
  });

  return {
    planId,
    blockCount: params.draft.blocks.length,
    dateLocal: params.draft.dateLocal,
    supersededPlanId,
  };
}

export function persistTimelineFromPlanText(params: {
  dbModule: MinimeDbModule;
  workspace: MinimeWorkspaceRow;
  tasks: MinimeTaskRow[];
  outputText: string;
  source: "initial" | "replan" | "fallback";
  createdAt: number;
}): { planId: string; blockCount: number; dateLocal: string } | null {
  const draft = buildTimelineDraftFromPlanText({
    dbModule: params.dbModule,
    workspace: params.workspace,
    tasks: params.tasks,
    outputText: params.outputText,
    createdAt: params.createdAt,
  });
  if (!draft) {
    return null;
  }
  const applied = applyTimelineDraftAsActivePlan({
    dbModule: params.dbModule,
    workspaceId: params.workspace.id,
    source: params.source,
    draft,
    createdAt: params.createdAt,
  });
  return {
    planId: applied.planId,
    blockCount: applied.blockCount,
    dateLocal: applied.dateLocal,
  };
}

export function markTaskTimelineStarted(params: {
  dbModule: MinimeDbModule;
  workspace: MinimeWorkspaceRow;
  taskId: string;
  at: number;
}): void {
  const timezone = params.workspace.timezone ?? "UTC";
  const local = getLocalClock(timezone, params.at);
  const activePlan = resolveActivePlanForDate(
    params.dbModule,
    params.workspace.id,
    local.dateLocal,
  );
  if (!activePlan) {
    return;
  }
  const blocks = params.dbModule
    .getRepositories()
    .timeline.blocks.listByWorkspace(params.workspace.id, { limit: 500 })
    .filter(
      (block) =>
        block.timeline_plan_id === activePlan.id &&
        block.task_id === params.taskId &&
        (block.state === "planned" || block.state === "started"),
    )
    .sort((a, b) => a.start_local.localeCompare(b.start_local));
  const target = blocks[0];
  if (!target) {
    return;
  }
  params.dbModule.getRepositories().timeline.blocks.patchById(params.workspace.id, target.id, {
    state: "started",
    updated_at: params.at,
  });
}

export function markTaskTimelineDone(params: {
  dbModule: MinimeDbModule;
  workspace: MinimeWorkspaceRow;
  taskId: string;
  at: number;
}): { lateByMin: number; block: MinimeTimelineBlockRow } | null {
  const timezone = params.workspace.timezone ?? "UTC";
  const local = getLocalClock(timezone, params.at);
  const activePlan = resolveActivePlanForDate(
    params.dbModule,
    params.workspace.id,
    local.dateLocal,
  );
  if (!activePlan) {
    return null;
  }
  const blocks = params.dbModule
    .getRepositories()
    .timeline.blocks.listByWorkspace(params.workspace.id, { limit: 500 })
    .filter(
      (block) =>
        block.timeline_plan_id === activePlan.id &&
        block.task_id === params.taskId &&
        (block.state === "started" || block.state === "planned"),
    )
    .sort((a, b) => a.start_local.localeCompare(b.start_local));
  const target = blocks[0];
  if (!target) {
    return null;
  }

  params.dbModule.getRepositories().timeline.blocks.patchById(params.workspace.id, target.id, {
    state: "done",
    updated_at: params.at,
  });

  const endMin = parseClockMinutes(target.end_local);
  const lateByMin = endMin === null ? 0 : Math.max(0, local.minutes - endMin);
  return {
    lateByMin,
    block: target,
  };
}
