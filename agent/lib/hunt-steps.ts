import type { HuntIntent, ThreatModel } from "../../src/contracts/types.js";
import {
  cleanupHunt,
  composeHunt,
  dedupeFindingsHunt,
  dissectHunt,
  finishHunt,
  listCandidatesHunt,
  prepareHunt,
  recordApprovalHunt,
  verifyExecHunt,
  verifyJudgeHunt,
  waveHunt,
  type ApprovalAnswer,
  type ApprovalOutput,
  type CandidateRow,
  type ComposeOutput,
  type DissectOutput,
  type FinishInput,
  type PrepareOutput,
  type VerifyExecOutputJson,
  type VerifyJudgeOutputJson,
  type WaveOutput,
} from "../../src/hunt/pipeline.js";
import type { DedupResult } from "../../src/hunt/dedup.js";
import type { HuntContext } from "../../src/hunt/runtime.js";
import { TargetError } from "../../src/hunt/targets.js";
import { ScopeError } from "../../src/scope.js";

/**
 * The hunt's `"use step"` functions. Each takes and returns plain JSON only; the Board client,
 * sandbox runner and model factory are rebuilt inside the step from config (src/hunt/runtime.ts).
 * Idempotency comes from `makeIdempotencyKey` inside the roles, never from eve step metadata
 * (getStepMetadata() throws under `eve eval` in 1.9.0).
 */

export type PrepareStepResult = ({ ok: true } & PrepareOutput) | { ok: false; reason: string };

export async function prepareStep(repo: string): Promise<PrepareStepResult> {
  "use step";
  try {
    return { ok: true, ...(await prepareHunt({ repo })) };
  } catch (e) {
    if (e instanceof ScopeError || e instanceof TargetError) return { ok: false, reason: e.message };
    throw e;
  }
}

export async function dissectStep(ctx: HuntContext, seedIntents: HuntIntent[]): Promise<DissectOutput> {
  "use step";
  return dissectHunt(ctx, seedIntents);
}

export async function waveStep(ctx: HuntContext, wave: 1 | 2): Promise<WaveOutput> {
  "use step";
  return waveHunt(ctx, wave);
}

export async function composeStep(ctx: HuntContext, threatModel: ThreatModel | null): Promise<ComposeOutput> {
  "use step";
  return composeHunt(ctx, threatModel);
}

export async function listCandidatesStep(ctx: HuntContext): Promise<CandidateRow[]> {
  "use step";
  return listCandidatesHunt(ctx);
}

/** Deterministic G1-G9 gate + 3/3 repro in fresh sandboxes. No LLM call, so a judge retry never re-spawns containers. */
export async function verifyExecStep(ctx: HuntContext, candidateId: string): Promise<VerifyExecOutputJson> {
  "use step";
  return verifyExecHunt(ctx, candidateId);
}

/** Cold-room verifier: claim + repro + exec output + repo@SHA excerpts only. */
export async function verifyJudgeStep(ctx: HuntContext, exec: VerifyExecOutputJson): Promise<VerifyJudgeOutputJson> {
  "use step";
  return verifyJudgeHunt(ctx, exec);
}

/** Read-only: groups proven candidates by sink so the operator is asked once per bug. */
export async function dedupeStep(ctx: HuntContext): Promise<DedupResult> {
  "use step";
  return dedupeFindingsHunt(ctx);
}

export async function recordApprovalStep(ctx: HuntContext, candidateId: string, decision: ApprovalAnswer): Promise<ApprovalOutput> {
  "use step";
  return recordApprovalHunt(ctx, candidateId, decision);
}

export async function finishStep(ctx: HuntContext, input: FinishInput): Promise<{ status: "done" | "failed" }> {
  "use step";
  return finishHunt(ctx, input);
}

export async function cleanupStep(ctx: HuntContext): Promise<{ disposed: boolean; removedWorkDir: boolean }> {
  "use step";
  return cleanupHunt(ctx);
}
