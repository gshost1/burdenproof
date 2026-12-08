/**
 * Builds the JSON snapshot behind GET /api/state from a BoardClient. Pure apart from Board reads,
 * so it works the same against the Redis Board and MemoryBoard.
 */
import {
  CapNameSchema,
  type BoardClient,
  type BoardFact,
  type BoardPrimitive,
  type CandidateBundle,
  type CapName,
  type CapsConfig,
  type HuntIntent,
  type RepoRef,
  type RunEvent,
  type ThreatModel,
  type VerdictRecord,
} from "../contracts/index.js";
import { dedupeProvenBySink } from "../hunt/dedup.js";

export interface BoardWebMeta {
  /** Shown in the header; defaults to "burdenproof". */
  title?: string;
  repo?: RepoRef;
  /** Cap maxima, used when the Board cannot report a counter. */
  caps?: CapsConfig;
  threatModel?: ThreatModel;
}

export const STAGES = [
  { id: "dissect", label: "Dissect" },
  { id: "wave1", label: "Wave 1" },
  { id: "compose", label: "Compose" },
  { id: "wave2", label: "Wave 2" },
  { id: "verify", label: "Verify" },
] as const;
export type StageId = (typeof STAGES)[number]["id"];
export type StageStatus = "done" | "active" | "pending";

export interface TailEvent {
  id: string;
  event: RunEvent;
}

export interface EventView {
  id: string;
  type: RunEvent["type"];
  ts: string;
  refId: string | null;
  data: RunEvent["data"];
}

export interface FindingView {
  id: string;
  intentId: string;
  intentSource: HuntIntent["source"] | null;
  title: string;
  severity: CandidateBundle["claim"]["severity"];
  vulnClass: string;
  impactClass: string;
  principal: string;
  controls: string;
  gainWithout: string;
  gainWith: string;
  entrySymbol: string;
  chain: string[];
  files: string[];
  crossFile: boolean;
  factIds: string[];
  primitiveIds: string[];
  repro: { command: string; expect: string; files: { path: string; bytes: number }[] };
  createdAt: string;
  verdict: VerdictView | null;
  /** Set on a proven finding that hits the same sink as an earlier proven one (src/hunt/dedup.ts). */
  duplicateOf: string | null;
}

export interface VerdictView {
  outcome: VerdictRecord["outcome"];
  lintPassed: boolean;
  lint: { rule: string; passed: boolean; severity: "hard" | "soft"; code: string; detail: string }[];
  exec: { matched: number; required: number; reproduced: boolean; backend: string } | null;
  judge: { verdict: string; notABugArgument: string; rebuttal: string; reason: string; model: string } | null;
  createdAt: string;
}

export interface BoardState {
  runId: string;
  title: string;
  repo: RepoRef | null;
  status: "idle" | "running" | "done" | "failed";
  startedAt: string | null;
  finishedAt: string | null;
  stage: StageId | "idle" | "done";
  stages: { id: StageId; label: string; status: StageStatus }[];
  caps: { name: CapName; value: number | null; max: number | null }[];
  threatModel: { summary: string; assets: string[]; trustBoundaries: string[]; entryPoints: { path: string; kind: string; note: string }[] } | null;
  counts: { intents: number; facts: number; primitives: number; candidates: number; proven: number; uniqueProven: number; duplicates: number; killed: number; unsure: number; pending: number };
  intents: HuntIntent[];
  facts: BoardFact[];
  primitives: BoardPrimitive[];
  findings: FindingView[];
  events: EventView[];
  generatedAt: string;
}

/** Events shown in the feed (newest first). */
export const FEED_LIMIT = 80;

const byTime = <T extends { createdAt: string }>(a: T, b: T) => a.createdAt.localeCompare(b.createdAt);

/** Pipeline position from the event log: the furthest stage any event has reached. */
export function deriveStage(events: TailEvent[], intents: HuntIntent[]): { stage: BoardState["stage"]; status: BoardState["status"]; startedAt: string | null; finishedAt: string | null } {
  const source = new Map(intents.map((i) => [i.id, i.source]));
  let idx = -1;
  let status: BoardState["status"] = events.length ? "running" : "idle";
  let startedAt: string | null = null;
  let finishedAt: string | null = null;
  for (const { event } of events) {
    const wave = event.data.wave;
    let at = -1;
    switch (event.type) {
      case "run.started":
        at = 0;
        startedAt ??= event.ts;
        break;
      case "dissect.done":
        at = 1;
        break;
      case "intent.created":
        at = event.refId && source.get(event.refId) === "compose" ? 2 : -1;
        break;
      case "intent.claimed":
      case "worker.started":
      case "worker.turn":
      case "worker.finished":
        at = wave === 2 ? 3 : wave === 1 ? 1 : -1;
        break;
      case "lint.done":
      case "exec.done":
      case "judge.done":
      case "approval.asked":
      case "approval.answered":
        at = 4;
        break;
      case "run.finished":
        status = "done";
        finishedAt = event.ts;
        break;
      case "run.failed":
        status = "failed";
        finishedAt = event.ts;
        break;
      default:
        break;
    }
    if (at > idx) idx = at;
  }
  if (idx < 0 && events.length) idx = 0;
  const stage: BoardState["stage"] = status === "done" ? "done" : idx < 0 ? "idle" : STAGES[idx]!.id;
  return { stage, status, startedAt, finishedAt };
}

function stageStatuses(stage: BoardState["stage"]): BoardState["stages"] {
  const cur = stage === "done" ? STAGES.length : stage === "idle" ? -1 : STAGES.findIndex((s) => s.id === stage);
  return STAGES.map((s, i) => ({ id: s.id, label: s.label, status: i < cur ? "done" : i === cur ? "active" : "pending" }));
}

async function readCaps(board: BoardClient, meta: BoardWebMeta): Promise<BoardState["caps"]> {
  return Promise.all(
    CapNameSchema.options.map(async (name) => {
      try {
        // delta 0 reads the run-wide counter without consuming anything.
        const r = await board.incrCap(name, 0);
        return { name, value: r.value, max: r.max };
      } catch {
        return { name, value: null, max: meta.caps?.[name] ?? null };
      }
    }),
  );
}

function expectText(c: CandidateBundle): string {
  return c.repro.expect.kind === "exit-code" ? `exit code ${c.repro.expect.code}` : `stdout includes "${c.repro.expect.text}"`;
}

function verdictView(v: VerdictRecord): VerdictView {
  return {
    outcome: v.outcome,
    lintPassed: v.lint.passed,
    lint: v.lint.checks.map((c) => ({ rule: c.rule, passed: c.passed, severity: c.severity, code: c.code, detail: c.detail })),
    exec: v.exec ? { matched: v.exec.matchedCount, required: v.exec.required, reproduced: v.exec.reproduced, backend: v.exec.backend } : null,
    judge: v.judge
      ? { verdict: v.judge.verdict, notABugArgument: v.judge.notABugArgument, rebuttal: v.judge.rebuttal, reason: v.judge.reason, model: v.judge.model }
      : null,
    createdAt: v.createdAt,
  };
}

export function findingView(c: CandidateBundle, intent: HuntIntent | undefined, verdict: VerdictRecord | undefined, duplicateOf: string | null = null): FindingView {
  const files = [...new Set(c.claim.affected.map((a) => a.path))];
  return {
    id: c.id,
    intentId: c.intentId,
    intentSource: intent?.source ?? null,
    title: c.claim.title,
    severity: c.claim.severity,
    vulnClass: c.claim.vulnClass,
    impactClass: c.claim.impactClass,
    principal: c.claim.attacker.principal,
    controls: c.claim.attacker.controls,
    gainWithout: c.claim.gain.withoutBug,
    gainWith: c.claim.gain.withBug,
    entrySymbol: c.claim.entrypoint.symbol,
    chain: c.claim.entrypoint.chain,
    files,
    crossFile: files.length > 1,
    factIds: c.chain?.factIds ?? [],
    primitiveIds: c.chain?.primitiveIds ?? [],
    repro: {
      command: c.repro.command,
      expect: expectText(c),
      files: c.repro.files.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content) })),
    },
    createdAt: c.createdAt,
    verdict: verdict ? verdictView(verdict) : null,
    duplicateOf,
  };
}

export async function buildState(board: BoardClient, meta: BoardWebMeta, events: TailEvent[], now: () => Date = () => new Date()): Promise<BoardState> {
  const [intents, facts, primitives, candidates, verdicts, caps] = await Promise.all([
    board.list("intents"),
    board.list("facts"),
    board.list("primitives"),
    board.list("candidates"),
    board.list("verdicts"),
    readCaps(board, meta),
  ]);
  const intentById = new Map(intents.map((i) => [i.id, i]));
  const verdictByCandidate = new Map(verdicts.map((v) => [v.candidateId, v]));
  const dedup = dedupeProvenBySink(candidates, verdicts);
  const findings = candidates.sort(byTime).map((c) => findingView(c, intentById.get(c.intentId), verdictByCandidate.get(c.id), dedup.duplicateOf[c.id] ?? null));
  const { stage, status, startedAt, finishedAt } = deriveStage(events, intents);
  const count = (o: VerdictRecord["outcome"]) => findings.filter((f) => f.verdict?.outcome === o).length;
  const tm = meta.threatModel;
  return {
    runId: board.runId,
    title: meta.title ?? "burdenproof",
    repo: meta.repo ?? tm?.repo ?? null,
    status,
    startedAt,
    finishedAt,
    stage,
    stages: stageStatuses(stage),
    caps,
    threatModel: tm
      ? {
          summary: tm.summary,
          assets: tm.assets,
          trustBoundaries: tm.trustBoundaries,
          entryPoints: tm.entryPoints.map((e) => ({ path: e.location.path, kind: e.kind, note: e.note })),
        }
      : null,
    counts: {
      intents: intents.length,
      facts: facts.length,
      primitives: primitives.length,
      candidates: candidates.length,
      proven: count("proven"),
      uniqueProven: dedup.uniqueProven,
      duplicates: Object.keys(dedup.duplicateOf).length,
      killed: count("killed"),
      unsure: count("unsure"),
      pending: findings.filter((f) => !f.verdict).length,
    },
    intents: intents.sort((a, b) => a.wave - b.wave || a.priority - b.priority || byTime(a, b)),
    facts: facts.sort(byTime),
    primitives: primitives.sort(byTime),
    findings,
    events: events
      .slice(-FEED_LIMIT)
      .reverse()
      .map(({ id, event }) => ({ id, type: event.type, ts: event.ts, refId: event.refId ?? null, data: event.data })),
    generatedAt: now().toISOString(),
  };
}
