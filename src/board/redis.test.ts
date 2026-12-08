import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { makeIdempotencyKey, makeRecordId } from "../contracts/helpers.js";
import type { BoardClient, BoardConfig, BoardFact, RunId } from "../contracts/types.js";
import { DEFAULT_TEST_CAPS, FIXED_NOW, makeCandidate, makeIntent, MemoryBoard } from "../testing/mocks.js";
import { FakeRedis } from "./fake-redis.js";
import { BoardError, createBoardClient, RedisBoard } from "./redis.js";

const INTEGRATION = process.env.BP_INTEGRATION === "1";

const config = (overrides: Partial<BoardConfig> = {}): BoardConfig => ({
  redisUrl: process.env.BP_REDIS_URL ?? "redis://127.0.0.1:6379",
  keyPrefix: "bp",
  ttlSeconds: 600,
  caps: DEFAULT_TEST_CAPS,
  web: { host: "127.0.0.1", port: 4317 },
  ...overrides,
});

const fact = (runId: RunId, n: number): BoardFact => ({
  id: makeRecordId("fact", { n }),
  runId,
  intentId: makeIntent({ runId }).id,
  workerId: "w0",
  kind: "sink",
  location: { path: "src/a.js", lines: [n, n] },
  claim: `line ${n} reaches fs.readFile`,
  createdAt: FIXED_NOW,
});

type Factory = { name: string; make: (runId: RunId) => BoardClient; cleanup?: () => Promise<void> };

const realBoards: RedisBoard[] = [];
const factories: Factory[] = [
  { name: "MemoryBoard", make: (runId) => new MemoryBoard(runId) },
  { name: "RedisBoard(FakeRedis)", make: (runId) => new RedisBoard(config(), runId, { redis: new FakeRedis() }) },
];
if (INTEGRATION) {
  factories.push({
    name: "RedisBoard(real 127.0.0.1:6379)",
    make: (runId) => {
      const b = createBoardClient(config(), runId);
      realBoards.push(b);
      return b;
    },
  });
}

afterAll(async () => {
  if (!INTEGRATION) return;
  const { Redis } = await import("ioredis");
  const r = new Redis(config().redisUrl);
  let cleaned = 0;
  for (const b of realBoards) {
    const keys = await r.keys(`bp:${b.runId}:*`);
    if (keys.length) cleaned += await r.del(...keys);
    await b.close();
  }
  await r.quit();
  console.log(`[integration] cleaned ${cleaned} redis keys from ${realBoards.length} boards`);
});

const newRunId = () => `run-${randomUUID().slice(0, 8)}`;

describe.each(factories)("BoardClient parity: $name", ({ make }) => {
  it("put is idempotent per key and returns the first record", async () => {
    const runId = newRunId();
    const b = make(runId);
    const intent = makeIntent({ runId });
    const key = makeIdempotencyKey(runId, "dissect.intents", intent);
    const first = await b.put("intents", intent, key);
    expect(first.created).toBe(true);
    expect(first.record).toEqual(intent);

    const changed = { ...intent, title: "changed title on replay" };
    const replays = await Promise.all(Array.from({ length: 10 }, () => b.put("intents", changed, key)));
    expect(replays.every((r) => !r.created)).toBe(true);
    expect(replays.every((r) => r.record.title === intent.title)).toBe(true);

    expect(await b.list("intents")).toHaveLength(1);
    const events = await b.readEvents("0");
    expect(events.filter((e) => e.event.type === "intent.created")).toHaveLength(1);
  });

  it("get / list across collections", async () => {
    const runId = newRunId();
    const b = make(runId);
    expect(await b.get("facts", makeRecordId("fact", "nope"))).toBeNull();
    for (let n = 1; n <= 3; n++) {
      const f = fact(runId, n);
      await b.put("facts", f, makeIdempotencyKey(runId, `w0.turn${n}`, f));
    }
    const cand = makeCandidate({ runId });
    await b.put("candidates", cand, makeIdempotencyKey(runId, "w0.submit", cand));
    expect(await b.list("facts")).toHaveLength(3);
    expect(await b.get("facts", fact(runId, 2).id)).toEqual(fact(runId, 2));
    expect(await b.get("candidates", cand.id)).toEqual(cand);
    expect(await b.list("verdicts")).toEqual([]);
  });

  it("setIntentStatus is a compare-and-set; only one of N concurrent claims wins", async () => {
    const runId = newRunId();
    const b = make(runId);
    const intent = makeIntent({ runId });
    await b.put("intents", intent, makeIdempotencyKey(runId, "dissect", intent));
    const results = await Promise.all(Array.from({ length: 8 }, () => b.setIntentStatus(intent.id, "open", "claimed")));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await b.get("intents", intent.id))?.status).toBe("claimed");
    expect(await b.setIntentStatus(intent.id, "open", "done")).toBe(false);
    expect(await b.setIntentStatus(intent.id, "claimed", "done")).toBe(true);
    const stored = await b.get("intents", intent.id);
    expect(stored).toEqual({ ...intent, status: "done" });
    expect(await b.setIntentStatus(makeRecordId("intent", "missing"), "open", "claimed")).toBe(false);
  });

  it("appendEvent / readEvents: '0' reads all, an id reads strictly after it", async () => {
    const runId = newRunId();
    const b = make(runId);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(await b.appendEvent({ runId, type: "worker.turn", ts: FIXED_NOW, data: { turn: i } }));
    }
    const all = await b.readEvents("0");
    expect(all.map((e) => e.id)).toEqual(ids);
    expect(all.map((e) => e.event.data.turn)).toEqual([0, 1, 2, 3, 4]);
    const after = await b.readEvents(ids[1]!);
    expect(after.map((e) => e.event.data.turn)).toEqual([2, 3, 4]);
    expect(await b.readEvents(ids[1]!, 2)).toHaveLength(2);
    expect(await b.readEvents(ids[4]!)).toEqual([]);
  });

  it("incrCap never overshoots and rejected increments leave the counter unchanged", async () => {
    const runId = newRunId();
    const b = make(runId);
    const res = await Promise.all(Array.from({ length: 30 }, () => b.incrCap("workerTurns", 1, "w0")));
    const allowed = res.filter((r) => r.allowed);
    expect(allowed).toHaveLength(DEFAULT_TEST_CAPS.workerTurns);
    expect(Math.max(...res.map((r) => r.value))).toBe(DEFAULT_TEST_CAPS.workerTurns);
    expect(res.every((r) => r.max === DEFAULT_TEST_CAPS.workerTurns)).toBe(true);
    // Scopes are independent.
    expect((await b.incrCap("workerTurns", 1, "w1")).value).toBe(1);
    // A too-large delta is rejected without changing the counter.
    const big = await b.incrCap("tokens", DEFAULT_TEST_CAPS.tokens + 1);
    expect(big).toEqual({ allowed: false, value: 0, max: DEFAULT_TEST_CAPS.tokens });
    expect(await b.incrCap("tokens", 10)).toEqual({ allowed: true, value: 10, max: DEFAULT_TEST_CAPS.tokens });
  });

  it("close is safe to call", async () => {
    const b = make(newRunId());
    await b.close();
  });
});

describe("RedisBoard specifics (FakeRedis)", () => {
  const runId = "run-spec";
  const fixed = () => new Date("2026-12-08T01:02:03.000Z");

  it("uses the contract key layout and TTL", async () => {
    const redis = new FakeRedis();
    const b = new RedisBoard(config({ ttlSeconds: 1234 }), runId, { redis, now: fixed });
    const intent = makeIntent({ runId });
    const key = makeIdempotencyKey(runId, "dissect", intent);
    await b.put("intents", intent, key);
    await b.incrCap("toolCalls", 1, "w2");
    expect([...redis.hashes.keys()]).toEqual([`bp:${runId}:intents`]);
    expect([...redis.streams.keys()]).toEqual([`bp:${runId}:events`]);
    expect(redis.strings.has(`bp:${runId}:idem:${key}`)).toBe(true);
    expect(redis.strings.get(`bp:${runId}:cap:toolCalls:w2`)).toBe("1");
    expect(new Set(redis.ttls.values())).toEqual(new Set([1234]));
    const [ev] = await b.readEvents("0");
    expect(ev?.event).toEqual({ runId, type: "intent.created", ts: "2026-12-08T01:02:03.000Z", refId: intent.id, data: {} });
  });

  it("claim emits intent.claimed; other transitions emit nothing", async () => {
    const b = new RedisBoard(config(), runId, { redis: new FakeRedis(), now: fixed });
    const intent = makeIntent({ runId });
    await b.put("intents", intent, makeIdempotencyKey(runId, "dissect", intent));
    await b.setIntentStatus(intent.id, "open", "claimed");
    await b.setIntentStatus(intent.id, "claimed", "done");
    const types = (await b.readEvents("0")).map((e) => e.event.type);
    expect(types).toEqual(["intent.created", "intent.claimed"]);
  });

  it("CAS ignores a `\"status\":` lookalike inside string values", async () => {
    const b = new RedisBoard(config(), runId, { redis: new FakeRedis() });
    const intent = makeIntent({ runId, hypothesis: 'payload {"status":"open"} and "status":"done" inside text' });
    await b.put("intents", intent, makeIdempotencyKey(runId, "dissect", intent));
    expect(await b.setIntentStatus(intent.id, "done", "claimed")).toBe(false);
    expect(await b.setIntentStatus(intent.id, "open", "claimed")).toBe(true);
    expect(await b.get("intents", intent.id)).toEqual({ ...intent, status: "claimed" });
  });

  it("rejects bad input", async () => {
    const b = new RedisBoard(config(), runId, { redis: new FakeRedis() });
    const intent = makeIntent({ runId });
    await expect(b.put("intents", intent, "has spaces")).rejects.toThrow(BoardError);
    await expect(b.put("intents", { ...intent, runId: "other-run" }, makeIdempotencyKey(runId, "x", 1))).rejects.toThrow(/does not match/);
    await expect(b.put("intents", { ...intent, title: "" }, makeIdempotencyKey(runId, "x", 2))).rejects.toThrow();
    await expect(b.put("candidates", { ...makeCandidate({ runId }), notes: "worker prose" } as never, makeIdempotencyKey(runId, "x", 3))).rejects.toThrow();
    await expect(b.readEvents("$")).rejects.toThrow(BoardError);
    await expect(b.incrCap("tokens", -5)).rejects.toThrow(BoardError);
    await expect(b.incrCap("tokens", 1.5)).rejects.toThrow(BoardError);
    await expect(b.incrCap("toolCalls", 1, "bad:scope")).rejects.toThrow();
    await expect(b.appendEvent({ runId: "other-run", type: "run.started", ts: FIXED_NOW, data: {} })).rejects.toThrow(/does not match/);
  });

  it("an idempotency key reused across collections is an error, not a silent wrong record", async () => {
    const b = new RedisBoard(config(), runId, { redis: new FakeRedis() });
    const key = makeIdempotencyKey(runId, "shared", 1);
    await b.put("intents", makeIntent({ runId }), key);
    await expect(b.put("facts", fact(runId, 1), key)).rejects.toThrow(/already used/);
  });

  it("skips corrupt hash entries and stream entries", async () => {
    const redis = new FakeRedis();
    const b = new RedisBoard(config(), runId, { redis });
    const intent = makeIntent({ runId });
    await b.put("intents", intent, makeIdempotencyKey(runId, "dissect", intent));
    redis.hashes.get(`bp:${runId}:intents`)!.set("intent_corrupt", "{not json");
    redis.streams.get(`bp:${runId}:events`)!.push({ id: "99999999999999-0", fields: ["e", '{"runId":"x"}'] });
    expect(await b.list("intents")).toEqual([intent]);
    expect(await b.readEvents("0")).toHaveLength(1);
  });

  it("refuses a non-loopback Redis URL", () => {
    expect(() => new RedisBoard(config({ redisUrl: "redis://10.0.0.5:6379" }), runId, { redis: new FakeRedis() })).toThrow(/loopback/);
    expect(() => new RedisBoard(config({ redisUrl: "redis://evil.example:6379" }), runId, { redis: new FakeRedis() })).toThrow();
    expect(() => new RedisBoard(config(), "Bad Run" as RunId, { redis: new FakeRedis() })).toThrow();
  });

  it("snapshot, capValue and close", async () => {
    const redis = new FakeRedis();
    const b = new RedisBoard(config(), runId, { redis });
    const intent = makeIntent({ runId });
    await b.put("intents", intent, makeIdempotencyKey(runId, "dissect", intent));
    await b.incrCap("execRuns", 3);
    const snap = await b.snapshot();
    expect(snap.intents).toEqual([intent]);
    expect(snap.facts).toEqual([]);
    expect(await b.capValue("execRuns")).toEqual({ allowed: true, value: 3, max: DEFAULT_TEST_CAPS.execRuns });
    await b.close();
    await b.close();
    expect(redis.quitCalled).toBe(true);
    await expect(b.list("intents")).rejects.toThrow(/closed/);
  });
});

describe.runIf(INTEGRATION)("RedisBoard integration (BP_INTEGRATION=1, real Redis)", () => {
  it("50 concurrent +1 against max 20 allows exactly 20 (real Lua)", async () => {
    const runId = newRunId();
    const b = createBoardClient(config({ caps: { ...DEFAULT_TEST_CAPS, execRuns: 20 } }), runId);
    realBoards.push(b);
    const res = await Promise.all(Array.from({ length: 50 }, () => b.incrCap("execRuns", 1)));
    expect(res.filter((r) => r.allowed)).toHaveLength(20);
    expect((await b.capValue("execRuns")).value).toBe(20);
  });

  it("keys carry the TTL", async () => {
    const runId = newRunId();
    const b = createBoardClient(config({ ttlSeconds: 777 }), runId);
    realBoards.push(b);
    const intent = makeIntent({ runId });
    await b.put("intents", intent, makeIdempotencyKey(runId, "dissect", intent));
    const { Redis } = await import("ioredis");
    const r = new Redis(config().redisUrl);
    try {
      for (const k of await r.keys(`bp:${runId}:*`)) {
        const ttl = await r.ttl(k);
        expect(ttl).toBeGreaterThan(700);
        expect(ttl).toBeLessThanOrEqual(777);
      }
    } finally {
      await r.quit();
    }
  });
});

describe("createBoardClient", () => {
  it("does not connect until first use (lazyConnect)", async () => {
    const b = createBoardClient(config(), "run-lazy");
    expect(b.runId).toBe("run-lazy");
    await b.close();
  });
});
