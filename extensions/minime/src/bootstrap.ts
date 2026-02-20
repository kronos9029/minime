import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { createMinimeApiModule, type MinimeApiModule } from "./api/index.js";
import { createMinimeBriefingModule, type MinimeBriefingModule } from "./briefing/index.js";
import { createMinimeDbModule, type MinimeDbModule } from "./db/index.js";
import { createMinimeLearningModule, type MinimeLearningModule } from "./learning/index.js";
import { createMinimeModelModule, type MinimeModelModule } from "./model/index.js";
import { createMinimeReasoningModule, type MinimeReasoningModule } from "./reasoning/index.js";
import { createMinimeServicesModule, type MinimeServicesModule } from "./services/index.js";
import { runMinimeStartupChecks } from "./startup.js";
import { createMinimeTelegramModule, type MinimeTelegramModule } from "./telegram/index.js";
import { createMinimeTimelineModule, type MinimeTimelineModule } from "./timeline/index.js";
import type { MinimeModuleContext } from "./types.js";

export type MinimeModules = {
  db: MinimeDbModule;
  telegram: MinimeTelegramModule;
  api: MinimeApiModule;
  model: MinimeModelModule;
  reasoning: MinimeReasoningModule;
  learning: MinimeLearningModule;
  timeline: MinimeTimelineModule;
  briefing: MinimeBriefingModule;
  services: MinimeServicesModule;
};

export async function bootstrapMinime(api: OpenClawPluginApi): Promise<MinimeModules> {
  const ctx: MinimeModuleContext = {
    api,
    logger: api.logger,
    runtime: api.runtime,
  };

  runMinimeStartupChecks(ctx);

  const db = createMinimeDbModule(ctx);
  const model = createMinimeModelModule(ctx);
  const reasoning = createMinimeReasoningModule(ctx, { db, model });
  const learning = createMinimeLearningModule(ctx, { db });

  const modules: MinimeModules = {
    db,
    telegram: createMinimeTelegramModule(ctx, { db, reasoning, learning }),
    api: createMinimeApiModule(ctx),
    model,
    reasoning,
    learning,
    timeline: createMinimeTimelineModule(ctx),
    briefing: createMinimeBriefingModule(ctx),
    services: createMinimeServicesModule(ctx, { db }),
  };

  await modules.db.init();
  await modules.telegram.init();
  await modules.api.init();
  await modules.model.init();
  await modules.reasoning.init();
  await modules.learning.init();
  await modules.timeline.init();
  await modules.briefing.init();
  await modules.services.init();

  return modules;
}
