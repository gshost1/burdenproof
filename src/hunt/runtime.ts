/**
 * Per-step runtime for the hunt workflow. Every `"use step"` gets a plain-JSON HuntContext and
 * rebuilds its Board client, sandbox runner, model factory and repo reader from it here; no live
 * SDK object ever crosses a step boundary.
 *
 * Infra modes:
 *  - live: RedisBoard + configured sandbox (docker default, vercel selectable) + configured models.
 *  - mock: process-local MemoryBoard registry + scripted sandbox + scripted models
 *    (BURDENPROOF_MODEL_PROVIDER=mock). Set BURDENPROOF_MOCK_INFRA=live to run scripted models on
 *    real Redis + Docker.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { AppConfig, BoardClient, ModelFactory, PreparedRepo, RepoRef, RunId, SandboxRunner } from "../contracts/types.js";
import { createRunRegistry, type RunRegistry } from "../board/runs.js";
import { createModelFactory } from "../models/index.js";
import { memoryRepoReader, sandboxRepoReader, type RepoReader } from "../roles/repo.js";
import { createSandboxRunner } from "../sandbox/index.js";
import { loadMockHuntScript, mockHuntModelFactory, mockHuntSandbox } from "./mock.js";

type Env = Record<string, string | undefined>;

/** Everything a step needs, as plain JSON. */
export interface HuntContext {
  runId: RunId;
  repo: RepoRef;
  prepared: PreparedRepo;
  config: AppConfig;
  infra: "live" | "mock";
  /** Absolute path of the scripted-model file (models.kind === "mock"), else null. */
  mockScript: string | null;
  /** Per-run temp dir holding the repo snapshot; removed by cleanup. */
  workDir: string;
  snapshotDir: string;
  /** Where approved private reports go (gitignored). */
  reportsDir: string;
}

export function infraFor(config: AppConfig, env: Env = process.env): HuntContext["infra"] {
  return config.models.kind === "mock" && env.BURDENPROOF_MOCK_INFRA?.trim() !== "live" ? "mock" : "live";
}

export function registryFor(config: AppConfig, infra: HuntContext["infra"]): RunRegistry {
  return createRunRegistry(infra === "live" ? "redis" : "memory", config.board);
}

export function sandboxFor(config: AppConfig, infra: HuntContext["infra"], mockScript: string | null): SandboxRunner {
  if (infra === "mock") return mockHuntSandbox(loadMockHuntScript(mockScript));
  return createSandboxRunner(config.sandbox);
}

export function modelsFor(config: AppConfig, mockScript: string | null): ModelFactory {
  if (config.models.kind === "mock") return mockHuntModelFactory(loadMockHuntScript(mockScript), config.models);
  return createModelFactory(config.models);
}

const SKIP = new Set([".git", "node_modules"]);
const MAX_MEMORY_FILES = 2_000;
const MAX_MEMORY_FILE_BYTES = 512 * 1024;

/** Reads a snapshot into memory for the mock reader (data only; nothing is executed). */
export function loadSnapshotFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out; // after cleanup: Board-only steps still open a runtime
  let n = 0;
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      if (n >= MAX_MEMORY_FILES) return;
      if (SKIP.has(name)) continue;
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile() && st.size <= MAX_MEMORY_FILE_BYTES) {
        out[relative(dir, p).split("\\").join("/")] = readFileSync(p, "utf8");
        n++;
      }
    }
  };
  walk(dir);
  return out;
}

export interface HuntRuntime {
  board: BoardClient;
  sandbox: SandboxRunner;
  models: ModelFactory;
  reader: RepoReader;
  registry: RunRegistry;
  close(): Promise<void>;
}

/** Opens the runtime for one step. Always `close()` it in a finally. */
export function openRuntime(ctx: HuntContext): HuntRuntime {
  const registry = registryFor(ctx.config, ctx.infra);
  const board = registry.openBoard(ctx.runId);
  const sandbox = sandboxFor(ctx.config, ctx.infra, ctx.mockScript);
  const models = modelsFor(ctx.config, ctx.mockScript);
  const reader = ctx.infra === "live" ? sandboxRepoReader(sandbox, ctx.prepared) : memoryRepoReader(loadSnapshotFiles(ctx.snapshotDir));
  return {
    board,
    sandbox,
    models,
    reader,
    registry,
    close: async () => {
      await board.close().catch(() => undefined);
      await registry.close().catch(() => undefined);
    },
  };
}

export async function withRuntime<T>(ctx: HuntContext, fn: (rt: HuntRuntime) => Promise<T>): Promise<T> {
  const rt = openRuntime(ctx);
  try {
    return await fn(rt);
  } finally {
    await rt.close();
  }
}
