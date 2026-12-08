/**
 * Private report for an approved, proven finding: Markdown for a human plus the raw JSON
 * (candidate + verdict). Written only under the local reports dir (`.burdenproof/`, gitignored);
 * nothing is sent anywhere.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CandidateBundle, RunId, VerdictRecord } from "../contracts/types.js";

const fence = (text: string) => {
  const ticks = text.includes("```") ? "````" : "```";
  return `${ticks}\n${text}\n${ticks}`;
};

const loc = (l: { path: string; lines?: [number, number] | undefined }) => (l.lines ? `${l.path}:${l.lines[0]}-${l.lines[1]}` : l.path);

export function renderReportMarkdown(candidate: CandidateBundle, verdict: VerdictRecord): string {
  const c = candidate.claim;
  const exec = verdict.exec;
  const judge = verdict.judge;
  const lines = [
    `# ${c.title}`,
    "",
    `- Repo: \`${candidate.repo.slug}@${candidate.repo.sha}\``,
    `- Outcome: **${verdict.outcome}**${exec ? ` (repro ${exec.matchedCount}/${exec.required} on ${exec.backend})` : ""}${judge ? `, judge: ${judge.verdict} (${judge.model})` : ""}`,
    `- Severity: ${c.severity} · class: ${c.vulnClass} · impact: ${c.impactClass}`,
    `- Run: \`${candidate.runId}\` · candidate: \`${candidate.id}\``,
    "",
    "## Attacker and gain",
    "",
    `- Principal: ${c.attacker.principal}`,
    `- Controls: ${c.attacker.controls}`,
    `- Without the bug: ${c.gain.withoutBug}`,
    `- With the bug: ${c.gain.withBug}`,
    "",
    "## Path",
    "",
    `Entry: \`${c.entrypoint.symbol}\``,
    "",
    ...c.entrypoint.chain.map((h, i) => `${i + 1}. \`${h}\``),
    "",
    "Affected:",
    "",
    ...c.affected.map((a) => `- \`${loc(a)}\``),
    "",
    ...(c.preconditions.length ? ["Preconditions:", "", ...c.preconditions.map((p) => `- ${p.what}${p.isDefault ? " (default)" : ""}`), ""] : []),
    "## Reproduction",
    "",
    `Command (repo root, offline sandbox): \`${candidate.repro.command}\``,
    "",
    `Expect: ${candidate.repro.expect.kind === "exit-code" ? `exit code ${candidate.repro.expect.code}` : `stdout includes \`${candidate.repro.expect.text}\``}`,
    "",
    ...candidate.repro.files.flatMap((f) => [`\`/tmp/bp-repro/${f.path}\`:`, "", fence(f.content), ""]),
    ...(exec
      ? [
          "## Execution",
          "",
          ...exec.runs.map((r) => `- attempt ${r.attempt}: exit=${r.exitCode ?? "killed"} matched=${r.matched} ${r.durationMs}ms${r.timedOut ? " (timed out)" : ""}`),
          "",
        ]
      : []),
    ...(judge
      ? ["## Cold-room verifier", "", `Strongest not-a-bug argument: ${judge.notABugArgument}`, "", ...(judge.rebuttal ? [`Rebuttal: ${judge.rebuttal}`, ""] : []), `Verdict: **${judge.verdict}**: ${judge.reason}`, ""]
      : []),
    "## Evidence",
    "",
    ...candidate.evidence.flatMap((e) => [`\`${loc(e.location)}\`:`, "", fence(e.quote), ""]),
    "---",
    "Private: generated locally by burdenproof. Do not publish before coordinated disclosure.",
    "",
  ];
  return lines.join("\n");
}

/** Writes `<dir>/<runId>/<candidateId>.{md,json}` and returns both paths. */
export function writePrivateReport(reportsDir: string, runId: RunId, candidate: CandidateBundle, verdict: VerdictRecord): { markdown: string; json: string } {
  const dir = join(resolve(reportsDir), runId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const markdown = join(dir, `${candidate.id}.md`);
  const json = join(dir, `${candidate.id}.json`);
  writeFileSync(markdown, renderReportMarkdown(candidate, verdict), { mode: 0o600 });
  writeFileSync(json, `${JSON.stringify({ candidate, verdict }, null, 2)}\n`, { mode: 0o600 });
  return { markdown, json };
}
