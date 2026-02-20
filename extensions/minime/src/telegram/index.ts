import type { MinimeLifecycleModule, MinimeModuleContext } from "../types.js";
import type { MinimeDbModule } from "../db/index.js";
import type { MinimeLearningModule } from "../learning/index.js";
import type { MinimeReasoningModule } from "../reasoning/index.js";
import {
  ensureMinimeDmOnly,
  type MinimeDmGuardInput,
  type MinimeDmGuardResult,
} from "./dm-guard.js";
import { createMinimeCommandEngine } from "./command-engine.js";

export const MINIME_STARTUP_GREETING_TEXT =
  "Mini-Me da khoi dong. Dung /add de them viec va /today de xem viec hom nay.";

export type MinimeTelegramModule = MinimeLifecycleModule & {
  registerHandlers: () => void;
  ensureDmOnly: (input: MinimeDmGuardInput) => MinimeDmGuardResult;
};

export function createMinimeTelegramModule(
  ctx: MinimeModuleContext,
  deps: { db: MinimeDbModule; reasoning: MinimeReasoningModule; learning: MinimeLearningModule },
): MinimeTelegramModule {
  const sendStartupGreeting = async (): Promise<void> => {
    const sender = ctx.runtime.channel?.telegram?.sendMessageTelegram;
    if (typeof sender !== "function") {
      ctx.logger.warn("[minime] telegram sender not available, skip startup greeting.");
      return;
    }
    const workspaces = deps.db.getRepositories().core.workspaces.list({ limit: 1000 });
    for (const workspace of workspaces) {
      if (workspace.status === "disabled") {
        continue;
      }
      if (typeof workspace.deleted_at === "number") {
        continue;
      }
      try {
        await sender(`telegram:${workspace.telegram_chat_id}`, MINIME_STARTUP_GREETING_TEXT);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.logger.warn(
          `[minime] failed to send startup greeting to workspace ${workspace.id}: ${message}`,
        );
      }
    }
  };

  const engine = createMinimeCommandEngine(ctx, {
    db: deps.db,
    reasoning: deps.reasoning,
    learning: deps.learning,
  });
  const registerHandlers = (): void => {
    engine.registerHandlers();
  };

  return {
    id: "telegram",
    async init() {
      registerHandlers();
      await sendStartupGreeting();
    },
    registerHandlers,
    ensureDmOnly: ensureMinimeDmOnly,
  };
}
