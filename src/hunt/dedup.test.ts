import { describe, expect, it } from "vitest";
import type { CandidateBundle, VerdictRecord } from "../contracts/types.js";
import { DEFAULT_TEST_CAPS, makeCandidate, MemoryBoard } from "../testing/mocks.js";
import { buildState } from "../web/state.js";
import { dedupeProvenBySink, normalizeRepoPath, SINK_LINE_WINDOW, sameSink, sinkKey, sinkOf } from "./dedup.js";
import { approvalRequest, withDuplicates } from "./pipeline.js";

type Claim = CandidateBundle["claim"];

function cand(id: string, createdAt: string, chain: string[], claim: Partial<Claim> = {}): CandidateBundle {
  const base = makeCandidate();
  return { ...base, id, createdAt, claim: { ...base.claim, ...claim, entrypoint: { ...base.claim.entrypoint, chain } } };
}

const verdict = (candidateId: string, outcome: VerdictRecord["outcome"]) => ({ candidateId, outcome });

// Shape of the Step 2 live duplicate: two one-surface intents proved the same two-file bug, with
// different entry hops and sink lines one apart.
const A = cand("cand_a", "2026-12-08T04:38:00.000Z", ["src/routes/batch-export.js:24", "src/routes/batch-export.js:40", "src/lib/export-store.js:47"]);
const B = cand("cand_b", "2026-12-08T04:39:00.000Z", ["src/routes/batch-export.js:24", "src/lib/export-store.js:14", "./src/lib/export-store.js:~46"]);
const OTHER = cand("cand_c", "2026-12-08T04:37:00.000Z", ["src/server.js:22", "src/routes/static.js:23"]);

describe("sinkOf / normalizeRepoPath", () => {
  it("takes the last chain hop, normalizing path and the ~ approximate-line marker", () => {
    expect(sinkOf(B.claim)).toEqual({ path: "src/lib/export-store.js", line: 46 });
    expect(sinkKey(A.claim)).toBe("path-traversal@src/lib/export-store.js:47");
  });

  it("normalizes separators, ./ and duplicate slashes", () => {
    expect(normalizeRepoPath("./src//lib/./x.js")).toBe("src/lib/x.js");
    expect(normalizeRepoPath("src\\lib\\x.js")).toBe("src/lib/x.js");
    expect(normalizeRepoPath("/src/x.js")).toBe("src/x.js");
  });

  it("falls back to the last affected location when the chain hop does not parse", () => {
    const c = cand("cand_x", "2026-12-08T00:00:00.000Z", ["not-a-hop"], { affected: [{ path: "src/a.js", lines: [3, 9] }] });
    expect(sinkOf(c.claim)).toEqual({ path: "src/a.js", line: 9 });
  });
});

describe("sameSink", () => {
  it("matches same vulnClass + file within the line window", () => {
    expect(sameSink(A.claim, B.claim)).toBe(true);
    const far = cand("cand_far", "2026-12-08T00:00:00.000Z", ["src/x.js:1", `src/lib/export-store.js:${47 + SINK_LINE_WINDOW + 1}`]);
    expect(sameSink(A.claim, far.claim)).toBe(false);
  });

  it("never merges different vulnClasses or files", () => {
    const ssrf = cand("cand_s", "2026-12-08T00:00:00.000Z", A.claim.entrypoint.chain, { vulnClass: "ssrf" });
    expect(sameSink(A.claim, ssrf.claim)).toBe(false);
    expect(sameSink(A.claim, OTHER.claim)).toBe(false);
  });
});

describe("dedupeProvenBySink", () => {
  it("folds the later proven candidate for the same sink into the earliest one", () => {
    const r = dedupeProvenBySink([B, OTHER, A], [verdict("cand_a", "proven"), verdict("cand_b", "proven"), verdict("cand_c", "proven")]);
    expect(r.uniqueProven).toBe(2);
    expect(r.duplicateOf).toEqual({ cand_b: "cand_a" });
    expect(r.groups).toEqual([
      { sink: "path-traversal@src/routes/static.js:23", canonical: "cand_c", duplicates: [] },
      { sink: "path-traversal@src/lib/export-store.js:47", canonical: "cand_a", duplicates: ["cand_b"] },
    ]);
  });

  it("ignores killed, unsure and unverified candidates", () => {
    const r = dedupeProvenBySink([A, B, OTHER], [verdict("cand_a", "proven"), verdict("cand_b", "killed")]);
    expect(r).toEqual({ groups: [{ sink: sinkKey(A.claim), canonical: "cand_a", duplicates: [] }], duplicateOf: {}, uniqueProven: 1 });
  });

  it("is transitive and order-independent (chain of near sinks collapses to the earliest)", () => {
    const c1 = cand("cand_1", "2026-12-08T00:00:01.000Z", ["a.js:1", "src/s.js:10"]);
    const c2 = cand("cand_2", "2026-12-08T00:00:02.000Z", ["a.js:1", "src/s.js:15"]);
    const c3 = cand("cand_3", "2026-12-08T00:00:03.000Z", ["a.js:1", "src/s.js:20"]); // 10 from c1, 5 from c2
    const vs = ["cand_1", "cand_2", "cand_3"].map((id) => verdict(id, "proven" as const));
    const fwd = dedupeProvenBySink([c1, c2, c3], vs);
    const rev = dedupeProvenBySink([c3, c2, c1], [...vs].reverse());
    expect(fwd).toEqual(rev);
    expect(fwd.groups).toEqual([{ sink: "path-traversal@src/s.js:10", canonical: "cand_1", duplicates: ["cand_2", "cand_3"] }]);
  });

  it("breaks createdAt ties by id", () => {
    const x = cand("cand_y", "2026-12-08T00:00:00.000Z", A.claim.entrypoint.chain);
    const y = cand("cand_x", "2026-12-08T00:00:00.000Z", B.claim.entrypoint.chain);
    expect(dedupeProvenBySink([x, y], [verdict("cand_x", "proven"), verdict("cand_y", "proven")]).duplicateOf).toEqual({ cand_y: "cand_x" });
  });

  it("returns an empty result with nothing proven", () => {
    expect(dedupeProvenBySink([], [])).toEqual({ groups: [], duplicateOf: {}, uniqueProven: 0 });
  });
});

describe("withDuplicates", () => {
  const v = { exec: { matchedCount: 3, required: 3 }, judge: { verdict: "bug", reason: "r" } } as unknown as VerdictRecord;
  it("leaves the approval untouched without duplicates and lists them otherwise", () => {
    const base = approvalRequest(A, v);
    expect(withDuplicates(base, [])).toBe(base);
    const merged = withDuplicates(base, ["cand_b"]);
    expect(merged.title).toBe(base.title);
    expect(merged.reportLabel).toBe(base.reportLabel);
    expect(merged.prompt).toContain("Same sink also proven by 1 duplicate candidate(s): cand_b");
  });
});

describe("web state marks duplicates without hiding them", () => {
  it("keeps every finding, sets duplicateOf and counts unique proven", async () => {
    const board = new MemoryBoard("run-20261208-000000-abcdef", DEFAULT_TEST_CAPS);
    const runId = board.runId;
    for (const c of [A, B, OTHER]) await board.put("candidates", { ...c, runId }, `t:${c.id}`);
    const mk = (cid: string, outcome: VerdictRecord["outcome"]): VerdictRecord => ({
      id: `verd_${cid.slice(5)}`,
      runId,
      candidateId: cid,
      lint: { candidateId: cid, passed: true, checks: [], lintedAt: "2026-12-08T05:00:00.000Z" },
      outcome,
      createdAt: "2026-12-08T05:00:00.000Z",
    });
    await board.put("verdicts", mk("cand_a", "proven"), "t:va");
    await board.put("verdicts", mk("cand_b", "proven"), "t:vb");
    await board.put("verdicts", mk("cand_c", "killed"), "t:vc");
    const s = await buildState(board, {}, []);
    expect(s.findings).toHaveLength(3);
    expect(s.findings.find((f) => f.id === "cand_b")?.duplicateOf).toBe("cand_a");
    expect(s.findings.find((f) => f.id === "cand_a")?.duplicateOf).toBeNull();
    expect(s.counts).toMatchObject({ proven: 2, uniqueProven: 1, duplicates: 1, killed: 1 });
  });
});
