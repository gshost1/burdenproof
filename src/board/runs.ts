/**
 * Run index: which runs exist, their repo, status and threat model. The Board itself is per run
 * (`bp:<runId>:*`); this adds `bp:runs` (sorted set by start time) and `bp:<runId>:meta` (JSON).
 *
 * Two backends with the same interface:
 *  - Redis (live runs, the web UI and the root agent's inspectBoard tool read the same data);
 *  - memory (mock runs under `eve eval` / tests), kept on `globalThis` so every bundle in the
 *    process shares one registry of MemoryBoards keyed by runId.
 */
import { Redis } from "ioredis";
import { z } from "zod";
import { BoardConfigSchema, CapsConfigSchema, RepoRefSchema, RunIdSchema, ThreatModelSchema } from "../contracts/schemas.js";
import type { BoardClient, BoardConfig, CapsConfig, RunId } from "../contracts/types.js";
import { MemoryBoard } from "../testing/mocks.js";
import { createBoardClient } from "./redis.js";

export const RunStatusSchema = z.enum(["running", "done", "failed"]);

export const RunMetaSchema = z.object({
  runId: RunIdSchema,
  repo: RepoRefSchema,
  startedAt: z.string(),
  status: RunStatusSchema,
  finishedAt: z.string().nullable().default(null),
  /** "opencode-go" | "gateway" | "mock" */
  models: z.string().max(32),
  /** "docker" | "vercel" | "mock" */
  sandbox: z.string().max(32),
  deepsecFindings: z.number().int().min(0).default(0),
  threatModel: ThreatModelSchema.nullable().default(null),
  caps: CapsConfigSchema.optional(),
  /** Short operator-facing outcome, e.g. "proven 2, killed 1, unsure 0". */
  outcome: z.string().max(600).nullable().default(null),
});
export type RunMeta = z.infer<typeof RunMetaSchema>;
export type RunMetaInput = z.input<typeof RunMetaSchema>;

export interface RunRegistry {
  readonly kind: "redis" | "memory";
  register(meta: RunMetaInput): Promise<RunMeta>;
  update(runId: RunId, patch: Partial<Omit<RunMeta, "runId">>): Promise<RunMeta | null>;
  get(runId: RunId): Promise<RunMeta | null>;
  /** Newest first. */
  list(limit?: number): Promise<RunMeta[]>;
  /** A Board client for an existing run (caller closes it). */
  openBoard(runId: RunId): BoardClient;
  close(): Promise<void>;
}

const RUNS_KEY = (prefix: string) => `${prefix}:runs`;
const META_KEY = (prefix: string, runId: RunId) => `${prefix}:${runId}:meta`;

export class RedisRunRegistry implements RunRegistry {
  readonly kind = "redis" as const;
  private readonly cfg: BoardConfig;
  private readonly redis: Redis;

  constructor(config: BoardConfig, redis?: Redis) {
    this.cfg = BoardConfigSchema.parse(config);
    this.redis = redis ?? new Redis(this.cfg.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2, connectTimeout: 5_000 });
  }

  async register(meta: RunMetaInput): Promise<RunMeta> {
    const m = RunMetaSchema.parse(meta);
    const at = Date.parse(m.startedAt);
    await this.redis
      .multi()
      .set(META_KEY(this.cfg.keyPrefix, m.runId), JSON.stringify(m), "EX", this.cfg.ttlSeconds)
      .zadd(RUNS_KEY(this.cfg.keyPrefix), Number.isFinite(at) ? at : Date.now(), m.runId)
      .exec();
    return m;
  }

  async update(runId: RunId, patch: Partial<Omit<RunMeta, "runId">>): Promise<RunMeta | null> {
    const cur = await this.get(runId);
    if (!cur) return null;
    const next = RunMetaSchema.parse({ ...cur, ...patch, runId: cur.runId });
    await this.redis.set(META_KEY(this.cfg.keyPrefix, runId), JSON.stringify(next), "EX", this.cfg.ttlSeconds);
    return next;
  }

  async get(runId: RunId): Promise<RunMeta | null> {
    if (!RunIdSchema.safeParse(runId).success) return null;
    const raw = await this.redis.get(META_KEY(this.cfg.keyPrefix, runId));
    if (!raw) return null;
    try {
      const r = RunMetaSchema.safeParse(JSON.parse(raw));
      return r.success ? r.data : null;
    } catch {
      return null;
    }
  }

  async list(limit = 50): Promise<RunMeta[]> {
    const ids = await this.redis.zrevrange(RUNS_KEY(this.cfg.keyPrefix), 0, Math.max(0, Math.min(500, limit) - 1));
    const out: RunMeta[] = [];
    const stale: string[] = [];
    for (const id of ids) {
      const m = await this.get(id);
      if (m) out.push(m);
      else stale.push(id);
    }
    // Meta expired with its TTL: drop it from the index too.
    if (stale.length) await this.redis.zrem(RUNS_KEY(this.cfg.keyPrefix), ...stale).catch(() => 0);
    return out;
  }

  openBoard(runId: RunId): BoardClient {
    return createBoardClient(this.cfg, runId);
  }

  async close(): Promise<void> {
    try {
      await this.redis.quit();
    } catch {
      // already closed
    }
  }
}

interface MemoryRunEntry {
  meta: RunMeta;
  board: MemoryBoard;
}

const MEMORY_KEY = Symbol.for("burdenproof.memoryRuns");

function memoryStore(): Map<string, MemoryRunEntry> {
  const g = globalThis as unknown as Record<symbol, Map<string, MemoryRunEntry> | undefined>;
  return (g[MEMORY_KEY] ??= new Map());
}

/** Board for a memory run that does not close its shared store (steps "close" boards freely). */
class SharedMemoryBoard extends MemoryBoard {
  override async close(): Promise<void> {
    // The registry owns the MemoryBoard's lifetime.
  }
}

export class MemoryRunRegistry implements RunRegistry {
  readonly kind = "memory" as const;
  constructor(private readonly caps: CapsConfig) {}

  async register(meta: RunMetaInput): Promise<RunMeta> {
    const m = RunMetaSchema.parse(meta);
    const store = memoryStore();
    const prev = store.get(m.runId);
    store.set(m.runId, { meta: m, board: prev?.board ?? new SharedMemoryBoard(m.runId, this.caps) });
    return m;
  }

  async update(runId: RunId, patch: Partial<Omit<RunMeta, "runId">>): Promise<RunMeta | null> {
    const e = memoryStore().get(runId);
    if (!e) return null;
    e.meta = RunMetaSchema.parse({ ...e.meta, ...patch, runId });
    return e.meta;
  }

  async get(runId: RunId): Promise<RunMeta | null> {
    return memoryStore().get(runId)?.meta ?? null;
  }

  async list(limit = 50): Promise<RunMeta[]> {
    return [...memoryStore().values()]
      .map((e) => e.meta)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, limit);
  }

  openBoard(runId: RunId): BoardClient {
    const e = memoryStore().get(runId);
    if (!e) throw new Error(`no memory board for run ${runId}`);
    return e.board;
  }

  async close(): Promise<void> {}
}

export function createRunRegistry(kind: "redis" | "memory", config: BoardConfig): RunRegistry {
  return kind === "redis" ? new RedisRunRegistry(config) : new MemoryRunRegistry(BoardConfigSchema.parse(config).caps);
}
