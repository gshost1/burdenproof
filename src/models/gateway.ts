/**
 * Vercel AI Gateway ModelFactory (selectable with BURDENPROOF_MODEL_PROVIDER=gateway).
 * `createGateway({ apiKey })` from @ai-sdk/gateway 4.0.163; one provider per factory, one
 * `languageModel(id)` per role. The key is read from `process.env[config.apiKeyEnv]` when the first
 * model is built; a missing key is a clean ModelConfigError that names the env var, never a value.
 * Every model gets the same reliability middleware as OpenCode Go. Mock-tested only ($0).
 */
import { createGateway } from "@ai-sdk/gateway";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { ModelProviderConfigSchema } from "../contracts/schemas.js";
import type { ModelCallSettings, ModelFactory, ModelProviderConfig, ModelRole, RoleModelConfig } from "../contracts/types.js";
import { ModelConfigError, type FetchFunction } from "./opencode-go.js";
import { attemptTimeoutFromEnv, sharedSemaphore, withReliability, type ReliabilityOptions } from "./reliability.js";

export type GatewayConfig = Extract<ModelProviderConfig, { kind: "gateway" }>;

export interface GatewayOptions {
  /** Defaults to process.env. */
  env?: Record<string, string | undefined>;
  fetch?: FetchFunction;
  /** Override for tests/self-hosted proxies; default is the SDK's gateway URL. */
  baseURL?: string;
  reliability?: Omit<ReliabilityOptions, "semaphore">;
}

export function createGatewayModelFactory(config: GatewayConfig, opts: GatewayOptions = {}): ModelFactory {
  const parsed = ModelProviderConfigSchema.parse(config);
  if (parsed.kind !== "gateway") throw new ModelConfigError("createGatewayModelFactory needs kind=gateway");
  const cfg = parsed;
  let provider: ReturnType<typeof createGateway> | undefined;
  const getProvider = () => {
    if (provider) return provider;
    const apiKey = (opts.env ?? process.env)[cfg.apiKeyEnv]?.trim();
    if (!apiKey) throw new ModelConfigError(`AI Gateway key missing: set the ${cfg.apiKeyEnv} environment variable`);
    provider = createGateway({
      apiKey,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
    return provider;
  };

  return {
    kind: "gateway",
    model(role: ModelRole): LanguageModelV4 {
      const rc = cfg.roles[role];
      return withReliability(getProvider().languageModel(rc.model), {
        retries: rc.maxRetries,
        attemptTimeoutMs: attemptTimeoutFromEnv(),
        ...opts.reliability,
        semaphore: sharedSemaphore(`gateway|${rc.model}`, rc.maxConcurrency),
      });
    },
    settings(role: ModelRole): ModelCallSettings {
      // Retries live in the reliability middleware (rc.maxRetries); never stack AI SDK retries on top.
      return { providerOptions: {}, maxRetries: 0 };
    },
    roleConfig(role: ModelRole): RoleModelConfig {
      return { ...cfg.roles[role] };
    },
  };
}
