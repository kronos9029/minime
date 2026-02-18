import type { MinimeLifecycleModule, MinimeModuleContext } from "../types.js";

export type MinimeTimelinePlanInput = {
  dateLocal: string;
  timezone: string;
};

export type MinimeTimelinePlanResult = {
  status: "scaffold";
  dateLocal: string;
  timezone: string;
};

export type MinimeTimelineModule = MinimeLifecycleModule & {
  createDailyPlan: (input: MinimeTimelinePlanInput) => Promise<MinimeTimelinePlanResult>;
};

export function createMinimeTimelineModule(_ctx: MinimeModuleContext): MinimeTimelineModule {
  return {
    id: "timeline",
    init() {},
    async createDailyPlan(input: MinimeTimelinePlanInput): Promise<MinimeTimelinePlanResult> {
      return {
        status: "scaffold",
        dateLocal: input.dateLocal,
        timezone: input.timezone,
      };
    },
  };
}
