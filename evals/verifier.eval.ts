import { spawnSync } from "node:child_process";
import { generateText } from "ai";
import { defineEval } from "eve/evals";
import { equals, includes, matches, satisfies } from "eve/evals/expect";
import {
  demoCandidates,
  demoModelFactory,
  demoTargetDir,
  execResult,
  JUDGE_MODEL_ID,
  loadDemoDeepsec,
  outcomeFor,
  passingLint,
  reproPath,
  type DemoCase,
} from "../fixtures/mock-models.js";
import {
  CandidateBundleSchema,
  DeepsecExportSchema,
  ExecVerifyResultSchema,
  JudgeModelOutputSchema,
  JudgeVerdictSchema,
  LintResultSchema,
  VerdictRecordSchema,
} from "../src/contracts/schemas.js";

/**
 * Verifier eval on the demo-target fixtures, $0 and keyless (pnpm eval:mock):
 * the deepsec fixture parses with the real export schema, each reference repro gives the same
 * answer 3/3 against the real demo-target, the scripted cold-room verifier returns
 * not-a-bug / bug / bug, and the outcome rule yields killed / proven / proven.
 */

const CASES = [
  { id: "case1", expectStdout: "BP_BLOCKED", judge: "not-a-bug", outcome: "killed", title: "Case 1 scary deepsec HIGH is killed" },
  { id: "case2", expectStdout: "BP_PROVEN", judge: "bug", outcome: "proven", title: "Case 2 single-file traversal is proven 3/3" },
  { id: "case3", expectStdout: "BP_PROVEN", judge: "bug", outcome: "proven", title: "Case 3 two-file cross-tenant chain is proven 3/3" },
] as const satisfies readonly { id: DemoCase; expectStdout: string; judge: string; outcome: string; title: string }[];

const ORDER: DemoCase[] = ["case1", "case2", "case3"];

function runRepro(c: DemoCase): { code: number | null; stdout: string } {
  const r = spawnSync(process.execPath, [reproPath(c), demoTargetDir()], { encoding: "utf8", timeout: 30_000 });
  return { code: r.status, stdout: r.stdout ?? "" };
}

const fixtureEval = defineEval({
  description: "demo fixtures: deepsec export schema, strict CandidateBundle rejects worker prose",
  tags: ["mock", "verifier", "fixtures"],
  async test(t) {
    const findings = await t.require(loadDemoDeepsec(), matches(DeepsecExportSchema));
    t.check(findings.length, equals(3));
    t.check(
      findings.find((f) => f.metadata.filePath === "src/routes/attachments.js")?.severity,
      equals("HIGH"),
    );
    t.check(
      findings.map((f) => f.metadata.filePath),
      satisfies<string[]>((files) => !files.includes("src/routes/batch-export.js") && !files.includes("src/lib/export-store.js"), "deepsec misses the two-file chain"),
    );

    const cands = demoCandidates();
    for (const c of ORDER) t.check(cands[c], matches(CandidateBundleSchema));
    const withProse = { ...cands.case3, reasoning: "Step 1: I read batch-export.js and I am confident..." };
    t.check(
      CandidateBundleSchema.safeParse(withProse),
      satisfies<{ success: boolean; error?: { issues: { code: string }[] } }>(
        (r) => !r.success && !!r.error?.issues.some((i) => i.code === "unrecognized_keys"),
        "strict CandidateBundleSchema rejects worker prose",
      ),
    );
  },
});

const caseEvals = CASES.map((spec) =>
  defineEval({
    description: `verifier: ${spec.title}`,
    tags: ["mock", "verifier", spec.id],
    async test(t) {
      const candidate = demoCandidates()[spec.id];

      // verifyExecStep: the reference repro, three fresh runs against the real demo-target.
      const runs = [1, 2, 3].map(() => runRepro(spec.id));
      for (const r of runs) {
        t.check(r.code, equals(0));
        t.check(r.stdout, includes(spec.expectStdout));
      }
      const matched = runs.filter((r) => r.stdout.includes("BP_PROVEN")).length;
      t.check(matched, equals(spec.outcome === "proven" ? 3 : 0));

      // verifyJudgeStep: the scripted cold-room verifier (replies in case order).
      const model = demoModelFactory().model("verifier");
      let text = "";
      for (const c of ORDER) {
        const out = await generateText({ model, prompt: `structured claim + repro + exec output for ${c}` });
        if (c === spec.id) text = out.text;
      }
      const judged = await t.require(JSON.parse(text) as unknown, matches(JudgeModelOutputSchema));
      const judge = JudgeModelOutputSchema.parse(judged);
      t.check(judge.verdict, equals(spec.judge));
      t.check(judge.notABugArgument.length, satisfies<number>((n) => n > 40, "argues not-a-bug first"));
      t.check(
        { ...judge, candidateId: candidate.id, model: JUDGE_MODEL_ID, judgedAt: "2026-12-08T09:31:00.000Z" },
        matches(JudgeVerdictSchema),
      );

      // Outcome rule: proven = lint passed AND exec 3/3 AND judge === "bug".
      const lint = passingLint(candidate.id, 60);
      const exec = execResult(candidate.id, spec.id, 70);
      t.check(lint, matches(LintResultSchema));
      t.check(exec, matches(ExecVerifyResultSchema));
      t.check(exec.matchedCount, equals(matched));
      const outcome = outcomeFor(lint, exec, judge);
      t.check(outcome, equals(spec.outcome));
      t.check(
        { id: `verdict_${spec.id}eval`, runId: candidate.runId, candidateId: candidate.id, lint, exec, judge: { ...judge, candidateId: candidate.id, model: JUDGE_MODEL_ID, judgedAt: "2026-12-08T09:31:00.000Z" }, outcome, createdAt: "2026-12-08T09:31:00.000Z" },
        matches(VerdictRecordSchema),
      );
    },
  }),
);

export default [fixtureEval, ...caseEvals];
