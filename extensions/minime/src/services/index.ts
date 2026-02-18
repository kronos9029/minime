import type { OpenClawPluginService } from "openclaw/plugin-sdk";
import type { MinimeDbModule } from "../db/index.js";
import type { MinimeLifecycleModule, MinimeModuleContext } from "../types.js";

const REASONING_OUTPUT_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

export type MinimeServicesModule = MinimeLifecycleModule & {
  service: OpenClawPluginService;
};

function toSqliteChanges(value: unknown): number {
  if (!value || typeof value !== "object") {
    return 0;
  }
  const maybeChanges = (value as { changes?: number | bigint }).changes;
  if (typeof maybeChanges === "number") {
    return maybeChanges;
  }
  if (typeof maybeChanges === "bigint") {
    return Number(maybeChanges);
  }
  return 0;
}

export function createMinimeServicesModule(
  ctx: MinimeModuleContext,
  deps: {
    db: MinimeDbModule;
    now?: () => number;
    sweepIntervalMs?: number;
  },
): MinimeServicesModule {
  const now = deps.now ?? (() => Date.now());
  const sweepIntervalMs = deps.sweepIntervalMs ?? REASONING_OUTPUT_SWEEP_INTERVAL_MS;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;

  const sweepExpiredReasoningOutputs = async (): Promise<void> => {
    try {
      const result = deps.db
        .getDatabase()
        .prepare("DELETE FROM reasoning_outputs WHERE expires_at < ?")
        .run(now());
      const deleted = toSqliteChanges(result);
      if (deleted > 0) {
        ctx.logger.info(`[minime/services] cleaned ${deleted} expired reasoning outputs.`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.logger.warn(`[minime/services] failed reasoning output cleanup: ${message}`);
    }
  };

  const service: OpenClawPluginService = {
    id: "minime-loop",
    async start() {
      await sweepExpiredReasoningOutputs();
      sweepTimer = setInterval(() => {
        void sweepExpiredReasoningOutputs();
      }, sweepIntervalMs);
      sweepTimer.unref?.();
    },
    async stop() {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
    },
  };

  return {
    id: "services",
    service,
    init() {
      ctx.api.registerService(service);
    },
  };
}
