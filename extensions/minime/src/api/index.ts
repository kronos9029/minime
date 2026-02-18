import type { MinimeLifecycleModule, MinimeModuleContext } from "../types.js";

const MINIME_HEALTH_METHOD = "minime.health";

export type MinimeApiModule = MinimeLifecycleModule & {
  healthMethod: string;
  registerRoutes: () => void;
};

export function createMinimeApiModule(ctx: MinimeModuleContext): MinimeApiModule {
  const registerRoutes = (): void => {
    ctx.api.registerGatewayMethod(MINIME_HEALTH_METHOD, ({ respond }) => {
      respond(true, {
        ok: true,
        plugin: "minime",
        status: "scaffold",
      });
    });
  };

  return {
    id: "api",
    healthMethod: MINIME_HEALTH_METHOD,
    init() {
      registerRoutes();
    },
    registerRoutes,
  };
}
