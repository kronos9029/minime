import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMinimeDbModule } from "../db/index.js";
import { createMinimeLearningModule } from "../learning/index.js";
import type { MinimeModuleContext } from "../types.js";
import { createMinimeTelegramModule } from "./index.js";

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanupTasks.length > 0) {
    const cleanup = cleanupTasks.pop();
    if (!cleanup) {
      continue;
    }
    await cleanup();
  }
});

async function createFixture() {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "minime-phase3-"));
  const commands = new Map<
    string,
    Parameters<
      Parameters<MinimeModuleContext["api"]["registerCommand"]>[0]["handler"]
    >[0] extends infer Ctx
      ? (ctx: Ctx) => Promise<unknown> | unknown
      : never
  >();
  let messageReceivedHook:
    | ((
        event: { from?: string; content?: string; metadata?: Record<string, unknown> },
        ctx: { channelId?: string; accountId?: string },
      ) => Promise<void> | void)
    | undefined;

  const sendMessageTelegram = vi.fn(async () => ({ messageId: "1", chatId: "1" }));

  const logger = {
    info: (_message: string) => {},
    warn: (_message: string) => {},
    error: (_message: string) => {},
    debug: (_message: string) => {},
  };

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
    config: {} as OpenClawConfig,
    logger,
    runtime,
    registerCommand: (command: Parameters<MinimeModuleContext["api"]["registerCommand"]>[0]) => {
      commands.set(command.name, command.handler as (ctx: unknown) => Promise<unknown> | unknown);
    },
    on: (
      hookName: string,
      handler: (
        event: { from?: string; content?: string; metadata?: Record<string, unknown> },
        ctx: { channelId?: string; accountId?: string },
      ) => void,
    ) => {
      if (hookName === "message_received") {
        messageReceivedHook = handler;
      }
    },
  } as unknown as MinimeModuleContext["api"];

  const moduleContext: MinimeModuleContext = {
    api,
    logger,
    runtime,
  };
  const db = createMinimeDbModule(moduleContext);
  await db.init();
  const learning = createMinimeLearningModule(moduleContext, { db });
  await learning.init();
  const runInteractiveReasoning = vi.fn(async () => {
    return {
      runId: "run-test",
      workspaceId: "ws-test",
      mode: "interactive" as const,
      contextScope: "minimal_redacted" as const,
      status: "success" as const,
      degraded: false,
      fallbackUsed: false,
      timeoutMs: 12_000,
      latencyMs: 10,
      backend: "openclaw" as const,
      outputText: "Summary: test\nActions:\n- Test\nNotes:\n- Test",
    };
  });
  const approveActionProposal = vi.fn(async () => ({ status: "not_found" as const }));
  const rejectActionProposal = vi.fn(async () => ({ status: "not_found" as const }));
  const reasoning = {
    id: "reasoning",
    init: () => {},
    runReasoning: async () => {
      return {
        runId: "run-test",
        workspaceId: "ws-test",
        mode: "interactive" as const,
        contextScope: "minimal_redacted" as const,
        status: "success" as const,
        degraded: false,
        fallbackUsed: false,
        timeoutMs: 12_000,
        latencyMs: 10,
        backend: "openclaw" as const,
        outputText: "Summary: test\nActions:\n- Test\nNotes:\n- Test",
      };
    },
    runInteractiveReasoning,
    runLearningReasoning: async () => {
      throw new Error("not used");
    },
    runLearningBatchReasoning: async () => {
      throw new Error("not used");
    },
    approveActionProposal,
    rejectActionProposal,
  };
  const telegram = createMinimeTelegramModule(moduleContext, { db, reasoning, learning });
  await telegram.init();
  cleanupTasks.push(async () => {
    db.close();
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  return {
    db,
    commands,
    runInteractiveReasoning,
    approveActionProposal,
    rejectActionProposal,
    sendMessageTelegram,
    getMessageReceivedHook: () => messageReceivedHook,
  };
}

function createCommandContext(params: { commandBody: string; args?: string; messageId?: string }): {
  senderId: string;
  channel: string;
  isAuthorizedSender: boolean;
  args?: string;
  commandBody: string;
  config: OpenClawConfig;
  from: string;
  to: string;
  messageId?: string;
} {
  return {
    senderId: "1001",
    channel: "telegram",
    isAuthorizedSender: true,
    args: params.args,
    commandBody: params.commandBody,
    config: {} as OpenClawConfig,
    from: "telegram:1001",
    to: "telegram:1001",
    messageId: params.messageId,
  };
}

describe("minime phase 3 command engine", () => {
  it("registers commands and supports add/start/done by uuid prefix", async () => {
    const fixture = await createFixture();
    const add = fixture.commands.get("add");
    const start = fixture.commands.get("start");
    const done = fixture.commands.get("done");
    expect(add).toBeDefined();
    expect(start).toBeDefined();
    expect(done).toBeDefined();

    const addReply = (await add!(
      createCommandContext({
        commandBody: "/add Write report /p 1",
        args: "Write report /p 1",
        messageId: "101",
      }),
    )) as { text?: string };
    expect(addReply.text).toContain("Added task");

    const tasks = fixture.db
      .getRepositories()
      .core.tasks.listByWorkspace(
        fixture.db.getRepositories().core.workspaces.getByTelegramUserId(1001)!.id,
      );
    expect(tasks.length).toBe(1);
    const prefix = tasks[0]!.id.slice(0, 8);

    const startReply = (await start!(
      createCommandContext({
        commandBody: `/start ${prefix}`,
        args: prefix,
        messageId: "102",
      }),
    )) as { text?: string };
    expect(startReply.text).toContain("Started");

    const doneReply = (await done!(
      createCommandContext({
        commandBody: `/done ${prefix}`,
        args: prefix,
        messageId: "103",
      }),
    )) as { text?: string };
    expect(doneReply.text).toContain("Completed");
  });

  it("deduplicates by message id via idempotency table", async () => {
    const fixture = await createFixture();
    const today = fixture.commands.get("today");
    expect(today).toBeDefined();

    const first = (await today!(
      createCommandContext({
        commandBody: "/today",
        messageId: "555",
      }),
    )) as { text?: string };
    expect(typeof first.text).toBe("string");

    const second = (await today!(
      createCommandContext({
        commandBody: "/today",
        messageId: "555",
      }),
    )) as Record<string, unknown>;
    expect(second).toEqual({});
  });

  it("blocks mutating commands when workspace is disabled", async () => {
    const fixture = await createFixture();
    const add = fixture.commands.get("add");
    const forgetme = fixture.commands.get("forgetme");
    expect(add).toBeDefined();
    expect(forgetme).toBeDefined();

    await add!(
      createCommandContext({
        commandBody: "/add Existing task /p 2",
        args: "Existing task /p 2",
        messageId: "561",
      }),
    );
    const repositories = fixture.db.getRepositories();
    const workspace = repositories.core.workspaces.getByTelegramUserId(1001)!;
    const taskCountBeforeDisable = repositories.core.tasks.listByWorkspace(workspace.id).length;

    const disableReply = (await forgetme!(
      createCommandContext({
        commandBody: "/forgetme disable",
        args: "disable",
        messageId: "562",
      }),
    )) as { text?: string };
    expect(disableReply.text).toContain("Mini-Me disabled");
    expect(repositories.core.workspaces.getById(workspace.id)?.status).toBe("disabled");

    const idempotencyAfterDisable = repositories.core.idempotency.listByWorkspace(workspace.id, {
      limit: 50,
    }).length;
    const blockedReply = (await add!(
      createCommandContext({
        commandBody: "/add Should be blocked /p 1",
        args: "Should be blocked /p 1",
        messageId: "563",
      }),
    )) as { text?: string };
    expect(blockedReply.text).toContain("Mini-Me is disabled");

    const taskCountAfterBlocked = repositories.core.tasks.listByWorkspace(workspace.id).length;
    expect(taskCountAfterBlocked).toBe(taskCountBeforeDisable);
    const idempotencyAfterBlocked = repositories.core.idempotency.listByWorkspace(workspace.id, {
      limit: 50,
    }).length;
    expect(idempotencyAfterBlocked).toBe(idempotencyAfterDisable);
  });

  it("allows /memory in disabled mode without writing last_used_at or idempotency", async () => {
    const fixture = await createFixture();
    const remember = fixture.commands.get("remember");
    const memory = fixture.commands.get("memory");
    const forgetme = fixture.commands.get("forgetme");
    expect(remember).toBeDefined();
    expect(memory).toBeDefined();
    expect(forgetme).toBeDefined();

    await remember!(
      createCommandContext({
        commandBody: "/remember Keep this stable /tag policy",
        args: "Keep this stable /tag policy",
        messageId: "571",
      }),
    );
    const repositories = fixture.db.getRepositories();
    const workspace = repositories.core.workspaces.getByTelegramUserId(1001)!;
    const beforeMemory = repositories.core.memories.listByWorkspace(workspace.id, { limit: 10 })[0]!;
    expect(beforeMemory.last_used_at).toBeNull();

    await forgetme!(
      createCommandContext({
        commandBody: "/forgetme disable",
        args: "disable",
        messageId: "572",
      }),
    );

    const idempotencyBeforeRead = repositories.core.idempotency.listByWorkspace(workspace.id, {
      limit: 100,
    }).length;
    const memoryReply = (await memory!(
      createCommandContext({
        commandBody: "/memory stable /limit 5",
        args: "stable /limit 5",
        messageId: "573",
      }),
    )) as { text?: string };
    expect(memoryReply.text).toContain("Memories from DB");

    const afterMemory = repositories.core.memories.getById(workspace.id, beforeMemory.id)!;
    expect(afterMemory.last_used_at).toBeNull();
    const idempotencyAfterRead = repositories.core.idempotency.listByWorkspace(workspace.id, {
      limit: 100,
    }).length;
    expect(idempotencyAfterRead).toBe(idempotencyBeforeRead);
  });

  it("handles one-time timezone location flow from message_received hook", async () => {
    const fixture = await createFixture();
    const timezone = fixture.commands.get("timezone");
    expect(timezone).toBeDefined();

    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ timezone: "Asia/Ho_Chi_Minh" }),
    } as Response);

    const requestReply = (await timezone!(
      createCommandContext({
        commandBody: "/timezone",
        args: "",
        messageId: "201",
      }),
    )) as { channelData?: Record<string, unknown> };
    expect(requestReply.channelData).toBeDefined();

    const hook = fixture.getMessageReceivedHook();
    expect(hook).toBeDefined();

    await hook!(
      {
        metadata: {
          senderId: "1001",
          messageId: "301",
          locationLat: 10.82,
          locationLon: 106.63,
        },
      },
      {
        channelId: "telegram",
        accountId: "default",
      },
    );

    const workspace = fixture.db.getRepositories().core.workspaces.getByTelegramUserId(1001);
    expect(workspace?.timezone).toBe("Asia/Ho_Chi_Minh");
    expect(workspace?.tz_source).toBe("location");
    expect(fixture.sendMessageTelegram).toHaveBeenCalledTimes(1);
  });

  it("routes /plan through reasoning orchestrator", async () => {
    const fixture = await createFixture();
    const add = fixture.commands.get("add");
    const plan = fixture.commands.get("plan");
    expect(add).toBeDefined();
    expect(plan).toBeDefined();

    await add!(
      createCommandContext({
        commandBody: "/add Write roadmap /p 1",
        args: "Write roadmap /p 1",
        messageId: "901",
      }),
    );
    const workspace = fixture.db.getRepositories().core.workspaces.getByTelegramUserId(1001)!;
    fixture.db.getRepositories().core.personalityProfiles.upsert({
      workspace_id: workspace.id,
      weights_json: JSON.stringify({ focus: 0.9, urgency: 0.3 }),
      preferences_json: JSON.stringify({ break_style: "short_breaks" }),
      style_profile_json: JSON.stringify({ planning_style: "structured" }),
      updated_at: Date.now(),
    });
    const reply = (await plan!(
      createCommandContext({
        commandBody: "/plan I have meetings at 9 and 10",
        args: "I have meetings at 9 and 10",
        messageId: "902",
      }),
    )) as { text?: string };

    expect(reply.text).toContain("Summary: test");
    expect(fixture.runInteractiveReasoning).toHaveBeenCalledTimes(1);
    const firstCall = fixture.runInteractiveReasoning.mock.calls.at(0) as
      | Array<{ goal?: string }>
      | undefined;
    const calledGoal = firstCall?.[0]?.goal;
    expect(calledGoal).toContain("I have meetings at 9 and 10");
    expect(calledGoal).toContain("Personality guidance:");
  });

  it("supports /plan free-text even when there are no pre-created tasks", async () => {
    const fixture = await createFixture();
    const plan = fixture.commands.get("plan");
    expect(plan).toBeDefined();

    const reply = (await plan!(
      createCommandContext({
        commandBody: "/plan I have two meetings and a lunch break",
        args: "I have two meetings and a lunch break",
        messageId: "903",
      }),
    )) as { text?: string };

    expect(reply.text).toContain("Summary: test");
    expect(fixture.runInteractiveReasoning).toHaveBeenCalledTimes(1);
  });

  it("reuses short-lived /plan reasoning cache for identical goal", async () => {
    const fixture = await createFixture();
    const add = fixture.commands.get("add");
    const plan = fixture.commands.get("plan");
    expect(add).toBeDefined();
    expect(plan).toBeDefined();

    await add!(
      createCommandContext({
        commandBody: "/add Prepare sprint notes /p 2",
        args: "Prepare sprint notes /p 2",
        messageId: "904",
      }),
    );

    const first = (await plan!(
      createCommandContext({
        commandBody: "/plan Keep it practical",
        args: "Keep it practical",
        messageId: "905",
      }),
    )) as { text?: string };
    expect(first.text).toContain("Summary: test");

    const second = (await plan!(
      createCommandContext({
        commandBody: "/plan Keep it practical",
        args: "Keep it practical",
        messageId: "906",
      }),
    )) as { text?: string };
    expect(second.text).toContain("Summary: test");

    expect(fixture.runInteractiveReasoning).toHaveBeenCalledTimes(1);
  });

  it("persists timeline blocks after /plan for action-turn prompts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-20T09:00:00Z"));
    const fixture = await createFixture();
    const add = fixture.commands.get("add");
    const plan = fixture.commands.get("plan");
    const approvePlan = fixture.commands.get("minime_plan_approve");
    expect(add).toBeDefined();
    expect(plan).toBeDefined();
    expect(approvePlan).toBeDefined();

    await add!(
      createCommandContext({
        commandBody: "/add Prepare roadmap /est 60",
        args: "Prepare roadmap /est 60",
        messageId: "9091",
      }),
    );

    const planReply = (await plan!(
      createCommandContext({
        commandBody: "/plan",
        args: "",
        messageId: "9092",
      }),
    )) as {
      text?: string;
      channelData?: { telegram?: { buttons?: Array<Array<{ callback_data: string }>> } };
    };
    expect(planReply.text).toContain("Plan options");

    const workspace = fixture.db.getRepositories().core.workspaces.getByTelegramUserId(1001)!;
    const callbackData = (planReply.channelData?.telegram?.buttons ?? []).flatMap((row) =>
      row.map((button) => button.callback_data),
    );
    const applyOptionB = callbackData.find((value) => value.endsWith(" B"));
    expect(applyOptionB).toBeTruthy();
    expect(fixture.db.getRepositories().reasoning.actionProposals.listByWorkspace(workspace.id)).toHaveLength(
      0,
    );
    await approvePlan!(
      createCommandContext({
        commandBody: applyOptionB!,
        args: applyOptionB!.replace("/minime_plan_approve ", ""),
        messageId: "9093",
      }),
    );
    expect(fixture.db.getRepositories().reasoning.actionProposals.listByWorkspace(workspace.id)).toHaveLength(
      0,
    );

    const plans = fixture.db.getRepositories().timeline.plans.listByWorkspace(workspace.id);
    const activePlan = plans.find((row) => row.status === "active")!;
    expect(activePlan).toBeTruthy();
    expect(activePlan.selected_option).toBe("B");
    const blocks = fixture.db
      .getRepositories()
      .timeline.blocks.listByWorkspace(workspace.id)
      .filter((row) => row.timeline_plan_id === activePlan!.id);
    expect(blocks.length).toBeGreaterThan(0);
    vi.useRealTimers();
  });

  it("persists decision snapshot and renders A/B/C/D callbacks on /plan", async () => {
    const fixture = await createFixture();
    const add = fixture.commands.get("add");
    const plan = fixture.commands.get("plan");
    expect(add).toBeDefined();
    expect(plan).toBeDefined();

    await add!(
      createCommandContext({
        commandBody: "/add Draft weekly priorities /p 1",
        args: "Draft weekly priorities /p 1",
        messageId: "920",
      }),
    );
    const reply = (await plan!(
      createCommandContext({
        commandBody: "/plan",
        args: "",
        messageId: "921",
      }),
    )) as {
      text?: string;
      channelData?: { telegram?: { buttons?: Array<Array<{ callback_data: string }>> } };
    };

    expect(reply.text).toContain("Choose decision strategy");
    const callbackRows = reply.channelData?.telegram?.buttons ?? [];
    const callbackData = callbackRows.flatMap((row) => row.map((button) => button.callback_data));
    expect(callbackData.some((value) => value.startsWith("/minime_decide"))).toBe(true);

    const workspace = fixture.db.getRepositories().core.workspaces.getByTelegramUserId(1001);
    const snapshots = fixture.db
      .getRepositories()
      .learning.decisionSnapshots.listByWorkspace(workspace!.id);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.option_a_text_redacted.length).toBeGreaterThan(5);
  });

  it("records option selection into solution memories and emits decision event", async () => {
    const fixture = await createFixture();
    const add = fixture.commands.get("add");
    const plan = fixture.commands.get("plan");
    const decide = fixture.commands.get("minime_decide");
    expect(add).toBeDefined();
    expect(plan).toBeDefined();
    expect(decide).toBeDefined();

    await add!(
      createCommandContext({
        commandBody: "/add Finalize sprint scope /p 1",
        args: "Finalize sprint scope /p 1",
        messageId: "930",
      }),
    );
    await plan!(
      createCommandContext({
        commandBody: "/plan",
        args: "",
        messageId: "931",
      }),
    );

    const workspace = fixture.db.getRepositories().core.workspaces.getByTelegramUserId(1001)!;
    const task = fixture.db.getRepositories().core.tasks.listByWorkspace(workspace.id)[0]!;
    const snapshot = fixture.db
      .getRepositories()
      .learning.decisionSnapshots.listByWorkspace(workspace.id)[0]!;

    const reply = (await decide!(
      createCommandContext({
        commandBody: `/minime_decide ${task.id.slice(0, 8)} A ${snapshot.id}`,
        args: `${task.id.slice(0, 8)} A ${snapshot.id}`,
        messageId: "932",
      }),
    )) as { text?: string };
    expect(reply.text).toContain("Selected option A");

    const memories = fixture.db
      .getRepositories()
      .learning.solutionMemories.listByWorkspace(workspace.id);
    expect(memories).toHaveLength(1);
    expect(memories[0]?.source).toBe("A");
    expect(memories[0]?.decision_snapshot_id).toBe(snapshot.id);

    const events = fixture.db.getRepositories().core.events.listByWorkspace(workspace.id);
    expect(events.some((event) => event.type === "decision.option_selected")).toBe(true);
  });

  it("captures one-message option D input via message_received hook", async () => {
    const fixture = await createFixture();
    const add = fixture.commands.get("add");
    const plan = fixture.commands.get("plan");
    const decide = fixture.commands.get("minime_decide");
    expect(add).toBeDefined();
    expect(plan).toBeDefined();
    expect(decide).toBeDefined();

    await add!(
      createCommandContext({
        commandBody: "/add Prepare board update /p 2",
        args: "Prepare board update /p 2",
        messageId: "940",
      }),
    );
    await plan!(
      createCommandContext({
        commandBody: "/plan",
        args: "",
        messageId: "941",
      }),
    );

    const workspace = fixture.db.getRepositories().core.workspaces.getByTelegramUserId(1001)!;
    const task = fixture.db.getRepositories().core.tasks.listByWorkspace(workspace.id)[0]!;
    const snapshot = fixture.db
      .getRepositories()
      .learning.decisionSnapshots.listByWorkspace(workspace.id)[0]!;

    const optionDReply = (await decide!(
      createCommandContext({
        commandBody: `/minime_decide ${task.id.slice(0, 8)} D ${snapshot.id}`,
        args: `${task.id.slice(0, 8)} D ${snapshot.id}`,
        messageId: "942",
      }),
    )) as { text?: string };
    expect(optionDReply.text).toContain("Send one message");
    const pendingBefore = fixture.db
      .getRepositories()
      .core.pendingUserInputs.listByWorkspace(workspace.id);
    expect(pendingBefore).toHaveLength(1);

    const hook = fixture.getMessageReceivedHook();
    expect(hook).toBeDefined();
    await hook!(
      {
        from: "telegram:1001",
        content: "My custom idea: split task into two small chunks then review.",
        metadata: {
          senderId: "1001",
          to: "telegram:1001",
          messageId: "943",
        },
      },
      {
        channelId: "telegram",
        accountId: "default",
      },
    );

    const pendingAfter = fixture.db
      .getRepositories()
      .core.pendingUserInputs.listByWorkspace(workspace.id);
    expect(pendingAfter).toHaveLength(0);
    const solutionMemories = fixture.db
      .getRepositories()
      .learning.solutionMemories.listByWorkspace(workspace.id);
    expect(solutionMemories.some((row) => row.source === "D")).toBe(true);
    expect(fixture.sendMessageTelegram).toHaveBeenCalledTimes(1);
    expect(fixture.sendMessageTelegram).toHaveBeenCalledWith(
      "telegram:1001",
      expect.stringContaining("Saved option D solution"),
      expect.objectContaining({ accountId: "default" }),
    );
  });

  it("attaches confirm buttons when reasoning returns pending mutating actions", async () => {
    const fixture = await createFixture();
    const add = fixture.commands.get("add");
    const plan = fixture.commands.get("plan");
    expect(add).toBeDefined();
    expect(plan).toBeDefined();

    await add!(
      createCommandContext({
        commandBody: "/add Review sprint board /p 1",
        args: "Review sprint board /p 1",
        messageId: "911",
      }),
    );

    fixture.runInteractiveReasoning.mockResolvedValueOnce({
      runId: "run-pending",
      workspaceId: "ws-test",
      mode: "interactive" as const,
      contextScope: "minimal_redacted" as const,
      status: "success" as const,
      degraded: false,
      fallbackUsed: false,
      timeoutMs: 12_000,
      latencyMs: 20,
      backend: "openclaw" as const,
      outputText: "Summary: plan\nActions:\n- Update task\nNotes:\n- confirm",
      pendingActionProposalId: "proposal-123",
      pendingActionCount: 2,
      appliedActionCount: 0,
    } as never);

    const reply = (await plan!(
      createCommandContext({
        commandBody: "/plan",
        args: "",
        messageId: "912",
      }),
    )) as {
      text?: string;
      channelData?: { telegram?: { buttons?: Array<Array<{ callback_data: string }>> } };
    };

    expect(reply.text).toContain("Pending confirmation: 2 mutating action(s).");
    expect(reply.channelData?.telegram?.buttons?.[0]?.[0]?.callback_data).toBe(
      "/minime_approve proposal-123",
    );
    expect(reply.channelData?.telegram?.buttons?.[0]?.[1]?.callback_data).toBe(
      "/minime_reject proposal-123",
    );
  });

  it("/add with active plan proposes reschedule and allows approval", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-20T10:00:00Z"));
    const fixture = await createFixture();
    const today = fixture.commands.get("today");
    const add = fixture.commands.get("add");
    const approvePlan = fixture.commands.get("minime_plan_approve");
    expect(today).toBeDefined();
    expect(add).toBeDefined();
    expect(approvePlan).toBeDefined();

    await today!(
      createCommandContext({
        commandBody: "/today",
        args: "",
        messageId: "9951",
      }),
    );
    const workspace = fixture.db.getRepositories().core.workspaces.getByTelegramUserId(1001)!;
    fixture.db.getRepositories().timeline.plans.insert({
      id: "plan-existing",
      workspace_id: workspace.id,
      date_local: "2026-02-20",
      timezone: "UTC",
      source: "initial",
      selected_option: null,
      status: "active",
      created_at: Date.now(),
    });

    const addReply = (await add!(
      createCommandContext({
        commandBody: "/add Buy groceries /est 45",
        args: "Buy groceries /est 45",
        messageId: "9952",
      }),
    )) as {
      text?: string;
      channelData?: { telegram?: { buttons?: Array<Array<{ callback_data: string }>> } };
    };
    expect(addReply.text).toContain("Proposed schedule update");
    const callbackData = (addReply.channelData?.telegram?.buttons ?? []).flatMap((row) =>
      row.map((button) => button.callback_data),
    );
    const approveCallback = callbackData.find((value) => value.startsWith("/minime_plan_approve "));
    expect(approveCallback).toBeTruthy();
    const proposalId = approveCallback!.replace("/minime_plan_approve ", "").trim();
    expect(fixture.db.getRepositories().reasoning.actionProposals.listByWorkspace(workspace.id)).toHaveLength(
      0,
    );
    const beforeApprovePlans = fixture.db.getRepositories().timeline.plans.listByWorkspace(workspace.id);
    expect(beforeApprovePlans.filter((row) => row.status === "active")).toHaveLength(1);
    expect(beforeApprovePlans.some((row) => row.id === "plan-existing" && row.status === "active")).toBe(
      true,
    );

    const approveReply = (await approvePlan!(
      createCommandContext({
        commandBody: `/minime_plan_approve ${proposalId}`,
        args: proposalId,
        messageId: "9953",
      }),
    )) as { text?: string };
    expect(approveReply.text).toContain("Applied schedule update");
    expect(fixture.db.getRepositories().reasoning.actionProposals.listByWorkspace(workspace.id)).toHaveLength(
      0,
    );

    const plans = fixture.db.getRepositories().timeline.plans.listByWorkspace(workspace.id);
    expect(plans.filter((row) => row.status === "active")).toHaveLength(1);
    expect(plans.some((row) => row.status === "superseded")).toBe(true);
    vi.useRealTimers();
  });

  it("does not apply stale pending proposal after another reschedule proposal was accepted", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-20T10:05:00Z"));
    const fixture = await createFixture();
    const today = fixture.commands.get("today");
    const add = fixture.commands.get("add");
    const approvePlan = fixture.commands.get("minime_plan_approve");
    expect(today).toBeDefined();
    expect(add).toBeDefined();
    expect(approvePlan).toBeDefined();

    await today!(
      createCommandContext({
        commandBody: "/today",
        args: "",
        messageId: "9981",
      }),
    );
    const workspace = fixture.db.getRepositories().core.workspaces.getByTelegramUserId(1001)!;
    fixture.db.getRepositories().timeline.plans.insert({
      id: "plan-existing-stale",
      workspace_id: workspace.id,
      date_local: "2026-02-20",
      timezone: "UTC",
      source: "initial",
      selected_option: null,
      status: "active",
      created_at: Date.now(),
    });

    const addReply1 = (await add!(
      createCommandContext({
        commandBody: "/add First urgent task /est 30",
        args: "First urgent task /est 30",
        messageId: "9982",
      }),
    )) as {
      channelData?: { telegram?: { buttons?: Array<Array<{ callback_data: string }>> } };
    };
    const proposal1Callback = (addReply1.channelData?.telegram?.buttons ?? [])
      .flatMap((row) => row.map((button) => button.callback_data))
      .find((value) => value.startsWith("/minime_plan_approve "));
    expect(proposal1Callback).toBeTruthy();
    const proposal1Id = proposal1Callback!.replace("/minime_plan_approve ", "").trim();

    const addReply2 = (await add!(
      createCommandContext({
        commandBody: "/add Second urgent task /est 30",
        args: "Second urgent task /est 30",
        messageId: "9983",
      }),
    )) as {
      channelData?: { telegram?: { buttons?: Array<Array<{ callback_data: string }>> } };
    };
    const proposal2Callback = (addReply2.channelData?.telegram?.buttons ?? [])
      .flatMap((row) => row.map((button) => button.callback_data))
      .find((value) => value.startsWith("/minime_plan_approve "));
    expect(proposal2Callback).toBeTruthy();
    const proposal2Id = proposal2Callback!.replace("/minime_plan_approve ", "").trim();
    expect(proposal2Id).not.toBe(proposal1Id);

    await approvePlan!(
      createCommandContext({
        commandBody: `/minime_plan_approve ${proposal1Id}`,
        args: proposal1Id,
        messageId: "9984",
      }),
    );
    const afterFirstApproveActive = fixture.db
      .getRepositories()
      .timeline.plans.listByWorkspace(workspace.id)
      .find((row) => row.status === "active");
    expect(afterFirstApproveActive).toBeTruthy();

    const staleReply = (await approvePlan!(
      createCommandContext({
        commandBody: `/minime_plan_approve ${proposal2Id}`,
        args: proposal2Id,
        messageId: "9985",
      }),
    )) as { text?: string };
    expect(staleReply.text).toContain("already rejected");

    const afterSecondApproveActive = fixture.db
      .getRepositories()
      .timeline.plans.listByWorkspace(workspace.id)
      .find((row) => row.status === "active");
    expect(afterSecondApproveActive?.id).toBe(afterFirstApproveActive?.id);
    vi.useRealTimers();
  });

  it("rejecting schedule proposal generates a new alternative proposal", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-20T10:10:00Z"));
    const fixture = await createFixture();
    const today = fixture.commands.get("today");
    const add = fixture.commands.get("add");
    const rejectPlan = fixture.commands.get("minime_plan_reject");
    expect(today).toBeDefined();
    expect(add).toBeDefined();
    expect(rejectPlan).toBeDefined();

    await today!(
      createCommandContext({
        commandBody: "/today",
        args: "",
        messageId: "9961",
      }),
    );
    const workspace = fixture.db.getRepositories().core.workspaces.getByTelegramUserId(1001)!;
    fixture.db.getRepositories().timeline.plans.insert({
      id: "plan-existing-2",
      workspace_id: workspace.id,
      date_local: "2026-02-20",
      timezone: "UTC",
      source: "initial",
      selected_option: null,
      status: "active",
      created_at: Date.now(),
    });

    const addReply = (await add!(
      createCommandContext({
        commandBody: "/add Urgent deck update /est 30",
        args: "Urgent deck update /est 30",
        messageId: "9962",
      }),
    )) as {
      channelData?: { telegram?: { buttons?: Array<Array<{ callback_data: string }>> } };
    };
    const firstApprove = (addReply.channelData?.telegram?.buttons ?? [])
      .flatMap((row) => row.map((button) => button.callback_data))
      .find((value) => value.startsWith("/minime_plan_approve "));
    expect(firstApprove).toBeTruthy();
    const firstProposalId = firstApprove!.replace("/minime_plan_approve ", "").trim();

    const rejectReply = (await rejectPlan!(
      createCommandContext({
        commandBody: `/minime_plan_reject ${firstProposalId}`,
        args: firstProposalId,
        messageId: "9963",
      }),
    )) as {
      text?: string;
      channelData?: { telegram?: { buttons?: Array<Array<{ callback_data: string }>> } };
    };
    expect(rejectReply.text).toContain("New schedule update (attempt 2)");
    const secondApprove = (rejectReply.channelData?.telegram?.buttons ?? [])
      .flatMap((row) => row.map((button) => button.callback_data))
      .find((value) => value.startsWith("/minime_plan_approve "));
    expect(secondApprove).toBeTruthy();
    const secondProposalId = secondApprove!.replace("/minime_plan_approve ", "").trim();
    expect(secondProposalId).not.toBe(firstProposalId);
    const staleApproveReply = (await fixture.commands.get("minime_plan_approve")!(
      createCommandContext({
        commandBody: `/minime_plan_approve ${firstProposalId}`,
        args: firstProposalId,
        messageId: "9964",
      }),
    )) as { text?: string };
    expect(staleApproveReply.text).toContain("already rejected");
    vi.useRealTimers();
  });

  it("caps schedule proposal regeneration attempts to protect model workload", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-20T10:20:00Z"));
    const fixture = await createFixture();
    const today = fixture.commands.get("today");
    const add = fixture.commands.get("add");
    const rejectPlan = fixture.commands.get("minime_plan_reject");
    expect(today).toBeDefined();
    expect(add).toBeDefined();
    expect(rejectPlan).toBeDefined();

    await today!(
      createCommandContext({
        commandBody: "/today",
        args: "",
        messageId: "9971",
      }),
    );
    const workspace = fixture.db.getRepositories().core.workspaces.getByTelegramUserId(1001)!;
    fixture.db.getRepositories().timeline.plans.insert({
      id: "plan-existing-3",
      workspace_id: workspace.id,
      date_local: "2026-02-20",
      timezone: "UTC",
      source: "initial",
      selected_option: null,
      status: "active",
      created_at: Date.now(),
    });

    const addReply = (await add!(
      createCommandContext({
        commandBody: "/add Unexpected production issue /est 30",
        args: "Unexpected production issue /est 30",
        messageId: "9972",
      }),
    )) as {
      channelData?: { telegram?: { buttons?: Array<Array<{ callback_data: string }>> } };
    };
    const firstApprove = (addReply.channelData?.telegram?.buttons ?? [])
      .flatMap((row) => row.map((button) => button.callback_data))
      .find((value) => value.startsWith("/minime_plan_approve "));
    expect(firstApprove).toBeTruthy();
    const firstProposalId = firstApprove!.replace("/minime_plan_approve ", "").trim();

    const reject1 = (await rejectPlan!(
      createCommandContext({
        commandBody: `/minime_plan_reject ${firstProposalId}`,
        args: firstProposalId,
        messageId: "9973",
      }),
    )) as {
      text?: string;
      channelData?: { telegram?: { buttons?: Array<Array<{ callback_data: string }>> } };
    };
    const secondApprove = (reject1.channelData?.telegram?.buttons ?? [])
      .flatMap((row) => row.map((button) => button.callback_data))
      .find((value) => value.startsWith("/minime_plan_approve "));
    expect(secondApprove).toBeTruthy();
    const secondProposalId = secondApprove!.replace("/minime_plan_approve ", "").trim();

    const reject2 = (await rejectPlan!(
      createCommandContext({
        commandBody: `/minime_plan_reject ${secondProposalId}`,
        args: secondProposalId,
        messageId: "9974",
      }),
    )) as {
      text?: string;
      channelData?: { telegram?: { buttons?: Array<Array<{ callback_data: string }>> } };
    };
    const thirdApprove = (reject2.channelData?.telegram?.buttons ?? [])
      .flatMap((row) => row.map((button) => button.callback_data))
      .find((value) => value.startsWith("/minime_plan_approve "));
    expect(thirdApprove).toBeTruthy();
    const thirdProposalId = thirdApprove!.replace("/minime_plan_approve ", "").trim();

    const reject3 = (await rejectPlan!(
      createCommandContext({
        commandBody: `/minime_plan_reject ${thirdProposalId}`,
        args: thirdProposalId,
        messageId: "9975",
      }),
    )) as { text?: string };
    expect(reject3.text).toContain("Reached 3 alternatives");
    expect(fixture.runInteractiveReasoning).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it("routes internal proposal approval and rejection commands", async () => {
    const fixture = await createFixture();
    const approve = fixture.commands.get("minime_approve");
    const reject = fixture.commands.get("minime_reject");
    expect(approve).toBeDefined();
    expect(reject).toBeDefined();

    fixture.approveActionProposal.mockResolvedValueOnce({
      status: "applied",
      appliedActionCount: 2,
    } as never);
    const approveReply = (await approve!(
      createCommandContext({
        commandBody: "/minime_approve proposal-1",
        args: "proposal-1",
        messageId: "9801",
      }),
    )) as { text?: string };
    expect(approveReply.text).toContain("Applied 2 action(s)");

    fixture.rejectActionProposal.mockResolvedValueOnce({
      status: "rejected",
    } as never);
    const rejectReply = (await reject!(
      createCommandContext({
        commandBody: "/minime_reject proposal-2",
        args: "proposal-2",
        messageId: "9802",
      }),
    )) as { text?: string };
    expect(rejectReply.text).toContain("Proposal rejected");
  });

  it("writes and reads memories from sqlite via /remember and /memory", async () => {
    const fixture = await createFixture();
    const remember = fixture.commands.get("remember");
    const memory = fixture.commands.get("memory");
    expect(remember).toBeDefined();
    expect(memory).toBeDefined();

    const rememberReply = (await remember!(
      createCommandContext({
        commandBody: "/remember Focus in 50-minute deep work blocks /kind pattern /tag focus",
        args: "Focus in 50-minute deep work blocks /kind pattern /tag focus",
        messageId: "1001",
      }),
    )) as { text?: string };
    expect(rememberReply.text).toContain("Saved memory");

    const workspace = fixture.db.getRepositories().core.workspaces.getByTelegramUserId(1001);
    expect(workspace).toBeTruthy();
    const memories = fixture.db.getRepositories().core.memories.listByWorkspace(workspace!.id);
    expect(memories).toHaveLength(1);
    expect(memories[0]?.kind).toBe("memory");
    expect(memories[0]?.text).toContain("deep work");
    expect(memories[0]?.last_used_at).toBeNull();

    const memoryReply = (await memory!(
      createCommandContext({
        commandBody: "/memory deep /kind pattern /limit 5",
        args: "deep /kind pattern /limit 5",
        messageId: "1002",
      }),
    )) as { text?: string };
    expect(memoryReply.text).toContain("Memories from DB");
    expect(memoryReply.text).toContain("deep work");

    const refreshed = fixture.db
      .getRepositories()
      .core.memories.getById(workspace!.id, memories[0]!.id);
    expect(typeof refreshed?.last_used_at).toBe("number");
  });

  it("records completion outcome and quality feedback into learning tables", async () => {
    const fixture = await createFixture();
    const add = fixture.commands.get("add");
    const start = fixture.commands.get("start");
    const done = fixture.commands.get("done");
    const quality = fixture.commands.get("minime_quality");
    expect(add).toBeDefined();
    expect(start).toBeDefined();
    expect(done).toBeDefined();
    expect(quality).toBeDefined();

    await add!(
      createCommandContext({
        commandBody: "/add Ship docs /p 1",
        args: "Ship docs /p 1",
        messageId: "951",
      }),
    );
    const workspace = fixture.db.getRepositories().core.workspaces.getByTelegramUserId(1001)!;
    const task = fixture.db.getRepositories().core.tasks.listByWorkspace(workspace.id)[0]!;
    const prefix = task.id.slice(0, 8);

    await start!(
      createCommandContext({
        commandBody: `/start ${prefix}`,
        args: prefix,
        messageId: "952",
      }),
    );
    const doneReply = (await done!(
      createCommandContext({
        commandBody: `/done ${prefix}`,
        args: prefix,
        messageId: "953",
      }),
    )) as {
      text?: string;
      channelData?: { telegram?: { buttons?: Array<Array<{ callback_data: string }>> } };
    };
    expect(doneReply.text).toContain("learning score");
    expect(doneReply.channelData?.telegram?.buttons?.[0]?.[0]?.callback_data).toContain(
      "/minime_quality",
    );

    const outcomesAfterDone = fixture.db
      .getRepositories()
      .learning.solutionOutcomes.listByWorkspace(workspace.id);
    expect(outcomesAfterDone).toHaveLength(1);
    expect(outcomesAfterDone[0]?.quality).toBe("unknown");

    await quality!(
      createCommandContext({
        commandBody: `/minime_quality ${prefix} ok`,
        args: `${prefix} ok`,
        messageId: "954",
      }),
    );

    const outcomes = fixture.db
      .getRepositories()
      .learning.solutionOutcomes.listByWorkspace(workspace.id);
    expect(outcomes.length).toBeGreaterThanOrEqual(2);
    expect(outcomes[0]?.quality).toBe("ok");

    const profile = fixture.db
      .getRepositories()
      .core.personalityProfiles.getByWorkspace(workspace.id);
    expect(profile).toBeTruthy();
    const weights = JSON.parse(profile?.weights_json ?? "{}") as Record<string, number>;
    expect((weights.outcomes_total ?? 0) >= 2).toBe(true);
  });

  it("auto-applies delay replan when /done is late against active timeline block", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-20T10:00:00Z"));
    const fixture = await createFixture();
    const add = fixture.commands.get("add");
    const done = fixture.commands.get("done");
    expect(add).toBeDefined();
    expect(done).toBeDefined();

    await add!(
      createCommandContext({
        commandBody: "/add Primary task /est 30",
        args: "Primary task /est 30",
        messageId: "991",
      }),
    );
    await add!(
      createCommandContext({
        commandBody: "/add Remaining task /est 45",
        args: "Remaining task /est 45",
        messageId: "992",
      }),
    );

    const repos = fixture.db.getRepositories();
    const workspace = repos.core.workspaces.getByTelegramUserId(1001)!;
    repos.core.workspaces.patchById(workspace.id, {
      timezone: "UTC",
      updated_at: Date.now(),
    });
    const tasks = repos.core.tasks.listByWorkspace(workspace.id);
    const primary = tasks.find((row) => row.title === "Primary task")!;
    const planId = "plan-late";
    repos.timeline.plans.insert({
      id: planId,
      workspace_id: workspace.id,
      date_local: "2026-02-20",
      timezone: "UTC",
      source: "initial",
      selected_option: null,
      status: "active",
      created_at: Date.now(),
    });
    repos.timeline.blocks.insert({
      id: "block-late",
      timeline_plan_id: planId,
      workspace_id: workspace.id,
      task_id: primary.id,
      title: "Primary task",
      start_local: "09:00",
      end_local: "09:30",
      block_kind: "task",
      state: "started",
      created_at: Date.now(),
      updated_at: Date.now(),
    });

    const reply = (await done!(
      createCommandContext({
        commandBody: `/done ${primary.id.slice(0, 8)}`,
        args: primary.id.slice(0, 8),
        messageId: "993",
      }),
    )) as {
      text?: string;
      channelData?: { telegram?: { buttons?: Array<Array<{ callback_data: string }>> } };
    };

    expect(reply.text).toContain("Auto-applied schedule update");
    expect(fixture.runInteractiveReasoning).toHaveBeenCalledTimes(1);
    const callbackData = (reply.channelData?.telegram?.buttons ?? []).flatMap((row) =>
      row.map((button) => button.callback_data),
    );
    const plansAfterDone = repos.timeline.plans.listByWorkspace(workspace.id);
    expect(plansAfterDone.filter((row) => row.status === "active")).toHaveLength(1);
    expect(plansAfterDone.some((row) => row.id === planId && row.status === "superseded")).toBe(true);
    expect(callbackData.some((value) => value.startsWith("/minime_plan_approve "))).toBe(false);
    const replans = repos.timeline.replans.listByWorkspace(workspace.id, { limit: 10 });
    expect(replans.some((row) => row.trigger === "delay")).toBe(true);
    expect((replans.find((row) => row.trigger === "delay")?.delay_min ?? 0) > 0).toBe(true);
    vi.useRealTimers();
  });
});
