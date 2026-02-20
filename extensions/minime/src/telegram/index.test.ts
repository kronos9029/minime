import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMinimeDbModule } from "../db/index.js";
import { createMinimeLearningModule } from "../learning/index.js";
import type { MinimeModuleContext } from "../types.js";
import { createMinimeTelegramModule, MINIME_STARTUP_GREETING_TEXT } from "./index.js";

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

async function createFixture() {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "minime-telegram-init-"));
  const sendMessageTelegram = vi.fn(async () => ({ messageId: "1", chatId: "1" }));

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
    channel: {
      telegram: {
        sendMessageTelegram,
      },
    },
  } as unknown as MinimeModuleContext["runtime"];

  const api = {
    id: "minime",
    config: {} as OpenClawConfig,
    logger,
    runtime,
    registerCommand: () => {},
    on: () => {},
  } as unknown as MinimeModuleContext["api"];

  const context: MinimeModuleContext = {
    api,
    logger,
    runtime,
  };

  const db = createMinimeDbModule(context);
  await db.init();
  const learning = createMinimeLearningModule(context, { db });
  await learning.init();

  const reasoning = {
    id: "reasoning",
    init: () => {},
    runReasoning: async () => {
      throw new Error("not used");
    },
    runInteractiveReasoning: async () => {
      throw new Error("not used");
    },
    runLearningReasoning: async () => {
      throw new Error("not used");
    },
    runLearningBatchReasoning: async () => {
      throw new Error("not used");
    },
    approveActionProposal: async () => ({ status: "not_found" as const }),
    rejectActionProposal: async () => ({ status: "not_found" as const }),
  };

  cleanupTasks.push(async () => {
    db.close();
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  return {
    db,
    learning,
    context,
    reasoning,
    sendMessageTelegram,
  };
}

describe("minime telegram module startup greeting", () => {
  it("sends greeting to active workspaces only when module initializes", async () => {
    const fixture = await createFixture();
    const now = Date.now();
    const workspaces = fixture.db.getRepositories().core.workspaces;
    workspaces.insert({
      id: "ws-active",
      telegram_user_id: 1001,
      telegram_chat_id: 1001,
      status: "active",
      created_at: now,
      updated_at: now,
      deleted_at: null,
    });
    workspaces.insert({
      id: "ws-disabled",
      telegram_user_id: 1002,
      telegram_chat_id: 1002,
      status: "disabled",
      created_at: now,
      updated_at: now,
      deleted_at: null,
    });
    workspaces.insert({
      id: "ws-deleted",
      telegram_user_id: 1003,
      telegram_chat_id: 1003,
      status: "active",
      created_at: now,
      updated_at: now,
      deleted_at: now,
    });

    const telegram = createMinimeTelegramModule(fixture.context, {
      db: fixture.db,
      reasoning: fixture.reasoning,
      learning: fixture.learning,
    });
    await telegram.init();

    expect(fixture.sendMessageTelegram).toHaveBeenCalledTimes(1);
    expect(fixture.sendMessageTelegram).toHaveBeenCalledWith(
      "telegram:1001",
      MINIME_STARTUP_GREETING_TEXT,
    );
  });
});
