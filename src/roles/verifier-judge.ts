/**
 * verifyJudgeStep body: the cold-room Verifier. It sees ONLY repo@SHA + structured claim + repro +
 * execution output (zero worker prose: no hypothesis, no evidence notes, no transcripts), argues
 * "not a bug" first, and returns bug | not-a-bug | unsure. One JSON-only request, no tools.
 * Writes exactly one VerdictRecord per candidate (idempotent).
 */
import { capChars, makeIdempotencyKey, makeRecordId, UNTRUSTED_PREAMBLE, wrapUntrusted } from "../contracts/helpers.js";
import { CandidateBundleSchema, JudgeModelOutputSchema, JudgeVerdictSchema, LIMITS, RunIdSchema, StructuredClaimSchema, ReproSchema, VerdictRecordSchema } from "../contracts/schemas.js";
import type { BoardClient, CandidateBundle, ExecVerifyResult, JudgeVerdict, LintResult, ModelFactory, RunId, VerdictRecord } from "../contracts/types.js";
import { CapExceededError, emit, generateJson, systemClock, type Clock } from "./common.js";
import type { RepoReader } from "./repo.js";

export interface VerifyJudgeDeps {
  board: BoardClient;
  models: ModelFactory;
}

export interface VerifyJudgeInput {
  runId: RunId;
  candidate: CandidateBundle;
  lint: LintResult;
  exec: ExecVerifyResult | null;
  /**
   * Source excerpts for `claim.affected`, read fresh from the repo at the verified SHA (see
   * `collectJudgeSources`). Never worker prose: excerpts for paths outside `claim.affected` are dropped.
   */
  sources?: readonly JudgeSource[];
  /** Ask the model even when exec did not reproduce (default false: killed without a model call). */
  judgeWhenNotReproduced?: boolean;
  now?: Clock;
}

export interface VerifyJudgeOutput {
  verdict: VerdictRecord;
  /** True when the verdict was already on the Board (replay). */
  replayed: boolean;
  /** Why the model was not asked, or why its answer was not used. */
  note: string | null;
}

/** Per-run stdout/stderr shown to the judge (the full 16 KB stays on the exec result). */
const JUDGE_OUTPUT_CHARS = 4_000;

/** One excerpt of repository source at the verified SHA. Plain JSON (crosses step boundaries). */
export interface JudgeSource {
  path: string;
  /** 1-based inclusive range of `text`. */
  startLine: number;
  endLine: number;
  /** Line-numbered file text as read from the repo (untrusted). */
  text: string;
  truncated: boolean;
}

/** Lines of context around a claimed range, max lines per excerpt, chars per excerpt in the prompt. */
export const JUDGE_SOURCE_CONTEXT_LINES = 12;
export const JUDGE_SOURCE_MAX_LINES = 120;
export const JUDGE_SOURCE_CHARS = 6_000;
const JUDGE_SOURCE_MAX_FILES = 6;

/**
 * Reads `claim.affected` straight from the repository (a reader over the prepared repo at
 * `candidate.repo.sha`). Worker evidence quotes are never used: the judge sees what the code says,
 * not what the worker says it says. Missing files are skipped.
 */
export async function collectJudgeSources(reader: RepoReader, candidate: Pick<CandidateBundle, "claim">): Promise<JudgeSource[]> {
  const out: JudgeSource[] = [];
  const seen = new Set<string>();
  for (const loc of candidate.claim.affected.slice(0, JUDGE_SOURCE_MAX_FILES)) {
    const [a, b] = loc.lines ?? [1, JUDGE_SOURCE_MAX_LINES];
    const startLine = Math.max(1, a - (loc.lines ? JUDGE_SOURCE_CONTEXT_LINES : 0));
    const endLine = Math.min(startLine + JUDGE_SOURCE_MAX_LINES - 1, b + (loc.lines ? JUDGE_SOURCE_CONTEXT_LINES : 0));
    const key = `${loc.path}:${startLine}-${endLine}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const slice = await reader.readFile(loc.path, { startLine, endLine });
    if (!slice) continue;
    out.push({ path: slice.path, startLine: slice.startLine, endLine: slice.endLine, text: slice.text, truncated: slice.truncated });
  }
  return out;
}

/** Keeps only excerpts of paths named in `claim.affected`, capped. */
function allowedSources(candidate: CandidateBundle, sources: readonly JudgeSource[]): JudgeSource[] {
  const paths = new Set(candidate.claim.affected.map((l) => l.path));
  return sources
    .filter((s) => paths.has(s.path) && Number.isInteger(s.startLine) && Number.isInteger(s.endLine) && typeof s.text === "string")
    .slice(0, JUDGE_SOURCE_MAX_FILES);
}

export const JUDGE_SYSTEM = [
  UNTRUSTED_PREAMBLE,
  "",
  "You are the cold-room Verifier in a defensive security review. You did not write this claim and",
  "you have no stake in it. You receive: a repository at an exact commit, excerpts of the affected",
  "source read directly from that commit, a structured claim, a self-contained repro, and the output",
  "of running that repro several times in a fresh offline sandbox. Decide whether the claim is a",
  "real security bug in the repository. Check the claim against the source excerpts yourself.",
  "Procedure:",
  "1. notABugArgument: FIRST make the strongest honest case that this is NOT a bug: intended",
  "   behaviour, trusted attacker, repro tests a helper rather than the real entrypoint, repro plants",
  "   its own vulnerable code, expectation can be met without the bug, no privilege actually gained.",
  "   Missing hardening (rate limits, quotas, size caps, resource use by a principal already allowed to",
  "   use the feature) is not a bug unless it hands the attacker data or rights it did not have.",
  "2. rebuttal: then answer that case using only the execution output and the claim.",
  "3. verdict: \"bug\" only if the rebuttal clearly wins and the output shows the claimed effect via",
  "   the repository's own code; \"not-a-bug\" if the argument wins; \"unsure\" otherwise.",
  "4. reason: one line.",
  'Respond with JSON only: {"notABugArgument": string, "rebuttal": string, "verdict": "bug"|"not-a-bug"|"unsure", "reason": string}.',
].join("\n");

/**
 * Builds the judge prompt from the allowed fields only. Anything not explicitly picked here
 * (hypothesis, evidence notes, worker transcripts, extra keys) cannot reach the model.
 */
export function buildJudgePrompt(candidate: CandidateBundle, exec: ExecVerifyResult, sources: readonly JudgeSource[] = []): string {
  const claim = StructuredClaimSchema.parse(candidate.claim);
  const repro = ReproSchema.parse(candidate.repro);
  const head = [
    `Repository: ${candidate.repo.slug} at commit ${candidate.repo.sha}`,
    `Sandbox backend: ${exec.backend}. Runs required: ${exec.required}. Runs matched: ${exec.matchedCount}. Reproduced: ${exec.reproduced}.`,
    `Expectation: ${repro.expect.kind === "exit-code" ? `exit code ${repro.expect.code}` : "stdout includes the marker below"}`,
  ];
  const parts = [
    head.join("\n"),
    "Structured claim:",
    wrapUntrusted(`claim:${candidate.id}`, JSON.stringify(claim, null, 2), LIMITS.long * 3),
  ];
  const shown = allowedSources(candidate, sources);
  if (shown.length > 0) {
    parts.push(`Source excerpts read from ${candidate.repo.slug}@${candidate.repo.sha} (claim.affected):`);
    for (const src of shown) {
      parts.push(
        wrapUntrusted(`source:${candidate.repo.sha.slice(0, 12)}:${src.path}:${src.startLine}-${src.endLine}${src.truncated ? ":truncated" : ""}`, src.text, JUDGE_SOURCE_CHARS),
      );
    }
  } else {
    parts.push("Source excerpts: none could be read for claim.affected.");
  }
  parts.push(
    "Repro command (cwd = repo root, files written under /tmp/bp-repro):",
    wrapUntrusted("repro:command", repro.command, LIMITS.command),
  );
  if (repro.expect.kind === "stdout-includes") parts.push("Expected stdout marker:", wrapUntrusted("repro:expect", repro.expect.text, LIMITS.short));
  for (const f of repro.files) parts.push(`Repro file /tmp/bp-repro/${f.path}:`, wrapUntrusted(`repro:${f.path}`, f.content, LIMITS.reproFile));
  for (const r of exec.runs) {
    parts.push(
      `Run ${r.attempt}: exit=${r.exitCode ?? "killed"} timedOut=${r.timedOut} matched=${r.matched} truncated=${r.truncated}`,
      wrapUntrusted(`exec:${r.attempt}:stdout`, r.stdout, JUDGE_OUTPUT_CHARS),
      wrapUntrusted(`exec:${r.attempt}:stderr`, r.stderr, JUDGE_OUTPUT_CHARS),
    );
  }
  parts.push("Argue NOT A BUG first, then rebut, then decide. JSON only.");
  return parts.join("\n");
}

function outcomeFor(judge: JudgeVerdict["verdict"]): VerdictRecord["outcome"] {
  return judge === "bug" ? "proven" : judge === "not-a-bug" ? "killed" : "unsure";
}

export async function runVerifyJudge(input: VerifyJudgeInput, deps: VerifyJudgeDeps): Promise<VerifyJudgeOutput> {
  const runId = RunIdSchema.parse(input.runId);
  const now = input.now ?? systemClock;
  const { board, models } = deps;
  // Re-validate the bundle; unknown keys (worker prose) are rejected by the strict schema.
  const candidate = CandidateBundleSchema.parse(input.candidate);
  if (candidate.runId !== runId) throw new Error(`candidate ${candidate.id} belongs to run ${candidate.runId}, not ${runId}`);
  const { lint, exec } = input;
  if (lint.candidateId !== candidate.id || (exec && exec.candidateId !== candidate.id)) throw new Error(`lint/exec results do not belong to candidate ${candidate.id}`);

  const verdictId = makeRecordId("verdict", { runId, candidateId: candidate.id });
  const existing = await board.get("verdicts", verdictId);
  if (existing) return { verdict: existing, replayed: true, note: "verdict already recorded" };

  let judge: JudgeVerdict | undefined;
  let outcome: VerdictRecord["outcome"];
  let note: string | null = null;

  if (!lint.passed) {
    outcome = "killed";
    note = "lint gate failed";
  } else if (!exec) {
    outcome = "unsure";
    note = "no execution result";
  } else if (!exec.reproduced && !input.judgeWhenNotReproduced) {
    const allMatched = exec.runs.length > 0 && exec.runs.every((r) => r.matched);
    // Fewer runs than required with no mismatch = stopped by a cap, not disproven.
    outcome = allMatched ? "unsure" : "killed";
    note = allMatched ? `only ${exec.matchedCount}/${exec.required} runs executed (cap)` : `repro matched ${exec.matchedCount}/${exec.required}`;
  } else {
    try {
      const { value, modelId } = await generateJson({
        board,
        models,
        role: "verifier",
        system: JUDGE_SYSTEM,
        prompt: buildJudgePrompt(candidate, exec, input.sources ?? []),
        schema: JudgeModelOutputSchema,
        sessionId: `${runId}-judge-${candidate.id}`.slice(0, 120),
        now,
        refId: candidate.id,
      });
      judge = JudgeVerdictSchema.parse({ ...value, candidateId: candidate.id, model: modelId, judgedAt: now() });
      // A non-reproduced candidate can never be "proven", whatever the model says.
      outcome = exec.reproduced ? outcomeFor(judge.verdict) : judge.verdict === "not-a-bug" ? "killed" : "unsure";
    } catch (e) {
      outcome = "unsure";
      note = e instanceof CapExceededError ? `cap ${e.cap} reached before judging` : `judge failed: ${capChars(e instanceof Error ? e.message : String(e), 200)}`;
    }
  }

  const verdict = VerdictRecordSchema.parse({
    id: verdictId,
    runId,
    candidateId: candidate.id,
    lint,
    ...(exec ? { exec } : {}),
    ...(judge ? { judge } : {}),
    outcome,
    createdAt: now(),
  });
  // Board.put emits `judge.done` for the verdict; add a small summary event only for skips.
  const r = await board.put("verdicts", verdict, makeIdempotencyKey(runId, "verify.judge", verdictId));
  if (note && r.created) await emit(board, "judge.done", candidate.id, { outcome, note }, now);
  return { verdict: r.record, replayed: !r.created, note };
}
