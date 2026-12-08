/**
 * OpenCode Go ModelFactory (default, $0). Verified routes (docs/STEP0-SPIKES.md, Spike 1):
 *   - api "responses": `createOpenAI({ name: "opencode-go", ... }).responses(model)`; Savant tool loops
 *     need it, and every call must send `providerOptions.openai.store = false` (see `settings`).
 *   - api "chat": `createOpenAICompatible({ ..., supportsStructuredOutputs: true }).chatModel(model)`;
 *     without the flag the AI SDK drops `response_format: json_schema`.
 * Every model is wrapped with the reliability middleware (429 + empty-text backoff, max concurrency).
 *
 * The API key is read from `apiKeyFile` (must be chmod 600) on first use, trimmed, cached in this
 * factory only, and never logged or put into an error message. Step-only code (Node builtins).
 */
import { readFileSync, statSync } from "node:fs";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { ModelProviderConfigSchema } from "../contracts/schemas.js";
import type { ModelCallSettings, ModelFactory, ModelProviderConfig, ModelRole, RoleModelConfig } from "../contracts/types.js";
import { wrapLanguageModel } from "ai";
import { attemptTimeoutFromEnv, sharedSemaphore, userAgentMiddleware, withReliability, type ReliabilityOptions } from "./reliability.js";

export type OpencodeGoConfig = Extract<ModelProviderConfig, { kind: "opencode-go" }>;
export type FetchFunction = typeof globalThis.fetch;

/** Stable per conversation; becomes the `x-opencode-session` header. */
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export class ModelConfigError extends Error {
  override readonly name = "ModelConfigError";
}

export interface OpencodeGoOptions {
  /** Injected for tests; production uses global fetch. */
  fetch?: FetchFunction;
  /** Reliability tuning (tests pass a fake `sleep`). */
  reliability?: Omit<ReliabilityOptions, "semaphore">;
  /** Reasoning effort for Responses-API roles; defaults to `reasoningEffortFromEnv()`. */
  reasoningEffort?: ReasoningEffort | undefined;
}

export const REASONING_EFFORTS = ["minimal", "low", "medium", "high"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = "low";

/**
 * `BURDENPROOF_REASONING_EFFORT`: minimal|low|medium|high, or `default`/`off` to leave the
 * provider's own default. Reasoning models think silently before emitting any text; at the
 * provider default a large prompt can reason for minutes, so roles default to `low`.
 */
export function reasoningEffortFromEnv(env: NodeJS.ProcessEnv = process.env): ReasoningEffort | undefined {
  const raw = env.BURDENPROOF_REASONING_EFFORT?.trim().toLowerCase();
  if (!raw) return DEFAULT_REASONING_EFFORT;
  if (raw === "default" || raw === "off" || raw === "none") return undefined;
  return (REASONING_EFFORTS as readonly string[]).includes(raw) ? (raw as ReasoningEffort) : DEFAULT_REASONING_EFFORT;
}

/** Reads and validates the key file. Errors name the path and the problem, never the content. */
export function readKeyFile(path: string): string {
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "unreadable";
    throw new ModelConfigError(`OpenCode Go key file ${path} is not readable (${code}); store the key there with chmod 600`);
  }
  if ((mode & 0o077) !== 0) {
    throw new ModelConfigError(`OpenCode Go key file ${path} is accessible by group/others (mode ${(mode & 0o777).toString(8)}); run chmod 600 on it`);
  }
  let key: string;
  try {
    key = readFileSync(path, "utf8").trim();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "unreadable";
    throw new ModelConfigError(`OpenCode Go key file ${path} is not readable (${code})`);
  }
  if (key.length === 0) throw new ModelConfigError(`OpenCode Go key file ${path} is empty`);
  if (/[\r\n\0]/.test(key)) throw new ModelConfigError(`OpenCode Go key file ${path} must hold a single line`);
  return key;
}

export function createOpencodeGoModelFactory(config: OpencodeGoConfig, opts: OpencodeGoOptions = {}): ModelFactory {
  const parsed = ModelProviderConfigSchema.parse(config);
  if (parsed.kind !== "opencode-go") throw new ModelConfigError("createOpencodeGoModelFactory needs kind=opencode-go");
  const cfg = parsed;
  let apiKey: string | undefined;
  const key = () => (apiKey ??= readKeyFile(cfg.apiKeyFile));
  const effort = "reasoningEffort" in opts ? opts.reasoningEffort : reasoningEffortFromEnv();

  return {
    kind: "opencode-go",
    model(role: ModelRole, o: { sessionId?: string } = {}): LanguageModelV4 {
      const rc = cfg.roles[role];
      if (o.sessionId !== undefined && !SESSION_ID_RE.test(o.sessionId)) throw new ModelConfigError("invalid sessionId for x-opencode-session");
      const headers: Record<string, string> = { "User-Agent": cfg.userAgent };
      if (o.sessionId) headers["x-opencode-session"] = o.sessionId;
      const common = { name: "opencode-go", baseURL: cfg.baseURL, apiKey: key(), headers, ...(opts.fetch ? { fetch: opts.fetch } : {}) };
      const inner =
        rc.api === "responses"
          ? createOpenAI(common).responses(rc.model)
          : createOpenAICompatible({ ...common, supportsStructuredOutputs: true }).chatModel(rc.model);
      const tagged = wrapLanguageModel({ model: inner, middleware: userAgentMiddleware(cfg.userAgent) }) as LanguageModelV4;
      return withReliability(tagged, {
        retries: rc.maxRetries,
        attemptTimeoutMs: attemptTimeoutFromEnv(),
        ...opts.reliability,
        semaphore: sharedSemaphore(`opencode-go|${cfg.baseURL}|${rc.model}`, rc.maxConcurrency),
      });
    },
    settings(role: ModelRole): ModelCallSettings {
      const rc = cfg.roles[role];
      return {
        // OpenCode Go does not store responses: always send full items, never item_reference ids.
        // The AI SDK drops reasoningEffort for model ids it does not know unless forceReasoning
        // is set; with it the request carries `reasoning: {effort}`.
        providerOptions:
          rc.api === "responses"
            ? { openai: { store: false, ...(effort ? { reasoningEffort: effort, forceReasoning: true } : {}) } }
            : {},
        // The reliability middleware owns 429/empty retries (rc.maxRetries); the AI SDK must not
        // retry on top of it, or one 429 stacks into (sdk+1)*(middleware+1) requests.
        maxRetries: 0,
      };
    },
    roleConfig(role: ModelRole): RoleModelConfig {
      return { ...cfg.roles[role] };
    },
  };
}
