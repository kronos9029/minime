import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MinimeModuleContext } from "../types.js";
import { createMinimeDbModule } from "./index.js";
import { MINIME_MIGRATION_VERSIONS } from "./migrations.js";
import { requireNodeSqlite } from "./sqlite.js";

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const cleanup = cleanupTasks.pop();
    if (!cleanup) {
      continue;
    }
    await cleanup();
  }
});

async function createDbFixture(): Promise<{ module: ReturnType<typeof createMinimeDbModule> }> {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "minime-db-"));
  cleanupTasks.push(async () => {
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  const logger = {
    info: (_message: string) => {},
    warn: (_message: string) => {},
    error: (_message: string) => {},
    debug: (_message: string) => {},
  };

  const runtime = {
    state: {
      resolveStateDir: () => stateDir,
    },
  } as MinimeModuleContext["runtime"];

  const api = {
    id: "minime",
    logger,
    runtime,
  } as unknown as MinimeModuleContext["api"];

  return {
    module: createMinimeDbModule({
      api,
      logger,
      runtime,
    }),
  };
}

describe("minime db module", () => {
  it("applies all migrations in canonical order and remains idempotent", async () => {
    const { module } = await createDbFixture();

    try {
      await module.init();
      await module.runMigrations();

      const db = module.getDatabase();
      const appliedRows = db
        .prepare("SELECT version FROM schema_migrations ORDER BY applied_at ASC, version ASC")
        .all() as Array<{ version: string }>;
      expect(appliedRows.map((row) => row.version)).toEqual(MINIME_MIGRATION_VERSIONS);

      const timelineTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'timeline_plans'")
        .get() as { name: string } | undefined;
      expect(timelineTable?.name).toBe("timeline_plans");

      const reasoningOutputTable = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'reasoning_outputs'",
        )
        .get() as { name: string } | undefined;
      expect(reasoningOutputTable?.name).toBe("reasoning_outputs");

      const actionProposalTable = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'reasoning_action_proposals'",
        )
        .get() as { name: string } | undefined;
      expect(actionProposalTable?.name).toBe("reasoning_action_proposals");
      const actionProposalColumns = db
        .prepare("PRAGMA table_info(reasoning_action_proposals)")
        .all() as Array<{ name: string }>;
      expect(actionProposalColumns.some((column) => column.name === "proposal_kind")).toBe(true);

      const agentMemoryTable = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_memory_entries'",
        )
        .get() as { name: string } | undefined;
      expect(agentMemoryTable).toBeUndefined();

      const memoriesColumns = db.prepare("PRAGMA table_info(memories)").all() as Array<{
        name: string;
      }>;
      const names = new Set(memoriesColumns.map((column) => column.name));
      expect(names.has("path")).toBe(true);
      expect(names.has("updated_at")).toBe(true);
    } finally {
      module.close();
    }
  });

  it("enforces workspace scoping in repository reads and writes", async () => {
    const { module } = await createDbFixture();

    try {
      await module.init();
      const repositories = module.getRepositories();
      const now = Date.now();

      repositories.core.workspaces.insert({
        id: "ws-a",
        telegram_user_id: 1001,
        telegram_chat_id: 1001,
        created_at: now,
        updated_at: now,
      });
      repositories.core.workspaces.insert({
        id: "ws-b",
        telegram_user_id: 1002,
        telegram_chat_id: 1002,
        created_at: now,
        updated_at: now,
      });

      repositories.core.tasks.insert({
        id: "task-a1",
        workspace_id: "ws-a",
        title: "Task A",
        created_at: now,
        updated_at: now,
      });
      repositories.core.tasks.insert({
        id: "task-b1",
        workspace_id: "ws-b",
        title: "Task B",
        created_at: now + 1,
        updated_at: now + 1,
      });

      const workspaceATasks = repositories.core.tasks.listByWorkspace("ws-a");
      expect(workspaceATasks).toHaveLength(1);
      expect(workspaceATasks[0]?.id).toBe("task-a1");
      expect(repositories.core.tasks.getById("ws-a", "task-b1")).toBeNull();
      expect(
        repositories.core.tasks.patchById("ws-a", "task-b1", { title: "Wrong workspace" }),
      ).toBe(false);

      expect(
        repositories.core.tasks.patchById("ws-a", "task-a1", { title: "Task A Updated" }),
      ).toBe(true);
      expect(repositories.core.tasks.getById("ws-a", "task-a1")?.title).toBe("Task A Updated");
      expect(repositories.core.tasks.deleteById("ws-a", "task-b1")).toBe(false);
      expect(repositories.core.tasks.deleteById("ws-a", "task-a1")).toBe(true);
      expect(repositories.core.tasks.listByWorkspace("ws-a")).toHaveLength(0);
      expect(repositories.core.tasks.listByWorkspace("ws-b")).toHaveLength(1);

      repositories.briefing.settings.upsert({
        workspace_id: "ws-a",
        updated_at: now,
        enabled: 1,
      });
      repositories.briefing.settings.upsert({
        workspace_id: "ws-b",
        updated_at: now,
        enabled: 0,
      });
      expect(repositories.briefing.settings.getByWorkspace("ws-a")?.enabled).toBe(1);
      expect(repositories.briefing.settings.getByWorkspace("ws-b")?.enabled).toBe(0);

      repositories.core.idempotency.upsert({
        key: "tg:update:123",
        workspace_id: "ws-a",
        source: "telegram",
        created_at: now,
      });
      expect(repositories.core.idempotency.exists("ws-a", "tg:update:123")).toBe(true);
      expect(repositories.core.idempotency.exists("ws-b", "tg:update:123")).toBe(false);
    } finally {
      module.close();
    }
  });

  it("applies unified memory migration and removes legacy agent_memory_entries table", async () => {
    const { module } = await createDbFixture();
    const dbPath = module.databasePath;
    const { DatabaseSync } = requireNodeSqlite();

    await fs.mkdir(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA foreign_keys = ON");
      db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version TEXT PRIMARY KEY,
          applied_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS workspaces (
          id TEXT PRIMARY KEY,
          telegram_user_id INTEGER NOT NULL UNIQUE,
          telegram_chat_id INTEGER NOT NULL,
          timezone TEXT,
          tz_source TEXT NOT NULL DEFAULT 'default'
            CHECK (tz_source IN ('default', 'location', 'manual')),
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'disabled')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          disabled_at INTEGER,
          deleted_at INTEGER
        );
        INSERT OR IGNORE INTO workspaces(id, telegram_user_id, telegram_chat_id, created_at, updated_at)
        VALUES('ws-legacy', 5001, 5001, 1, 1);
        CREATE TABLE IF NOT EXISTS memories (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK (kind IN ('rule', 'pattern', 'fact', 'summary')),
          text TEXT NOT NULL,
          tags_json TEXT NOT NULL DEFAULT '[]',
          embedding_blob BLOB,
          strength REAL NOT NULL DEFAULT 1.0,
          created_at INTEGER NOT NULL,
          last_used_at INTEGER
        );
        INSERT INTO memories(id, workspace_id, kind, text, created_at)
        VALUES('legacy-memory', 'ws-legacy', 'fact', 'legacy business note', 1);
        CREATE TABLE IF NOT EXISTS agent_memory_entries (
          workspace_id TEXT NOT NULL,
          path TEXT NOT NULL,
          content TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, path)
        );
      `);
      db.prepare(
        "INSERT OR IGNORE INTO agent_memory_entries(workspace_id, path, content, updated_at) VALUES(?, ?, ?, ?)",
      ).run("global", "db/memory/legacy.md", "legacy note", Date.now());
      const baselineVersions = MINIME_MIGRATION_VERSIONS.filter(
        (version) =>
          version !== "0007_unified_memory_store" && version !== "0008_reasoning_outputs",
      );
      const baselineWithoutPhase5 = baselineVersions.filter(
        (version) =>
          version !== "0009_reasoning_action_proposals" && version !== "0010_proposal_kind",
      );
      const insertVersion = db.prepare(
        "INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(?, ?)",
      );
      let cursor = Date.now() - baselineWithoutPhase5.length;
      for (const version of baselineWithoutPhase5) {
        insertVersion.run(version, cursor);
        cursor += 1;
      }
    } finally {
      db.close();
    }

    try {
      await module.init();
      const migratedDb = module.getDatabase();
      const agentMemoryTable = migratedDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_memory_entries'",
        )
        .get() as { name: string } | undefined;
      expect(agentMemoryTable).toBeUndefined();

      const reasoningOutputsTable = migratedDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'reasoning_outputs'",
        )
        .get() as { name: string } | undefined;
      expect(reasoningOutputsTable?.name).toBe("reasoning_outputs");

      const actionProposalsTable = migratedDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'reasoning_action_proposals'",
        )
        .get() as { name: string } | undefined;
      expect(actionProposalsTable?.name).toBe("reasoning_action_proposals");
      const actionProposalColumns = migratedDb
        .prepare("PRAGMA table_info(reasoning_action_proposals)")
        .all() as Array<{ name: string; notnull: number }>;
      const proposalKindColumn = actionProposalColumns.find(
        (column) => column.name === "proposal_kind",
      );
      expect(proposalKindColumn?.notnull).toBe(1);

      const tableInfo = migratedDb.prepare("PRAGMA table_info(memories)").all() as Array<{
        name: string;
        notnull: number;
      }>;
      const pathCol = tableInfo.find((column) => column.name === "path");
      const updatedAtCol = tableInfo.find((column) => column.name === "updated_at");
      expect(pathCol?.notnull).toBe(1);
      expect(updatedAtCol?.name).toBe("updated_at");

      expect(() =>
        migratedDb
          .prepare(
            "INSERT INTO memories(id, workspace_id, path, kind, text, created_at) VALUES(?, ?, ?, ?, ?, ?)",
          )
          .run("bad-kind", "ws-legacy", "db/memory/test.md", "fact", "invalid", Date.now()),
      ).toThrow();

      expect(() =>
        migratedDb
          .prepare(
            "INSERT INTO memories(id, workspace_id, path, kind, text, created_at) VALUES(?, ?, ?, ?, ?, ?)",
          )
          .run("null-path", "ws-legacy", null, "memory", "invalid", Date.now()),
      ).toThrow();
    } finally {
      module.close();
    }
  });
});
