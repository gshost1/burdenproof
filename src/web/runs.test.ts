/** Multi-run web board over a RunRegistry: memory registry always, real Redis with BP_INTEGRATION=1. */
import { randomUUID } from "node:crypto";
import http from "node:http";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { DEMO_CAPS, DEMO_THREAT_MODEL } from "../../fixtures/mock-models.js";
import { MemoryRunRegistry, RedisRunRegistry, type RunRegistry } from "../board/runs.js";
import { BoardConfigSchema, makeIdempotencyKey, type BoardConfig } from "../contracts/index.js";
import { FIXED_NOW, makeCandidate, makeIntent } from "../testing/mocks.js";
import { startBoardWeb, type BoardWebServer } from "./server.js";

const INTEGRATION = process.env.BP_INTEGRATION === "1";
const servers: BoardWebServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

function get(web: BoardWebServer, path: string): Promise<{ status: number; type: string; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port: web.port, path }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"]), body }));
      })
      .on("error", reject);
  });
}

/** Reads SSE frames until one `board` event arrives. */
function firstBoardEvent(web: BoardWebServer, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    const req = http.get({ host: "127.0.0.1", port: web.port, path }, (res) => {
      expect(res.headers["content-type"]).toMatch(/^text\/event-stream/);
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        text += c;
        if (/event: board\n/.test(text)) {
          req.destroy();
          resolve(text);
        }
      });
    });
    req.on("error", (e) => (text.includes("event: board") ? undefined : reject(e)));
    setTimeout(() => reject(new Error(`sse timeout; got: ${text.slice(0, 300)}`)), 5_000).unref();
  });
}

const runId = (tag: string) => `run-web-${tag}-${randomUUID().slice(0, 8)}`;

async function registerSeeded(registry: RunRegistry, id: string, startedAt: string) {
  await registry.register({ runId: id, repo: DEMO_THREAT_MODEL.repo, startedAt, status: "running", models: "mock", sandbox: "mock", threatModel: DEMO_THREAT_MODEL, caps: DEMO_CAPS });
  const board = registry.openBoard(id);
  const intent = makeIntent({ runId: id });
  await board.put("intents", intent, makeIdempotencyKey(id, "dissect", intent));
  const cand = makeCandidate({ runId: id, intentId: intent.id });
  await board.put("candidates", cand, makeIdempotencyKey(id, "wave1", cand));
  await board.appendEvent({ runId: id, type: "dissect.done", ts: FIXED_NOW, data: {} });
  return board;
}

async function exercise(registry: RunRegistry, older: string, newer: string) {
  const web = await startBoardWeb({ registry, port: 0, pollMs: 20 });
  servers.push(web);

  const index = await get(web, "/");
  expect(index.status).toBe(200);
  expect(index.type).toMatch(/^text\/html/);

  const runs = await get(web, "/api/runs");
  expect(runs.status).toBe(200);
  const ids = (JSON.parse(runs.body) as { runId: string }[]).map((r) => r.runId);
  expect(ids.indexOf(newer)).toBeGreaterThanOrEqual(0);
  expect(ids.indexOf(newer)).toBeLessThan(ids.indexOf(older));

  const one = await get(web, `/api/runs/${older}`);
  expect(one.status).toBe(200);
  const body = JSON.parse(one.body) as { run: { runId: string }; state: { runId: string; counts: { candidates: number }; threatModel: unknown } };
  expect(body.run.runId).toBe(older);
  expect(body.state.runId).toBe(older);
  expect(body.state.counts.candidates).toBeGreaterThan(0);
  expect(body.state.threatModel).not.toBeNull();

  const pinned = JSON.parse((await get(web, `/api/state?run=${older}`)).body) as { runId: string };
  expect(pinned.runId).toBe(older);

  expect((await get(web, "/api/runs/run-does-not-exist")).status).toBe(404);
  expect((await get(web, "/api/runs/..%2F..%2Fetc")).status).toBe(404);
  expect((await get(web, "/api/state?run=BAD!")).status).toBe(404);

  const frame = await firstBoardEvent(web, `/api/runs/${older}/events`);
  expect(frame).toMatch(/^id: .+$/m);
  const frame2 = await firstBoardEvent(web, `/api/events?run=${older}`);
  expect(frame2).toContain("event: board");
  return web;
}

describe("multi-run board web (memory registry)", () => {
  it("lists runs newest first, serves per-run state and SSE, follows the newest run by default", async () => {
    const registry = new MemoryRunRegistry(DEMO_CAPS);
    const older = runId("old");
    const newer = runId("new");
    await registerSeeded(registry, older, "2026-12-08T00:00:00.000Z");
    await registerSeeded(registry, newer, "2099-01-01T00:00:00.000Z");
    const web = await exercise(registry, older, newer);
    const latest = JSON.parse((await get(web, "/api/state")).body) as { runId: string };
    expect(latest.runId).toBe(newer);
  });

  it("needs a board or a registry", async () => {
    await expect(startBoardWeb({ port: 0 })).rejects.toThrow(/board or a registry/);
  });
});

describe.runIf(INTEGRATION)("multi-run board web (BP_INTEGRATION=1, real Redis)", () => {
  const cfg: BoardConfig = BoardConfigSchema.parse({
    redisUrl: process.env.BP_REDIS_URL?.trim() || "redis://127.0.0.1:6379",
    keyPrefix: "bp",
    ttlSeconds: 600,
    caps: DEMO_CAPS,
    web: { host: "127.0.0.1", port: 4317 },
  });
  const made: string[] = [];
  afterAll(async () => {
    const { Redis } = await import("ioredis");
    const r = new Redis(cfg.redisUrl);
    try {
      for (const id of made) {
        const keys = await r.keys(`bp:${id}:*`);
        if (keys.length) await r.del(...keys);
        await r.zrem("bp:runs", id);
      }
    } finally {
      await r.quit();
    }
  });

  it("serves /, /api/runs, /api/runs/:id and SSE from Redis", async () => {
    const registry = new RedisRunRegistry(cfg);
    const older = runId("old");
    const newer = runId("new");
    made.push(older, newer);
    const boards = [await registerSeeded(registry, older, new Date(Date.now() - 1000).toISOString()), await registerSeeded(registry, newer, new Date().toISOString())];
    try {
      await exercise(registry, older, newer);
    } finally {
      await Promise.all(boards.map((b) => b.close()));
      await registry.close();
    }
  });
});
