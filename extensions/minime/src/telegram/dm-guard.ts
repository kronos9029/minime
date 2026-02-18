const TELEGRAM_GROUP_PREFIX = "telegram:group:";

export const MINIME_DM_ONLY_REJECTION_TEXT =
  "Mini-Me currently supports Telegram DM only. Please message me in a private chat.";

export type MinimeDmGuardInput = {
  channel: string;
  from?: string;
  to?: string;
};

export type MinimeDmGuardResult =
  | { ok: true }
  | { ok: false; rejectionText: string; reason: "non_telegram" | "non_private" };

function looksLikeGroupRoute(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  return value.trim().toLowerCase().startsWith(TELEGRAM_GROUP_PREFIX);
}

export function ensureMinimeDmOnly(params: MinimeDmGuardInput): MinimeDmGuardResult {
  const channel = params.channel.trim().toLowerCase();
  if (channel !== "telegram") {
    return {
      ok: false,
      rejectionText: MINIME_DM_ONLY_REJECTION_TEXT,
      reason: "non_telegram",
    };
  }

  if (looksLikeGroupRoute(params.from) || looksLikeGroupRoute(params.to)) {
    return {
      ok: false,
      rejectionText: MINIME_DM_ONLY_REJECTION_TEXT,
      reason: "non_private",
    };
  }

  return { ok: true };
}
