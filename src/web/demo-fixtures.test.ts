import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { generateText } from "ai";
import { describe, expect, it } from "vitest";
import {
  assertDemoFixturesValid,
  demoCandidates,
  demoModelFactory,
  demoTargetDir,
  fixturesDir,
  JUDGE_OUTPUTS,
  loadDemoDeepsec,
  readRepro,
  reproPath,
  type DemoCase,
} from "../../fixtures/mock-models.js";
import { CandidateBundleSchema, JudgeModelOutputSchema } from "../contracts/index.js";

const CASES: DemoCase[] = ["case1", "case2", "case3"];

function runRepro(c: DemoCase) {
  const r = spawnSync(process.execPath, [reproPath(c), demoTargetDir()], { encoding: "utf8", timeout: 20_000 });
  return { code: r.status, out: r.stdout };
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe("demo fixtures", () => {
  it("deepsec export matches the real schema: FP flagged HIGH, static bug weak, chain missed", () => {
    const findings = loadDemoDeepsec();
    expect(findings).toHaveLength(3);
    const byFile = new Map(findings.map((f) => [f.metadata.filePath, f]));
    expect(byFile.get("src/routes/attachments.js")?.severity).toBe("HIGH");
    expect(byFile.get("src/routes/static.js")?.metadata.confidence).toBe("low");
    expect(byFile.has("src/routes/batch-export.js")).toBe(false);
    expect(byFile.has("src/lib/export-store.js")).toBe(false);
    const raw = readFileSync(path.join(fixturesDir(), "demo-deepsec.json"), "utf8");
    for (const email of raw.match(/[\w.+-]+@[\w.-]+/g) ?? []) expect(email).toMatch(/@example\.invalid$/);
  });

  it("every demo record is schema-valid and the strict bundle rejects worker prose", () => {
    assertDemoFixturesValid();
    const c = demoCandidates().case3;
    const r = CandidateBundleSchema.safeParse({ ...c, reasoning: "I think this is a bug because..." });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain("unrecognized_keys");
  });

  it("candidates carry the repro scripts byte for byte; demo-target holds none", () => {
    const cands = demoCandidates();
    for (const c of CASES) expect(cands[c].repro.files[0]?.content).toBe(readRepro(c));
    for (const file of walk(demoTargetDir())) {
      if (file.includes(`${path.sep}node_modules${path.sep}`)) continue;
      expect(readFileSync(file, "utf8"), file).not.toMatch(/BP_PROVEN|BP_BLOCKED/);
    }
  });

  it.each(CASES)("%s repro gives the same answer 3/3", (c) => {
    const expected = c === "case1" ? "BP_BLOCKED" : "BP_PROVEN";
    for (let i = 0; i < 3; i++) {
      const { code, out } = runRepro(c);
      expect(code, out).toBe(0);
      expect(out).toContain(expected);
      expect(out).not.toContain(c === "case1" ? "BP_PROVEN" : "BP_NOT_PROVEN");
    }
  });

  it("demo-target's own tests pass (node --test)", () => {
    const r = spawnSync(process.execPath, ["--test"], { cwd: demoTargetDir(), encoding: "utf8", timeout: 60_000 });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/(#|ℹ) fail 0/);
  });

  it("scripted verifier returns not-a-bug for case1 and bug for case2/case3", async () => {
    const factory = demoModelFactory();
    const model = factory.model("verifier");
    const verdicts: string[] = [];
    for (const c of CASES) {
      const { text } = await generateText({ model, prompt: `judge ${c}` });
      const out = JudgeModelOutputSchema.parse(JSON.parse(text));
      expect(out).toEqual(JUDGE_OUTPUTS[c]);
      verdicts.push(out.verdict);
    }
    expect(verdicts).toEqual(["not-a-bug", "bug", "bug"]);
  });
});
