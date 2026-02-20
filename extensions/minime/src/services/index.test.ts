import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMinimeDbModule } from "../db/index.js";
import type { MinimeModuleContext } from "../types.js";
import { createMinimeServicesModule } from "./index.js";

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const cleanup = cleanupTasks.pop();
    if (!cleanup) {
      continue;
    }
    await cleanup();
  }
  vi.restoreAllMocks();
});

async function createFixture() {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "minime-services-"));
  cleanupTasks.push(async () => {
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  const registerService = vi.fn();
  const logger = {
    info: (_message: string) => {},
    warn: (_message: string) => {},
    error: (_message: string) => {},
    debug: (_message: string) => {},
  };
  const sendMessageTelegram = vi.fn(async () => ({ messageId: "1", chatId: "1" }));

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
    logger,
    runtime,
    registerService,
  } as unknown as MinimeModuleContext["api"];

  const ctx: MinimeModuleContext = { api, logger, runtime };
  const db = createMinimeDbModule(ctx);
  await db.init();
  cleanupTasks.push(async () => {
    db.close();
  });

  return { stateDir, ctx, db, registerService, sendMessageTelegram };
}

function seedWorkspaceAndRuns(params: {
  db: ReturnType<typeof createMinimeDbModule>;
  now: number;
}): void {
  const repos = params.db.getRepositories();
  repos.core.workspaces.insert({
    id: "ws-services",
    telegram_user_id: 9010,
    telegram_chat_id: 9010,
    created_at: params.now,
    updated_at: params.now,
  });
  repos.reasoning.runs.insert({
    id: "run-old",
    workspace_id: "ws-services",
    mode: "interactive",
    goal: "old run",
    context_scope: "minimal_redacted",
    status: "success",
    created_at: params.now - 1000,
  });
  repos.reasoning.runs.insert({
    id: "run-new",
    workspace_id: "ws-services",
    mode: "interactive",
    goal: "new run",
    context_scope: "minimal_redacted",
    status: "success",
    created_at: params.now,
  });
}

describe("minime services", () => {
  it("sweeps expired reasoning outputs on service start", async () => {
    const now = 1_000_000;
    const fixture = await createFixture();
    seedWorkspaceAndRuns({ db: fixture.db, now });
    const repos = fixture.db.getRepositories();

    repos.reasoning.outputs.insert({
      id: "run-old",
      workspace_id: "ws-services",
      mode: "interactive",
      status: "success",
      output_text: "old output",
      output_hash: "a".repeat(64),
      created_at: now - 1000,
      expires_at: now - 1,
    });
    repos.reasoning.outputs.insert({
      id: "run-new",
      workspace_id: "ws-services",
      mode: "interactive",
      status: "success",
      output_text: "new output",
      output_hash: "b".repeat(64),
      created_at: now,
      expires_at: now + 60_000,
    });
    repos.reasoning.actionProposals.insert({
      id: "proposal-old",
      workspace_id: "ws-services",
      run_id: "run-old",
      mode: "interactive",
      proposal_kind: "reasoning_actions_v1",
      actions_json: "[]",
      status: "pending",
      created_at: now - 1000,
      expires_at: now - 1,
      decided_at: null,
      applied_at: null,
    });
    repos.reasoning.actionProposals.insert({
      id: "proposal-new",
      workspace_id: "ws-services",
      run_id: "run-new",
      mode: "interactive",
      proposal_kind: "reasoning_actions_v1",
      actions_json: "[]",
      status: "pending",
      created_at: now,
      expires_at: now + 60_000,
      decided_at: null,
      applied_at: null,
    });

    const serviceModule = createMinimeServicesModule(fixture.ctx, {
      db: fixture.db,
      now: () => now,
      sweepIntervalMs: 60_000,
    });

    await serviceModule.service.start({
      config: {} as OpenClawConfig,
      stateDir: fixture.stateDir,
      logger: fixture.ctx.logger,
    });
    await serviceModule.service.stop?.({
      config: {} as OpenClawConfig,
      stateDir: fixture.stateDir,
      logger: fixture.ctx.logger,
    });

    const outputs = repos.reasoning.outputs.listByWorkspace("ws-services");
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.id).toBe("run-new");

    const proposals = repos.reasoning.actionProposals.listByWorkspace("ws-services");
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.id).toBe("proposal-new");
  });

  it("registers service during module init", async () => {
    const fixture = await createFixture();
    const serviceModule = createMinimeServicesModule(fixture.ctx, {
      db: fixture.db,
      now: () => Date.now(),
      sweepIntervalMs: 60_000,
    });

    serviceModule.init();
    expect(fixture.registerService).toHaveBeenCalledTimes(1);
    expect(fixture.registerService).toHaveBeenCalledWith(serviceModule.service);
  });

  it("sends Start prompt when a scheduled action reaches its turn", async () => {
    const now = Date.parse("2026-02-20T10:15:00Z");
    const fixture = await createFixture();
    const repos = fixture.db.getRepositories();

    repos.core.workspaces.insert({
      id: "ws-turn",
      telegram_user_id: 777,
      telegram_chat_id: 777,
      timezone: "UTC",
      status: "active",
      created_at: now,
      updated_at: now,
      disabled_at: null,
      deleted_at: null,
    });
    repos.core.tasks.insert({
      id: "task-turn-0001",
      workspace_id: "ws-turn",
      title: "Prepare release checklist",
      status: "todo",
      created_at: now,
      updated_at: now,
    });
    repos.timeline.plans.insert({
      id: "plan-turn",
      workspace_id: "ws-turn",
      date_local: "2026-02-20",
      timezone: "UTC",
      source: "initial",
      selected_option: null,
      status: "active",
      created_at: now,
    });
    repos.timeline.blocks.insert({
      id: "block-turn",
      timeline_plan_id: "plan-turn",
      workspace_id: "ws-turn",
      task_id: "task-turn-0001",
      title: "Prepare release checklist",
      start_local: "10:00",
      end_local: "11:00",
      block_kind: "task",
      state: "planned",
      created_at: now,
      updated_at: now,
    });

    const serviceModule = createMinimeServicesModule(fixture.ctx, {
      db: fixture.db,
      now: () => now,
      sweepIntervalMs: 60_000,
      actionCheckIntervalMs: 60_000,
    });

    await serviceModule.service.start({
      config: {} as OpenClawConfig,
      stateDir: fixture.stateDir,
      logger: fixture.ctx.logger,
    });
    await serviceModule.service.stop?.({
      config: {} as OpenClawConfig,
      stateDir: fixture.stateDir,
      logger: fixture.ctx.logger,
    });

    expect(fixture.sendMessageTelegram).toHaveBeenCalledTimes(1);
    expect(fixture.sendMessageTelegram).toHaveBeenCalledWith(
      "telegram:777",
      expect.stringContaining("It's time for"),
      expect.objectContaining({
        buttons: [
          [
            { text: "Start", callback_data: "/start task-tur" },
          ],
        ],
      }),
    );
  });
});
