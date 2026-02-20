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
    const reply = (await plan!(
      createCommandContext({
        commandBody: "/plan",
        args: "",
        messageId: "902",
      }),
    )) as { text?: string };

    expect(reply.text).toContain("Summary: test");
    expect(fixture.runInteractiveReasoning).toHaveBeenCalledTimes(1);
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

    const profile = fixture.db.getRepositories().core.personalityProfiles.getByWorkspace(workspace.id);
    expect(profile).toBeTruthy();
    const weights = JSON.parse(profile?.weights_json ?? "{}") as Record<string, number>;
    expect((weights.outcomes_total ?? 0) >= 2).toBe(true);
  });
});
