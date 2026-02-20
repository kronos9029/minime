import AjvPkg, { type ErrorObject, type ValidateFunction } from "ajv";
import type { MinimeLifecycleModule, MinimeModuleContext } from "../types.js";

export const MINIME_MAX_STRUCTURED_ACTIONS = 8;
export const MINIME_MAX_STRUCTURED_NOTES = 8;
const MAX_SUMMARY_LENGTH = 1500;
const MAX_NOTE_LENGTH = 500;
const MAX_ACTION_SUMMARY_LENGTH = 500;

export type MinimeStructuredActionType =
  | "task.create"
  | "task.update"
  | "task.start"
  | "task.done"
  | "memory.upsert"
  | "event.log";

export type MinimeStructuredAction = {
  type: MinimeStructuredActionType;
  summary: string;
  params: Record<string, unknown>;
};

export type MinimeStructuredResponse = {
  summary: string;
  actions: MinimeStructuredAction[];
  notes: string[];
};

export type MinimeValidationResult =
  | {
      ok: true;
      value: MinimeStructuredResponse;
      parsed: unknown;
    }
  | {
      ok: false;
      errors: string[];
      parsed?: unknown;
    };

const ajv = new (AjvPkg as unknown as new (opts?: object) => import("ajv").default)({
  allErrors: true,
  strict: false,
  removeAdditional: false,
});

const STRUCTURED_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "actions", "notes"],
  properties: {
    summary: { type: "string", minLength: 1, maxLength: MAX_SUMMARY_LENGTH },
    actions: {
      type: "array",
      maxItems: MINIME_MAX_STRUCTURED_ACTIONS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["type", "summary", "params"],
        properties: {
          type: {
            type: "string",
            enum: [
              "task.create",
              "task.update",
              "task.start",
              "task.done",
              "memory.upsert",
              "event.log",
            ],
          },
          summary: { type: "string", minLength: 1, maxLength: MAX_ACTION_SUMMARY_LENGTH },
          params: { type: "object", additionalProperties: true },
        },
      },
    },
    notes: {
      type: "array",
      maxItems: MINIME_MAX_STRUCTURED_NOTES,
      items: { type: "string", minLength: 1, maxLength: MAX_NOTE_LENGTH },
    },
  },
};

function formatAjvErrors(errors: ErrorObject[] | null | undefined): string[] {
  if (!errors || errors.length === 0) {
    return ["Invalid structured output."];
  }
  return errors.map((error) => {
    const path = error.instancePath?.replace(/^\//, "").replace(/\//g, ".") || "<root>";
    const message = error.message ?? "invalid";
    return `${path}: ${message}`;
  });
}

function stripCodeFences(value: string): string {
  const trimmed = value.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced?.[1]?.trim() ?? trimmed;
}

function extractJsonObjectCandidate(value: string): string {
  const normalized = stripCodeFences(value);
  if (!normalized) {
    return normalized;
  }
  const firstBrace = normalized.indexOf("{");
  const lastBrace = normalized.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return normalized.slice(firstBrace, lastBrace + 1);
  }
  return normalized;
}

export type MinimeModelModule = MinimeLifecycleModule & {
  parseStructuredOutput: (
    rawText: string,
  ) => { ok: true; parsed: unknown } | { ok: false; error: string };
  validateStructuredOutput: (payload: unknown) => payload is MinimeStructuredResponse;
  parseAndValidateStructuredOutput: (rawText: string) => MinimeValidationResult;
};

export function createMinimeModelModule(_ctx: MinimeModuleContext): MinimeModelModule {
  const validate = ajv.compile(
    STRUCTURED_OUTPUT_SCHEMA,
  ) as ValidateFunction<MinimeStructuredResponse>;

  const parseStructuredOutput: MinimeModelModule["parseStructuredOutput"] = (rawText) => {
    const candidate = extractJsonObjectCandidate(rawText);
    if (!candidate) {
      return { ok: false, error: "Structured output is empty." };
    }
    try {
      return {
        ok: true,
        parsed: JSON.parse(candidate),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `Structured output is not valid JSON: ${message}` };
    }
  };

  return {
    id: "model",
    init() {},
    validateStructuredOutput(payload: unknown): payload is MinimeStructuredResponse {
      return validate(payload);
    },
    parseStructuredOutput,
    parseAndValidateStructuredOutput(rawText: string): MinimeValidationResult {
      const parsed = parseStructuredOutput(rawText);
      if (!parsed.ok) {
        return {
          ok: false,
          errors: [parsed.error],
        };
      }
      const ok = validate(parsed.parsed);
      if (!ok) {
        return {
          ok: false,
          errors: formatAjvErrors(validate.errors),
          parsed: parsed.parsed,
        };
      }
      const value = parsed.parsed as MinimeStructuredResponse;
      return {
        ok: true,
        value,
        parsed: parsed.parsed,
      };
    },
  };
}
