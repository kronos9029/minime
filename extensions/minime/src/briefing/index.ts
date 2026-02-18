import type { MinimeLifecycleModule, MinimeModuleContext } from "../types.js";

export type MinimeBriefingModule = MinimeLifecycleModule & {
  previewDailyBriefing: (dateLocal: string) => Promise<string>;
};

export function createMinimeBriefingModule(_ctx: MinimeModuleContext): MinimeBriefingModule {
  return {
    id: "briefing",
    init() {},
    async previewDailyBriefing(dateLocal: string): Promise<string> {
      return `Mini-Me briefing scaffold for ${dateLocal}.`;
    },
  };
}
