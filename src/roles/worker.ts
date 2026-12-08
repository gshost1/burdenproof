/**
 * Lean Worker loop: one claimed HuntIntent, four tools (`read`, `bash`, `board`, `record`), a
 * hard turn cap, and atomic Board caps checked before every model call, tool call and exec.
 * Each turn is ONE model request with tools and NO json_schema/Output (OpenCode Go rule).
 * Every tool result is a plain string; repo content and command output are wrapped untrusted
 * and capped at 16 KB.
 */
import { generateText, isStepCount, tool, type ModelMessage } from "ai";
import { z } from "zod";
import { capBytes, capChars, makeIdempotencyKey, makeRecordId, UNTRUSTED_PREAMBLE, wrapUntrusted } from "../contracts/helpers.js";
import {
  BoardFactSchema,
  BoardPrimitiveSchema,
  CandidateBundleSchema,
  LIMITS,
  RepoRefSchema,
  RUN_DEFAULTS,
  RunIdSchema,
} from "../contracts/schemas.js";
import type { BoardClient, CandidateBundle, CapName, HuntIntent, ModelFactory, PreparedRepo, RecordId, RepoRef, RunId, SandboxRunner } from "../contracts/types.js";
import { formatDeepsecSeedForPrompt } from "../importers/deepsec.js";
import { beforeModelCall, CapExceededError, emit, recordTokens, systemClock, takeCap, type Clock } from "./common.js";
import { lintCandidate } from "../lint/gate.js";
import { chainFiles, collectLineCounts, sandboxRepoReader, type RepoReader } from "./repo.js";

export interface WorkerDeps {
  board: BoardClient;
  models: ModelFactory;
  sandbox: SandboxRunner;
  /** Defaults to a sandbox-backed reader over `prepared`. */
  reader?: RepoReader;
}

export interface WorkerInput {
  runId: RunId;
  repo: RepoRef;
  prepared: PreparedRepo;
  intentId: RecordId;
  /** Stable worker id such as `w1-0` (wave 1, slot 0); also the per-worker cap scope. */
  workerId: string;
  /** Hard turn cap (model requests). Default = RUN_DEFAULTS.workerMaxTurns (8). */
  maxTurns?: number;
  now?: Clock;
}

export type WorkerStopReason = "candidate" | "finished" | "turn-cap" | "cap-hit" | "not-claimed" | "intent-missing" | "error";

/** Plain JSON summary (safe to return from a "use step"). */
export interface WorkerSummary {
  workerId: string;
  intentId: RecordId;
  status: "done" | "dropped" | "skipped";
  stopReason: WorkerStopReason;
  turns: number;
  toolCalls: number;
  execRuns: number;
  factIds: RecordId[];
  primitiveIds: RecordId[];
  candidateId: RecordId | null;
  capHit: CapName | null;
  error: string | null;
}

const STEP_RE = /[^A-Za-z0-9._-]/g;

export const WORKER_SYSTEM = [
  UNTRUSTED_PREAMBLE,
  "",
  "You are a Worker in a defensive security review. You get ONE hunt intent about the repository at",
  "/repo (read-only, no network). Prove it with a deterministic repro, or kill it. Be terse: you have",
  "a hard cap of a few turns. Tools:",
  "- read {path,startLine?,endLine?}: numbered lines of a repo file.",
  "- bash {command}: run a shell command in a fresh offline sandbox (cwd = repo root, /tmp writable).",
  "- board {collection}: list what other workers posted (facts | primitives | intents).",
  "- record {type,data}: post a fact, a primitive, or submit the final candidate.",
  "  fact data: {kind: source|sink|guard|config|dataflow|observation, path, startLine?, endLine?, claim}",
  "  primitive data: {kind: attacker-input|sink|gadget|guard-bypass|auth-gap, path, startLine?, endLine?, description, factIds[]}",
  "  candidate data: {claim, repro, evidence, chain?} where",
  "    claim = {title, vulnClass, severity: critical|high|medium|low, impactClass, attacker{principal,controls},",
  "             gain{withoutBug,withBug}, entrypoint{symbol, chain[\"file:line\",...>=2], normalizersChecked[], testDrivesEntrypoint},",
  "             preconditions[{what,isDefault}], intent{verdict: none-found|intended|reason-no-longer-holds},",
  "             dup{result: none-found|duplicate|wontfix, identifiers[>=2]}, affected[{path,lines?:[start,end]}]}",
  "    repro = {files[{path,content}] (written under /tmp/bp-repro), command, expect{kind:\"exit-code\",code}|{kind:\"stdout-includes\",text}}",
  "    repro.command runs with cwd = repo root: name repro files by absolute path (node /tmp/bp-repro/repro.mjs).",
  "    evidence = [{location{path,lines?}, quote}]",
  "Post facts for anything other workers could chain (attacker inputs, sinks, guards), even if you cannot",
  "prove a bug. Only submit a candidate when your repro ran and matched its expectation. Repros must be",
  "self-contained: no network, no host paths, no env/secret reads. Submit structured fields only: no prose.",
  "Work fast:",
  "- Call several independent tools in ONE turn (e.g. read 3 files at once). Every turn counts.",
  "- Every bash call is a NEW container: files written in one call are gone in the next. Write and run a",
  "  repro in a single bash call (heredoc into /tmp/bp-repro, then run it), then submit the candidate with",
  "  the same files and command.",
  "- A repro drives the real code path and prints a marker only when the bug happens; a control case that",
  "  the guard correctly blocks makes it convincing.",
  "- Submitting a candidate runs the deterministic gate first; if it lists failures, fix them and resubmit.",
  "- Stay on your intent's targets. If the bug needs code in a file you were not pointed at (where the input",
  "  really comes from, where it ends up), do not chase it: record facts/primitives at both ends with exact",
  "  locations. A composition pass turns them into a wave-2 chain intent for another worker.",
].join("\n");

/** Per-turn budget line appended to the system prompt; the last turns demand a decision. */
export function turnBudgetNote(turn: number, maxTurns: number): string {
  const left = maxTurns - turn;
  if (left <= 0) return `FINAL TURN (${turn}/${maxTurns}): only the record tool is available. Submit your candidate if your repro matched; otherwise record what you learned as facts/primitives.`;
  if (left <= 2) return `Turn ${turn}/${maxTurns}, ${left} left: stop exploring. Run your repro now or record facts/primitives and submit.`;
  return `Turn ${turn}/${maxTurns}.`;
}

function intentPrompt(intent: HuntIntent): string {
  const lines = [
    `Intent ${intent.id} (wave ${intent.wave}, source ${intent.source}, class ${intent.vulnClass}, priority ${intent.priority}).`,
    intent.source === "deepsec" ? formatDeepsecSeedForPrompt(intent) : [
      `targets: ${intent.targets.map((t) => (t.lines ? `${t.path}:${t.lines[0]}-${t.lines[1]}` : t.path)).join(", ")}`,
      wrapUntrusted(`intent:${intent.id}.title`, intent.title, LIMITS.title),
      wrapUntrusted(`intent:${intent.id}.hypothesis`, intent.hypothesis, LIMITS.long),
    ].join("\n"),
  ];
  if (intent.dependsOn.length) lines.push(`This chains Board records: ${intent.dependsOn.join(", ")} (use the board tool to read them).`);
  lines.push("Start by reading the target code.");
  return lines.join("\n");
}

const LocationInput = z.object({ path: z.string(), startLine: z.number().int().optional(), endLine: z.number().int().optional() });
const FactInput = LocationInput.extend({ kind: z.string(), claim: z.string() });
const PrimitiveInput = LocationInput.extend({ kind: z.string(), description: z.string(), factIds: z.array(z.string()) });
const CandidateInput = z.object({ claim: z.unknown(), repro: z.unknown(), evidence: z.unknown(), chain: z.unknown().optional() });

function toLoc(i: z.infer<typeof LocationInput>) {
  const s = i.startLine;
  const e = i.endLine ?? s;
  return s !== undefined && e !== undefined ? { path: i.path.replace(/^\.\//, ""), lines: [s, e] as [number, number] } : { path: i.path.replace(/^\.\//, "") };
}

function issues(err: z.ZodError): string {
  return err.issues
    .slice(0, 6)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
}

/** Runs one Worker on one intent. Never throws for model/tool failures; returns a summary. */
export async function runWorker(input: WorkerInput, deps: WorkerDeps): Promise<WorkerSummary> {
  const runId = RunIdSchema.parse(input.runId);
  const repo = RepoRefSchema.parse(input.repo);
  const now = input.now ?? systemClock;
  const { board, models, sandbox } = deps;
  const reader = deps.reader ?? sandboxRepoReader(sandbox, input.prepared);
  const workerId = input.workerId.replace(STEP_RE, "_").slice(0, 64) || "worker";
  const step = `worker.${workerId}.${input.intentId}`.slice(0, 120);
  const maxTurns = Math.max(1, Math.min(input.maxTurns ?? RUN_DEFAULTS.workerMaxTurns, RUN_DEFAULTS.workerMaxTurns));

  const summary: WorkerSummary = {
    workerId,
    intentId: input.intentId,
    status: "skipped",
    stopReason: "not-claimed",
    turns: 0,
    toolCalls: 0,
    execRuns: 0,
    factIds: [],
    primitiveIds: [],
    candidateId: null,
    capHit: null,
    error: null,
  };

  const intent = await board.get("intents", input.intentId);
  if (!intent) return { ...summary, stopReason: "intent-missing" };
  if (!(await board.setIntentStatus(intent.id, "open", "claimed"))) return summary;
  await emit(board, "intent.claimed", intent.id, { workerId, wave: intent.wave }, now);
  await emit(board, "worker.started", intent.id, { workerId, wave: intent.wave, maxTurns }, now);

  let stop: WorkerStopReason | null = null;
  const capOpts = { refId: intent.id, who: workerId, now };
  const hitCap = (cap: CapName) => {
    summary.capHit = cap;
    stop = "cap-hit";
  };
  /** Shared gate for every tool call; returns an error string when the cap is hit. */
  const toolGate = async (): Promise<string | null> => {
    if (!(await takeCap(board, "toolCalls", 1, capOpts))) {
      hitCap("toolCalls");
      return "CAP_HIT: toolCalls budget exhausted. Stop now.";
    }
    summary.toolCalls++;
    return null;
  };

  const tools = {
    read: tool({
      description: "Read numbered lines of a repo-relative file (max 400 lines, 16 KB).",
      inputSchema: z.object({ path: z.string().max(LIMITS.path), startLine: z.number().int().min(1).optional(), endLine: z.number().int().min(1).optional() }),
      execute: async ({ path, startLine, endLine }): Promise<string> => {
        const gate = await toolGate();
        if (gate) return gate;
        const s = await reader.readFile(path, { startLine, endLine });
        if (!s) return `ERROR: ${JSON.stringify(path.slice(0, 120))} is not a readable repo-relative file.`;
        const head = `${s.path} lines ${s.startLine}-${s.endLine} of ${s.totalLines}${s.truncated ? " (truncated)" : ""}`;
        return capBytes(`${head}\n${wrapUntrusted(`file:${s.path}`, s.text)}`, LIMITS.outputBytes).text;
      },
    }),
    bash: tool({
      description: "Run one shell command in a fresh offline read-only sandbox (cwd = repo root). Output capped at 16 KB.",
      inputSchema: z.object({ command: z.string().min(1).max(LIMITS.command) }),
      execute: async ({ command }): Promise<string> => {
        const gate = await toolGate();
        if (gate) return gate;
        if (!(await takeCap(board, "execRuns", 1, capOpts))) {
          hitCap("execRuns");
          return "CAP_HIT: execRuns budget exhausted. Stop now.";
        }
        summary.execRuns++;
        try {
          const r = await sandbox.exec(input.prepared, { command });
          const half = Math.floor(LIMITS.outputBytes / 2) - 256;
          const out = capBytes(r.stdout, half).text;
          const err = capBytes(r.stderr, half).text;
          const head = `exit=${r.exitCode ?? "killed"} timedOut=${r.timedOut} truncated=${r.truncated} ms=${r.durationMs}`;
          return capBytes(`${head}\n${wrapUntrusted("exec:stdout", out)}\n${wrapUntrusted("exec:stderr", err)}`, LIMITS.outputBytes).text;
        } catch (e) {
          return `ERROR: sandbox exec failed: ${capChars(e instanceof Error ? e.message : String(e), 300)}`;
        }
      },
    }),
    board: tool({
      description: "List Board records other workers posted: facts, primitives or intents.",
      inputSchema: z.object({ collection: z.enum(["facts", "primitives", "intents"]) }),
      execute: async ({ collection }): Promise<string> => {
        const gate = await toolGate();
        if (gate) return gate;
        const loc = (l: { path: string; lines?: [number, number] | undefined }) => (l.lines ? `${l.path}:${l.lines[0]}-${l.lines[1]}` : l.path);
        let rows: string[];
        if (collection === "facts") rows = (await board.list("facts")).map((f) => `${f.id} ${f.kind} ${loc(f.location)} :: ${f.claim}`);
        else if (collection === "primitives") rows = (await board.list("primitives")).map((p) => `${p.id} ${p.kind} ${loc(p.location)} facts=${p.factIds.join(",")} :: ${p.description}`);
        else rows = (await board.list("intents")).map((i) => `${i.id} wave${i.wave} ${i.status} ${i.vulnClass} ${i.targets.map(loc).join(",")} :: ${i.title}`);
        return capBytes(wrapUntrusted(`board:${collection}`, rows.slice(0, 100).join("\n") || "(empty)"), LIMITS.outputBytes).text;
      },
    }),
    record: tool({
      description: "Post a fact or primitive to the Board, or submit the final candidate {claim, repro, evidence, chain?}.",
      inputSchema: z.object({ type: z.enum(["fact", "primitive", "candidate"]), data: z.record(z.string(), z.unknown()) }),
      execute: async ({ type, data }): Promise<string> => {
        const gate = await toolGate();
        if (gate) return gate;
        const createdAt = now();
        if (type === "fact") {
          const p = FactInput.safeParse(data);
          if (!p.success) return `ERROR: invalid fact: ${issues(p.error)}`;
          const body = { runId, intentId: intent.id, workerId, kind: p.data.kind, location: toLoc(p.data), claim: p.data.claim.trim() };
          const fact = BoardFactSchema.safeParse({ id: makeRecordId("fact", body), ...body, createdAt });
          if (!fact.success) return `ERROR: invalid fact: ${issues(fact.error)}`;
          const r = await board.put("facts", fact.data, makeIdempotencyKey(runId, `${step}.fact`, fact.data.id));
          if (!summary.factIds.includes(r.record.id)) summary.factIds.push(r.record.id);
          return `OK fact ${r.record.id}${r.created ? "" : " (already recorded)"}`;
        }
        if (type === "primitive") {
          const p = PrimitiveInput.safeParse(data);
          if (!p.success) return `ERROR: invalid primitive: ${issues(p.error)}`;
          const missing: string[] = [];
          for (const id of p.data.factIds) if (!(await board.get("facts", id).catch(() => null))) missing.push(id);
          if (missing.length) return `ERROR: unknown factIds: ${missing.slice(0, 5).join(", ")}. Record the facts first.`;
          const body = { runId, kind: p.data.kind, location: toLoc(p.data), description: p.data.description.trim(), factIds: [...new Set(p.data.factIds)] };
          const prim = BoardPrimitiveSchema.safeParse({ id: makeRecordId("prim", body), ...body, createdAt });
          if (!prim.success) return `ERROR: invalid primitive: ${issues(prim.error)}`;
          const r = await board.put("primitives", prim.data, makeIdempotencyKey(runId, `${step}.prim`, prim.data.id));
          if (!summary.primitiveIds.includes(r.record.id)) summary.primitiveIds.push(r.record.id);
          return `OK primitive ${r.record.id}${r.created ? "" : " (already recorded)"}`;
        }
        if (summary.candidateId) return `ERROR: candidate ${summary.candidateId} already submitted.`;
        const c = CandidateInput.strict().safeParse(data);
        if (!c.success) return `ERROR: candidate data may only contain claim, repro, evidence, chain: ${issues(c.error)}`;
        const core = { claim: c.data.claim, repro: c.data.repro, evidence: c.data.evidence, ...(c.data.chain !== undefined ? { chain: c.data.chain } : {}) };
        // .strict(): extraneous prose keys at the bundle level are rejected, not kept.
        const bundle = CandidateBundleSchema.safeParse({
          id: makeRecordId("cand", { runId, intentId: intent.id, ...core }),
          runId,
          intentId: intent.id,
          repo,
          ...core,
          createdAt,
        });
        if (!bundle.success) return `ERROR: invalid candidate: ${issues(bundle.error)}`;
        // Pre-check the deterministic gate so the worker can fix G1-G8 failures in-loop instead of
        // the candidate dying silently at verify time. The verifier re-runs the same gate.
        try {
          const lineCounts = await collectLineCounts(reader, chainFiles(bundle.data.claim.entrypoint.chain));
          const lint = lintCandidate(bundle.data as CandidateBundle, { lineCounts, now: createdAt });
          const failed = lint.checks.filter((c) => !c.passed && c.severity === "hard");
          if (failed.length) return `ERROR: gate failed, candidate NOT submitted. Fix and resubmit:\n${failed.map((c) => `${c.rule} ${c.code}: ${c.detail}`).join("\n")}`;
        } catch (e) {
          return `ERROR: gate pre-check failed: ${capChars(e instanceof Error ? e.message : String(e), 200)}`;
        }
        const r = await board.put("candidates", bundle.data as CandidateBundle, makeIdempotencyKey(runId, `${step}.cand`, bundle.data.id));
        summary.candidateId = r.record.id;
        stop = "candidate";
        return `OK candidate ${r.record.id} submitted. You are done.`;
      },
    }),
  };

  const messages: ModelMessage[] = [{ role: "user", content: intentPrompt(intent) }];
  const settings = models.settings("worker");
  try {
    for (let turn = 1; turn <= maxTurns && !stop; turn++) {
      if (!(await takeCap(board, "workerTurns", 1, { ...capOpts, scope: workerId }))) {
        hitCap("workerTurns");
        break;
      }
      try {
        await beforeModelCall(board, now, intent.id, workerId);
      } catch (e) {
        if (e instanceof CapExceededError) {
          hitCap(e.cap);
          break;
        }
        throw e;
      }
      const r = await generateText({
        model: models.model("worker", { sessionId: `${runId}-${workerId}` }),
        system: `${WORKER_SYSTEM}\n\n${turnBudgetNote(turn, maxTurns)}`,
        messages,
        tools,
        ...(turn === maxTurns ? { activeTools: ["record" as const] } : {}),
        // One model request per turn; we drive the loop so caps are checked between turns.
        stopWhen: isStepCount(1),
        providerOptions: settings.providerOptions as never,
        maxRetries: settings.maxRetries,
      });
      summary.turns = turn;
      messages.push(...r.responseMessages);
      await recordTokens(board, r.totalUsage.totalTokens, now, intent.id);
      const calls = r.toolCalls.length;
      await emit(board, "worker.turn", intent.id, { workerId, wave: intent.wave, turn, toolCalls: calls, tools: r.toolCalls.map((t) => t.toolName).join(",") }, now);
      if (calls === 0 && !stop) stop = "finished";
    }
    if (!stop) stop = "turn-cap";
  } catch (e) {
    stop = "error";
    summary.error = capChars(e instanceof Error ? e.message : String(e), 300);
  } finally {
    summary.stopReason = stop ?? "error";
    const productive = summary.candidateId !== null || summary.factIds.length > 0 || summary.primitiveIds.length > 0 || stop === "finished";
    summary.status = productive ? "done" : "dropped";
    await board.setIntentStatus(intent.id, "claimed", summary.status).catch(() => false);
    await emit(
      board,
      "worker.finished",
      intent.id,
      {
        workerId,
        wave: intent.wave,
        status: summary.status,
        stopReason: summary.stopReason,
        turns: summary.turns,
        candidateId: summary.candidateId,
        facts: summary.factIds.length,
        capHit: summary.capHit,
      },
      now,
    ).catch(() => undefined);
  }
  return summary;
}
