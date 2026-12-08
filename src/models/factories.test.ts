import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateText } from "ai";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { gatewayModels, mockModels, opencodeGoModels } from "../config.js";
import type { SharedV4ProviderOptions } from "@ai-sdk/provider";
import type { ModelFactory, ModelProviderConfig, ModelRole } from "../contracts/types.js";
import {
  ModelConfigError,
  createGatewayModelFactory,
  createModelFactory,
  createOpencodeGoModelFactory,
  readKeyFile,
  reasoningEffortFromEnv,
  resetSharedSemaphores,
  type GatewayConfig,
  type OpencodeGoConfig,
} from "./index.js";

const FAKE_KEY = "sk-test-NOT-A-REAL-KEY-1234567890";
let dir = "";
let keyFile = "";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "bp-models-test-"));
  keyFile = join(dir, "opencode-go.key");
  await writeFile(keyFile, `  ${FAKE_KEY}\n`);
  await chmod(keyFile, 0o600);
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => resetSharedSemaphores());

interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

function mockFetch(respond: (c: Captured) => Response) {
  const calls: Captured[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const c: Captured = {
      url: String(input instanceof Request ? input.url : input),
      headers: new Headers(init?.headers),
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
    };
    calls.push(c);
    return respond(c);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const responsesBody = (text: string) => ({
  id: "resp_1",
  object: "response",
  created_at: 1_700_000_000,
  model: "subq-savant-1.4-free",
  status: "completed",
  output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }],
  usage: { input_tokens: 3, output_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
  incomplete_details: null,
});
const chatBody = (text: string) => ({
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1_700_000_000,
  model: "deepseek-v4.1-flash",
  choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
});

const ogCfg = (): OpencodeGoConfig => opencodeGoModels({ BURDENPROOF_OPENCODE_KEY_FILE: keyFile }) as OpencodeGoConfig;
const noSleep = { sleep: async () => {} };
/** ModelCallSettings.providerOptions is typed loosely in the frozen contract; callers cast once. */
const call = (f: ModelFactory, role: ModelRole) => {
  const s = f.settings(role);
  return { providerOptions: s.providerOptions as SharedV4ProviderOptions, maxRetries: s.maxRetries };
};

describe("readKeyFile", () => {
  it("trims the key", () => {
    expect(readKeyFile(keyFile)).toBe(FAKE_KEY);
  });
  it("rejects missing, group-readable and empty files without echoing content", async () => {
    expect(() => readKeyFile(join(dir, "nope.key"))).toThrow(/not readable \(ENOENT\)/);

    const loose = join(dir, "loose.key");
    await writeFile(loose, FAKE_KEY);
    await chmod(loose, 0o644);
    let msg = "";
    try {
      readKeyFile(loose);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/chmod 600/);
    expect(msg).not.toContain(FAKE_KEY);

    const empty = join(dir, "empty.key");
    await writeFile(empty, "  \n");
    await chmod(empty, 0o600);
    expect(() => readKeyFile(empty)).toThrow(/empty/);
  });
});

describe("opencode-go factory", () => {
  it("Savant roles use the Responses API with store:false, auth, User-Agent and session header", async () => {
    const { fetch, calls } = mockFetch(() => json(responsesBody("hello from savant")));
    const f = createOpencodeGoModelFactory(ogCfg(), { fetch, reliability: noSleep });
    expect(f.kind).toBe("opencode-go");
    expect(f.settings("worker")).toEqual({
      providerOptions: { openai: { store: false, reasoningEffort: "low", forceReasoning: true } },
      maxRetries: 0,
    });
    expect(f.roleConfig("worker").model).toBe("subq-savant-1.4-free");

    const r = await generateText({ model: f.model("worker", { sessionId: "run_abc:worker0" }), prompt: "hi", ...call(f, "worker") });
    expect(r.text).toBe("hello from savant");
    const c = calls[0]!;
    expect(c.url).toBe("https://opencode.ai/inference/go/openai/v1/responses");
    expect(c.headers.get("authorization")).toBe(`Bearer ${FAKE_KEY}`);
    expect(c.headers.get("user-agent")).toContain("burdenproof/0.1");
    expect(c.headers.get("x-opencode-session")).toBe("run_abc:worker0");
    expect(c.body.model).toBe("subq-savant-1.4-free");
    expect(c.body.store).toBe(false);
    expect(c.body.reasoning).toMatchObject({ effort: "low" });
  });

  it("reasoning effort is configurable and can be left to the provider default", async () => {
    expect(reasoningEffortFromEnv({})).toBe("low");
    expect(reasoningEffortFromEnv({ BURDENPROOF_REASONING_EFFORT: "HIGH" })).toBe("high");
    expect(reasoningEffortFromEnv({ BURDENPROOF_REASONING_EFFORT: "off" })).toBeUndefined();
    expect(reasoningEffortFromEnv({ BURDENPROOF_REASONING_EFFORT: "bogus" })).toBe("low");
    const { fetch, calls } = mockFetch(() => json(responsesBody("ok")));
    const f = createOpencodeGoModelFactory(ogCfg(), { fetch, reliability: noSleep, reasoningEffort: undefined });
    expect(f.settings("worker")).toEqual({ providerOptions: { openai: { store: false } }, maxRetries: 0 });
    await generateText({ model: f.model("worker", { sessionId: "s1" }), prompt: "hi", ...call(f, "worker") });
    expect(calls[0]!.body.reasoning).toBeUndefined();
    expect(f.settings("verifier").providerOptions).toEqual({});
  });

  it("omits the session header when no sessionId is given and rejects header injection", async () => {
    const { fetch, calls } = mockFetch(() => json(responsesBody("ok")));
    const f = createOpencodeGoModelFactory(ogCfg(), { fetch, reliability: noSleep });
    await generateText({ model: f.model("root"), prompt: "hi", ...call(f, "root") });
    expect(calls[0]!.headers.has("x-opencode-session")).toBe(false);
    expect(() => f.model("root", { sessionId: "a\r\nX-Evil: 1" })).toThrow(ModelConfigError);
  });

  it("the verifier uses Chat Completions with json_schema support", async () => {
    const { fetch, calls } = mockFetch(() => json(chatBody("not-a-bug")));
    const f = createOpencodeGoModelFactory(ogCfg(), { fetch, reliability: noSleep });
    expect(f.roleConfig("verifier")).toMatchObject({ model: "deepseek-v4.1-flash", api: "chat" });
    expect(f.settings("verifier").providerOptions).toEqual({});
    const r = await generateText({ model: f.model("verifier"), prompt: "judge", ...call(f, "verifier") });
    expect(r.text).toBe("not-a-bug");
    expect(calls[0]!.url).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${FAKE_KEY}`);
  });

  it("retries a 429 with retry-after through the middleware", async () => {
    let n = 0;
    const waits: number[] = [];
    const { fetch, calls } = mockFetch(() =>
      ++n === 1 ? json({ error: { message: "rate limited", type: "rate_limit" } }, 429, { "retry-after": "1" }) : json(responsesBody("after backoff")),
    );
    const f = createOpencodeGoModelFactory(ogCfg(), { fetch, reliability: { sleep: async (ms) => void waits.push(ms) } });
    const r = await generateText({ model: f.model("worker"), prompt: "hi", ...call(f, "worker"), maxRetries: 0 });
    expect(r.text).toBe("after backoff");
    expect(calls).toHaveLength(2);
    expect(waits).toEqual([1_000]);
  });

  it("does not stack AI SDK retries on top of the middleware: a persistent 429 costs maxRetries+1 requests", async () => {
    const { fetch, calls } = mockFetch(() => json({ error: { message: "rate limited", type: "rate_limit" } }, 429, { "retry-after": "0" }));
    const f = createOpencodeGoModelFactory(ogCfg(), { fetch, reliability: noSleep });
    const rc = f.roleConfig("worker");
    const err = await generateText({ model: f.model("worker"), prompt: "hi", ...call(f, "worker") }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(calls).toHaveLength(rc.maxRetries + 1);
  });

  it("gateway settings also leave retries to the middleware", async () => {
    const { fetch, calls } = mockFetch(() => json({ error: { message: "rate limited", type: "rate_limit_exceeded" } }, 429, { "retry-after": "0" }));
    const f = createGatewayModelFactory(gatewayModels({}) as GatewayConfig, {
      env: { AI_GATEWAY_API_KEY: FAKE_KEY },
      fetch,
      baseURL: "https://gateway.invalid/v3/ai",
      reliability: noSleep,
    });
    await generateText({ model: f.model("worker"), prompt: "hi", ...call(f, "worker") }).catch(() => undefined);
    expect(calls).toHaveLength(f.roleConfig("worker").maxRetries + 1);
  });

  it("retries an empty Savant answer", async () => {
    let n = 0;
    const { fetch, calls } = mockFetch(() => json(responsesBody(++n === 1 ? "" : "non-empty")));
    const f = createOpencodeGoModelFactory(ogCfg(), { fetch, reliability: noSleep });
    const r = await generateText({ model: f.model("dissector"), prompt: "hi", ...call(f, "dissector") });
    expect(r.text).toBe("non-empty");
    expect(calls).toHaveLength(2);
  });

  it("never puts the key into a provider error", async () => {
    const { fetch } = mockFetch(() => json({ error: { message: "invalid api key", type: "auth" } }, 401));
    const f = createOpencodeGoModelFactory(ogCfg(), { fetch, reliability: noSleep });
    const err = await generateText({ model: f.model("worker"), prompt: "hi", ...call(f, "worker"), maxRetries: 0 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain(FAKE_KEY);
    expect(String(err)).not.toContain(FAKE_KEY);
  });

  it("reads the key lazily: building the factory with a missing file is fine, model() is not", () => {
    const f = createOpencodeGoModelFactory({ ...ogCfg(), apiKeyFile: join(dir, "missing.key") });
    expect(f.settings("root").maxRetries).toBe(0);
    expect(() => f.model("root")).toThrow(ModelConfigError);
  });
});

describe("gateway factory", () => {
  const gwCfg = () => gatewayModels({}) as GatewayConfig;

  it("errors cleanly when the key env var is missing", () => {
    const f = createGatewayModelFactory(gwCfg(), { env: {} });
    expect(f.kind).toBe("gateway");
    expect(f.settings("worker")).toEqual({ providerOptions: {}, maxRetries: 0 });
    expect(() => f.model("worker")).toThrow(/set the AI_GATEWAY_API_KEY environment variable/);
  });

  it("calls the gateway with the env key and the role's model id (mocked fetch, no network)", async () => {
    const { fetch, calls } = mockFetch(() => json({ error: { message: "mocked gateway failure", type: "internal_server_error" } }, 500));
    const f = createGatewayModelFactory(gwCfg(), {
      env: { AI_GATEWAY_API_KEY: FAKE_KEY },
      fetch,
      baseURL: "https://gateway.invalid/v3/ai",
      reliability: noSleep,
    });
    const err = await generateText({ model: f.model("verifier"), prompt: "hi", maxRetries: 0 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).not.toContain(FAKE_KEY);
    const c = calls[0]!;
    expect(c.url.startsWith("https://gateway.invalid/v3/ai")).toBe(true);
    expect(c.headers.get("authorization")).toBe(`Bearer ${FAKE_KEY}`);
    expect(c.headers.get("ai-language-model-id")).toBe("deepseek/deepseek-v4.1-flash");
  });

  it("per-role model ids come from config", () => {
    const cfg = gatewayModels({ BURDENPROOF_GATEWAY_MODEL_WORKER: "anthropic/claude-haiku-5-5" }) as GatewayConfig;
    expect(createGatewayModelFactory(cfg, { env: {} }).roleConfig("worker").model).toBe("anthropic/claude-haiku-5-5");
  });
});

describe("createModelFactory", () => {
  it("dispatches on kind", () => {
    expect(createModelFactory(ogCfg()).kind).toBe("opencode-go");
    expect(createModelFactory(gatewayModels({})).kind).toBe("gateway");
    expect(createModelFactory(mockModels()).kind).toBe("mock");
  });

  it("mock kind serves scripted replies", async () => {
    const f = createModelFactory(mockModels(), { mockScripts: { verifier: ["bug"] } });
    const r = await generateText({ model: f.model("verifier"), prompt: "x" });
    expect(r.text).toBe("bug");
    expect(f.roleConfig("verifier").model).toBe("mock-verifier");
  });

  it("rejects invalid config", () => {
    expect(() => createModelFactory({ kind: "gateway", apiKeyEnv: "lower-case", roles: mockModels().roles } as ModelProviderConfig)).toThrow();
  });
});
