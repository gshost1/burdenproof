/**
 * Spike 4 — local Redis Board primitives (reference for src/board/, Phase 1 Infra).
 *
 * Usage: pnpm redis:up && pnpm tsx scripts/spikes/spike4-redis.ts
 *
 * Proves: (1) idempotent `runId:step:hash` writes (eve #5099: a replayed step write is a no-op
 * that returns the first record and never duplicates side effects such as event appends),
 * (2) atomic caps under concurrency (Lua; never overshoots), (3) plain read/write from ioredis.
 */
import { randomUUID, createHash } from "node:crypto";
import { Redis } from "ioredis";

const redis = new Redis(process.env.BP_REDIS_URL ?? "redis://127.0.0.1:6379", { lazyConnect: true, maxRetriesPerRequest: 1 });

/**
 * KEYS[1] = idempotency key  (bp:<runId>:idem:<runId:step:hash>)
 * KEYS[2] = collection hash  (bp:<runId>:<collection>)
 * KEYS[3] = events stream    (bp:<runId>:events)
 * ARGV[1] = record id, ARGV[2] = record JSON, ARGV[3] = event JSON, ARGV[4] = ttl seconds
 * Returns {1, json} if newly written, {0, existingJson} if it was a replay.
 */
const IDEMPOTENT_PUT = `
local existing = redis.call('GET', KEYS[1])
if existing then
  return {0, redis.call('HGET', KEYS[2], existing) or ''}
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[4]))
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
redis.call('XADD', KEYS[3], 'MAXLEN', '~', 10000, '*', 'e', ARGV[3])
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[4]))
redis.call('EXPIRE', KEYS[3], tonumber(ARGV[4]))
return {1, ARGV[2]}
`;

/**
 * KEYS[1] = cap counter (bp:<runId>:cap:<name>)
 * ARGV[1] = delta, ARGV[2] = max, ARGV[3] = ttl seconds
 * Returns {allowed(1|0), valueAfter}. Rejected increments leave the counter unchanged.
 */
const CAP_INCR = `
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
local delta = tonumber(ARGV[1])
local max = tonumber(ARGV[2])
if cur + delta > max then
  return {0, cur}
end
local v = redis.call('INCRBY', KEYS[1], delta)
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))
return {1, v}
`;

const check = (name: string, pass: boolean, detail: string) => {
  console.log(`${pass ? "PASS" : "FAIL"} ${name}: ${detail}`);
  if (!pass) process.exitCode = 1;
};

await redis.connect();
const runId = `spike4-${randomUUID().slice(0, 8)}`;
const P = `bp:${runId}`;
const TTL = 600;
try {
  // 3. Plain read/write
  await redis.set(`${P}:hello`, "world", "EX", TTL);
  check("rw.ioredis", (await redis.get(`${P}:hello`)) === "world", "SET/GET round-trip");

  // 1. Idempotent writes: same runId:step:hash replayed 10x concurrently.
  const fact = { kind: "fact", text: "src/a.js:12 joins user input into a path" };
  const hash = createHash("sha256").update(JSON.stringify(fact)).digest("hex").slice(0, 16);
  const idem = `${runId}:wave1.worker0.turn3:${hash}`;
  const recordId = `fact_${hash}`;
  const replays = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      redis.eval(
        IDEMPOTENT_PUT, 3, `${P}:idem:${idem}`, `${P}:facts`, `${P}:events`,
        recordId, JSON.stringify({ id: recordId, ...fact, attempt: i }), JSON.stringify({ type: "fact.posted", id: recordId }), TTL,
      ) as Promise<[number, string]>,
    ),
  );
  const created = replays.filter(([c]) => c === 1).length;
  const facts = await redis.hlen(`${P}:facts`);
  const events = await redis.xlen(`${P}:events`);
  const winner = replays.find(([c]) => c === 1)?.[1];
  const allSame = replays.every(([, json]) => json === winner);
  check("idempotent.put", created === 1 && facts === 1 && events === 1 && allSame,
    `10 concurrent replays -> created=${created} facts=${facts} events=${events} allReturnFirstRecord=${allSame}`);

  // 2a. Atomic call cap: 50 concurrent +1 against max 20.
  const callRes = await Promise.all(
    Array.from({ length: 50 }, () => redis.eval(CAP_INCR, 1, `${P}:cap:llmCalls`, 1, 20, TTL) as Promise<[number, number]>),
  );
  const allowed = callRes.filter(([a]) => a === 1).length;
  const final = Number(await redis.get(`${P}:cap:llmCalls`));
  check("cap.calls", allowed === 20 && final === 20, `50 concurrent +1 vs max 20 -> allowed=${allowed} final=${final}`);

  // 2b. Atomic token cap: 40 concurrent random deltas against max 10_000, never overshoot.
  const deltas = Array.from({ length: 40 }, (_, i) => 200 + ((i * 7919) % 900));
  const tokRes = await Promise.all(
    deltas.map((d) => redis.eval(CAP_INCR, 1, `${P}:cap:tokens`, d, 10_000, TTL) as Promise<[number, number]>),
  );
  const accepted = deltas.filter((_, i) => tokRes[i]![0] === 1).reduce((a, b) => a + b, 0);
  const tokFinal = Number(await redis.get(`${P}:cap:tokens`));
  check("cap.tokens", tokFinal === accepted && tokFinal <= 10_000,
    `sum(requested)=${deltas.reduce((a, b) => a + b, 0)} accepted=${accepted} final=${tokFinal} max=10000`);

  // 2c. Per-worker turn cap 8.
  const turnRes = await Promise.all(
    Array.from({ length: 12 }, () => redis.eval(CAP_INCR, 1, `${P}:cap:turns:worker0`, 1, 8, TTL) as Promise<[number, number]>),
  );
  check("cap.turns", turnRes.filter(([a]) => a === 1).length === 8, `12 concurrent turns vs max 8 -> allowed=${turnRes.filter(([a]) => a === 1).length}`);
} finally {
  const keys = await redis.keys(`${P}:*`);
  if (keys.length) await redis.del(...keys);
  await redis.quit();
  console.log(process.exitCode ? "SPIKE4 FAIL" : "SPIKE4 PASS", `(cleaned ${keys.length} keys)`);
}
