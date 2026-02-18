import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";

type DbSearchCall = {
  dbPath: string;
  workspaceId?: string;
  query: string;
};

type DbGetCall = {
  dbPath: string;
  workspaceId?: string;
  path: string;
};

type DbPutCall = {
  dbPath: string;
  workspaceId?: string;
  path?: string;
  content: string;
  append?: boolean;
};

let dbSearchImpl: () => unknown[] = () => [
  {
    path: "db/memory/2026-02-18.md",
    startLine: 5,
    endLine: 7,
    score: 0.9,
    snippet: "User prefers codex CLI",
    source: "memory" as const,
  },
];
let dbGetImpl: (path: string) => { path: string; text: string } = (path) => ({
  path,
  text: "",
});
let dbPutImpl: () => unknown = () => ({
  path: "db/memory/2026-02-18.md",
  created: true,
  bytes: 12,
  lines: 1,
});
let dbSearchCalls: DbSearchCall[] = [];
let dbGetCalls: DbGetCall[] = [];
let dbPutCalls: DbPutCall[] = [];

vi.mock("../../memory/agent-memory-db.js", () => {
  return {
    isDbMemoryPath: (value: string) => value.startsWith("db/memory/"),
    searchDbMemoryEntries: (params: DbSearchCall) => {
      dbSearchCalls.push(params);
      return dbSearchImpl();
    },
    getDbMemoryEntry: (params: DbGetCall) => {
      dbGetCalls.push(params);
      return dbGetImpl(params.path);
    },
    putDbMemoryEntry: (params: DbPutCall) => {
      dbPutCalls.push(params);
      return dbPutImpl();
    },
  };
});

import { createMemoryGetTool, createMemoryPutTool, createMemorySearchTool } from "./memory-tool.js";

function asOpenClawConfig(config: Partial<OpenClawConfig>): OpenClawConfig {
  return config as OpenClawConfig;
}

function normalizePathSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

beforeEach(() => {
  dbSearchImpl = () => [
    {
      path: "db/memory/2026-02-18.md",
      startLine: 5,
      endLine: 7,
      score: 0.9,
      snippet: "User prefers codex CLI",
      source: "memory" as const,
    },
  ];
  dbGetImpl = (path) => ({ path, text: "" });
  dbPutImpl = () => ({
    path: "db/memory/2026-02-18.md",
    created: true,
    bytes: 12,
    lines: 1,
  });
  dbSearchCalls = [];
  dbGetCalls = [];
  dbPutCalls = [];
  vi.clearAllMocks();
});

describe("memory search citations", () => {
  it("appends source information when citations are enabled", async () => {
    const cfg = asOpenClawConfig({
      memory: { citations: "on" },
      agents: { list: [{ id: "main", default: true }] },
    });
    const tool = createMemorySearchTool({ config: cfg });
    if (!tool) {
      throw new Error("tool missing");
    }
    const result = await tool.execute("call_citations_on", { query: "notes" });
    const details = result.details as { results: Array<{ snippet: string; citation?: string }> };
    expect(details.results[0]?.snippet).toMatch(/Source: db\/memory\/2026-02-18.md#L5-L7/);
    expect(details.results[0]?.citation).toBe("db/memory/2026-02-18.md#L5-L7");
  });

  it("leaves snippet untouched when citations are off", async () => {
    const cfg = asOpenClawConfig({
      memory: { citations: "off" },
      agents: { list: [{ id: "main", default: true }] },
    });
    const tool = createMemorySearchTool({ config: cfg });
    if (!tool) {
      throw new Error("tool missing");
    }
    const result = await tool.execute("call_citations_off", { query: "notes" });
    const details = result.details as { results: Array<{ snippet: string; citation?: string }> };
    expect(details.results[0]?.snippet).not.toMatch(/Source:/);
    expect(details.results[0]?.citation).toBeUndefined();
  });

  it("honors auto mode for direct chats", async () => {
    const cfg = asOpenClawConfig({
      memory: { citations: "auto" },
      agents: { list: [{ id: "main", default: true }] },
    });
    const tool = createMemorySearchTool({
      config: cfg,
      agentSessionKey: "agent:main:discord:dm:u123",
    });
    if (!tool) {
      throw new Error("tool missing");
    }
    const result = await tool.execute("auto_mode_direct", { query: "notes" });
    const details = result.details as { results: Array<{ snippet: string }> };
    expect(details.results[0]?.snippet).toMatch(/Source:/);
  });

  it("suppresses citations for auto mode in group chats", async () => {
    const cfg = asOpenClawConfig({
      memory: { citations: "auto" },
      agents: { list: [{ id: "main", default: true }] },
    });
    const tool = createMemorySearchTool({
      config: cfg,
      agentSessionKey: "agent:main:discord:group:c123",
    });
    if (!tool) {
      throw new Error("tool missing");
    }
    const result = await tool.execute("auto_mode_group", { query: "notes" });
    const details = result.details as { results: Array<{ snippet: string }> };
    expect(details.results[0]?.snippet).not.toMatch(/Source:/);
  });
});

describe("memory tools (db-only)", () => {
  it("returns db errors safely for memory_search", async () => {
    dbSearchImpl = () => {
      throw new Error("db busy");
    };

    const cfg = asOpenClawConfig({
      memory: { citations: "off" },
      agents: { list: [{ id: "main", default: true }] },
    });
    const tool = createMemorySearchTool({ config: cfg });
    if (!tool) {
      throw new Error("tool missing");
    }
    const result = await tool.execute("call_db_error", { query: "hello" });
    expect(result.details).toEqual({
      results: [],
      provider: "memory-db",
      model: "memory-db",
      citations: "off",
      mode: "db-only",
      error: "db busy",
    });
  });

  it("rejects non db/memory path for memory_get", async () => {
    const cfg = asOpenClawConfig({
      agents: { list: [{ id: "main", default: true }] },
    });
    const tool = createMemoryGetTool({ config: cfg });
    if (!tool) {
      throw new Error("tool missing");
    }
    const result = await tool.execute("call_get_non_db", { path: "MEMORY.md" });
    expect(result.details).toEqual({
      path: "MEMORY.md",
      text: "",
      disabled: true,
      error: "Only db/memory/* paths are supported.",
    });
  });

  it("reads db memory entries via memory_get", async () => {
    dbGetImpl = (path) => ({ path, text: "db note line 1\ndb note line 2" });
    const cfg = asOpenClawConfig({
      agents: { list: [{ id: "main", default: true }] },
    });
    const tool = createMemoryGetTool({ config: cfg });
    if (!tool) {
      throw new Error("tool missing");
    }
    const result = await tool.execute("call_db_get", { path: "db/memory/2026-02-18.md" });
    expect(result.details).toEqual({
      path: "db/memory/2026-02-18.md",
      text: "db note line 1\ndb note line 2",
    });
  });

  it("stores db memory entries via memory_put", async () => {
    dbPutImpl = () => ({
      path: "db/memory/2026-02-18.md",
      created: false,
      bytes: 42,
      lines: 3,
    });
    const cfg = asOpenClawConfig({
      agents: { list: [{ id: "main", default: true }] },
    });
    const tool = createMemoryPutTool({ config: cfg });
    if (!tool) {
      throw new Error("tool missing");
    }
    const result = await tool.execute("call_db_put", {
      path: "db/memory/2026-02-18.md",
      content: "durable note",
      append: true,
    });
    expect(result.details).toEqual({
      path: "db/memory/2026-02-18.md",
      created: false,
      bytes: 42,
      lines: 3,
    });
  });

  it("routes non-minime sessions to minime sqlite with global scope", async () => {
    const cfg = asOpenClawConfig({
      memory: { citations: "off" },
      agents: { list: [{ id: "main", default: true }] },
    });
    const tool = createMemorySearchTool({
      config: cfg,
      agentSessionKey: "agent:main:telegram:dm:1234",
    });
    if (!tool) {
      throw new Error("tool missing");
    }
    await tool.execute("call_db_search_global", { query: "codex" });

    expect(dbSearchCalls[0]?.workspaceId).toBe("global");
    expect(normalizePathSlashes(dbSearchCalls[0]?.dbPath ?? "")).toMatch(
      /\/minime\/minime\.sqlite$/,
    );
  });

  it("routes minime reasoning sessions to minime DB with workspace scoping", async () => {
    const cfg = asOpenClawConfig({
      memory: { citations: "off" },
      agents: { list: [{ id: "main", default: true }] },
    });
    const sessionKey = "agent:main:minime-reason:interactive:ws-alpha:run-1";

    const searchTool = createMemorySearchTool({ config: cfg, agentSessionKey: sessionKey });
    if (!searchTool) {
      throw new Error("search tool missing");
    }
    await searchTool.execute("call_db_search_minime", { query: "alpha" });

    const getTool = createMemoryGetTool({ config: cfg, agentSessionKey: sessionKey });
    if (!getTool) {
      throw new Error("get tool missing");
    }
    await getTool.execute("call_db_get_minime", { path: "db/memory/2026-02-18.md" });

    const putTool = createMemoryPutTool({ config: cfg, agentSessionKey: sessionKey });
    if (!putTool) {
      throw new Error("put tool missing");
    }
    await putTool.execute("call_db_put_minime", {
      path: "db/memory/2026-02-18.md",
      content: "workspace memory",
      append: true,
    });

    expect(dbSearchCalls[0]?.workspaceId).toBe("ws-alpha");
    expect(normalizePathSlashes(dbSearchCalls[0]?.dbPath ?? "")).toMatch(
      /\/minime\/minime\.sqlite$/,
    );
    expect(dbGetCalls[0]?.workspaceId).toBe("ws-alpha");
    expect(normalizePathSlashes(dbGetCalls[0]?.dbPath ?? "")).toMatch(/\/minime\/minime\.sqlite$/);
    expect(dbPutCalls[0]?.workspaceId).toBe("ws-alpha");
    expect(normalizePathSlashes(dbPutCalls[0]?.dbPath ?? "")).toMatch(/\/minime\/minime\.sqlite$/);
  });
});
