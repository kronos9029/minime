import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MinimeDbModule } from "../db/index.js";
import { createMinimeDbModule } from "../db/index.js";
import { createMinimeModelModule } from "../model/index.js";
import type { MinimeModuleContext } from "../types.js";
import { createMinimeReasoningModule } from "./index.js";
import type {
  MinimeReasoningBackendRequest,
  MinimeReasoningBackendResult,
  MinimeReasoningStatus,
} from "./index.js";

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const cleanup = cleanupTasks.pop();
    if (!cleanup) {
      continue;
    }
    await cleanup();
  }
});

async function createFixture(params: {
  backend: (request: MinimeReasoningBackendRequest) => Promise<MinimeReasoningBackendResult>;
  now?: () => number;
}) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "minime-phase4-"));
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
  } as MinimeModuleContext["runtime"];
  const api = {
    id: "minime",
    logger,
    runtime,
  } as unknown as MinimeModuleContext["api"];
  const ctx: MinimeModuleContext = { api, logger, runtime };
  const db = createMinimeDbModule(ctx);
  await db.init();
  const model = createMinimeModelModule(ctx);
  await model.init();
  const reasoning = createMinimeReasoningModule(ctx, {
    db,
    model,
    backend: params.backend,
    now: params.now,
  });
  await reasoning.init();

  cleanupTasks.push(async () => {
    db.close();
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  return { db, reasoning };
}

function seedWorkspace(db: MinimeDbModule, workspaceId: string, userId: number, now: number): void {
  db.getRepositories().core.workspaces.insert({
    id: workspaceId,
    telegram_user_id: userId,
    telegram_chat_id: userId,
    timezone: "Asia/Ho_Chi_Minh",
    tz_source: "manual",
    status: "active",
    created_at: now,
    updated_at: now,
    disabled_at: null,
    deleted_at: null,
  });
}

function readLatestRunStatus(
  db: MinimeDbModule,
  workspaceId: string,
): MinimeReasoningStatus | null {
  const row = db.getRepositories().reasoning.runs.listByWorkspace(workspaceId, { limit: 1 })[0];
  return row?.status ?? null;
}

function listDistilledReasoningMemories(db: MinimeDbModule, workspaceId: string) {
  return db
    .getRepositories()
    .core.memories.listByWorkspace(workspaceId)
    .filter((row) => row.path.startsWith("db/memory/reasoning/"));
}

function requireCapturedRequest(
  request: MinimeReasoningBackendRequest | null,
): MinimeReasoningBackendRequest {
  if (!request) {
    throw new Error("Expected reasoning backend request to be captured.");
  }
  return request;
}

describe("minime phase 4 reasoning orchestrator", () => {
  it("builds minimal redacted interactive context and persists successful run telemetry", async () => {
    let capturedRequest: MinimeReasoningBackendRequest | null = null;
    const fixture = await createFixture({
      backend: async (request) => {
        capturedRequest = request;
        return {
          text: JSON.stringify({
            summary: "Always prioritize deep work blocks with a fixed buffer before meetings.",
            actions: [
              {
                type: "memory.upsert",
                summary: "Keep weekly buffer for context switching after intense tasks.",
                params: {
                  text: "Always keep weekly buffer for context switching.",
                  tags: ["planning", "buffer"],
                  strength: 1.6,
                },
              },
            ],
            notes: ["Avoid accepting new tasks without estimate and explicit deadline."],
          }),
          promptTokens: 111,
          completionTokens: 29,
        };
      },
      now: (() => {
        let tick = 0;
        const times = [1_000_000, 1_000_180];
        return () => {
          const value = times[Math.min(tick, times.length - 1)]!;
          tick += 1;
          return value;
        };
      })(),
    });
    const repos = fixture.db.getRepositories();
    seedWorkspace(fixture.db, "ws-1", 1001, 900_000);
    repos.core.tasks.insert({
      id: randomUUID(),
      workspace_id: "ws-1",
      title: "Call secrets@example.com about https://internal.example.com code 998877",
      status: "todo",
      priority: 1,
      created_at: 910_000,
      updated_at: 910_000,
    });
    repos.core.memories.insert({
      id: randomUUID(),
      workspace_id: "ws-1",
      path: `db/memory/minime/${randomUUID()}.md`,
      kind: "memory",
      text: "Backup phone 0938123456 and private URL https://vault.example.com",
      created_at: 910_010,
      last_used_at: null,
    });
    repos.core.events.insert({
      id: randomUUID(),
      workspace_id: "ws-1",
      task_id: null,
      type: "task.added",
      created_at: 910_020,
    });

    const result = await fixture.reasoning.runInteractiveReasoning({
      workspaceId: "ws-1",
      goal: "Plan today quickly",
    });

    const request = requireCapturedRequest(capturedRequest);
    expect(request.mode).toBe("interactive");
    expect(request.contextScope).toBe("minimal_redacted");
    expect(request.contextPack.scope).toBe("minimal_redacted");
    expect(request.timeoutMs).toBeGreaterThanOrEqual(8_000);
    expect(request.timeoutMs).toBeLessThanOrEqual(45_000);

    const serializedContext = JSON.stringify(request.contextPack);
    expect(serializedContext).toContain("[email]");
    expect(serializedContext).toContain("[url]");
    expect(serializedContext).toContain("#");
    expect(serializedContext).not.toContain("secrets@example.com");
    expect(serializedContext).not.toContain("https://internal.example.com");

    expect(result.status).toBe("success");
    expect(result.degraded).toBe(false);
    expect(result.fallbackUsed).toBe(false);
    expect(result.backend).toBe("openclaw");
    expect(result.latencyMs).toBe(180);
    expect(readLatestRunStatus(fixture.db, "ws-1")).toBe("success");
    const latestRun = repos.reasoning.runs.listByWorkspace("ws-1", { limit: 1 })[0];
    expect(latestRun?.fallback_used).toBe(0);
    expect(latestRun?.prompt_tokens).toBe(111);
    expect(latestRun?.completion_tokens).toBe(29);

    const latestOutput = repos.reasoning.outputs.listByWorkspace("ws-1", { limit: 1 })[0];
    expect(latestOutput?.id).toBe(result.runId);
    expect(latestOutput?.status).toBe("success");
    expect(latestOutput?.output_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(latestOutput?.output_text).toContain("Always prioritize");
    expect(latestOutput?.expires_at).toBe(1_000_000 + 30 * 24 * 60 * 60 * 1000);

    const distilledMemories = listDistilledReasoningMemories(fixture.db, "ws-1");
    expect(distilledMemories.length).toBeGreaterThan(0);
    expect(distilledMemories[0]?.kind).toBe("memory");
    const tags = JSON.parse(distilledMemories[0]?.tags_json ?? "[]") as string[];
    expect(tags).toContain("source:reasoning");
    expect(tags).toContain("mode:interactive");
  });

  it("falls back deterministically on timeout and marks degraded telemetry", async () => {
    const fixture = await createFixture({
      backend: async () => {
        throw new Error("backend timed out while waiting");
      },
      now: (() => {
        let tick = 0;
        const times = [2_000_000, 2_000_090];
        return () => {
          const value = times[Math.min(tick, times.length - 1)]!;
          tick += 1;
          return value;
        };
      })(),
    });
    const repos = fixture.db.getRepositories();
    seedWorkspace(fixture.db, "ws-2", 1002, 1_900_000);
    repos.core.tasks.insert({
      id: randomUUID(),
      workspace_id: "ws-2",
      title: "Ship sprint tasks",
      status: "todo",
      priority: 1,
      created_at: 1_900_010,
      updated_at: 1_900_010,
    });

    const result = await fixture.reasoning.runLearningReasoning({
      workspaceId: "ws-2",
      goal: "Learn what to improve next.",
    });

    expect(result.status).toBe("timeout");
    expect(result.degraded).toBe(true);
    expect(result.fallbackUsed).toBe(true);
    expect(result.backend).toBe("fallback");
    expect(result.outputText).toContain("deterministic learning fallback");
    expect(readLatestRunStatus(fixture.db, "ws-2")).toBe("timeout");
    const latestRun = repos.reasoning.runs.listByWorkspace("ws-2", { limit: 1 })[0];
    expect(latestRun?.fallback_used).toBe(1);
    expect(latestRun?.latency_ms).toBe(90);

    const latestOutput = repos.reasoning.outputs.listByWorkspace("ws-2", { limit: 1 })[0];
    expect(latestOutput?.status).toBe("timeout");
    expect(latestOutput?.output_text).toContain("deterministic learning fallback");
    expect(listDistilledReasoningMemories(fixture.db, "ws-2")).toHaveLength(0);
  });

  it("deduplicates distilled memories across repeated runs with same critical line", async () => {
    const fixture = await createFixture({
      backend: async () => ({
        text: JSON.stringify({
          summary: "Always prioritize focused execution blocks before meetings.",
          actions: [
            {
              type: "memory.upsert",
              summary: "Keep a fixed buffer for context switching.",
              params: {
                text: "Keep a fixed buffer for context switching.",
                tags: ["buffer"],
              },
            },
          ],
          notes: [],
        }),
      }),
    });
    seedWorkspace(fixture.db, "ws-4", 1004, 3_000_000);

    await fixture.reasoning.runInteractiveReasoning({
      workspaceId: "ws-4",
      goal: "Generate execution guidance",
    });
    await fixture.reasoning.runInteractiveReasoning({
      workspaceId: "ws-4",
      goal: "Generate execution guidance again",
    });

    const distilled = listDistilledReasoningMemories(fixture.db, "ws-4");
    expect(distilled).toHaveLength(2);
    expect(distilled.every((row) => (row.strength ?? 0) > 1.2)).toBe(true);
    const outputs = fixture.db.getRepositories().reasoning.outputs.listByWorkspace("ws-4");
    expect(outputs).toHaveLength(2);
  });

  it("repairs invalid structured output once and emits schema repair telemetry events", async () => {
    let callCount = 0;
    const fixture = await createFixture({
      backend: async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            text: '{"summary":"bad","actions":[{"type":"task.create","summary":"x"}],"notes":[]}',
          };
        }
        return {
          text: JSON.stringify({
            summary: "Recovered plan",
            actions: [
              {
                type: "memory.upsert",
                summary: "Save one stable operating rule.",
                params: {
                  text: "Always confirm major task updates before execution.",
                },
              },
            ],
            notes: ["Recovery successful."],
          }),
        };
      },
    });
    const repos = fixture.db.getRepositories();
    seedWorkspace(fixture.db, "ws-repair", 1111, 4_000_000);

    const result = await fixture.reasoning.runInteractiveReasoning({
      workspaceId: "ws-repair",
      goal: "Generate a reliable action list",
    });

    expect(callCount).toBe(2);
    expect(result.fallbackUsed).toBe(false);
    expect(result.status).toBe("success");
    const events = repos.core.events
      .listByWorkspace("ws-repair", { limit: 20 })
      .map((event) => event.type);
    expect(events).toContain("reasoning.schema_invalid");
    expect(events).toContain("reasoning.schema_repaired");
  });

  it("creates pending proposals for interactive mutating actions and applies after approval", async () => {
    const fixture = await createFixture({
      backend: async () => ({
        text: JSON.stringify({
          summary: "Need to revise existing task.",
          actions: [
            {
              type: "task.update",
              summary: "Set higher priority and add note to the current task.",
              params: {
                taskPrefix: "task-mut",
                priority: 1,
                notes: "Updated by approval flow.",
              },
            },
          ],
          notes: ["User confirmation required."],
        }),
      }),
    });
    const repos = fixture.db.getRepositories();
    seedWorkspace(fixture.db, "ws-mut", 1112, 5_000_000);
    repos.core.tasks.insert({
      id: "task-mut-0000-0000-0000-000000000001",
      workspace_id: "ws-mut",
      title: "Mutable task",
      status: "todo",
      priority: 3,
      created_at: 5_000_001,
      updated_at: 5_000_001,
    });

    const run = await fixture.reasoning.runInteractiveReasoning({
      workspaceId: "ws-mut",
      goal: "Adjust current task",
    });

    expect(run.pendingActionProposalId).toBeTruthy();
    expect(run.pendingActionCount).toBe(1);
    const proposalBeforeApprove = repos.reasoning.actionProposals.getById(
      "ws-mut",
      run.pendingActionProposalId!,
    );
    expect(proposalBeforeApprove?.proposal_kind).toBe("reasoning_actions_v1");
    const taskBeforeApprove = repos.core.tasks.getById(
      "ws-mut",
      "task-mut-0000-0000-0000-000000000001",
    );
    expect(taskBeforeApprove?.priority).toBe(3);

    const approval = await fixture.reasoning.approveActionProposal({
      workspaceId: "ws-mut",
      proposalId: run.pendingActionProposalId!,
    });
    expect(approval.status).toBe("applied");

    const taskAfterApprove = repos.core.tasks.getById(
      "ws-mut",
      "task-mut-0000-0000-0000-000000000001",
    );
    expect(taskAfterApprove?.priority).toBe(1);
    expect(taskAfterApprove?.notes).toContain("approval flow");
  });

  it("falls back when schema remains invalid after single repair attempt", async () => {
    let calls = 0;
    const fixture = await createFixture({
      backend: async () => {
        calls += 1;
        return {
          text: '{"summary":"still-invalid","actions":[{"type":"task.update","summary":"x"}],"notes":[]}',
        };
      },
    });
    const repos = fixture.db.getRepositories();
    seedWorkspace(fixture.db, "ws-repair-fail", 1113, 6_000_000);

    const result = await fixture.reasoning.runInteractiveReasoning({
      workspaceId: "ws-repair-fail",
      goal: "Return robust plan",
    });

    expect(calls).toBe(2);
    expect(result.fallbackUsed).toBe(true);
    expect(result.status).toBe("degraded");
    const events = repos.core.events
      .listByWorkspace("ws-repair-fail", { limit: 20 })
      .map((event) => event.type);
    expect(events).toContain("reasoning.schema_repair_failed");
  });

  it("uses full-workspace context for learning-batch and clamps adaptive timeout to 45s", async () => {
    let capturedRequest: MinimeReasoningBackendRequest | null = null;
    const fixture = await createFixture({
      backend: async (request) => {
        capturedRequest = request;
        return {
          text: JSON.stringify({
            summary: "batch",
            actions: [
              {
                type: "event.log",
                summary: "Keep what works",
                params: {
                  type: "learning.batch.reviewed",
                  payload: { status: "done" },
                },
              },
            ],
            notes: ["done"],
          }),
        };
      },
    });
    const repos = fixture.db.getRepositories();
    seedWorkspace(fixture.db, "ws-3", 1003, 2_500_000);

    for (let index = 0; index < 140; index += 1) {
      repos.core.tasks.insert({
        id: randomUUID(),
        workspace_id: "ws-3",
        title: `Task ${index} ${"important details ".repeat(20)}`,
        status: index % 3 === 0 ? "done" : "todo",
        priority: (index % 4) + 1,
        estimate_min: 30 + (index % 50),
        is_important: index % 2,
        created_at: 2_600_000 + index,
        updated_at: 2_700_000 + index,
      });
    }
    for (let index = 0; index < 120; index += 1) {
      repos.core.memories.insert({
        id: randomUUID(),
        workspace_id: "ws-3",
        path: `db/memory/minime/${randomUUID()}.md`,
        kind: "memory",
        text: `Memory ${index} ${"context ".repeat(60)}`,
        created_at: 2_800_000 + index,
        last_used_at: null,
      });
    }

    const result = await fixture.reasoning.runLearningBatchReasoning({
      workspaceId: "ws-3",
      goal: `Run batch learning from all signals. ${"focus ".repeat(160)}`,
    });

    const request = requireCapturedRequest(capturedRequest);
    expect(request.mode).toBe("learning-batch");
    expect(request.contextScope).toBe("full_workspace");
    expect(request.contextPack.scope).toBe("full_workspace");
    expect(request.timeoutMs).toBe(45_000);
    expect(result.status).toBe("success");
    expect(result.contextScope).toBe("full_workspace");
  });
});
