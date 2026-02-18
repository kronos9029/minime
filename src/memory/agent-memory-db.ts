import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import { requireNodeSqlite } from "./sqlite.js";
import type { MemorySearchResult } from "./types.js";

const MEMORY_DB_PREFIX = "db/memory/";
const MEMORY_DB_TABLE = "memories";
const DEFAULT_DB_WORKSPACE_ID = "global";

type DbMemoryRow = {
  id: string;
  path: string | null;
  text: string;
  created_at: number;
  updated_at: number | null;
  last_used_at: number | null;
};

type DbTableInfoRow = {
  name: string;
};

export function isDbMemoryPath(value: string): boolean {
  return value.trim().replace(/\\/g, "/").startsWith(MEMORY_DB_PREFIX);
}

export function normalizeDbMemoryPath(input?: string, nowMs = Date.now()): string {
  const normalizedInput = (input ?? "").trim().replace(/\\/g, "/");
  let rel = normalizedInput;
  if (rel.startsWith(MEMORY_DB_PREFIX)) {
    rel = rel.slice(MEMORY_DB_PREFIX.length);
  }
  rel = rel.replace(/^\/+/, "");
  const parts = rel
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => Boolean(segment) && segment !== "." && segment !== "..");
  const fallbackDate = new Date(nowMs).toISOString().slice(0, 10);
  const fallbackName = `${fallbackDate}.md`;
  const safeRel = parts.length > 0 ? parts.join("/") : fallbackName;
  const withExt = safeRel.toLowerCase().endsWith(".md") ? safeRel : `${safeRel}.md`;
  return `${MEMORY_DB_PREFIX}${withExt}`;
}

export type PutDbMemoryParams = {
  dbPath: string;
  workspaceId?: string;
  content: string;
  path?: string;
  append?: boolean;
  nowMs?: number;
};

export type PutDbMemoryResult = {
  path: string;
  created: boolean;
  bytes: number;
  lines: number;
};

export function putDbMemoryEntry(params: PutDbMemoryParams): PutDbMemoryResult {
  const payload = params.content.trim();
  if (!payload) {
    throw new Error("content required");
  }
  const nowMs = Number.isFinite(params.nowMs) ? (params.nowMs as number) : Date.now();
  const relPath = normalizeDbMemoryPath(params.path, nowMs);
  const workspaceId = normalizeDbMemoryWorkspaceId(params.workspaceId);
  return withMemoryDb(params.dbPath, (db) => {
    if (workspaceId === DEFAULT_DB_WORKSPACE_ID) {
      ensureGlobalWorkspace(db, nowMs);
    }
    const existing = db
      .prepare(
        `SELECT id, text
         FROM ${MEMORY_DB_TABLE}
         WHERE workspace_id = ? AND path = ? AND kind = 'memory'`,
      )
      .get(workspaceId, relPath) as { id: string; text: string } | undefined;
    const append = params.append !== false;
    const nextContent = append && existing?.text ? `${existing.text.trimEnd()}\n${payload}` : payload;

    if (existing) {
      db.prepare(
        `UPDATE ${MEMORY_DB_TABLE}
         SET text = ?, kind = 'memory', updated_at = ?, last_used_at = ?
         WHERE workspace_id = ? AND path = ?`,
      ).run(nextContent, nowMs, nowMs, workspaceId, relPath);
    } else {
      db.prepare(
        `INSERT INTO ${MEMORY_DB_TABLE}
         (id, workspace_id, path, kind, text, tags_json, strength, created_at, updated_at, last_used_at)
         VALUES (?, ?, ?, 'memory', ?, '[]', 1.0, ?, ?, NULL)`,
      ).run(randomUUID(), workspaceId, relPath, nextContent, nowMs, nowMs);
    }

    return {
      path: relPath,
      created: !existing,
      bytes: Buffer.byteLength(nextContent, "utf-8"),
      lines: nextContent.split("\n").length,
    };
  });
}

export function getDbMemoryEntry(params: {
  dbPath: string;
  workspaceId?: string;
  path: string;
  from?: number;
  lines?: number;
}): { path: string; text: string } {
  const relPath = normalizeDbMemoryPath(params.path);
  const workspaceId = normalizeDbMemoryWorkspaceId(params.workspaceId);
  return withMemoryDb(params.dbPath, (db) => {
    const row = db
      .prepare(
        `SELECT text
         FROM ${MEMORY_DB_TABLE}
         WHERE workspace_id = ? AND path = ? AND kind = 'memory'`,
      )
      .get(workspaceId, relPath) as { text: string } | undefined;
    if (!row) {
      throw new Error("memory entry not found");
    }
    if (!params.from && !params.lines) {
      return { path: relPath, text: row.text };
    }
    const textLines = row.text.split("\n");
    const start = Math.max(1, params.from ?? 1);
    const count = Math.max(1, params.lines ?? textLines.length);
    const slice = textLines.slice(start - 1, start - 1 + count);
    return { path: relPath, text: slice.join("\n") };
  });
}

export function searchDbMemoryEntries(params: {
  dbPath: string;
  workspaceId?: string;
  query: string;
  maxResults?: number;
  minScore?: number;
}): MemorySearchResult[] {
  const query = params.query.trim();
  if (!query) {
    return [];
  }
  const maxResults = Math.max(1, Math.floor(params.maxResults ?? 6));
  const minScore = Math.max(0, Math.min(1, params.minScore ?? 0));
  const queryLower = query.toLowerCase();
  const tokens = tokenizeQuery(queryLower);
  const workspaceId = normalizeDbMemoryWorkspaceId(params.workspaceId);

  return withMemoryDb(params.dbPath, (db) => {
    const rows = db
      .prepare(
        `SELECT id, path, text, created_at, updated_at, last_used_at
         FROM ${MEMORY_DB_TABLE}
         WHERE workspace_id = ? AND kind = 'memory'
         ORDER BY COALESCE(updated_at, last_used_at, created_at) DESC
         LIMIT 500`,
      )
      .all(workspaceId) as DbMemoryRow[];

    const scored = rows
      .map((row, rank) => scoreRow(row, queryLower, tokens, rank))
      .filter((entry): entry is MemorySearchResult => Boolean(entry))
      .filter((entry) => entry.score >= minScore)
      .toSorted((a, b) => b.score - a.score)
      .slice(0, maxResults);

    return scored;
  });
}

function tokenizeQuery(value: string): string[] {
  const matches = value.match(/[a-z0-9]{2,}/g) ?? [];
  return Array.from(new Set(matches));
}

function scoreRow(
  row: DbMemoryRow,
  queryLower: string,
  tokens: string[],
  rank: number,
): MemorySearchResult | null {
  const content = row.text ?? "";
  const contentLower = content.toLowerCase();
  const hasExact = contentLower.includes(queryLower);
  const matchedTokens = tokens.filter((token) => contentLower.includes(token)).length;
  const tokenScore = tokens.length > 0 ? matchedTokens / tokens.length : 0;
  if (!hasExact && tokenScore <= 0) {
    return null;
  }

  const baseScore = hasExact ? 0.85 : Math.max(0.35, tokenScore * 0.8);
  const recencyBoost = Math.max(0, 0.12 - rank * 0.01);
  const score = Math.min(0.99, baseScore + recencyBoost);
  const snippetInfo = buildSnippet(content, queryLower, tokens);
  const rowPath = row.path?.trim();
  const resultPath =
    rowPath && rowPath.length > 0 ? rowPath : `${MEMORY_DB_PREFIX}minime/${row.id}.md`;

  return {
    path: resultPath,
    startLine: snippetInfo.startLine,
    endLine: snippetInfo.endLine,
    score,
    snippet: snippetInfo.snippet,
    source: "memory",
  };
}

function buildSnippet(
  content: string,
  queryLower: string,
  tokens: string[],
): {
  snippet: string;
  startLine: number;
  endLine: number;
} {
  if (!content) {
    return { snippet: "", startLine: 1, endLine: 1 };
  }
  const contentLower = content.toLowerCase();
  const indexes: number[] = [];
  const exactIdx = contentLower.indexOf(queryLower);
  if (exactIdx >= 0) {
    indexes.push(exactIdx);
  }
  for (const token of tokens) {
    const idx = contentLower.indexOf(token);
    if (idx >= 0) {
      indexes.push(idx);
    }
  }
  const anchor = indexes.length > 0 ? Math.min(...indexes) : 0;
  const start = Math.max(0, anchor - 220);
  const end = Math.min(content.length, anchor + 520);
  const snippet = content.slice(start, end).trim();
  const startLine = content.slice(0, start).split("\n").length;
  const endLine = startLine + Math.max(0, snippet.split("\n").length - 1);
  return { snippet, startLine, endLine };
}

function withMemoryDb<T>(dbPath: string, run: (db: import("node:sqlite").DatabaseSync) => T): T {
  const dir = path.dirname(dbPath);
  fsSync.mkdirSync(dir, { recursive: true });
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 3000");
    assertUnifiedMemorySchema(db);
    return run(db);
  } finally {
    db.close();
  }
}

function normalizeDbMemoryWorkspaceId(input?: string): string {
  const normalized = (input ?? "").trim();
  return normalized || DEFAULT_DB_WORKSPACE_ID;
}

function assertUnifiedMemorySchema(db: import("node:sqlite").DatabaseSync): void {
  const tableInfo = db.prepare(`PRAGMA table_info(${MEMORY_DB_TABLE})`).all() as DbTableInfoRow[];
  if (tableInfo.length === 0) {
    throw new Error("memories table not found. Run Mini-Me DB migrations first.");
  }
  const requiredColumns = [
    "id",
    "workspace_id",
    "path",
    "kind",
    "text",
    "tags_json",
    "strength",
    "created_at",
    "updated_at",
    "last_used_at",
  ];
  const available = new Set(tableInfo.map((column) => column.name));
  for (const column of requiredColumns) {
    if (!available.has(column)) {
      throw new Error(`memories table missing required column "${column}".`);
    }
  }
}

function ensureGlobalWorkspace(db: import("node:sqlite").DatabaseSync, nowMs: number): void {
  const exists = db.prepare("SELECT id FROM workspaces WHERE id = ?").get(DEFAULT_DB_WORKSPACE_ID) as
    | { id: string }
    | undefined;
  if (exists) {
    return;
  }
  db.prepare(
    `INSERT INTO workspaces
     (id, telegram_user_id, telegram_chat_id, timezone, tz_source, status, created_at, updated_at)
     VALUES (?, ?, ?, NULL, 'default', 'active', ?, ?)`,
  ).run(DEFAULT_DB_WORKSPACE_ID, 0, 0, nowMs, nowMs);
}
