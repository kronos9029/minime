import { describe, expect, it } from "vitest";
import { ensureMinimeDmOnly, MINIME_DM_ONLY_REJECTION_TEXT } from "./dm-guard.js";

describe("ensureMinimeDmOnly", () => {
  it("accepts telegram private routes", () => {
    const result = ensureMinimeDmOnly({
      channel: "telegram",
      from: "telegram:123456",
      to: "telegram:123456",
    });
    expect(result).toEqual({ ok: true });
  });

  it("rejects non-telegram channels", () => {
    const result = ensureMinimeDmOnly({
      channel: "discord",
      from: "discord:123",
    });
    expect(result).toEqual({
      ok: false,
      rejectionText: MINIME_DM_ONLY_REJECTION_TEXT,
      reason: "non_telegram",
    });
  });

  it("rejects telegram group routes", () => {
    const result = ensureMinimeDmOnly({
      channel: "telegram",
      from: "telegram:group:-100123:topic:1",
    });
    expect(result).toEqual({
      ok: false,
      rejectionText: MINIME_DM_ONLY_REJECTION_TEXT,
      reason: "non_private",
    });
  });
});
