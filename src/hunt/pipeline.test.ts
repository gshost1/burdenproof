import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildMockHuntScript } from "../../fixtures/mock-hunt.js";
import { ScopeError } from "../scope.js";
import { inspectBoard } from "./inspect.js";
import {
  cleanupHunt,
  composeHunt,
  dedupeFindingsHunt,
  dissectHunt,
  finishHunt,
  listCandidatesHunt,
  prepareHunt,
  recordApprovalHunt,
  selectWaveIntents,
  verifyExecHunt,
  verifyJudgeHunt,
  waveHunt,
  type CandidateRow,
  type VerifyExecOutputJson,
  type VerifyJudgeOutputJson,
} from "./pipeline.js";
import { openRuntime } from "./runtime.js";
import type { HuntIntent } from "../contracts/types.js";

const ROOT = path.resolve(__dirname, "..", "..");
const SLUG = "burdenproof/demo-target";
const reportsDir = mkdtempSync(path.join(tmpdir(), "bp-reports-"));
afterAll(() => rmSync(reportsDir, { recursive: true, force: true }));

const env = {
  BURDENPROOF_MODEL_PROVIDER: "mock",
  HUNT_ALLOWED_REPOS: SLUG,
  BURDENPROOF_MOCK_HUNT: "fixtures/mock-hunt.json",
  BURDENPROOF_REPO_DIRS: `${SLUG}=demo-target`,
  BURDENPROOF_DEEPSEC_FILES: `${SLUG}=fixtures/demo-deepsec.json`,
  BURDENPROOF_REPORTS_DIR: reportsDir,
};

describe("mock-hunt fixture", () => {
  it("fixtures/mock-hunt.json matches the generator (run scripts/gen-mock-hunt.ts)", () => {
    const onDisk = JSON.parse(readFileSync(path.join(ROOT, "fixtures", "mock-hunt.json"), "utf8"));
    expect(onDisk).toEqual(JSON.parse(JSON.stringify(buildMockHuntScript())));
  });
});

describe("selectWaveIntents", () => {
  const mk = (id: string, p: Partial<HuntIntent>): HuntIntent =>
    ({ id, wave: 1, source: "dissector", status: "open", priority: 3, ...p }) as HuntIntent;
  it("wave 1 takes open wave-1 intents by priority; wave 2 puts compose chains first", () => {
    const all = [
      mk("a", { priority: 4 }),
      mk("b", { priority: 2, source: "deepsec" }),
      mk("c", { priority: 1, status: "done" }),
      mk("d", { priority: 2 }),
      mk("e", { priority: 3, wave: 2, source: "compose" }),
      mk("f", { priority: 1 }),
    ];
    expect(selectWaveIntents(all, 1, 3).map((i) => i.id)).toEqual(["f", "b", "d"]);
    expect(selectWaveIntents(all, 2, 3).map((i) => i.id)).toEqual(["e", "f", "b"]);
  });
});

describe("hunt pipeline (mock infra, $0)", () => {
  it("refuses a repo outside the allowlist before touching anything", async () => {
    await expect(prepareHunt({ repo: "someone/else" }, { env, cwd: ROOT })).rejects.toBeInstanceOf(ScopeError);
  });

  it("runs dissect -> wave 1 -> compose -> wave 2 -> verify; kills the FP, proves single-file and chained bugs 3/3", async () => {
    const prep = await prepareHunt({ repo: SLUG }, { env, cwd: ROOT });
    const { ctx } = prep;
    try {
      expect(ctx.infra).toBe("mock");
      expect(prep.deepsec).toMatchObject({ file: true, total: 3 });
      expect(prep.seedIntents.length).toBeGreaterThanOrEqual(2);

      const dissect = await dissectHunt(ctx, prep.seedIntents);
      expect(dissect.threatModel?.summary).toBeTruthy();
      expect(dissect.created).toBeGreaterThanOrEqual(1);

      const w1 = await waveHunt(ctx, 1);
      expect(w1.workers).toHaveLength(3);
      expect(w1.workers.every((w) => w.rejected === null)).toBe(true);

      const compose = await composeHunt(ctx, dissect.threatModel);
      expect(compose.created).toBe(1);
      const chain = compose.intents[0]!;
      expect(chain.source).toBe("compose");

      const w2 = await waveHunt(ctx, 2);
      expect(w2.workers[0]!.intentId).toBe(chain.id);
      expect(w2.workers[0]!.candidateId).toBeTruthy();

      const cands = await listCandidatesHunt(ctx);
      expect(cands).toHaveLength(3);

      const results: { c: CandidateRow; exec: VerifyExecOutputJson; judge: VerifyJudgeOutputJson }[] = [];
      for (const c of cands) {
        const exec = await verifyExecHunt(ctx, c.id);
        const judge = await verifyJudgeHunt(ctx, exec);
        results.push({ c, exec, judge });
      }
      const byOutcome = (o: string) => results.filter((r) => r.judge.verdict.outcome === o);
      expect(byOutcome("proven")).toHaveLength(2);
      expect(byOutcome("killed")).toHaveLength(1);

      const killed = byOutcome("killed")[0]!;
      expect(killed.exec.exec?.matchedCount).toBe(0);
      expect(killed.judge.approval).toBeNull();

      for (const p of byOutcome("proven")) {
        expect(p.exec.exec).toMatchObject({ matchedCount: 3, required: 3, reproduced: true });
        expect(p.judge.verdict.judge?.verdict).toBe("bug");
        expect(p.exec.sources.length).toBeGreaterThan(0);
        expect(p.judge.approval?.title).toMatch(/^PROVEN 3\/3 in burdenproof\/demo-target@/);
      }

      // The chained candidate came from the wave-2 compose intent and cites Board records from wave 1.
      const chained = results.find((r) => r.c.intentId === chain.id)!;
      expect(chained.judge.verdict.outcome).toBe("proven");
      const rt = openRuntime(ctx);
      try {
        const cand = await rt.board.get("candidates", chained.c.id);
        const prims = cand?.chain?.primitiveIds ?? [];
        expect(prims.length).toBeGreaterThanOrEqual(2);
        for (const id of chain.dependsOn) expect(await rt.board.get(id.startsWith("prim_") ? "primitives" : "facts", id)).toBeTruthy();
        const files = new Set((await Promise.all(prims.map((id) => rt.board.get("primitives", id)))).map((p) => p?.location.path));
        expect(files.size).toBeGreaterThanOrEqual(2);
      } finally {
        await rt.close();
      }

      // Distinct sinks stay distinct: nothing is folded.
      const dedup = await dedupeFindingsHunt(ctx);
      expect(dedup.uniqueProven).toBe(2);
      expect(dedup.duplicateOf).toEqual({});

      // The workflow cleans up before it asks the operator; approvals only need the Board.
      expect((await cleanupHunt(ctx)).removedWorkDir).toBe(true);

      // Approvals: one private report, one reject.
      const [first, second] = byOutcome("proven");
      const a1 = await recordApprovalHunt(ctx, first!.c.id, "private-report");
      expect(a1.report).not.toBeNull();
      expect(existsSync(a1.report!.markdown)).toBe(true);
      expect(a1.report!.markdown.startsWith(path.join(reportsDir, ctx.runId))).toBe(true);
      expect(readFileSync(a1.report!.markdown, "utf8")).toContain("PROVEN");
      await expect(recordApprovalHunt(ctx, killed.c.id, "private-report")).rejects.toThrow(/not proven/);
      const a2 = await recordApprovalHunt(ctx, second!.c.id, "reject");
      expect(a2.report).toBeNull();

      expect(await finishHunt(ctx, { proven: 2, killed: 1, unsure: 0, candidates: 3 })).toEqual({ status: "done" });

      const summary = (await inspectBoard({ runId: ctx.runId, collection: "summary" }, env)) as { rows: unknown[] };
      expect(JSON.stringify(summary)).toContain("proven");
      const runs = await inspectBoard({ collection: "runs" }, env);
      expect(JSON.stringify(runs)).toContain(ctx.runId);
    } finally {
      await cleanupHunt(ctx);
      expect(existsSync(ctx.workDir)).toBe(false);
    }
  });
});
