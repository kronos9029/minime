import type {
  ForceReply,
  InlineKeyboardMarkup,
  KeyboardButton,
  ReplyKeyboardMarkup,
  ReplyKeyboardRemove,
} from "@grammyjs/types";

export type TelegramButtonStyle = "danger" | "success" | "primary";

export type TelegramInlineButton = {
  text: string;
  callback_data: string;
  style?: TelegramButtonStyle;
};

export type TelegramInlineButtons = TelegramInlineButton[][];

export type TelegramReplyKeyboard = KeyboardButton[][];

export type TelegramReplyMarkup =
  | InlineKeyboardMarkup
  | ReplyKeyboardMarkup
  | ReplyKeyboardRemove
  | ForceReply;

export type TelegramChannelData = {
  buttons?: TelegramInlineButtons;
  replyMarkup?: TelegramReplyMarkup;
  replyKeyboard?: TelegramReplyKeyboard;
  removeKeyboard?: boolean;
  quoteText?: string;
};

function isNonEmptyKeyboardButton(button: KeyboardButton): boolean {
  if (typeof button === "string") {
    return button.trim().length > 0;
  }
  if (!button || typeof button !== "object") {
    return false;
  }
  const candidate = button as { text?: unknown };
  return typeof candidate.text === "string" && candidate.text.trim().length > 0;
}

export function buildReplyKeyboardMarkup(
  keyboard?: TelegramReplyKeyboard,
): ReplyKeyboardMarkup | undefined {
  if (!keyboard?.length) {
    return undefined;
  }

  const rows = keyboard
    .map((row) => row.filter((button) => isNonEmptyKeyboardButton(button)))
    .filter((row) => row.length > 0);

  if (rows.length === 0) {
    return undefined;
  }

  return { keyboard: rows };
}

export function resolveTelegramReplyMarkup(params: {
  buttons?: TelegramInlineButtons;
  replyMarkup?: TelegramReplyMarkup;
  replyKeyboard?: TelegramReplyKeyboard;
  removeKeyboard?: boolean;
  buildInlineKeyboard: (buttons?: TelegramInlineButtons) => InlineKeyboardMarkup | undefined;
}): TelegramReplyMarkup | undefined {
  if (params.replyMarkup) {
    return params.replyMarkup;
  }

  const replyKeyboard = buildReplyKeyboardMarkup(params.replyKeyboard);
  if (replyKeyboard) {
    return replyKeyboard;
  }

  if (params.removeKeyboard === true) {
    return { remove_keyboard: true };
  }

  return params.buildInlineKeyboard(params.buttons);
}
