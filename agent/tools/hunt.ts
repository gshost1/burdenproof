import { defineWorkflowTool } from "eve/tools";
import { z } from "zod";
import { RepoSlugSchema } from "../../src/contracts/schemas.js";
import type { ApprovalAnswer, VerifyJudgeOutputJson } from "../../src/hunt/pipeline.js";
import { withDuplicates } from "../../src/hunt/dedup.js";
import {
  cleanupStep,
  composeStep,
  dedupeStep,
  dissectStep,
  finishStep,
  listCandidatesStep,
  prepareStep,
  recordApprovalStep,
  verifyExecStep,
  verifyJudgeStep,
  waveStep,
} from "../lib/hunt-steps.js";

/**
 * The hunt. Deterministic "use workflow" body that only sequences "use step" functions (never
 * subagents, eve #6533) and passes plain JSON between them:
 *   prepare (scope gate, snapshot, sandbox Phase A, deepsec seeds) -> dissect -> wave 1 ->
 *   compose (cross-file chains from the Board) -> wave 2 -> per candidate: verifyExec (G1-G9 +
 *   3/3 repro, no LLM) then verifyJudge (cold room) -> dedup proven findings by sink -> ctx.ask
 *   per distinct proven sink -> finish.
 * Cleanup (sandbox artifact + host snapshot) always runs, before the operator is asked.
 */
export default defineWorkflowTool({
  description:
    "Hunt an allowlisted repo for security bugs: dissect it, run two waves of sandboxed workers that share a Board, verify every candidate by executing its repro 3/3 in fresh offline sandboxes plus a cold-room verifier, then ask the operator what to do with each proven finding (private report or reject).",
  inputSchema: z.object({
    repo: RepoSlugSchema.describe("Exact owner/name of an allowlisted repo (HUNT_ALLOWED_REPOS)"),
  }),
  async execute({ repo }, ctx) {
    "use workflow";
    const prep = await prepareStep(repo);
    if (!prep.ok) return { repo, status: "refused" as const, reason: prep.reason };
    const hctx = prep.ctx;
    const runId = hctx.runId;

    const findings: {
      candidateId: string;
      title: string;
      outcome: string;
      repro: string;
      judge: string | null;
      reason: string | null;
      decision: ApprovalAnswer | null;
      report: string | null;
      /** Same sink as an earlier proven finding: kept for audit, not asked about. */
      duplicateOf: string | null;
    }[] = [];
    const waves: { wave: number; workers: { workerId: string; intent: string; stopReason: string; turns: number; facts: number; primitives: number; candidateId: string | null }[] }[] = [];
    let dissected = 0;
    let composed = 0;
    let threat: string | null = null;
    let error: string | null = null;
    const judged: VerifyJudgeOutputJson[] = [];
    let dedup: { duplicateOf: Record<string, string>; groups: { canonical: string; duplicates: string[] }[] } = { duplicateOf: {}, groups: [] };

    try {
      const dissect = await dissectStep(hctx, prep.seedIntents);
      dissected = dissect.intents.length;
      threat = dissect.threatModel.summary.slice(0, 400);

      const runWave = async (n: 1 | 2) => {
        const w = await waveStep(hctx, n);
        waves.push({
          wave: n,
          workers: w.workers.map((x) => ({
            workerId: x.workerId,
            intent: x.intentTitle.slice(0, 140),
            stopReason: x.stopReason,
            turns: x.turns,
            facts: x.factIds.length,
            primitives: x.primitiveIds.length,
            candidateId: x.candidateId,
          })),
        });
      };

      await runWave(1);
      if (hctx.config.run.waves >= 2) {
        const compose = await composeStep(hctx, dissect.threatModel);
        composed = compose.intents.length;
        await runWave(2);
      }

      const candidates = await listCandidatesStep(hctx);
      const settled = await Promise.allSettled(
        candidates.map(async (c) => {
          const exec = await verifyExecStep(hctx, c.id);
          return verifyJudgeStep(hctx, exec);
        }),
      );
      settled.forEach((s, i) => {
        const c = candidates[i]!;
        if (s.status === "fulfilled") {
          judged.push(s.value);
          const v = s.value.verdict;
          findings.push({
            candidateId: c.id,
            title: c.title,
            outcome: v.outcome,
            repro: v.exec ? `${v.exec.matchedCount}/${v.exec.required}` : v.lint.passed ? "not run" : "gated (lint)",
            judge: v.judge?.verdict ?? null,
            reason: (v.judge?.reason ?? s.value.note ?? null)?.slice(0, 300) ?? null,
            decision: null,
            report: null,
            duplicateOf: null,
          });
        } else {
          findings.push({ candidateId: c.id, title: c.title, outcome: "unsure", repro: "error", judge: null, reason: String(s.reason).slice(0, 300), decision: null, report: null, duplicateOf: null });
        }
      });
      if (judged.some((j) => j.approval)) {
        const d = await dedupeStep(hctx);
        dedup = { duplicateOf: d.duplicateOf, groups: d.groups.map((g) => ({ canonical: g.canonical, duplicates: g.duplicates })) };
        for (const f of findings) f.duplicateOf = d.duplicateOf[f.candidateId] ?? null;
      }
    } catch (e) {
      error = e instanceof Error ? e.message.slice(0, 300) : String(e).slice(0, 300);
    } finally {
      // Sandbox artifact + host snapshot go before we wait on the operator (could be hours).
      await cleanupStep(hctx);
    }

    try {
      // One question per distinct proven sink, all open at once; essentials in title, prompt and label (eve #6039).
      await Promise.all(
        judged
          .filter((j) => j.approval && !dedup.duplicateOf[j.candidateId])
          .map(async (j) => {
            const approval = withDuplicates(j.approval!, dedup.groups.find((g) => g.canonical === j.candidateId)?.duplicates ?? []);
            const answer = await ctx.ask({
              title: approval.title,
              prompt: approval.prompt,
              display: "select",
              options: [
                { id: "private-report", label: approval.reportLabel, style: "primary" },
                { id: "reject", label: "Reject", style: "danger" },
              ],
            });
            const decision: ApprovalAnswer =
              answer.status === "answered" && (answer.optionId === "private-report" || answer.optionId === "reject") ? answer.optionId : "unanswered";
            const rec = await recordApprovalStep(hctx, j.candidateId, decision);
            const f = findings.find((x) => x.candidateId === j.candidateId);
            if (f) {
              f.decision = decision;
              f.report = rec.report?.markdown ?? null;
            }
            // Duplicates mirror the canonical's decision in the result; no second question, no second report.
            for (const dupId of dedup.groups.find((g) => g.canonical === j.candidateId)?.duplicates ?? []) {
              const df = findings.find((x) => x.candidateId === dupId);
              if (df) df.decision = decision;
            }
          }),
      );
    } catch (e) {
      error ??= e instanceof Error ? e.message.slice(0, 300) : String(e).slice(0, 300);
    } finally {
      const count = (o: string) => findings.filter((f) => f.outcome === o).length;
      await finishStep(hctx, { proven: count("proven"), duplicates: Object.keys(dedup.duplicateOf).length, killed: count("killed"), unsure: count("unsure"), candidates: findings.length, error });
    }

    return {
      repo,
      sha: hctx.repo.sha,
      runId,
      status: error ? ("failed" as const) : ("done" as const),
      error,
      threatModel: threat,
      deepsec: { imported: prep.deepsec.imported, skipped: prep.deepsec.skipped },
      intents: { dissect: dissected, compose: composed },
      waves,
      findings,
      counts: {
        proven: findings.filter((f) => f.outcome === "proven").length,
        uniqueProven: findings.filter((f) => f.outcome === "proven" && !f.duplicateOf).length,
        killed: findings.filter((f) => f.outcome === "killed").length,
        unsure: findings.filter((f) => f.outcome === "unsure").length,
      },
    };
  },
});
