/**
 * verifyExecStep body: deterministic lint gate + N/N repro execution in fresh isolated sandboxes.
 * Pure orchestration: NO model calls and no ModelFactory, so a retried LLM step never re-spawns
 * containers. Returns plain JSON (LintResult + ExecVerifyResult) for the judge step.
 */
import { capBytes } from "../contracts/helpers.js";
import { CandidateBundleSchema, ExecVerifyResultSchema, LIMITS, RUN_DEFAULTS, RunIdSchema } from "../contracts/schemas.js";
import type { BoardClient, CandidateBundle, ExecResult, ExecVerifyResult, LintResult, PreparedRepo, RecordId, Repro, RunId, SandboxRunner } from "../contracts/types.js";
import { failedRules, lintCandidate } from "../lint/gate.js";
import { emit, systemClock, takeCap, type Clock } from "./common.js";
import { chainFiles, collectLineCounts, sandboxRepoReader, type RepoReader } from "./repo.js";

export interface VerifyExecDeps {
  board: BoardClient;
  sandbox: SandboxRunner;
  /** Used for G3 line-range checks. Defaults to a sandbox-backed reader over `prepared`. */
  reader?: RepoReader;
}

export interface VerifyExecInput {
  runId: RunId;
  candidate: CandidateBundle;
  prepared: PreparedRepo;
  /** Repro attempts; clamped to [1, 3]. Default 3. */
  repeats?: number;
  /** Per-attempt timeout. Default RUN_DEFAULTS.execTimeoutMs (30s). */
  timeoutMs?: number;
  /** Precomputed line counts (skips the reader). */
  lineCounts?: Readonly<Record<string, number>>;
  /** Run every attempt even after a mismatch (default false: stop at the first mismatch). */
  runAll?: boolean;
  now?: Clock;
}

export interface VerifyExecOutput {
  candidateId: RecordId;
  lint: LintResult;
  /** null when the lint gate failed (no container is spawned for a gated-out candidate). */
  exec: ExecVerifyResult | null;
  /** Set when exec stopped early because the execRuns cap was hit. */
  capHit: boolean;
}

/** Whether one run met the repro expectation. A timed-out run never matches. */
export function runMatches(expect: Repro["expect"], r: Pick<ExecResult, "exitCode" | "stdout" | "timedOut">): boolean {
  if (r.timedOut) return false;
  if (expect.kind === "exit-code") return r.exitCode === expect.code;
  return r.stdout.includes(expect.text);
}

export async function runVerifyExec(input: VerifyExecInput, deps: VerifyExecDeps): Promise<VerifyExecOutput> {
  const runId = RunIdSchema.parse(input.runId);
  const now = input.now ?? systemClock;
  const { board, sandbox } = deps;
  const candidate = CandidateBundleSchema.parse(input.candidate);
  if (candidate.runId !== runId) throw new Error(`candidate ${candidate.id} belongs to run ${candidate.runId}, not ${runId}`);

  const lineCounts =
    input.lineCounts ?? (await collectLineCounts(deps.reader ?? sandboxRepoReader(sandbox, input.prepared), chainFiles(candidate.claim.entrypoint.chain)));
  const lint = lintCandidate(candidate, { lineCounts, now: now() });
  await emit(board, "lint.done", candidate.id, { passed: lint.passed, failed: failedRules(lint).join(",") || null }, now);
  if (!lint.passed) return { candidateId: candidate.id, lint, exec: null, capHit: false };

  const required = Math.max(1, Math.min(input.repeats ?? RUN_DEFAULTS.execRepeats, RUN_DEFAULTS.execRepeats));
  const timeoutMs = input.timeoutMs ?? RUN_DEFAULTS.execTimeoutMs;
  const runs: ExecVerifyResult["runs"] = [];
  let capHit = false;
  for (let attempt = 1; attempt <= required; attempt++) {
    if (!(await takeCap(board, "execRuns", 1, { refId: candidate.id, who: "verifier-exec", now }))) {
      capHit = true;
      break;
    }
    let r: ExecResult;
    try {
      r = await sandbox.exec(input.prepared, {
        command: candidate.repro.command,
        files: candidate.repro.files.map((f) => ({ path: f.path, content: f.content })),
        timeoutMs,
      });
    } catch (e) {
      r = { exitCode: null, stdout: "", stderr: `sandbox error: ${e instanceof Error ? e.message : String(e)}`, truncated: false, timedOut: false, durationMs: 0 };
    }
    const out = capBytes(r.stdout, LIMITS.outputBytes);
    const err = capBytes(r.stderr, LIMITS.outputBytes);
    const matched = runMatches(candidate.repro.expect, r);
    runs.push({
      attempt,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      stdout: out.text,
      stderr: err.text,
      truncated: r.truncated || out.truncated || err.truncated,
      durationMs: Math.max(0, Math.round(r.durationMs)),
      matched,
    });
    if (!matched && !input.runAll) break;
  }
  const matchedCount = runs.filter((r) => r.matched).length;
  const exec = ExecVerifyResultSchema.parse({
    candidateId: candidate.id,
    backend: sandbox.backend,
    runs,
    required,
    matchedCount,
    reproduced: matchedCount === required,
    verifiedAt: now(),
  });
  await emit(board, "exec.done", candidate.id, { reproduced: exec.reproduced, matched: matchedCount, required, capHit }, now);
  return { candidateId: candidate.id, lint, exec, capHit };
}
