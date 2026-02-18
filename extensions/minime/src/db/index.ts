import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { MinimeLifecycleModule, MinimeModuleContext } from "../types.js";
import { applyMinimeMigrations } from "./migrations.js";
import { createMinimeRepositories } from "./repositories.js";
import { requireNodeSqlite } from "./sqlite.js";
import type { MinimeRepositories } from "./types.js";

export type MinimeDbModule = MinimeLifecycleModule & {
  databasePath: string;
  runMigrations: () => Promise<void>;
  getRepositories: () => MinimeRepositories;
  getDatabase: () => DatabaseSync;
  withTransaction: <T>(operation: () => T) => T;
  close: () => void;
};

export function resolveMinimeDatabasePath(ctx: MinimeModuleContext): string {
  const stateDir = ctx.runtime.state.resolveStateDir();
  return path.join(stateDir, "minime", "minime.sqlite");
}

function openDatabase(dbPath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

export function createMinimeDbModule(ctx: MinimeModuleContext): MinimeDbModule {
  const databasePath = resolveMinimeDatabasePath(ctx);
  let db: DatabaseSync | null = null;
  let repositories: MinimeRepositories | null = null;

  const ensureInitialized = (): void => {
    if (db && repositories) {
      return;
    }
    db = openDatabase(databasePath);
    repositories = createMinimeRepositories(db);
  };

  const requireDatabase = (): DatabaseSync => {
    if (!db) {
      throw new Error("[minime/db] Database is not initialized. Call db.init() first.");
    }
    return db;
  };

  const requireRepositories = (): MinimeRepositories => {
    if (!repositories) {
      throw new Error("[minime/db] Repositories are not initialized. Call db.init() first.");
    }
    return repositories;
  };

  const withTransaction = <T>(operation: () => T): T => {
    const activeDb = requireDatabase();
    activeDb.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      activeDb.exec("COMMIT");
      return result;
    } catch (err) {
      activeDb.exec("ROLLBACK");
      throw err;
    }
  };

  return {
    id: "db",
    databasePath,
    async init() {
      ensureInitialized();
      await this.runMigrations();
    },
    async runMigrations() {
      ensureInitialized();
      const activeDb = requireDatabase();
      const applied = applyMinimeMigrations(activeDb, {
        log: (message) => ctx.logger.info(message),
      });
      if (applied.length === 0) {
        ctx.logger.debug?.(`[minime/db] schema is up to date at ${databasePath}`);
      }
    },
    getRepositories() {
      return requireRepositories();
    },
    getDatabase() {
      return requireDatabase();
    },
    withTransaction,
    close() {
      if (!db) {
        return;
      }
      db.close();
      db = null;
      repositories = null;
    },
  };
}
