import { describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { MemoryRunRegistry, RedisRunRegistry } from "../board/runs.js";
import { DockerSandboxRunner } from "../sandbox/docker.js";
import { VercelSandboxRunner } from "../sandbox/vercel.js";
import { infraFor, modelsFor, registryFor, sandboxFor } from "./runtime.js";

const base = { HUNT_ALLOWED_REPOS: "o/r", BURDENPROOF_OPENCODE_KEY_FILE: "/nonexistent/key" };

describe("runtime backend selection (config only, no network, $0)", () => {
  it("defaults to docker + opencode-go + redis (live infra)", () => {
    const cfg = loadConfig(base, "/nonexistent-home");
    expect(infraFor(cfg, base)).toBe("live");
    expect(sandboxFor(cfg, "live", null)).toBeInstanceOf(DockerSandboxRunner);
    expect(modelsFor(cfg, null).kind).toBe("opencode-go");
    expect(registryFor(cfg, "live")).toBeInstanceOf(RedisRunRegistry);
  });

  it("BURDENPROOF_SANDBOX=vercel + BURDENPROOF_MODEL_PROVIDER=gateway swap both backends by config", () => {
    const env = { ...base, BURDENPROOF_SANDBOX: "vercel", BURDENPROOF_MODEL_PROVIDER: "gateway", BURDENPROOF_GATEWAY_MODEL_VERIFIER: "anthropic/claude-haiku-5-5" };
    const cfg = loadConfig(env, "/nonexistent-home");
    expect(cfg.sandbox).toMatchObject({ backend: "vercel", networkPolicy: "deny-all" });
    expect(infraFor(cfg, env)).toBe("live");
    const sb = sandboxFor(cfg, "live", null);
    expect(sb).toBeInstanceOf(VercelSandboxRunner);
    expect(sb.backend).toBe("vercel");
    const models = modelsFor(cfg, null);
    expect(models.kind).toBe("gateway");
    expect(models.roleConfig("verifier").model).toBe("anthropic/claude-haiku-5-5");
    expect(models.roleConfig("worker").model).toBe("deepseek/deepseek-v4.1-flash");
    expect(models.settings("worker").maxRetries).toBe(0);
  });

  it("mock provider runs on mock infra (memory registry, scripted sandbox) unless BURDENPROOF_MOCK_INFRA=live", () => {
    const env = { ...base, BURDENPROOF_MODEL_PROVIDER: "mock" };
    const cfg = loadConfig(env, "/nonexistent-home");
    expect(infraFor(cfg, env)).toBe("mock");
    expect(registryFor(cfg, "mock")).toBeInstanceOf(MemoryRunRegistry);
    expect(sandboxFor(cfg, "mock", null)).not.toBeInstanceOf(DockerSandboxRunner);
    expect(modelsFor(cfg, null).kind).toBe("mock");
    expect(infraFor(cfg, { ...env, BURDENPROOF_MOCK_INFRA: "live" })).toBe("live");
  });

  it("rejects unknown backends", () => {
    expect(() => loadConfig({ ...base, BURDENPROOF_SANDBOX: "firecracker" })).toThrow(/docker\|vercel/);
    expect(() => loadConfig({ ...base, BURDENPROOF_MODEL_PROVIDER: "openai" })).toThrow(/opencode-go\|gateway\|mock/);
  });
});

describe("MemoryRunRegistry", () => {
  it("registers, updates and lists runs newest first, sharing one Board per run", async () => {
    const reg = new MemoryRunRegistry({ llmCalls: 1, workerTurns: 1, toolCalls: 1, execRuns: 1, tokens: 1 });
    const repo = { slug: "o/r", sha: "a".repeat(40) };
    const a = "run-20261208-000001-aaaaaa";
    const b = "run-20261208-000002-bbbbbb";
    await reg.register({ runId: a, repo, startedAt: "2026-12-08T00:00:01.000Z", status: "running", models: "mock", sandbox: "mock" });
    await reg.register({ runId: b, repo, startedAt: "2026-12-08T00:00:02.000Z", status: "running", models: "mock", sandbox: "mock" });
    expect((await reg.update(a, { status: "done", outcome: "proven 1" }))?.status).toBe("done");
    expect(await reg.update("run-20261208-000003-cccccc", { status: "done" })).toBeNull();
    const ids = (await reg.list()).map((r) => r.runId);
    expect(ids.indexOf(b)).toBeLessThan(ids.indexOf(a));
    expect(reg.openBoard(a)).toBe(new MemoryRunRegistry({ llmCalls: 1, workerTurns: 1, toolCalls: 1, execRuns: 1, tokens: 1 }).openBoard(a));
    expect(() => reg.openBoard("run-20261208-000009-dddddd")).toThrow(/no memory board/);
  });
});
