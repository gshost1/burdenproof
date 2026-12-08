/**
 * FROZEN in Step 0. Builds the plain, serializable AppConfig from env + defaults.
 * Call it in a "use step" or at module load (never in a "use workflow" body: it reads process.env).
 * Secrets never enter config: OpenCode Go uses a key FILE path, Gateway uses an env var NAME.
 *
 * Env:
 *   HUNT_ALLOWED_REPOS            comma-separated exact `owner/name` allowlist (empty = none)
 *   BURDENPROOF_MODEL_PROVIDER    opencode-go (default) | gateway | mock
 *   BURDENPROOF_SANDBOX           docker (default) | vercel
 *   BURDENPROOF_OPENCODE_KEY_FILE default ~/.config/burdenproof/opencode-go.key
 *   BURDENPROOF_VERIFIER_MODEL    override the opencode-go verifier (e.g. subq-savant-1.4-free)
 *   BURDENPROOF_GATEWAY_MODEL_<ROOT|DISSECTOR|WORKER|VERIFIER>  gateway model ids per role
 *   BP_REDIS_URL                  default redis://127.0.0.1:6379 (must be loopback)
 *   BP_WEB_PORT                   live board UI port on 127.0.0.1 (default 4317)
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { AppConfigSchema, RUN_DEFAULTS, type AppConfig, type ModelProviderConfig, type RoleModelConfig, type SandboxConfig } from "./contracts/index.js";

export const OPENCODE_GO_BASE_URL = "https://opencode.ai/inference/go/openai/v1";
export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
export const DOCKER_BASE_IMAGE =
  "node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f";

type Env = Record<string, string | undefined>;

const role = (model: string, api: RoleModelConfig["api"], contextWindowTokens: number, maxRetries = 2): RoleModelConfig => ({
  model,
  api,
  contextWindowTokens,
  maxConcurrency: RUN_DEFAULTS.modelMaxConcurrency,
  maxRetries,
});

/**
 * OpenCode Go defaults (verified in Spike 1, docs/STEP0-SPIKES.md):
 * - Savant 1.4 Free: $0 while the free promo lasts; tool loops need the Responses API + store:false.
 * - deepseek-v4.1-flash: works on the key over Chat Completions; it draws on the Go plan allowance
 *   (no per-request charge while inside the allowance). Override with BURDENPROOF_VERIFIER_MODEL.
 */
export function opencodeGoModels(env: Env = process.env, home: string = homedir()): ModelProviderConfig {
  const savant = "subq-savant-1.4-free";
  const verifier = env.BURDENPROOF_VERIFIER_MODEL?.trim() || "deepseek-v4.1-flash";
  return {
    kind: "opencode-go",
    baseURL: OPENCODE_GO_BASE_URL,
    apiKeyFile: env.BURDENPROOF_OPENCODE_KEY_FILE?.trim() || join(home, ".config", "burdenproof", "opencode-go.key"),
    userAgent: "burdenproof/0.1",
    roles: {
      root: role(savant, "responses", 200_000),
      dissector: role(savant, "responses", 200_000),
      worker: role(savant, "responses", 200_000),
      verifier: role(verifier, verifier.startsWith("subq-savant") ? "responses" : "chat", 200_000),
    },
  };
}

/** Gateway model ids are placeholders until checked against the live catalog; override per role via env. */
export function gatewayModels(env: Env = process.env): ModelProviderConfig {
  const pick = (r: string, fallback: string) => env[`BURDENPROOF_GATEWAY_MODEL_${r}`]?.trim() || fallback;
  return {
    kind: "gateway",
    apiKeyEnv: "AI_GATEWAY_API_KEY",
    roles: {
      root: role(pick("ROOT", "deepseek/deepseek-v4.1-flash"), "chat", 200_000),
      dissector: role(pick("DISSECTOR", "deepseek/deepseek-v4.1-flash"), "chat", 200_000),
      worker: role(pick("WORKER", "deepseek/deepseek-v4.1-flash"), "chat", 200_000),
      verifier: role(pick("VERIFIER", "deepseek/deepseek-v4.1-flash"), "chat", 200_000),
    },
  };
}

export function mockModels(): ModelProviderConfig {
  return {
    kind: "mock",
    roles: {
      root: role("mock-root", "chat", 1_000_000, 0),
      dissector: role("mock-dissector", "chat", 1_000_000, 0),
      worker: role("mock-worker", "chat", 1_000_000, 0),
      verifier: role("mock-verifier", "chat", 1_000_000, 0),
    },
  };
}

export function sandboxConfig(env: Env = process.env): SandboxConfig {
  const backend = env.BURDENPROOF_SANDBOX?.trim() || "docker";
  if (backend === "vercel") {
    return { backend: "vercel", image: "vercel/sandbox/universal", installNetworkAllow: ["registry.npmjs.org"], timeoutMs: RUN_DEFAULTS.execTimeoutMs, outputCapBytes: 16_384, vcpus: 1, networkPolicy: "deny-all" };
  }
  if (backend !== "docker") throw new Error(`BURDENPROOF_SANDBOX must be docker|vercel, got ${JSON.stringify(backend)}`);
  return {
    backend: "docker",
    baseImage: DOCKER_BASE_IMAGE,
    timeoutMs: RUN_DEFAULTS.execTimeoutMs,
    outputCapBytes: 16_384,
    memory: "512m",
    cpus: 1,
    pidsLimit: 64,
    tmpfsSize: "64m",
  };
}

export function parseAllowedRepos(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadConfig(env: Env = process.env, home: string = homedir()): AppConfig {
  const provider = env.BURDENPROOF_MODEL_PROVIDER?.trim() || "opencode-go";
  const models =
    provider === "opencode-go" ? opencodeGoModels(env, home) : provider === "gateway" ? gatewayModels(env) : provider === "mock" ? mockModels() : null;
  if (!models) throw new Error(`BURDENPROOF_MODEL_PROVIDER must be opencode-go|gateway|mock, got ${JSON.stringify(provider)}`);

  return AppConfigSchema.parse({
    allowedRepos: parseAllowedRepos(env.HUNT_ALLOWED_REPOS),
    models,
    sandbox: sandboxConfig(env),
    board: {
      redisUrl: env.BP_REDIS_URL?.trim() || "redis://127.0.0.1:6379",
      keyPrefix: "bp",
      ttlSeconds: RUN_DEFAULTS.boardTtlSeconds,
      caps: { llmCalls: 120, workerTurns: RUN_DEFAULTS.workerMaxTurns, toolCalls: 400, execRuns: 60, tokens: 3_000_000 },
      web: { host: "127.0.0.1", port: Number(env.BP_WEB_PORT ?? 4317) },
    },
    run: { workersPerWave: RUN_DEFAULTS.workersPerWave, waves: RUN_DEFAULTS.waves, execRepeats: RUN_DEFAULTS.execRepeats },
  });
}
