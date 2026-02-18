import os from "node:os";
import path from "node:path";
import { Type } from "@sinclair/typebox";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveStateDir } from "../../config/paths.js";
import type { MemoryCitationsMode } from "../../config/types.memory.js";
import {
  getDbMemoryEntry,
  isDbMemoryPath,
  putDbMemoryEntry,
  searchDbMemoryEntries,
} from "../../memory/agent-memory-db.js";
import type { MemorySearchResult } from "../../memory/types.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { resolveMemorySearchConfig } from "../memory-search.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readNumberParam, readStringParam } from "./common.js";

const DEFAULT_MEMORY_DB_WORKSPACE_ID = "global";

type MemoryDbScope = {
  dbPath: string;
  workspaceId: string;
};

const MemorySearchSchema = Type.Object({
  query: Type.String(),
  maxResults: Type.Optional(Type.Number()),
  minScore: Type.Optional(Type.Number()),
});

const MemoryGetSchema = Type.Object({
  path: Type.String(),
  from: Type.Optional(Type.Number()),
  lines: Type.Optional(Type.Number()),
});

const MemoryPutSchema = Type.Object({
  content: Type.String(),
  path: Type.Optional(Type.String()),
  append: Type.Optional(Type.Boolean()),
});

function resolveMemoryToolContext(options: { config?: OpenClawConfig; agentSessionKey?: string }) {
  const cfg = options.config;
  if (!cfg) {
    return null;
  }
  const agentId = resolveSessionAgentId({
    sessionKey: options.agentSessionKey,
    config: cfg,
  });
  const memorySearch = resolveMemorySearchConfig(cfg, agentId);
  if (!memorySearch) {
    return null;
  }
  const memoryDbScope = resolveMemoryDbScope({
    sessionKey: options.agentSessionKey,
  });
  return { cfg, memorySearch, memoryDbScope };
}

export function createMemorySearchTool(options: {
  config?: OpenClawConfig;
  agentSessionKey?: string;
}): AnyAgentTool | null {
  const ctx = resolveMemoryToolContext(options);
  if (!ctx) {
    return null;
  }
  const { cfg, memorySearch, memoryDbScope } = ctx;
  return {
    label: "Memory Search",
    name: "memory_search",
    description:
      "Mandatory recall step: search DB-backed memory entries only (memories table in minime.sqlite) and return top snippets with path + lines.",
    parameters: MemorySearchSchema,
    execute: async (_toolCallId, params) => {
      const query = readStringParam(params, "query", { required: true });
      const maxResults = readNumberParam(params, "maxResults");
      const minScore = readNumberParam(params, "minScore");
      const effectiveMaxResults = Math.max(
        1,
        Math.floor(maxResults ?? memorySearch.query.maxResults),
      );
      const effectiveMinScore = minScore ?? memorySearch.query.minScore;
      const dbSearch = searchMemoryDbSafely({
        dbPath: memoryDbScope.dbPath,
        workspaceId: memoryDbScope.workspaceId,
        query,
        maxResults: effectiveMaxResults,
        minScore: effectiveMinScore,
      });
      const citationsMode = resolveMemoryCitationsMode(cfg);
      const includeCitations = shouldIncludeCitations({
        mode: citationsMode,
        sessionKey: options.agentSessionKey,
      });
      const results = decorateCitations(dbSearch.results, includeCitations);
      if (dbSearch.error) {
        return jsonResult({
          results,
          provider: "memory-db",
          model: "memory-db",
          citations: citationsMode,
          mode: "db-only",
          error: dbSearch.error,
        });
      }
      return jsonResult({
        results,
        provider: "memory-db",
        model: "memory-db",
        citations: citationsMode,
        mode: "db-only",
      });
    },
  };
}

export function createMemoryGetTool(options: {
  config?: OpenClawConfig;
  agentSessionKey?: string;
}): AnyAgentTool | null {
  const ctx = resolveMemoryToolContext(options);
  if (!ctx) {
    return null;
  }
  const { memoryDbScope } = ctx;
  return {
    label: "Memory Get",
    name: "memory_get",
    description:
      "Safe snippet read from DB-backed memory paths (db/memory/*) with optional from/lines; use after memory_search to pull only needed lines.",
    parameters: MemoryGetSchema,
    execute: async (_toolCallId, params) => {
      const relPath = readStringParam(params, "path", { required: true });
      const from = readNumberParam(params, "from", { integer: true });
      const lines = readNumberParam(params, "lines", { integer: true });
      if (!isDbMemoryPath(relPath)) {
        return jsonResult({
          path: relPath,
          text: "",
          disabled: true,
          error: "Only db/memory/* paths are supported.",
        });
      }
      try {
        const result = getDbMemoryEntry({
          dbPath: memoryDbScope.dbPath,
          workspaceId: memoryDbScope.workspaceId,
          path: relPath,
          from: from ?? undefined,
          lines: lines ?? undefined,
        });
        return jsonResult(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResult({ path: relPath, text: "", disabled: true, error: message });
      }
    },
  };
}

export function createMemoryPutTool(options: {
  config?: OpenClawConfig;
  agentSessionKey?: string;
}): AnyAgentTool | null {
  const ctx = resolveMemoryToolContext(options);
  if (!ctx) {
    return null;
  }
  const { memoryDbScope } = ctx;
  return {
    label: "Memory Put",
    name: "memory_put",
    description:
      "Persist durable memory into DB-backed entries (db/memory/*.md). Default behavior appends new notes; use append=false to replace a path.",
    parameters: MemoryPutSchema,
    execute: async (_toolCallId, params) => {
      const content = readStringParam(params, "content", { required: true });
      const targetPath = readStringParam(params, "path");
      const append = readBooleanParam(params, "append");
      try {
        const result = putDbMemoryEntry({
          dbPath: memoryDbScope.dbPath,
          workspaceId: memoryDbScope.workspaceId,
          content,
          path: targetPath,
          append,
        });
        return jsonResult(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResult({ disabled: true, error: message });
      }
    },
  };
}

function resolveMemoryCitationsMode(cfg: OpenClawConfig): MemoryCitationsMode {
  const mode = cfg.memory?.citations;
  if (mode === "on" || mode === "off" || mode === "auto") {
    return mode;
  }
  return "auto";
}

function decorateCitations(results: MemorySearchResult[], include: boolean): MemorySearchResult[] {
  if (!include) {
    return results.map((entry) => ({ ...entry, citation: undefined }));
  }
  return results.map((entry) => {
    const citation = formatCitation(entry);
    const snippet = `${entry.snippet.trim()}\n\nSource: ${citation}`;
    return { ...entry, citation, snippet };
  });
}

function formatCitation(entry: MemorySearchResult): string {
  const lineRange =
    entry.startLine === entry.endLine
      ? `#L${entry.startLine}`
      : `#L${entry.startLine}-L${entry.endLine}`;
  return `${entry.path}${lineRange}`;
}

function shouldIncludeCitations(params: {
  mode: MemoryCitationsMode;
  sessionKey?: string;
}): boolean {
  if (params.mode === "on") {
    return true;
  }
  if (params.mode === "off") {
    return false;
  }
  // auto: show citations in direct chats; suppress in groups/channels by default.
  const chatType = deriveChatTypeFromSessionKey(params.sessionKey);
  return chatType === "direct";
}

function deriveChatTypeFromSessionKey(sessionKey?: string): "direct" | "group" | "channel" {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed?.rest) {
    return "direct";
  }
  const tokens = new Set(parsed.rest.toLowerCase().split(":").filter(Boolean));
  if (tokens.has("channel")) {
    return "channel";
  }
  if (tokens.has("group")) {
    return "group";
  }
  return "direct";
}

function searchMemoryDbSafely(params: {
  dbPath: string;
  workspaceId: string;
  query: string;
  maxResults: number;
  minScore: number;
}): { results: MemorySearchResult[]; error?: string } {
  try {
    return {
      results: searchDbMemoryEntries({
        dbPath: params.dbPath,
        workspaceId: params.workspaceId,
        query: params.query,
        maxResults: params.maxResults,
        minScore: params.minScore,
      }),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { results: [], error: message };
  }
}

function readBooleanParam(params: Record<string, unknown>, key: string): boolean | undefined {
  const raw = params[key];
  if (typeof raw === "boolean") {
    return raw;
  }
  if (typeof raw === "string") {
    const value = raw.trim().toLowerCase();
    if (value === "true") {
      return true;
    }
    if (value === "false") {
      return false;
    }
  }
  return undefined;
}

function resolveMemoryDbScope(params: {
  sessionKey?: string;
}): MemoryDbScope {
  const workspaceId = parseMinimeWorkspaceIdFromSessionKey(params.sessionKey);
  return {
    dbPath: resolveMinimeDatabasePath(),
    workspaceId: workspaceId ?? DEFAULT_MEMORY_DB_WORKSPACE_ID,
  };
}

function parseMinimeWorkspaceIdFromSessionKey(sessionKey?: string): string | null {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed?.rest) {
    return null;
  }
  const segments = parsed.rest.split(":");
  if (segments.length < 4) {
    return null;
  }
  if (segments[0]?.toLowerCase() !== "minime-reason") {
    return null;
  }
  const rawWorkspace = segments[2]?.trim();
  if (!rawWorkspace) {
    return null;
  }
  const decoded = decodeSessionToken(rawWorkspace);
  return decoded || DEFAULT_MEMORY_DB_WORKSPACE_ID;
}

function decodeSessionToken(value: string): string {
  try {
    return decodeURIComponent(value).trim();
  } catch {
    return value.trim();
  }
}

function resolveMinimeDatabasePath(): string {
  const stateDir = resolveStateDir(process.env, os.homedir);
  return path.join(stateDir, "minime", "minime.sqlite");
}
