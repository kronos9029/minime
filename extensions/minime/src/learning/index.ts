import type { MinimeLifecycleModule, MinimeModuleContext } from "../types.js";

export type MinimeOutcomeInput = {
  taskId: string;
  outcomeScore: number;
};

export type MinimeLearningModule = MinimeLifecycleModule & {
  recordOutcome: (input: MinimeOutcomeInput) => Promise<void>;
};

export function createMinimeLearningModule(_ctx: MinimeModuleContext): MinimeLearningModule {
  return {
    id: "learning",
    init() {},
    async recordOutcome(_input: MinimeOutcomeInput): Promise<void> {},
  };
}
