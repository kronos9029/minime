import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "openclaw/plugin-sdk";
import { createMinimeDbModule } from "../db/index.js";
import { createMinimeTelegramModule } from "./index.js";
import type { MinimeModuleContext } from "../types.js";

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
    Parameters<Parameters<MinimeModuleContext["api"]["registerCommand"]>[0]["handler"]>[0] extends infer Ctx
      ? (ctx: Ctx) => Promise<unknown> | unknown
      : never
  >();
  let messageReceivedHook:
    | ((
        event: { metadata?: Record<string, unknown> },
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
      handler: (event: { metadata?: Record<string, unknown> }, ctx: { channelId?: string; accountId?: string }) => void,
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
  };
  const telegram = createMinimeTelegramModule(moduleContext, { db, reasoning });
  await telegram.init();
  cleanupTasks.push(async () => {
    db.close();
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  return {
    db,
    commands,
    runInteractiveReasoning,
    sendMessageTelegram,
    getMessageReceivedHook: () => messageReceivedHook,
  };
}

function createCommandContext(params: {
  commandBody: string;
  args?: string;
  messageId?: string;
}): {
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

    const tasks = fixture.db.getRepositories().core.tasks.listByWorkspace(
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
});
