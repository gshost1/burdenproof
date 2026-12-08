/**
 * Redis-backed Board (WT1 Infra). Implements `BoardClient` from src/contracts/types.ts.
 *
 * Key layout (src/contracts/helpers.ts `boardKeys`):
 *   bp:<runId>:<collection>             hash   record id -> record JSON
 *   bp:<runId>:events                   stream field `e` = RunEvent JSON (MAXLEN ~10000)
 *   bp:<runId>:idem:<idempotencyKey>    string record id (first writer wins)
 *   bp:<runId>:cap:<name>[:<scope>]     counter
 * Every key carries the run TTL (BoardConfig.ttlSeconds, 7 days by default).
 *
 * Atomicity (all Lua, one round trip each):
 *   put             idem check -> SET EX -> HSET -> XADD -> EXPIRE   (eve #5099 replay-safe)
 *   setIntentStatus compare-and-set on the stored JSON's top-level `"status"`; emits
 *                   `intent.claimed` when the new status is `claimed`
 *   incrCap         never overshoots `max`; rejected increments leave the counter unchanged
 *   appendEvent     XADD + EXPIRE
 *
 * Parity with MemoryBoard (src/testing/mocks.ts): same return values for every method. The only
 * deliberate difference is that a successful claim also appends an `intent.claimed` event (the
 * live board shows it); MemoryBoard appends no event there. Event ids are real stream ids.
 *
 * Records are validated with the contract schemas on write AND read: everything on the Board can
 * originate from an untrusted model, and Redis is shared state.
 */
import { Redis } from "ioredis";
import { boardKeys } from "../contracts/helpers.js";
import {
  BoardConfigSchema,
  BoardFactSchema,
  BoardPrimitiveSchema,
  CandidateBundleSchema,
  CapNameSchema,
  HuntIntentSchema,
  HuntIntentStatusSchema,
  RecordIdSchema,
  RunEventSchema,
  RunIdSchema,
  VerdictRecordSchema,
} from "../contracts/schemas.js";
import type {
  BoardClient,
  BoardCollection,
  BoardConfig,
  BoardRecordMap,
  CapName,
  CapResult,
  CapsConfig,
  HuntIntent,
  PutResult,
  RecordId,
  RunEvent,
  RunId,
} from "../contracts/types.js";

export const BOARD_COLLECTIONS = ["intents", "facts", "primitives", "candidates", "verdicts"] as const satisfies readonly BoardCollection[];
export const EVENTS_MAXLEN = 10_000;
const DEFAULT_READ_COUNT = 100;
const MAX_READ_COUNT = 1_000;

const RECORD_SCHEMAS = {
  intents: HuntIntentSchema,
  facts: BoardFactSchema,
  primitives: BoardPrimitiveSchema,
  candidates: CandidateBundleSchema,
  verdicts: VerdictRecordSchema,
} as const;

/** Event type appended by `put` for each collection (same mapping as MemoryBoard). */
export function eventTypeFor(c: BoardCollection): RunEvent["type"] {
  switch (c) {
    case "intents":
      return "intent.created";
    case "facts":
      return "fact.posted";
    case "primitives":
      return "primitive.posted";
    case "candidates":
      return "candidate.submitted";
    case "verdicts":
      return "judge.done";
  }
}

// --- Lua -----------------------------------------------------------------------------------------

/**
 * KEYS[1] idem key, KEYS[2] collection hash, KEYS[3] events stream
 * ARGV[1] record id, ARGV[2] record JSON, ARGV[3] event JSON, ARGV[4] ttl, ARGV[5] stream maxlen
 * -> {1, recordJson} when written; {0, firstRecordJson|""} on replay.
 */
export const LUA_PUT = `
local existing = redis.call('GET', KEYS[1])
if existing then
  return {0, redis.call('HGET', KEYS[2], existing) or ''}
end
local ttl = tonumber(ARGV[4])
redis.call('SET', KEYS[1], ARGV[1], 'EX', ttl)
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
redis.call('XADD', KEYS[3], 'MAXLEN', '~', tonumber(ARGV[5]), '*', 'e', ARGV[3])
redis.call('EXPIRE', KEYS[2], ttl)
redis.call('EXPIRE', KEYS[3], ttl)
return {1, ARGV[2]}
`;

/**
 * Compare-and-set on the top-level `"status":"<from>"` of an intent's JSON. The JSON is produced by
 * JSON.stringify of a schema-parsed HuntIntent, so the only unescaped `"status":` key is the
 * top-level one (string values escape their quotes). Exactly one occurrence is required.
 * KEYS[1] intents hash, KEYS[2] events stream
 * ARGV[1] id, ARGV[2] from, ARGV[3] to, ARGV[4] ttl, ARGV[5] event JSON ("" = no event), ARGV[6] maxlen
 * -> 1 when updated, 0 otherwise.
 */
export const LUA_SET_STATUS = `
local cur = redis.call('HGET', KEYS[1], ARGV[1])
if not cur then return 0 end
local needle = '"status":"' .. ARGV[2] .. '"'
local s, e = string.find(cur, needle, 1, true)
if not s then return 0 end
if string.find(cur, '"status":', e + 1, true) then return 0 end
if string.find(string.sub(cur, 1, s - 1), '"status":', 1, true) then return 0 end
local updated = string.sub(cur, 1, s - 1) .. '"status":"' .. ARGV[3] .. '"' .. string.sub(cur, e + 1)
local ttl = tonumber(ARGV[4])
redis.call('HSET', KEYS[1], ARGV[1], updated)
redis.call('EXPIRE', KEYS[1], ttl)
if ARGV[5] ~= '' then
  redis.call('XADD', KEYS[2], 'MAXLEN', '~', tonumber(ARGV[6]), '*', 'e', ARGV[5])
  redis.call('EXPIRE', KEYS[2], ttl)
end
return 1
`;

/**
 * KEYS[1] cap counter; ARGV[1] delta, ARGV[2] max, ARGV[3] ttl
 * -> {allowed(1|0), valueAfter}
 */
export const LUA_INCR_CAP = `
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

/** KEYS[1] events stream; ARGV[1] event JSON, ARGV[2] ttl, ARGV[3] maxlen -> stream id */
export const LUA_APPEND_EVENT = `
local id = redis.call('XADD', KEYS[1], 'MAXLEN', '~', tonumber(ARGV[3]), '*', 'e', ARGV[1])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
return id
`;

// --- Redis surface --------------------------------------------------------------------------------

/** The subset of ioredis the Board uses; tests inject an in-memory double. */
export interface RedisLike {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
  hget(key: string, field: string): Promise<string | null>;
  hvals(key: string): Promise<string[]>;
  get(key: string): Promise<string | null>;
  xrange(key: string, start: string, end: string, countToken: "COUNT", count: number): Promise<[string, string[]][]>;
  quit(): Promise<unknown>;
}

export interface RedisBoardOptions {
  /** Injected client (tests). When omitted, an ioredis client is created from `config.redisUrl`. */
  redis?: RedisLike;
  /** Clock for event timestamps (tests). */
  now?: () => Date;
}

const STREAM_ID_RE = /^\d{1,20}-\d{1,20}$/;
const IDEM_KEY_RE = /^[A-Za-z0-9._:-]{1,256}$/;

export class BoardError extends Error {
  override readonly name = "BoardError";
}

export class RedisBoard implements BoardClient {
  readonly runId: RunId;
  private readonly redis: RedisLike;
  private readonly ttl: number;
  private readonly caps: CapsConfig;
  private readonly now: () => Date;
  private closed = false;

  constructor(config: BoardConfig, runId: RunId, opts: RedisBoardOptions = {}) {
    const cfg = BoardConfigSchema.parse(config);
    this.runId = RunIdSchema.parse(runId);
    this.ttl = cfg.ttlSeconds;
    this.caps = cfg.caps;
    this.now = opts.now ?? (() => new Date());
    this.redis =
      opts.redis ??
      (new Redis(cfg.redisUrl, {
        lazyConnect: true,
        maxRetriesPerRequest: 2,
        connectTimeout: 5_000,
        enableAutoPipelining: true,
      }) as unknown as RedisLike);
  }

  private assertOpen() {
    if (this.closed) throw new BoardError("board is closed");
  }

  private ts() {
    return this.now().toISOString();
  }

  async put<C extends BoardCollection>(collection: C, record: BoardRecordMap[C], idempotencyKey: string): Promise<PutResult<BoardRecordMap[C]>> {
    this.assertOpen();
    const schema = RECORD_SCHEMAS[collection];
    if (!schema) throw new BoardError(`unknown collection ${JSON.stringify(collection)}`);
    if (typeof idempotencyKey !== "string" || !IDEM_KEY_RE.test(idempotencyKey)) {
      throw new BoardError("invalid idempotency key (use makeIdempotencyKey(runId, step, payload))");
    }
    const parsed = schema.parse(record) as BoardRecordMap[C];
    if (parsed.runId !== this.runId) throw new BoardError(`record runId ${parsed.runId} does not match board runId ${this.runId}`);
    const event = RunEventSchema.parse({ runId: this.runId, type: eventTypeFor(collection), ts: this.ts(), refId: parsed.id, data: {} });
    const json = JSON.stringify(parsed);

    const res = (await this.redis.eval(
      LUA_PUT,
      3,
      boardKeys.idem(this.runId, idempotencyKey),
      boardKeys.collection(this.runId, collection),
      boardKeys.events(this.runId),
      parsed.id,
      json,
      JSON.stringify(event),
      this.ttl,
      EVENTS_MAXLEN,
    )) as [number | string, string];
    const created = Number(res[0]) === 1;
    if (!created && !res[1]) {
      throw new BoardError(`idempotency key was already used for a record outside ${collection} (or it expired)`);
    }
    return { created, record: this.decode(collection, res[1]) };
  }

  async get<C extends BoardCollection>(collection: C, id: RecordId): Promise<BoardRecordMap[C] | null> {
    this.assertOpen();
    RecordIdSchema.parse(id);
    const raw = await this.redis.hget(boardKeys.collection(this.runId, collection), id);
    return raw === null ? null : this.decode(collection, raw);
  }

  async list<C extends BoardCollection>(collection: C): Promise<BoardRecordMap[C][]> {
    this.assertOpen();
    const raws = await this.redis.hvals(boardKeys.collection(this.runId, collection));
    const out: BoardRecordMap[C][] = [];
    for (const raw of raws) {
      const r = this.tryDecode(collection, raw);
      if (r) out.push(r);
    }
    // Stable order for callers and the UI (hash order is arbitrary).
    return out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async setIntentStatus(id: RecordId, from: HuntIntent["status"], to: HuntIntent["status"]): Promise<boolean> {
    this.assertOpen();
    RecordIdSchema.parse(id);
    HuntIntentStatusSchema.parse(from);
    HuntIntentStatusSchema.parse(to);
    const event =
      to === "claimed" && from !== "claimed"
        ? JSON.stringify(RunEventSchema.parse({ runId: this.runId, type: "intent.claimed", ts: this.ts(), refId: id, data: { from } }))
        : "";
    const res = await this.redis.eval(
      LUA_SET_STATUS,
      2,
      boardKeys.collection(this.runId, "intents"),
      boardKeys.events(this.runId),
      id,
      from,
      to,
      this.ttl,
      event,
      EVENTS_MAXLEN,
    );
    return Number(res) === 1;
  }

  async appendEvent(event: RunEvent): Promise<string> {
    this.assertOpen();
    const parsed = RunEventSchema.parse(event);
    if (parsed.runId !== this.runId) throw new BoardError(`event runId ${parsed.runId} does not match board runId ${this.runId}`);
    const id = await this.redis.eval(LUA_APPEND_EVENT, 1, boardKeys.events(this.runId), JSON.stringify(parsed), this.ttl, EVENTS_MAXLEN);
    return String(id);
  }

  /** `"0"` reads from the start; a stream id reads strictly after it (exclusive XRANGE). */
  async readEvents(afterId: string, count = DEFAULT_READ_COUNT): Promise<{ id: string; event: RunEvent }[]> {
    this.assertOpen();
    if (afterId !== "0" && !STREAM_ID_RE.test(afterId)) throw new BoardError(`invalid stream id ${JSON.stringify(afterId.slice(0, 64))}`);
    const n = Math.max(1, Math.min(MAX_READ_COUNT, Math.floor(Number.isFinite(count) ? count : DEFAULT_READ_COUNT)));
    const start = afterId === "0" ? "-" : `(${afterId}`;
    const rows = await this.redis.xrange(boardKeys.events(this.runId), start, "+", "COUNT", n);
    const out: { id: string; event: RunEvent }[] = [];
    for (const [id, fields] of rows) {
      const idx = fields.indexOf("e");
      const raw = idx >= 0 ? fields[idx + 1] : undefined;
      if (raw === undefined) continue;
      try {
        const ev = RunEventSchema.safeParse(JSON.parse(raw));
        if (ev.success) out.push({ id, event: ev.data });
      } catch {
        // Malformed entries are skipped; the stream is display-only.
      }
    }
    return out;
  }

  async incrCap(cap: CapName, delta: number, scope?: string): Promise<CapResult> {
    this.assertOpen();
    CapNameSchema.parse(cap);
    if (!Number.isSafeInteger(delta) || delta < 0) throw new BoardError(`cap delta must be a non-negative integer, got ${delta}`);
    const max = this.caps[cap];
    const res = (await this.redis.eval(LUA_INCR_CAP, 1, boardKeys.cap(this.runId, cap, scope), delta, max, this.ttl)) as [number | string, number | string];
    return { allowed: Number(res[0]) === 1, value: Number(res[1]), max };
  }

  /** Current counter value without changing it (UI / role budgeting). */
  async capValue(cap: CapName, scope?: string): Promise<CapResult> {
    this.assertOpen();
    CapNameSchema.parse(cap);
    const raw = await this.redis.get(boardKeys.cap(this.runId, cap, scope));
    const max = this.caps[cap];
    const value = raw === null ? 0 : Number(raw);
    return { allowed: value < max, value, max };
  }

  /** Every collection at once, for the live board UI and the compose pass. */
  async snapshot(): Promise<{ [C in BoardCollection]: BoardRecordMap[C][] }> {
    const [intents, facts, primitives, candidates, verdicts] = await Promise.all([
      this.list("intents"),
      this.list("facts"),
      this.list("primitives"),
      this.list("candidates"),
      this.list("verdicts"),
    ]);
    return { intents, facts, primitives, candidates, verdicts };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.redis.quit();
    } catch {
      // Already disconnected.
    }
  }

  private decode<C extends BoardCollection>(collection: C, raw: string): BoardRecordMap[C] {
    const r = this.tryDecode(collection, raw);
    if (!r) throw new BoardError(`stored ${collection} record failed schema validation`);
    return r;
  }

  private tryDecode<C extends BoardCollection>(collection: C, raw: string): BoardRecordMap[C] | null {
    try {
      const r = RECORD_SCHEMAS[collection].safeParse(JSON.parse(raw));
      return r.success ? (r.data as BoardRecordMap[C]) : null;
    } catch {
      return null;
    }
  }
}

/** Builds the Board for one run. Call inside a "use step" from plain config. */
export function createBoardClient(config: BoardConfig, runId: RunId, opts: RedisBoardOptions = {}): RedisBoard {
  return new RedisBoard(config, runId, opts);
}
