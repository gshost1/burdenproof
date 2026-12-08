/**
 * Deterministic finding lint gate G1-G9 (LINT_RULES in src/contracts/schemas.ts).
 * Written for the burdenproof StructuredClaim + Repro
 * shapes. Pure and synchronous: no I/O, no model calls. G1-G8 are hard gates; G9 is a soft
 * warning that never flips `passed`.
 */
import { LIMITS, LintResultSchema, RepoPathSchema, TRUSTED_PRINCIPALS } from "../contracts/schemas.js";
import type { CandidateBundle, LintCheck, LintResult, LintRuleId } from "../contracts/types.js";

export interface LintOptions {
  /**
   * Optional repo line counts at the candidate's SHA (repo-relative path -> number of lines).
   * When given, every G3 chain file must be present in the map and every line must be in range.
   */
  lineCounts?: Readonly<Record<string, number>>;
  /** ISO timestamp for `lintedAt` (injectable for deterministic tests). */
  now?: string;
}

/** Principals whose input crosses a trust boundary; G4 requires them to list normalizers checked. */
export const UNTRUSTED_INPUT_PRINCIPALS = [
  "unauth-network",
  "authenticated-peer",
  "untrusted-repo-content",
  "untrusted-pr-author",
  "other-local-user",
] as const;

const HARD_RULES: readonly LintRuleId[] = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8"];

const VAGUE_CONTROLS_RE =
  /^(?:the\s+)?(?:input|inputs|data|user input|user data|anything|everything|request|the request|payload|stuff|n\/?a|tbd|todo|unknown|some input|various|it|values?|params?|parameters?)\.?$/i;

const NO_GAIN_RE =
  /\b(?:same thing|no new capability|no new privilege|nothing new|already has|already holds|already owns|same token|can already|same access|no additional access)\b/i;

const EXTREME_PRECOND_RE = new RegExp(
  [
    String.raw`requires?\s+(?:root|sudo|admin(?:istrator)?)\b`,
    String.raw`\b(?:as|with)\s+root\b`,
    String.raw`attacker\s+(?:controls?|can\s+(?:edit|modify|write|set|change))\s+(?:the\s+)?(?:config(?:uration)?|env(?:ironment)?|\.env|code|source|admin|server|binary|dependencies)`,
    String.raw`\bmitm\b[^.]*\blocal\s*host\b`,
    String.raw`\bmitm\b[^.]*\b127\.0\.0\.1\b`,
    String.raw`man[\s-]in[\s-]the[\s-]middle[^.]*\blocal\s*host\b`,
    String.raw`ca-issued`,
    String.raw`compromis`,
    String.raw`--no-verify`,
    String.raw`disabl\w*[\s_-]*tls|tls[\s_-]*disabl`,
    String.raw`physical\s+access`,
    String.raw`server-side open redirect`,
  ].join("|"),
  "i",
);

/** `file:line` as in FileLineRefSchema, captured. */
const CHAIN_REF_RE = /^([A-Za-z0-9_./-]+\.[A-Za-z0-9_]+):~?(\d+)$/;

const NETWORK_TOOL_RE = /(?:^|[\s;|&(`$])(?:curl|wget|nc|ncat|netcat|ssh|scp|sftp|telnet|ftp|rsync)(?=$|[\s;|&)`])/i;
const PACKAGE_FETCH_RE = /\b(?:npm\s+(?:i|install|add|ci)|npx\s|pnpm\s+(?:add|install|dlx)|yarn\s+(?:add|install|dlx)|pip3?\s+install|git\s+(?:clone|fetch|pull)|go\s+get|cargo\s+install)\b/i;
const URL_RE = /\b(?:https?|wss?|ftp):\/\/([^\s/'"`<>:)]+|\[[^\]]+\])/gi;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"]);
const HOST_PATH_RE = /(?:\/home\/|\/Users\/|\/etc\/shadow|\/root\/|(?:^|[\s'"`=(])~\/|\/var\/run\/docker\.sock|\/run\/docker\.sock|\/proc\/1\/)/;
const SECRET_RE =
  /(?:process\.env|\bprintenv\b|opencode-go\.key|\/proc\/(?:self|\d+)\/environ|AI_GATEWAY_API_KEY|(?:^|[\s;|&])env\s*(?:$|[;|&])|(?:^|[\s'"`/])\.env\b|\bset\s*\|\s*grep\b|Deno\.env|os\.environ)/;
const DESTRUCTIVE_RE =
  /(?:\brm\s+-[A-Za-z]*[rRf][A-Za-z]*\s+(?:--no-preserve-root\s+)?(?:\/(?!tmp\/)|~|\*|\$HOME|\.\.?(?:\s|$))|\bmkfs\b|\bdd\s+if=|:\(\)\s*\{\s*:\|:&\s*\};:|\b(?:shutdown|reboot|halt|poweroff)\b|\bkill\s+-9\s+-1\b|\bchmod\s+-R\s+\S+\s+\/(?:\s|$)|>\s*\/dev\/sd[a-z])/;

function normText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function clip(text: string): string {
  return text.length <= LIMITS.short ? text : `${text.slice(0, LIMITS.short - 1)}…`;
}

type Check = Omit<LintCheck, "severity">;

const pass = (rule: LintRuleId, detail: string): Check => ({ rule, passed: true, code: `${rule}_OK`, detail: clip(detail) });
const fail = (rule: LintRuleId, code: string, detail: string): Check => ({ rule, passed: false, code, detail: clip(detail) });

function nonLoopbackUrls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_RE)) {
    const host = (m[1] ?? "").toLowerCase();
    if (!LOOPBACK_HOSTS.has(host)) out.push(host);
  }
  return out;
}

// --- rules -------------------------------------------------------------------------------------

function g1(c: CandidateBundle): Check {
  const { principal, controls } = c.claim.attacker;
  if ((TRUSTED_PRINCIPALS as readonly string[]).includes(principal)) {
    return fail("G1", "G1_TRUSTED_PRINCIPAL", `attacker.principal=${principal} is trusted; not an attacker.`);
  }
  const ctl = controls.trim();
  if (ctl.length < 8 || VAGUE_CONTROLS_RE.test(ctl)) {
    return fail("G1", "G1_VAGUE_CONTROLS", "attacker.controls must name the exact field/bytes the attacker sets.");
  }
  return pass("G1", `principal=${principal}`);
}

function g2(c: CandidateBundle): Check {
  const without = normText(c.claim.gain.withoutBug);
  const withBug = normText(c.claim.gain.withBug);
  if (!without || !withBug) return fail("G2", "G2_EMPTY_GAIN", "gain.withoutBug and gain.withBug must both be non-empty.");
  if (without === withBug) return fail("G2", "G2_NO_PRIVILEGE_GAIN", "gain.withBug equals gain.withoutBug (no new capability).");
  if (NO_GAIN_RE.test(c.claim.gain.withBug)) {
    return fail("G2", "G2_NO_PRIVILEGE_GAIN", "gain.withBug says the attacker gains nothing new.");
  }
  return pass("G2", "withBug grants a new capability");
}

function g3(c: CandidateBundle, lineCounts: LintOptions["lineCounts"]): Check {
  const ep = c.claim.entrypoint;
  if (!ep.symbol.trim()) return fail("G3", "G3_MISSING_ENTRYPOINT_SYMBOL", "entrypoint.symbol must name the public entrypoint.");
  const refs: { file: string; line: number }[] = [];
  for (const item of ep.chain) {
    const m = CHAIN_REF_RE.exec(item.trim());
    if (!m || !m[1] || !m[2]) continue;
    if (!RepoPathSchema.safeParse(m[1]).success) continue;
    refs.push({ file: m[1].replace(/^\.\//, ""), line: Number(m[2]) });
  }
  if (refs.length < LIMITS.chainMin) {
    return fail("G3", "G3_SHORT_ENTRYPOINT_CHAIN", `entrypoint.chain needs >= ${LIMITS.chainMin} valid file:line refs (got ${refs.length}).`);
  }
  if (lineCounts) {
    for (const { file, line } of refs) {
      const total = Object.hasOwn(lineCounts, file) ? lineCounts[file] : undefined;
      if (total === undefined) return fail("G3", "G3_MISSING_CHAIN_FILE", `chain file ${file} does not exist at the repo SHA.`);
      if (line < 1 || line > total) return fail("G3", "G3_OUT_OF_RANGE_LINE", `chain ${file}:${line} is out of range (file has ${total} lines).`);
    }
  }
  return pass("G3", `${ep.symbol}: ${refs.length} hops${lineCounts ? " (in range)" : ""}`);
}

function g4(c: CandidateBundle): Check {
  const { principal } = c.claim.attacker;
  if (!(UNTRUSTED_INPUT_PRINCIPALS as readonly string[]).includes(principal)) return pass("G4", `not required for principal=${principal}`);
  const checked = c.claim.entrypoint.normalizersChecked.filter((n) => n.trim().length > 0);
  if (checked.length < 1) {
    return fail("G4", "G4_MISSING_NORMALIZERS", `entrypoint.normalizersChecked must list validators/normalizers checked for principal=${principal}.`);
  }
  return pass("G4", `${checked.length} normalizer(s) checked`);
}

function g5(c: CandidateBundle): Check {
  for (const p of c.claim.preconditions) {
    if (EXTREME_PRECOND_RE.test(p.what)) {
      return fail("G5", "G5_EXTREME_PRECONDITION", `precondition needs a privileged/compromised/insecure setup: ${p.what.slice(0, 120)}`);
    }
  }
  const nonDefault = c.claim.preconditions.filter((p) => !p.isDefault).length;
  if (nonDefault >= 2) return fail("G5", "G5_TOO_MANY_NON_DEFAULT_PRECONDITIONS", `${nonDefault} non-default preconditions (max 1).`);
  return pass("G5", `${nonDefault} non-default precondition(s)`);
}

function g6(c: CandidateBundle): Check {
  if (c.claim.intent.verdict === "intended") return fail("G6", "G6_INTENDED_BEHAVIOR", "intent.verdict is intended.");
  if (c.claim.dup.result !== "none-found") return fail("G6", "G6_DUPLICATE_OR_WONTFIX", `dup.result=${c.claim.dup.result}.`);
  const ids = new Set(c.claim.dup.identifiers.map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (ids.size < 2) return fail("G6", "G6_MISSING_DUP_IDENTIFIERS", `dup.identifiers needs >= 2 distinct searched terms (got ${ids.size}).`);
  return pass("G6", `${ids.size} dup identifiers searched`);
}

const REPRO_DIR = "/tmp/bp-repro";
const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Repro commands run with cwd = repo root while repro files land under /tmp/bp-repro, so
 * `node repro.mjs` silently runs nothing. Returns the first file the command names relatively
 * (unless the command changes into the repro dir first).
 */
export function relativeReproRef(command: string, files: readonly { path: string }[]): string | null {
  if (new RegExp(`\\bcd\\s+["']?${escapeRe(REPRO_DIR)}`).test(command)) return null;
  for (const f of files) {
    const p = f.path.replace(/^\.\//, "");
    const re = new RegExp(`(^|[\\s"'=:(])(\\./)?${escapeRe(p)}(?=$|[\\s"';|&)])`);
    if (re.test(command)) return p;
  }
  return null;
}

function g7(c: CandidateBundle): Check {
  const { command, files, expect } = c.repro;
  if (!command.trim()) return fail("G7", "G7_EMPTY_COMMAND", "repro.command is empty.");
  if (expect.kind === "stdout-includes" && expect.text.replace(/\s+/g, "").length < 4) {
    return fail("G7", "G7_WEAK_EXPECTATION", "stdout-includes expectation must be a distinctive marker (>= 4 non-space chars).");
  }
  for (const f of files) {
    if (!RepoPathSchema.safeParse(f.path).success) return fail("G7", "G7_BAD_REPRO_PATH", `repro file path is not repo-relative: ${f.path.slice(0, 120)}`);
  }
  const relative = relativeReproRef(command, files);
  if (relative) {
    return fail("G7", "G7_RELATIVE_REPRO_PATH", `command names repro file ${relative} relative to the repo root (the cwd); use ${REPRO_DIR}/${relative}.`);
  }
  const surfaces: { label: string; text: string }[] = [
    { label: "command", text: command },
    ...files.map((f) => ({ label: `file ${f.path}`, text: f.content })),
  ];
  for (const { label, text } of surfaces) {
    if (NETWORK_TOOL_RE.test(text) || PACKAGE_FETCH_RE.test(text)) return fail("G7", "G7_NETWORK", `${label} uses a network tool or package fetch.`);
    const remote = nonLoopbackUrls(text);
    if (remote.length) return fail("G7", "G7_NETWORK", `${label} references a non-loopback URL host (${remote[0]?.slice(0, 80)}).`);
    if (HOST_PATH_RE.test(text)) return fail("G7", "G7_HOST_PATH", `${label} references a host path.`);
    if (SECRET_RE.test(text)) return fail("G7", "G7_SECRET_ACCESS", `${label} reads environment variables or secret files.`);
    if (DESTRUCTIVE_RE.test(text)) return fail("G7", "G7_DESTRUCTIVE", `${label} contains a destructive command.`);
  }
  return pass("G7", `self-contained repro, expect ${expect.kind}`);
}

function g8(c: CandidateBundle): Check {
  if (c.claim.impactClass === "hardening") return fail("G8", "G8_HARDENING_ONLY", "impactClass=hardening is not a security impact.");
  return pass("G8", `impactClass=${c.claim.impactClass}`);
}

function g9(c: CandidateBundle): Check {
  if (c.claim.entrypoint.testDrivesEntrypoint !== true) {
    return fail("G9", "G9_HELPER_ONLY_TEST", "repro drives a helper, not the public entrypoint (soft warning).");
  }
  return pass("G9", "repro drives the public entrypoint");
}

// --- public API --------------------------------------------------------------------------------

/** Runs G1-G9 against a schema-valid candidate. `passed` = every hard rule (G1-G8) passed. */
export function lintCandidate(candidate: CandidateBundle, opts: LintOptions = {}): LintResult {
  const raw: Check[] = [
    g1(candidate),
    g2(candidate),
    g3(candidate, opts.lineCounts),
    g4(candidate),
    g5(candidate),
    g6(candidate),
    g7(candidate),
    g8(candidate),
    g9(candidate),
  ];
  const checks: LintCheck[] = raw.map((c) => ({ ...c, severity: HARD_RULES.includes(c.rule) ? "hard" : "soft" }));
  const passed = checks.every((c) => c.severity === "soft" || c.passed);
  return LintResultSchema.parse({
    candidateId: candidate.id,
    passed,
    checks,
    lintedAt: opts.now ?? new Date().toISOString(),
  });
}

/** Hard-rule failures, for compact display/events. */
export function failedRules(result: LintResult): LintRuleId[] {
  return result.checks.filter((c) => !c.passed && c.severity === "hard").map((c) => c.rule);
}

/** Soft warnings (G9). */
export function lintWarnings(result: LintResult): LintCheck[] {
  return result.checks.filter((c) => !c.passed && c.severity === "soft");
}

/** Counts lines the way the gate expects (a trailing newline does not add a line). */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}
