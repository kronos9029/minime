import type { MinimeModuleContext } from "./types.js";

export function runMinimeStartupChecks(ctx: MinimeModuleContext): void {
  if (ctx.api.id !== "minime") {
    ctx.logger.warn(`[minime] Expected plugin id "minime", received "${ctx.api.id}".`);
  }
}
