import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore, OAuthCredential } from "./types.js";
import { syncExternalCliCredentials } from "./external-cli-sync.js";

const readCodexCliCredentialsCached = vi.hoisted(() => vi.fn());
const readQwenCliCredentialsCached = vi.hoisted(() => vi.fn());
const readMiniMaxCliCredentialsCached = vi.hoisted(() => vi.fn());

vi.mock("../cli-credentials.js", () => ({
  readCodexCliCredentialsCached,
  readQwenCliCredentialsCached,
  readMiniMaxCliCredentialsCached,
}));

function makeStore(
  profiles: AuthProfileStore["profiles"] = {},
  version = 1,
): AuthProfileStore {
  return { version, profiles };
}

function makeCodexCredential(overrides?: Partial<OAuthCredential>): OAuthCredential {
  return {
    type: "oauth",
    provider: "openai-codex",
    access: "access-token",
    refresh: "refresh-token",
    expires: Date.now() + 60 * 60 * 1000,
    ...overrides,
  };
}

describe("syncExternalCliCredentials", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readQwenCliCredentialsCached.mockReturnValue(null);
    readMiniMaxCliCredentialsCached.mockReturnValue(null);
  });

  it("syncs codex cli credentials into openai-codex:default", () => {
    readCodexCliCredentialsCached.mockReturnValue(makeCodexCredential());
    const store = makeStore();

    const mutated = syncExternalCliCredentials(store);

    expect(mutated).toBe(true);
    expect(readCodexCliCredentialsCached).toHaveBeenCalledTimes(1);
    expect(store.profiles["openai-codex:default"]).toMatchObject({
      type: "oauth",
      provider: "openai-codex",
      access: "access-token",
    });
    expect(store.profiles["openai-codex:codex-cli"]).toBeUndefined();
  });

  it("keeps a fresh openai-codex:default profile without calling codex cli", () => {
    const store = makeStore({
      "openai-codex:default": makeCodexCredential({
        access: "existing-access",
        expires: Date.now() + 30 * 60 * 1000,
      }),
    });
    readCodexCliCredentialsCached.mockReturnValue(
      makeCodexCredential({
        access: "new-access",
        expires: Date.now() + 2 * 60 * 60 * 1000,
      }),
    );

    const mutated = syncExternalCliCredentials(store);

    expect(mutated).toBe(false);
    expect(readCodexCliCredentialsCached).not.toHaveBeenCalled();
    expect(store.profiles["openai-codex:default"]).toMatchObject({
      access: "existing-access",
    });
  });
});
