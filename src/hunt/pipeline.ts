/**
 * The hunt pipeline as plain-JSON-in / plain-JSON-out functions. `agent/lib/hunt-steps.ts` wraps
 * each one in a `"use step"`; tests call them directly. Every function rebuilds its Board client,
 * sandbox runner and model factory from the JSON HuntContext, and every Board write uses
 * `makeIdempotencyKey`, so a retried step never duplicates records.
 *
 * Order: prepare -> dissect -> wave 1 -> compose -> wave 2 -> verifyExec + verifyJudge (per
 * candidate) -> approval (workflow `ctx.ask`) -> finish; cleanup always runs.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { capChars, RunIdSchema } from "../contracts/index.js";
import type { CandidateBundle, ExecVerifyResult, HuntIntent, LintResult, ThreatModel, VerdictRecord } from "../contracts/types.js";
import { loadConfig } from "../config.js";
import { importDeepsec } from "../importers/deepsec.js";
import { emit, systemClock } from "../roles/common.js";
import { runComposePass, runDissectPass } from "../roles/dissector.js";
import { collectJudgeSources, runVerifyJudge, type JudgeSource } from "../roles/verifier-judge.js";
import { runVerifyExec } from "../roles/verifier-exec.js";
import { runWorker, type WorkerSummary } from "../roles/worker.js";
import { assertRepoAllowed } from "../scope.js";
import { dedupeProvenBySink, type DedupResult } from "./dedup.js";
import { writePrivateReport } from "./report.js";
import { infraFor, registryFor, sandboxFor, withRuntime, type HuntContext } from "./runtime.js";
import { selectWaveIntents } from "./schedule.js";
import { resolveTarget, snapshotRepo } from "./targets.js";

type Env = Record<string, string | undefined>;

export interface PipelineEnv {
  env?: Env;
  cwd?: string;
}

/** `run-<yyyymmdd>-<hhmmss>-<6 hex>` (matches RunIdSchema). */
export function newRunId(d = new Date()): string {
  const iso = d.toISOString();
  const ymd = iso.slice(0, 10).replaceAll("-", "");
  const hms = iso.slice(11, 19).replaceAll(":", "");
  return RunIdSchema.parse(`run-${ymd}-${hms}-${randomBytes(3).toString("hex")}`);
}

function errText(e: unknown, max = 300): string {
  return capChars(e instanceof Error ? e.message : String(e), max);
}

// --- prepare -------------------------------------------------------------------------------------

export interface PrepareOutput {
  ctx: HuntContext;
  seedIntents: HuntIntent[];
  deepsec: { file: boolean; total: number; imported: number; skipped: number; warnings: string[] };
  snapshot: { source: "git" | "content-hash"; dirty: boolean; install: "npm-ci-ignore-scripts" | "none" };
}

/**
 * Scope check first, then: snapshot the mapped checkout at an exact revision, build the sandbox
 * artifact (Phase A), register the run, import the optional deepsec export as seed intents.
 */
export async function prepareHunt(input: { repo: string }, opts: PipelineEnv = {}): Promise<PrepareOutput> {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const config = loadConfig(env);
  assertRepoAllowed(input.repo, config.allowedRepos);
  const target = resolveTarget(input.repo, env, cwd);
  const infra = infraFor(config, env);
  const mockFile = env.BURDENPROOF_MOCK_HUNT?.trim();
  const mockScript = config.models.kind === "mock" && mockFile ? resolve(cwd, mockFile) : null;
  const reportsDir = resolve(cwd, env.BURDENPROOF_REPORTS_DIR?.trim() || join(".burdenproof", "reports"));

  const runId = newRunId();
  const workDir = mkdtempSync(join(tmpdir(), `bp-${runId}-`));
  const sandbox = sandboxFor(config, infra, mockScript);
  let prepared: HuntContext["prepared"] | null = null;
  try {
    const snap = snapshotRepo(input.repo, target.dir, join(workDir, "repo"));
    prepared = await sandbox.prepareRepo({ repo: snap.repo, checkoutDir: snap.checkoutDir, install: snap.install });

    let seeds: HuntIntent[] = [];
    const deepsec: PrepareOutput["deepsec"] = { file: false, total: 0, imported: 0, skipped: 0, warnings: [] };
    if (target.deepsecFile) {
      const r = importDeepsec(readFileSync(target.deepsecFile, "utf8"), { runId });
      seeds = r.intents;
      Object.assign(deepsec, { file: true, ...r.stats, warnings: r.warnings.slice(0, 10).map((w) => `#${w.index} ${w.code}: ${capChars(w.detail, 160)}`) });
    }

    const ctx: HuntContext = {
      runId,
      repo: snap.repo,
      prepared,
      config,
      infra,
      mockScript,
      workDir,
      snapshotDir: snap.checkoutDir,
      reportsDir,
    };
    const registry = registryFor(config, infra);
    try {
      await registry.register({
        runId,
        repo: snap.repo,
        startedAt: new Date().toISOString(),
        status: "running",
        models: config.models.kind,
        sandbox: infra === "mock" ? "mock" : config.sandbox.backend,
        deepsecFindings: deepsec.imported,
        caps: config.board.caps,
      });
    } finally {
      await registry.close();
    }
    await withRuntime(ctx, async ({ board }) => {
      await emit(
        board,
        "run.started",
        undefined,
        { repo: snap.repo.slug, sha: snap.repo.sha.slice(0, 12), deepsecFindings: deepsec.imported, snapshot: snap.source, dirty: snap.dirty, stage: "prepare" },
        systemClock,
      );
    });
    return { ctx, seedIntents: seeds, deepsec, snapshot: { source: snap.source, dirty: snap.dirty, install: snap.install } };
  } catch (e) {
    if (prepared) await sandbox.dispose(prepared).catch(() => undefined);
    rmSync(workDir, { recursive: true, force: true });
    throw e;
  }
}

// --- dissect / compose -----------------------------------------------------------------------------

export interface IntentRow {
  id: string;
  source: HuntIntent["source"];
  wave: 1 | 2;
  priority: number;
  vulnClass: string;
  title: string;
  targets: string[];
  dependsOn: string[];
}

const intentRow = (i: HuntIntent): IntentRow => ({
  id: i.id,
  source: i.source,
  wave: i.wave,
  priority: i.priority,
  vulnClass: i.vulnClass,
  title: i.title,
  targets: i.targets.map((t) => (t.lines ? `${t.path}:${t.lines[0]}-${t.lines[1]}` : t.path)),
  dependsOn: i.dependsOn,
});

export interface DissectOutput {
  threatModel: ThreatModel;
  intents: IntentRow[];
  created: number;
  warnings: string[];
  filesShown: string[];
}

export async function dissectHunt(ctx: HuntContext, seedIntents: HuntIntent[]): Promise<DissectOutput> {
  return withRuntime(ctx, async ({ board, models, reader, registry }) => {
    const r = await runDissectPass({ runId: ctx.runId, repo: ctx.repo, seedIntents }, { board, models, reader });
    await registry.update(ctx.runId, { threatModel: r.threatModel });
    return {
      threatModel: r.threatModel,
      intents: r.intents.map(intentRow),
      created: r.created,
      warnings: r.warnings.slice(0, 20).map((w) => `${w.code}: ${w.detail}`),
      filesShown: r.filesShown,
    };
  });
}

export interface ComposeOutput {
  intents: IntentRow[];
  created: number;
  skipped: boolean;
  warnings: string[];
}

export async function composeHunt(ctx: HuntContext, threatModel: ThreatModel | null): Promise<ComposeOutput> {
  return withRuntime(ctx, async ({ board, models }) => {
    const r = await runComposePass({ runId: ctx.runId, repo: ctx.repo, ...(threatModel ? { threatModel } : {}) }, { board, models });
    return { intents: r.intents.map(intentRow), created: r.created, skipped: r.skipped, warnings: r.warnings.slice(0, 20).map((w) => `${w.code}: ${w.detail}`) };
  });
}

// --- waves -----------------------------------------------------------------------------------------

export { selectWaveIntents } from "./schedule.js";

export interface WaveOutput {
  wave: 1 | 2;
  workers: (WorkerSummary & { intentTitle: string; rejected: string | null })[];
}

export async function waveHunt(ctx: HuntContext, wave: 1 | 2): Promise<WaveOutput> {
  return withRuntime(ctx, async ({ board, models, sandbox, reader }) => {
    const picked = selectWaveIntents(await board.list("intents"), wave, ctx.config.run.workersPerWave);
    const settled = await Promise.allSettled(
      picked.map((intent, i) =>
        runWorker({ runId: ctx.runId, repo: ctx.repo, prepared: ctx.prepared, intentId: intent.id, workerId: `w${wave}-${i}` }, { board, models, sandbox, reader }),
      ),
    );
    const workers = settled.map((s, i) => {
      const intent = picked[i]!;
      if (s.status === "fulfilled") return { ...s.value, intentTitle: intent.title, rejected: null };
      return {
        workerId: `w${wave}-${i}`,
        intentId: intent.id,
        status: "dropped" as const,
        stopReason: "error" as const,
        turns: 0,
        toolCalls: 0,
        execRuns: 0,
        factIds: [],
        primitiveIds: [],
        candidateId: null,
        capHit: null,
        error: errText(s.reason),
        intentTitle: intent.title,
        rejected: errText(s.reason),
      };
    });
    return { wave, workers };
  });
}

// --- verify ----------------------------------------------------------------------------------------

export interface CandidateRow {
  id: string;
  intentId: string;
  title: string;
  severity: string;
  createdAt: string;
}

export async function listCandidatesHunt(ctx: HuntContext): Promise<CandidateRow[]> {
  return withRuntime(ctx, async ({ board }) =>
    (await board.list("candidates"))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((c) => ({ id: c.id, intentId: c.intentId, title: c.claim.title, severity: c.claim.severity, createdAt: c.createdAt })),
  );
}

export interface VerifyExecOutputJson {
  candidateId: string;
  lint: LintResult;
  exec: ExecVerifyResult | null;
  capHit: boolean;
  /** Fresh repo@SHA excerpts of claim.affected for the judge (never worker prose). */
  sources: JudgeSource[];
}

/** Deterministic: G1-G9 gate, then the repro N times in fresh sandboxes. No model calls. */
export async function verifyExecHunt(ctx: HuntContext, candidateId: string): Promise<VerifyExecOutputJson> {
  return withRuntime(ctx, async ({ board, sandbox, reader }) => {
    const candidate = await board.get("candidates", candidateId);
    if (!candidate) throw new Error(`candidate ${candidateId} not on the Board`);
    const out = await runVerifyExec({ runId: ctx.runId, candidate, prepared: ctx.prepared, repeats: ctx.config.run.execRepeats }, { board, sandbox, reader });
    const sources = out.exec?.reproduced ? await collectJudgeSources(reader, candidate) : [];
    return { candidateId: out.candidateId, lint: out.lint, exec: out.exec, capHit: out.capHit, sources };
  });
}

export interface ApprovalRequest {
  title: string;
  prompt: string;
  reportLabel: string;
}

const short = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** Essential details go in title, prompt AND option label (eve #6039: some channels show only one). */
export function approvalRequest(candidate: CandidateBundle, verdict: VerdictRecord): ApprovalRequest {
  const c = candidate.claim;
  const exec = verdict.exec;
  const proof = exec ? `${exec.matchedCount}/${exec.required}` : "n/a";
  const where = `${candidate.repo.slug}@${candidate.repo.sha.slice(0, 12)}`;
  const title = short(`PROVEN ${proof} in ${where}: ${c.title}`, 200);
  const prompt = [
    `PROVEN ${proof} in ${where} (${c.severity}, ${c.vulnClass}).`,
    `Claim: ${c.title}`,
    `Attacker: ${c.attacker.principal}, controls ${short(c.attacker.controls, 200)}`,
    `Gain: ${short(c.gain.withoutBug, 160)} -> ${short(c.gain.withBug, 160)}`,
    `Affected: ${c.affected.map((a) => (a.lines ? `${a.path}:${a.lines[0]}-${a.lines[1]}` : a.path)).join(", ")}`,
    `Cold-room verifier: ${verdict.judge?.verdict ?? "n/a"}: ${short(verdict.judge?.reason ?? "", 300)}`,
    `Candidate ${candidate.id}. Private report writes Markdown + JSON under .burdenproof/reports/ (local only, nothing is sent). Reject discards it.`,
  ].join("\n");
  return { title, prompt, reportLabel: short(`Private report: ${c.severity} ${c.title}`, 120) };
}

export interface VerifyJudgeOutputJson {
  candidateId: string;
  verdict: VerdictRecord;
  replayed: boolean;
  note: string | null;
  /** Set when the verdict is `proven`: what to ask the operator. */
  approval: ApprovalRequest | null;
}

/** Cold-room judge: structured claim + repro + exec output + repo@SHA excerpts. Zero worker prose. */
export async function verifyJudgeHunt(ctx: HuntContext, exec: VerifyExecOutputJson): Promise<VerifyJudgeOutputJson> {
  return withRuntime(ctx, async ({ board, models }) => {
    const candidate = await board.get("candidates", exec.candidateId);
    if (!candidate) throw new Error(`candidate ${exec.candidateId} not on the Board`);
    const r = await runVerifyJudge({ runId: ctx.runId, candidate, lint: exec.lint, exec: exec.exec, sources: exec.sources }, { board, models });
    const approval = r.verdict.outcome === "proven" ? approvalRequest(candidate, r.verdict) : null;
    if (approval && !r.replayed) await emit(board, "approval.asked", candidate.id, { options: "private-report | reject", title: short(approval.title, 200) }, systemClock);
    return { candidateId: candidate.id, verdict: r.verdict, replayed: r.replayed, note: r.note, approval };
  });
}

/**
 * Groups proven candidates by sink (src/hunt/dedup.ts). Read-only and deterministic: every candidate
 * and verdict stays on the Board; duplicates are only marked so the operator is asked once per bug.
 */
export async function dedupeFindingsHunt(ctx: HuntContext): Promise<DedupResult> {
  return withRuntime(ctx, async ({ board }) => {
    const [candidates, verdicts] = await Promise.all([board.list("candidates"), board.list("verdicts")]);
    return dedupeProvenBySink(candidates, verdicts);
  });
}

/** Adds the duplicate ids of a sink group to the canonical finding's approval prompt. */
export { withDuplicates } from "./dedup.js";

// --- approval / finish / cleanup ---------------------------------------------------------------------

export type ApprovalAnswer = "private-report" | "reject" | "unanswered";

export interface ApprovalOutput {
  candidateId: string;
  decision: ApprovalAnswer;
  report: { markdown: string; json: string } | null;
}

export async function recordApprovalHunt(ctx: HuntContext, candidateId: string, decision: ApprovalAnswer): Promise<ApprovalOutput> {
  return withRuntime(ctx, async ({ board }) => {
    let report: ApprovalOutput["report"] = null;
    if (decision === "private-report") {
      const candidate = await board.get("candidates", candidateId);
      const verdict = (await board.list("verdicts")).find((v) => v.candidateId === candidateId);
      if (!candidate || !verdict) throw new Error(`candidate ${candidateId} has no verdict on the Board`);
      if (verdict.outcome !== "proven") throw new Error(`candidate ${candidateId} is not proven`);
      report = writePrivateReport(ctx.reportsDir, ctx.runId, candidate, verdict);
    }
    await emit(board, "approval.answered", candidateId, { decision, report: report ? "written" : null }, systemClock);
    return { candidateId, decision, report };
  });
}

export interface FinishInput {
  proven: number;
  /** Proven candidates folded into an earlier one with the same sink (src/hunt/dedup.ts). */
  duplicates?: number;
  killed: number;
  unsure: number;
  candidates: number;
  error?: string | null;
}

export async function finishHunt(ctx: HuntContext, input: FinishInput): Promise<{ status: "done" | "failed" }> {
  const failed = !!input.error;
  return withRuntime(ctx, async ({ board, registry }) => {
    const dup = input.duplicates ? ` (${input.proven - input.duplicates} unique, ${input.duplicates} duplicate)` : "";
    const outcome = `proven ${input.proven}${dup}, killed ${input.killed}, unsure ${input.unsure} of ${input.candidates} candidate(s)`;
    await emit(
      board,
      failed ? "run.failed" : "run.finished",
      undefined,
      { proven: input.proven, duplicates: input.duplicates ?? 0, killed: input.killed, unsure: input.unsure, candidates: input.candidates, stage: "done", ...(failed ? { error: capChars(input.error ?? "", 300) } : {}) },
      systemClock,
    );
    await registry.update(ctx.runId, { status: failed ? "failed" : "done", finishedAt: new Date().toISOString(), outcome: failed ? `failed: ${capChars(input.error ?? "", 200)}` : outcome });
    return { status: failed ? "failed" : "done" };
  });
}

/** Removes the Phase A artifact and the host snapshot. Idempotent; never throws. */
export async function cleanupHunt(ctx: HuntContext): Promise<{ disposed: boolean; removedWorkDir: boolean }> {
  let disposed = false;
  try {
    await sandboxFor(ctx.config, ctx.infra, ctx.mockScript).dispose(ctx.prepared);
    disposed = true;
  } catch {
    disposed = false;
  }
  const had = existsSync(ctx.workDir);
  rmSync(ctx.workDir, { recursive: true, force: true });
  return { disposed, removedWorkDir: had };
}
