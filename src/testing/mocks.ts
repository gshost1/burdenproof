/**
 * FROZEN in Step 0. Shared test doubles that every worktree codes and tests against, so Phase 1
 * work proceeds in parallel without Redis, Docker or a model key:
 *   - MemoryBoard: in-memory BoardClient with the same idempotency and cap semantics as Redis.
 *   - FakeSandboxRunner: scripted SandboxRunner (no containers).
 *   - mockModelFactory / scriptedModel: ModelFactory over ai/test MockLanguageModelV4.
 *   - fixture builders for valid domain records.
 */
import type { LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { capBytes, makeRecordId } from "../contracts/helpers.js";
import { RUN_DEFAULTS } from "../contracts/schemas.js";
import type {
  BoardClient,
  BoardCollection,
  BoardRecordMap,
  CandidateBundle,
  CapName,
  CapResult,
  CapsConfig,
  ExecRequest,
  ExecResult,
  HuntIntent,
  ModelCallSettings,
  ModelFactory,
  ModelProviderConfig,
  ModelRole,
  PreparedRepo,
  PrepareRepoInput,
  PutResult,
  RecordId,
  RunEvent,
  RunId,
  SandboxRunner,
} from "../contracts/types.js";

export const FIXED_NOW = "2026-12-08T00:00:00.000Z";
export const DEMO_REPO = { slug: "burdenproof/demo-target", sha: "0".repeat(40) } as const;

export const DEFAULT_TEST_CAPS: CapsConfig = {
  llmCalls: 50,
  workerTurns: RUN_DEFAULTS.workerMaxTurns,
  toolCalls: 200,
  execRuns: 30,
  tokens: 1_000_000,
};

// --- MemoryBoard ------------------------------------------------------------------------------

export class MemoryBoard implements BoardClient {
  private readonly data = new Map<BoardCollection, Map<string, unknown>>();
  private readonly idem = new Map<string, { collection: BoardCollection; id: string }>();
  private readonly caps = new Map<string, number>();
  private readonly events: { id: string; event: RunEvent }[] = [];
  private seq = 0;
  closed = false;

  constructor(
    readonly runId: RunId,
    private readonly capLimits: CapsConfig = DEFAULT_TEST_CAPS,
  ) {}

  private coll(c: BoardCollection) {
    let m = this.data.get(c);
    if (!m) this.data.set(c, (m = new Map()));
    return m;
  }

  async put<C extends BoardCollection>(collection: C, record: BoardRecordMap[C], idempotencyKey: string): Promise<PutResult<BoardRecordMap[C]>> {
    const seen = this.idem.get(idempotencyKey);
    if (seen) return { created: false, record: structuredClone(this.coll(seen.collection).get(seen.id)) as BoardRecordMap[C] };
    const id = (record as { id: string }).id;
    this.idem.set(idempotencyKey, { collection, id });
    this.coll(collection).set(id, structuredClone(record));
    await this.appendEvent({ runId: this.runId, type: eventTypeFor(collection), ts: FIXED_NOW, refId: id, data: {} });
    return { created: true, record: structuredClone(record) };
  }

  async get<C extends BoardCollection>(collection: C, id: RecordId): Promise<BoardRecordMap[C] | null> {
    const v = this.coll(collection).get(id);
    return v === undefined ? null : (structuredClone(v) as BoardRecordMap[C]);
  }

  async list<C extends BoardCollection>(collection: C): Promise<BoardRecordMap[C][]> {
    return [...this.coll(collection).values()].map((v) => structuredClone(v) as BoardRecordMap[C]);
  }

  async setIntentStatus(id: RecordId, from: HuntIntent["status"], to: HuntIntent["status"]): Promise<boolean> {
    const cur = this.coll("intents").get(id) as HuntIntent | undefined;
    if (!cur || cur.status !== from) return false;
    this.coll("intents").set(id, { ...cur, status: to });
    return true;
  }

  async appendEvent(event: RunEvent): Promise<string> {
    const id = `${Date.parse(FIXED_NOW)}-${this.seq++}`;
    this.events.push({ id, event: structuredClone(event) });
    return id;
  }

  async readEvents(afterId: string, count = 100) {
    const idx = afterId === "0" ? 0 : this.events.findIndex((e) => e.id === afterId) + 1;
    return this.events.slice(idx, idx + count).map((e) => structuredClone(e));
  }

  async incrCap(cap: CapName, delta: number, scope?: string): Promise<CapResult> {
    const key = scope ? `${cap}:${scope}` : cap;
    const max = this.capLimits[cap];
    const cur = this.caps.get(key) ?? 0;
    if (cur + delta > max) return { allowed: false, value: cur, max };
    this.caps.set(key, cur + delta);
    return { allowed: true, value: cur + delta, max };
  }

  async close() {
    this.closed = true;
  }
}

function eventTypeFor(c: BoardCollection): RunEvent["type"] {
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

// --- FakeSandboxRunner -------------------------------------------------------------------------

export type FakeExecHandler = (request: ExecRequest, prepared: PreparedRepo) => Partial<ExecResult> | Promise<Partial<ExecResult>>;

/** Records calls; `handler` decides each exec's outcome (default: exit 0, empty output). */
export class FakeSandboxRunner implements SandboxRunner {
  readonly backend = "docker" as const;
  readonly prepared: PrepareRepoInput[] = [];
  readonly execs: ExecRequest[] = [];
  readonly disposed: string[] = [];

  constructor(
    private readonly handler: FakeExecHandler = () => ({}),
    private readonly outputCapBytes = 16_384,
  ) {}

  async prepareRepo(input: PrepareRepoInput): Promise<PreparedRepo> {
    this.prepared.push(input);
    return { backend: "docker", repo: input.repo, handle: `bp-repo-fake-${input.repo.sha.slice(0, 12)}`, workdir: "/repo" };
  }

  async exec(prepared: PreparedRepo, request: ExecRequest): Promise<ExecResult> {
    this.execs.push(request);
    const r = await this.handler(request, prepared);
    const out = capBytes(r.stdout ?? "", this.outputCapBytes);
    const err = capBytes(r.stderr ?? "", this.outputCapBytes);
    return {
      exitCode: r.exitCode === undefined ? 0 : r.exitCode,
      stdout: out.text,
      stderr: err.text,
      truncated: r.truncated ?? (out.truncated || err.truncated),
      timedOut: r.timedOut ?? false,
      durationMs: r.durationMs ?? 1,
    };
  }

  async dispose(prepared: PreparedRepo) {
    this.disposed.push(prepared.handle);
  }
}

// --- Models ------------------------------------------------------------------------------------

export type ScriptedReply = string | { toolCalls: { name: string; input: unknown }[] };

const usage = () => ({
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
});

/**
 * A model that returns `replies` in order (last one repeats). A string reply is text (use JSON
 * text for Output.object calls); `{ toolCalls }` emits tool calls.
 */
export function scriptedModel(replies: ScriptedReply[], modelId = "mock-model"): MockLanguageModelV4 {
  let i = 0;
  return new MockLanguageModelV4({
    provider: "burdenproof-mock",
    modelId,
    doGenerate: async () => {
      const reply = replies[Math.min(i++, replies.length - 1)] ?? "";
      if (typeof reply === "string") {
        return { content: [{ type: "text", text: reply }], finishReason: { unified: "stop", raw: "stop" }, usage: usage(), warnings: [] };
      }
      return {
        content: reply.toolCalls.map((c, n) => ({
          type: "tool-call" as const,
          toolCallId: `call_${i}_${n}`,
          toolName: c.name,
          input: JSON.stringify(c.input),
        })),
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: usage(),
        warnings: [],
      };
    },
  });
}

/** ModelFactory whose models come from per-role scripts. */
export function mockModelFactory(
  scripts: Partial<Record<ModelRole, ScriptedReply[]>> = {},
  config: ModelProviderConfig = {
    kind: "mock",
    roles: {
      root: { model: "mock-root", api: "chat", contextWindowTokens: 1_000_000, maxConcurrency: 3, maxRetries: 0 },
      dissector: { model: "mock-dissector", api: "chat", contextWindowTokens: 1_000_000, maxConcurrency: 3, maxRetries: 0 },
      worker: { model: "mock-worker", api: "chat", contextWindowTokens: 1_000_000, maxConcurrency: 3, maxRetries: 0 },
      verifier: { model: "mock-verifier", api: "chat", contextWindowTokens: 1_000_000, maxConcurrency: 3, maxRetries: 0 },
    },
  },
): ModelFactory & { models: Partial<Record<ModelRole, MockLanguageModelV4>> } {
  const models: Partial<Record<ModelRole, MockLanguageModelV4>> = {};
  return {
    kind: config.kind,
    models,
    model(role: ModelRole): LanguageModel {
      return (models[role] ??= scriptedModel(scripts[role] ?? ["{}"], config.roles[role].model));
    },
    settings(role: ModelRole): ModelCallSettings {
      return { providerOptions: {}, maxRetries: config.roles[role].maxRetries };
    },
    roleConfig(role: ModelRole) {
      return config.roles[role];
    },
  };
}

// --- Fixture builders ---------------------------------------------------------------------------

export function makeIntent(overrides: Partial<HuntIntent> = {}): HuntIntent {
  const base: HuntIntent = {
    id: makeRecordId("intent", { title: overrides.title ?? "path traversal in download route" }),
    runId: "run-test",
    source: "dissector",
    wave: 1,
    title: "path traversal in download route",
    hypothesis: "GET /download?file= joins the query value into a filesystem path without normalising it.",
    vulnClass: "path-traversal",
    targets: [{ path: "src/routes/download.js", lines: [10, 24] }],
    dependsOn: [],
    priority: 2,
    status: "open",
    createdAt: FIXED_NOW,
  };
  return { ...base, ...overrides };
}

export function makeCandidate(overrides: Partial<CandidateBundle> = {}): CandidateBundle {
  const base: CandidateBundle = {
    id: makeRecordId("cand", "download traversal"),
    runId: "run-test",
    intentId: makeIntent().id,
    repo: { ...DEMO_REPO },
    claim: {
      title: "Unauthenticated path traversal in /download reads arbitrary files",
      vulnClass: "path-traversal",
      severity: "high",
      impactClass: "path-traversal",
      attacker: { principal: "unauth-network", controls: "the `file` query parameter of GET /download" },
      gain: { withoutBug: "can only read files under public/", withBug: "can read any file the server process can read" },
      entrypoint: {
        symbol: "handleDownload",
        chain: ["src/server.js:12", "src/routes/download.js:18"],
        normalizersChecked: ["path.normalize (absent)", "allowlist check (absent)"],
        testDrivesEntrypoint: true,
      },
      preconditions: [{ what: "server running with default config", isDefault: true }],
      intent: { verdict: "none-found" },
      dup: { result: "none-found", identifiers: ["handleDownload", "path traversal download"] },
      affected: [{ path: "src/routes/download.js", lines: [18, 18] }],
    },
    repro: {
      files: [{ path: "repro.mjs", content: "import { handleDownload } from '../repo/src/routes/download.js';\n" }],
      command: "node /tmp/bp-repro/repro.mjs",
      expect: { kind: "stdout-includes", text: "BP_PROVEN" },
    },
    evidence: [{ location: { path: "src/routes/download.js", lines: [18, 18] }, quote: "fs.readFile(path.join(PUBLIC, req.query.file))" }],
    createdAt: FIXED_NOW,
  };
  return { ...base, ...overrides };
}
