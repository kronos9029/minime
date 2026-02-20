import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveStateDir } from "../../config/paths.js";
import { requireNodeSqlite } from "../../memory/sqlite.js";

const MAX_MEMORY_ROWS = 48;
const MAX_CONTEXT_MEMORY_ITEMS = 8;
const MAX_MEMORY_TEXT_LENGTH = 220;
const MAX_CONTEXT_CHARS = 3_200;
const MAX_PERSONALITY_CHARS = 480;

type MinimeWorkspaceRow = {
  id: string;
  timezone: string | null;
  status: string | null;
};

type MinimeMemoryRow = {
  path: string | null;
  text: string;
  strength: number | null;
  created_at: number;
  updated_at: number | null;
  last_used_at: number | null;
};

type MinimePersonalityRow = {
  weights_json: string | null;
  preferences_json: string | null;
  style_profile_json: string | null;
};

type ScoredMemoryRow = MinimeMemoryRow & {
  score: number;
};

export function buildMinimeFreetextContextSection(params: {
  channel?: string;
  senderId?: string;
  from?: string;
  to?: string;
  sessionKey?: string;
  dbPath?: string;
  nowMs?: number;
}): string | undefined {
  if (!isTelegramContext(params)) {
    return undefined;
  }
  const senderId = resolveTelegramSenderId(params);
  if (senderId === null) {
    return undefined;
  }
  const dbPath = resolveMinimeDbPath(params.dbPath);
  if (!fsSync.existsSync(dbPath)) {
    return undefined;
  }
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 3000");
    if (!hasTable(db, "workspaces") || !hasTable(db, "memories")) {
      return undefined;
    }
    const workspace = resolveWorkspace(db, senderId, params);
    if (!workspace) {
      return undefined;
    }
    const personality = hasTable(db, "personality_profiles")
      ? resolvePersonalityProfile(db, workspace.id)
      : null;
    const memories = resolveMemories(db, workspace.id);
    return renderContextSection({
      workspace,
      personality,
      memories,
      nowMs: params.nowMs ?? Date.now(),
    });
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

function isTelegramContext(params: {
  channel?: string;
  from?: string;
  to?: string;
  sessionKey?: string;
}): boolean {
  const channel = (params.channel ?? "").trim().toLowerCase();
  if (channel === "telegram") {
    return true;
  }
  const from = (params.from ?? "").trim().toLowerCase();
  const to = (params.to ?? "").trim().toLowerCase();
  if (from.startsWith("telegram:") || to.startsWith("telegram:")) {
    return true;
  }
  return (params.sessionKey ?? "").toLowerCase().includes(":telegram:");
}

function resolveMinimeDbPath(explicitPath?: string): string {
  const explicit = explicitPath?.trim();
  if (explicit) {
    return explicit;
  }
  const stateDir = resolveStateDir(process.env, os.homedir);
  return path.join(stateDir, "minime", "minime.sqlite");
}

function hasTable(db: import("node:sqlite").DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name: string } | undefined;
  return Boolean(row?.name);
}

function parseInteger(value: string | undefined): number | null {
  const normalized = (value ?? "").trim();
  if (!normalized || !/^-?\d+$/.test(normalized)) {
    return null;
  }
  const parsed = Number.parseInt(normalized, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseTelegramRouteChatId(value: string | undefined): number | null {
  const normalized = (value ?? "").trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (/^-?\d+$/.test(normalized)) {
    return Number.parseInt(normalized, 10);
  }
  const groupPrefix = "telegram:group:";
  if (normalized.startsWith(groupPrefix)) {
    const [chatId] = normalized.slice(groupPrefix.length).split(":");
    return /^-?\d+$/.test(chatId ?? "") ? Number.parseInt(chatId!, 10) : null;
  }
  const dmPrefix = "telegram:";
  if (normalized.startsWith(dmPrefix)) {
    const [chatId] = normalized.slice(dmPrefix.length).split(":");
    return /^-?\d+$/.test(chatId ?? "") ? Number.parseInt(chatId!, 10) : null;
  }
  return null;
}

function parseTelegramSenderIdFromSessionKey(sessionKey?: string): number | null {
  const normalized = (sessionKey ?? "").trim().toLowerCase();
  if (!normalized.includes(":telegram:")) {
    return null;
  }
  const directMatch = /:telegram:(?:dm|direct):(-?\d+)(?::|$)/i.exec(normalized);
  if (directMatch?.[1]) {
    return parseInteger(directMatch[1]);
  }
  const legacyMatch = /:telegram:(-?\d+)(?::|$)/i.exec(normalized);
  if (legacyMatch?.[1]) {
    return parseInteger(legacyMatch[1]);
  }
  return null;
}

function resolveTelegramSenderId(params: {
  senderId?: string;
  from?: string;
  to?: string;
  sessionKey?: string;
}): number | null {
  const senderFromField = parseInteger(params.senderId);
  if (senderFromField !== null && senderFromField > 0) {
    return senderFromField;
  }
  const fromId = parseTelegramRouteChatId(params.from);
  if (fromId !== null && fromId > 0) {
    return fromId;
  }
  const toId = parseTelegramRouteChatId(params.to);
  if (toId !== null && toId > 0) {
    return toId;
  }
  const sessionId = parseTelegramSenderIdFromSessionKey(params.sessionKey);
  if (sessionId !== null && sessionId > 0) {
    return sessionId;
  }
  return null;
}

function resolveWorkspace(
  db: import("node:sqlite").DatabaseSync,
  senderId: number,
  params: {
    from?: string;
    to?: string;
  },
): MinimeWorkspaceRow | null {
  const chatId = parseTelegramRouteChatId(params.to) ?? parseTelegramRouteChatId(params.from);
  if (chatId !== null) {
    const byChat = db
      .prepare(
        `SELECT id, timezone, status
         FROM workspaces
         WHERE telegram_user_id = ? AND telegram_chat_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(senderId, chatId) as MinimeWorkspaceRow | undefined;
    if (byChat) {
      return byChat.status === "disabled" ? null : byChat;
    }
  }

  const byUser = db
    .prepare(
      `SELECT id, timezone, status
       FROM workspaces
       WHERE telegram_user_id = ?
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .get(senderId) as MinimeWorkspaceRow | undefined;
  if (!byUser) {
    return null;
  }
  return byUser.status === "disabled" ? null : byUser;
}

function resolvePersonalityProfile(
  db: import("node:sqlite").DatabaseSync,
  workspaceId: string,
): MinimePersonalityRow | null {
  const row = db
    .prepare(
      `SELECT weights_json, preferences_json, style_profile_json
       FROM personality_profiles
       WHERE workspace_id = ?`,
    )
    .get(workspaceId) as MinimePersonalityRow | undefined;
  return row ?? null;
}

function resolveMemories(
  db: import("node:sqlite").DatabaseSync,
  workspaceId: string,
): MinimeMemoryRow[] {
  return db
    .prepare(
      `SELECT path, text, strength, created_at, updated_at, last_used_at
       FROM memories
       WHERE workspace_id = ? AND kind = 'memory'
       ORDER BY COALESCE(last_used_at, updated_at, created_at) DESC
       LIMIT ?`,
    )
    .all(workspaceId, MAX_MEMORY_ROWS) as MinimeMemoryRow[];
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

function redactText(value: string, maxLength: number): string {
  const compact = compactWhitespace(value);
  const redacted = compact
    .replace(/\bhttps?:\/\/\S+/gi, "[url]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email]")
    .replace(/\b\d{4,}\b/g, "#");
  return truncateText(redacted, maxLength);
}

function normalizeStrength(value: number | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 1;
  }
  return Math.max(0, Math.min(5, value));
}

function pickRecentTimestamp(row: MinimeMemoryRow): number {
  return row.last_used_at ?? row.updated_at ?? row.created_at;
}

function scoreMemory(row: MinimeMemoryRow, nowMs: number): number {
  const strengthScore = normalizeStrength(row.strength) / 5;
  const ageMs = Math.max(0, nowMs - pickRecentTimestamp(row));
  const ageDays = ageMs / 86_400_000;
  const recencyScore = 1 / (1 + ageDays / 7);
  return strengthScore * 0.6 + recencyScore * 0.4;
}

function safeParseJson(value: string | null): unknown {
  const normalized = value?.trim();
  if (!normalized) {
    return null;
  }
  try {
    return JSON.parse(normalized);
  } catch {
    return normalized;
  }
}

function summarizePersonalityField(label: string, value: string | null): string | null {
  const parsed = safeParseJson(value);
  if (!parsed) {
    return null;
  }
  if (label === "weights" && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const entries = Object.entries(parsed as Record<string, unknown>)
      .filter(([, raw]) => typeof raw === "number" && Number.isFinite(raw))
      .sort((a, b) => (b[1] as number) - (a[1] as number))
      .slice(0, 8);
    if (entries.length > 0) {
      const text = entries.map(([key, raw]) => `${key}=${(raw as number).toFixed(2)}`).join(", ");
      return `- ${label}: ${text}`;
    }
  }
  const serialized = typeof parsed === "string" ? parsed : JSON.stringify(parsed);
  return `- ${label}: ${redactText(serialized, MAX_PERSONALITY_CHARS)}`;
}

function formatTimestamp(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "n/a";
  }
  return new Date(value).toISOString();
}

function renderContextSection(params: {
  workspace: MinimeWorkspaceRow;
  personality: MinimePersonalityRow | null;
  memories: MinimeMemoryRow[];
  nowMs: number;
}): string {
  const lines: string[] = [
    "## Mini-Me Workspace Context (DB)",
    `- workspaceId: ${params.workspace.id}`,
    `- timezone: ${params.workspace.timezone ?? "UTC"}`,
  ];

  const personalityLines = [
    summarizePersonalityField("weights", params.personality?.weights_json ?? null),
    summarizePersonalityField("preferences", params.personality?.preferences_json ?? null),
    summarizePersonalityField("styleProfile", params.personality?.style_profile_json ?? null),
  ].filter((line): line is string => Boolean(line));
  if (personalityLines.length > 0) {
    lines.push("- personality:");
    lines.push(...personalityLines);
  } else {
    lines.push("- personality: no profile yet (memory-only fallback)");
  }

  const scored = params.memories
    .map((row) => ({ ...row, score: scoreMemory(row, params.nowMs) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CONTEXT_MEMORY_ITEMS);

  if (scored.length === 0) {
    lines.push("- memories: none");
    return lines.join("\n");
  }

  lines.push("- memories (recent + strong):");
  const picked = pickMemoryLinesWithinBudget(scored, lines.join("\n").length);
  if (picked.length === 0) {
    lines.push("- [truncated] memory context exceeded budget");
    return lines.join("\n");
  }
  lines.push(...picked);
  return lines.join("\n");
}

function pickMemoryLinesWithinBudget(rows: ScoredMemoryRow[], existingChars: number): string[] {
  const picked: string[] = [];
  let usedChars = existingChars;
  for (const row of rows) {
    const rowPath = row.path?.trim() ? row.path.trim() : "db/memory/unknown.md";
    const summary = redactText(row.text, MAX_MEMORY_TEXT_LENGTH);
    const line = `- [${normalizeStrength(row.strength).toFixed(1)} | ${formatTimestamp(
      pickRecentTimestamp(row),
    )}] ${rowPath}: ${summary}`;
    if (usedChars + line.length + 1 > MAX_CONTEXT_CHARS) {
      break;
    }
    picked.push(line);
    usedChars += line.length + 1;
  }
  return picked;
}
