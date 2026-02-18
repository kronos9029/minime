import type { MinimeLifecycleModule, MinimeModuleContext } from "../types.js";

function isObjectRecord(payload: unknown): payload is Record<string, unknown> {
  return typeof payload === "object" && payload !== null && !Array.isArray(payload);
}

export type MinimeModelModule = MinimeLifecycleModule & {
  validateStructuredOutput: (payload: unknown) => payload is Record<string, unknown>;
};

export function createMinimeModelModule(_ctx: MinimeModuleContext): MinimeModelModule {
  return {
    id: "model",
    init() {},
    validateStructuredOutput(payload: unknown): payload is Record<string, unknown> {
      return isObjectRecord(payload);
    },
  };
}
