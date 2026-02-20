import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../../memory/sqlite.js";
import { buildMinimeFreetextContextSection } from "./minime-freetext-context.js";

const tmpDirs: string[] = [];

type DbFixture = {
  dbPath: string;
};

function createDbFixture(): DbFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-minime-context-"));
  tmpDirs.push(dir);
  const dbPath = path.join(dir, "minime.sqlite");
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        telegram_user_id INTEGER NOT NULL,
        telegram_chat_id INTEGER NOT NULL,
        timezone TEXT,
        status TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        path TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        tags_json TEXT,
        strength REAL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER,
        last_used_at INTEGER
      );
      CREATE TABLE personality_profiles (
        workspace_id TEXT PRIMARY KEY,
        weights_json TEXT,
        preferences_json TEXT,
        style_profile_json TEXT,
        updated_at INTEGER NOT NULL
      );
    `);
  } finally {
    db.close();
  }
  return { dbPath };
}

function seedContextRows(fixture: DbFixture) {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(fixture.dbPath);
  const now = Date.now();
  try {
    db.prepare(
      `INSERT INTO workspaces
       (id, telegram_user_id, telegram_chat_id, timezone, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("ws-main", 1001, 1001, "Asia/Ho_Chi_Minh", "active", now, now);
    db.prepare(
      `INSERT INTO workspaces
       (id, telegram_user_id, telegram_chat_id, timezone, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("ws-other", 2002, 2002, "UTC", "active", now, now);

    db.prepare(
      `INSERT INTO personality_profiles
       (workspace_id, weights_json, preferences_json, style_profile_json, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      "ws-main",
      JSON.stringify({ focus: 0.91, calm: 0.72 }),
      JSON.stringify({ cadence: "weekly", avoid: "context switch" }),
      JSON.stringify({ tone: "concise" }),
      now,
    );

    db.prepare(
      `INSERT INTO memories
       (id, workspace_id, path, kind, text, tags_json, strength, created_at, updated_at, last_used_at)
       VALUES (?, ?, ?, 'memory', ?, '[]', ?, ?, ?, ?)`,
    ).run(
      "m-1",
      "ws-main",
      "db/memory/minime/m-1.md",
      "Remember john@example.com and https://example.com secret 123456 for migration",
      4.2,
      now - 10_000,
      now - 5_000,
      now - 2_000,
    );
    db.prepare(
      `INSERT INTO memories
       (id, workspace_id, path, kind, text, tags_json, strength, created_at, updated_at, last_used_at)
       VALUES (?, ?, ?, 'memory', ?, '[]', ?, ?, ?, ?)`,
    ).run(
      "m-2",
      "ws-main",
      "db/memory/minime/m-2.md",
      "Weekly planning should prioritize one deep-work block first.",
      3.8,
      now - 20_000,
      now - 15_000,
      now - 14_000,
    );
    db.prepare(
      `INSERT INTO memories
       (id, workspace_id, path, kind, text, tags_json, strength, created_at, updated_at, last_used_at)
       VALUES (?, ?, ?, 'memory', ?, '[]', ?, ?, ?, ?)`,
    ).run(
      "m-3",
      "ws-other",
      "db/memory/minime/m-3.md",
      "other workspace memory should never leak",
      5.0,
      now - 3_000,
      now - 2_000,
      now - 1_000,
    );
  } finally {
    db.close();
  }
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (!dir) {
      continue;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("buildMinimeFreetextContextSection", () => {
  it("returns undefined for non-telegram context", () => {
    const fixture = createDbFixture();
    seedContextRows(fixture);

    const result = buildMinimeFreetextContextSection({
      channel: "slack",
      senderId: "1001",
      dbPath: fixture.dbPath,
    });

    expect(result).toBeUndefined();
  });

  it("builds workspace-scoped context from memories and personality", () => {
    const fixture = createDbFixture();
    seedContextRows(fixture);

    const result = buildMinimeFreetextContextSection({
      channel: "telegram",
      senderId: "1001",
      from: "telegram:1001",
      to: "telegram:1001",
      dbPath: fixture.dbPath,
      nowMs: Date.now(),
    });

    expect(result).toContain("## Mini-Me Workspace Context (DB)");
    expect(result).toContain("- workspaceId: ws-main");
    expect(result).toContain("- weights:");
    expect(result).toContain("focus=0.91");
    expect(result).toContain("db/memory/minime/m-1.md");
    expect(result).toContain("[url]");
    expect(result).toContain("[email]");
    expect(result).not.toContain("123456");
    expect(result).not.toContain("other workspace memory should never leak");
  });

  it("falls back to memory-only context when personality profile is missing", () => {
    const fixture = createDbFixture();
    seedContextRows(fixture);

    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(fixture.dbPath);
    try {
      db.prepare("DELETE FROM personality_profiles WHERE workspace_id = ?").run("ws-main");
    } finally {
      db.close();
    }

    const result = buildMinimeFreetextContextSection({
      channel: "telegram",
      senderId: "1001",
      from: "telegram:1001",
      dbPath: fixture.dbPath,
    });

    expect(result).toContain("memory-only fallback");
    expect(result).toContain("db/memory/minime/m-2.md");
  });
});
