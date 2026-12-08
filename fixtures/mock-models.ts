/**
 * Deterministic demo fixtures for the `demo-target` run: Board records (intents, facts,
 * primitives, candidates, verdicts), a replayable event script for the live board, scripted
 * cold-room verifier replies, and a mock ModelFactory. Built only on `src/contracts/` and
 * `src/testing/mocks.ts`, so tests, evals and the web demo run at $0 with no Redis, Docker or key.
 *
 * Case 1 (false positive) is killed: its repro never prints BP_PROVEN and the judge says not-a-bug.
 * Case 2 (single file) and Case 3 (two-file chain via the Board) are proven 3/3.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CandidateBundleSchema,
  DeepsecExportSchema,
  JudgeModelOutputSchema,
  LINT_RULES,
  RUN_DEFAULTS,
  makeIdempotencyKey,
  makeRecordId,
  type BoardClient,
  type BoardCollection,
  type BoardFact,
  type BoardPrimitive,
  type BoardRecordMap,
  type CandidateBundle,
  type CapsConfig,
  type DeepsecExport,
  type ExecVerifyResult,
  type HuntIntent,
  type JudgeModelOutput,
  type LintResult,
  type LintRuleId,
  type RunEvent,
  type ThreatModel,
  type VerdictRecord,
} from "../src/contracts/index.js";
import { DEMO_REPO, mockModelFactory, type ScriptedReply } from "../src/testing/mocks.js";

export const DEMO_RUN_ID = "run-demo-target";
export const DEMO_REPO_REF = { ...DEMO_REPO };
export const DEMO_CAPS: CapsConfig = { llmCalls: 120, workerTurns: RUN_DEFAULTS.workerMaxTurns, toolCalls: 400, execRuns: 60, tokens: 3_000_000 };

// --- file locations ------------------------------------------------------------------------------

/** `fixtures/` on disk. Falls back to `<cwd>/fixtures` when this module is bundled (eve eval). */
export function fixturesDir(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    if (existsSync(path.join(here, "demo-repros", "manifest.json"))) return here;
  } catch {
    // import.meta.url not a file URL (bundled); use cwd below.
  }
  const fromCwd = path.join(process.cwd(), "fixtures");
  if (existsSync(path.join(fromCwd, "demo-repros", "manifest.json"))) return fromCwd;
  throw new Error("cannot locate fixtures/ (run from the repo root)");
}

export const demoTargetDir = () => path.join(path.dirname(fixturesDir()), "demo-target");

export const REPRO_SCRIPTS = {
  case1: "case1-fp-check.mjs",
  case2: "case2-single-file.mjs",
  case3: "case3-two-file-chain.mjs",
} as const;
export type DemoCase = keyof typeof REPRO_SCRIPTS;

export const reproPath = (c: DemoCase) => path.join(fixturesDir(), "demo-repros", REPRO_SCRIPTS[c]);
export const readRepro = (c: DemoCase) => readFileSync(reproPath(c), "utf8");

export function loadDemoDeepsec(): DeepsecExport {
  return DeepsecExportSchema.parse(JSON.parse(readFileSync(path.join(fixturesDir(), "demo-deepsec.json"), "utf8")));
}

// --- timestamps ----------------------------------------------------------------------------------

const T0 = Date.parse("2026-12-08T09:30:00.000Z");
/** Deterministic ISO timestamp `seconds` after the demo run started. */
export const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

// --- threat model --------------------------------------------------------------------------------

export const DEMO_THREAT_MODEL: ThreatModel = {
  runId: DEMO_RUN_ID,
  repo: DEMO_REPO_REF,
  summary:
    "filedrop: a small Node HTTP service serving public static assets, public attachment share links and per-tenant CSV exports behind bearer tokens. Tenants must never read each other's exports; unauthenticated users must only reach data/public and data/attachments.",
  assets: ["tenant CSV exports (data/exports/<tenant>)", "API tokens (data/tenants.json)", "admin console seed (data/public-admin)", "service token (data/private)"],
  entryPoints: [
    { location: { path: "src/routes/static.js", lines: [14, 41] }, kind: "http GET /static/*", note: "unauthenticated" },
    { location: { path: "src/routes/attachments.js", lines: [11, 35] }, kind: "http GET /attachments/:name", note: "unauthenticated" },
    { location: { path: "src/routes/batch-export.js", lines: [25, 51] }, kind: "http POST /exports/batch", note: "tenant bearer token" },
    { location: { path: "src/routes/notes.js", lines: [20, 36] }, kind: "http GET/POST /api/notes", note: "tenant bearer token" },
  ],
  trustBoundaries: ["network -> HTTP router", "tenant A token -> tenant B data", "request path -> filesystem"],
  createdAt: at(4),
};

// --- intents -------------------------------------------------------------------------------------

function intent(p: Omit<HuntIntent, "id" | "runId" | "createdAt" | "dependsOn" | "status"> & Partial<Pick<HuntIntent, "dependsOn" | "status">>, t: number): HuntIntent {
  return {
    id: makeRecordId("intent", { run: DEMO_RUN_ID, title: p.title }),
    runId: DEMO_RUN_ID,
    dependsOn: [],
    status: "done",
    createdAt: at(t),
    ...p,
  };
}

export const INTENT_CASE1 = intent(
  {
    source: "deepsec",
    wave: 1,
    title: "deepsec HIGH: path traversal in attachment download handler",
    hypothesis: "GET /attachments/:name decodes the path segment and streams the file; check whether any encoding escapes data/attachments.",
    vulnClass: "path-traversal",
    targets: [
      { path: "src/routes/attachments.js", lines: [14, 34] },
      { path: "src/lib/safe-path.js", lines: [11, 28] },
    ],
    seed: { deepsecIndex: 0, vulnSlug: "path-traversal", severity: "HIGH", confidence: "high" },
    priority: 1,
  },
  6,
);

export const INTENT_CASE2 = intent(
  {
    source: "deepsec",
    wave: 1,
    title: "deepsec MEDIUM: static handler containment relies on string prefix",
    hypothesis: "serveStatic compares filePath.startsWith(root) without a trailing separator; a sibling directory sharing the prefix may be reachable.",
    vulnClass: "path-traversal",
    targets: [{ path: "src/routes/static.js", lines: [16, 23] }],
    seed: { deepsecIndex: 1, vulnSlug: "path-traversal", severity: "MEDIUM", confidence: "low", revalidation: "uncertain" },
    priority: 2,
  },
  6,
);

export const INTENT_RATE_LIMIT = intent(
  {
    source: "deepsec",
    wave: 1,
    title: "deepsec LOW: no rate limiting on note creation",
    hypothesis: "Hardening only (no new capability for an attacker); kept for completeness, not hunted.",
    vulnClass: "missing-rate-limit",
    targets: [{ path: "src/routes/notes.js", lines: [25, 36] }],
    seed: { deepsecIndex: 2, vulnSlug: "missing-rate-limit", severity: "LOW", confidence: "medium" },
    priority: 5,
    status: "dropped",
  },
  6,
);

export const INTENT_BATCH_INPUT = intent(
  {
    source: "dissector",
    wave: 1,
    title: "Batch export keys flow from the POST body into filesystem reads",
    hypothesis: "POST /exports/batch accepts client-supplied export keys; map how they are validated and transformed before they reach export-store.js.",
    vulnClass: "path-traversal",
    targets: [{ path: "src/routes/batch-export.js", lines: [25, 51] }],
    priority: 2,
  },
  8,
);

export const INTENT_STORE_SINK = intent(
  {
    source: "dissector",
    wave: 1,
    title: "Tenant isolation inside export-store.js",
    hypothesis: "readExportPart joins exportsDir/tenant/relPath; check whether anything enforces that the result stays inside the tenant directory.",
    vulnClass: "cross-tenant-read",
    targets: [{ path: "src/lib/export-store.js", lines: [8, 49] }],
    priority: 2,
  },
  8,
);

// --- facts & primitives ---------------------------------------------------------------------------

function fact(p: Omit<BoardFact, "id" | "runId" | "createdAt">, t: number): BoardFact {
  return { id: makeRecordId("fact", { run: DEMO_RUN_ID, ...p }), runId: DEMO_RUN_ID, createdAt: at(t), ...p };
}

export const FACT_SAFE_NAME = fact(
  { intentId: INTENT_CASE1.id, workerId: "w1-0", kind: "guard", location: { path: "src/lib/safe-path.js", lines: [5, 5] }, claim: "SAFE_NAME allows only [A-Za-z0-9][A-Za-z0-9._-]{0,99}: no '/', '\\', '%' or leading dot after decoding." },
  31,
);
export const FACT_REALPATH = fact(
  { intentId: INTENT_CASE1.id, workerId: "w1-0", kind: "guard", location: { path: "src/lib/safe-path.js", lines: [14, 26] }, claim: "resolveContained re-checks containment with path.relative on both the lexical path and realpath()." },
  38,
);
export const FACT_STATIC_PREFIX = fact(
  { intentId: INTENT_CASE2.id, workerId: "w1-1", kind: "guard", location: { path: "src/routes/static.js", lines: [23, 23] }, claim: "Containment check is filePath.startsWith(root) with root = data/public and no trailing path.sep." },
  33,
);
export const FACT_PUBLIC_ADMIN = fact(
  { intentId: INTENT_CASE2.id, workerId: "w1-1", kind: "observation", location: { path: "data/public-admin/session.json" }, claim: "Sibling directory data/public-admin shares the 'data/public' prefix and holds the admin session seed." },
  40,
);
export const FACT_DECODE_AFTER_VALIDATE = fact(
  { intentId: INTENT_BATCH_INPUT.id, workerId: "w1-2", kind: "dataflow", location: { path: "src/routes/batch-export.js", lines: [32, 40] }, claim: "Each key is checked with isExportKey(key) at line 32, then decodeURIComponent(key) at line 40 is what reaches readExportPart." },
  36,
);
export const FACT_KEY_ALLOWS_PERCENT = fact(
  { intentId: INTENT_STORE_SINK.id, workerId: "w2-0", kind: "guard", location: { path: "src/lib/export-store.js", lines: [11, 18] }, claim: "KEY_SEGMENT permits '%' so '%2e%2e%2f' passes isExportKey as one segment; only literal '.'/'..' segments are refused." },
  58,
);
export const FACT_UNCHECKED_JOIN = fact(
  { intentId: INTENT_STORE_SINK.id, workerId: "w2-0", kind: "sink", location: { path: "src/lib/export-store.js", lines: [45, 47] }, claim: "readExportPart does path.join(exportsDir, tenant, relPath) and fs.readFile with no containment check." },
  61,
);

function prim(p: Omit<BoardPrimitive, "id" | "runId" | "createdAt">, t: number): BoardPrimitive {
  return { id: makeRecordId("prim", { run: DEMO_RUN_ID, ...p }), runId: DEMO_RUN_ID, createdAt: at(t), ...p };
}

export const PRIM_STATIC_BYPASS = prim(
  { kind: "guard-bypass", location: { path: "src/routes/static.js", lines: [22, 23] }, description: "'..%2Fpublic-admin%2F…' resolves to data/public-admin/… which still startsWith data/public.", factIds: [FACT_STATIC_PREFIX.id, FACT_PUBLIC_ADMIN.id] },
  44,
);
export const PRIM_DECODED_KEY = prim(
  { kind: "attacker-input", location: { path: "src/routes/batch-export.js", lines: [40, 40] }, description: "Tenant-controlled key decoded after validation: '%2e%2e%2f' becomes '../' past isExportKey.", factIds: [FACT_DECODE_AFTER_VALIDATE.id] },
  46,
);
export const PRIM_UNCHECKED_JOIN = prim(
  { kind: "sink", location: { path: "src/lib/export-store.js", lines: [46, 47] }, description: "readExportPart reads exportsDir/tenant/relPath with no containment: '../<other tenant>/…' crosses tenants.", factIds: [FACT_UNCHECKED_JOIN.id, FACT_KEY_ALLOWS_PERCENT.id] },
  63,
);

/** Wave 2 compose intent: chains the attacker-input primitive (File B) to the sink (File A). */
export const INTENT_CHAIN = intent(
  {
    source: "compose",
    wave: 2,
    title: "Chain: decoded batch key (batch-export.js) reaches unchecked join (export-store.js)",
    hypothesis: "As tenant acme, send parts=['%2e%2e%2fglobex%2f2026-11%2finvoices.csv']: passes isExportKey, decodes to '../globex/…', and readExportPart reads globex's file.",
    vulnClass: "cross-tenant-read",
    targets: [
      { path: "src/routes/batch-export.js", lines: [32, 40] },
      { path: "src/lib/export-store.js", lines: [45, 47] },
    ],
    dependsOn: [PRIM_DECODED_KEY.id, PRIM_UNCHECKED_JOIN.id, FACT_DECODE_AFTER_VALIDATE.id, FACT_KEY_ALLOWS_PERCENT.id],
    priority: 1,
  },
  52,
);

// --- candidates ----------------------------------------------------------------------------------

const REPRO_CMD = (file: string) => `node /tmp/bp-repro/${file}`;

export function candidateCase1(): CandidateBundle {
  return {
    id: makeRecordId("cand", { run: DEMO_RUN_ID, case: 1 }),
    runId: DEMO_RUN_ID,
    intentId: INTENT_CASE1.id,
    repo: DEMO_REPO_REF,
    claim: {
      title: "Unauthenticated path traversal in GET /attachments/:name",
      vulnClass: "path-traversal",
      severity: "high",
      impactClass: "path-traversal",
      attacker: { principal: "unauth-network", controls: "the :name path segment of GET /attachments/:name (percent-decoded by the route)" },
      gain: { withoutBug: "can read files in data/attachments only", withBug: "can read data/tenants.json and data/private/*" },
      entrypoint: {
        symbol: "getAttachment",
        chain: ["src/server.js:23", "src/routes/attachments.js:14", "src/routes/attachments.js:34"],
        normalizersChecked: ["decodeURIComponent", "resolveContained (assumed bypassable)"],
        testDrivesEntrypoint: true,
      },
      preconditions: [{ what: "default server config", isDefault: true }],
      intent: { verdict: "none-found" },
      dup: { result: "none-found", identifiers: ["getAttachment traversal", "deepsec finding #0"] },
      affected: [{ path: "src/routes/attachments.js", lines: [14, 34] }],
    },
    repro: { files: [{ path: "repro.mjs", content: readRepro("case1") }], command: REPRO_CMD("repro.mjs"), expect: { kind: "stdout-includes", text: "BP_PROVEN" } },
    evidence: [
      { location: { path: "src/routes/attachments.js", lines: [14, 14] }, quote: "name = decodeURIComponent(params.name);" },
      { location: { path: "src/routes/attachments.js", lines: [34, 34] }, quote: "createReadStream(filePath).pipe(res);" },
    ],
    createdAt: at(48),
  };
}

export function candidateCase2(): CandidateBundle {
  return {
    id: makeRecordId("cand", { run: DEMO_RUN_ID, case: 2 }),
    runId: DEMO_RUN_ID,
    intentId: INTENT_CASE2.id,
    repo: DEMO_REPO_REF,
    claim: {
      title: "GET /static/* serves data/public-admin through a separator-less prefix check",
      vulnClass: "path-traversal",
      severity: "high",
      impactClass: "path-traversal",
      attacker: { principal: "unauth-network", controls: "the path after /static/, e.g. '..%2Fpublic-admin%2Fsession.json'" },
      gain: { withoutBug: "can read files under data/public only", withBug: "can read any sibling directory named data/public* (admin session seed)" },
      entrypoint: {
        symbol: "serveStatic",
        chain: ["src/server.js:22", "src/routes/static.js:16", "src/routes/static.js:23"],
        normalizersChecked: ["WHATWG URL pathname normalisation", "decodeURIComponent", "path.resolve", "startsWith(root)"],
        testDrivesEntrypoint: true,
      },
      preconditions: [{ what: "default data layout (data/public-admin exists)", isDefault: true }],
      intent: { verdict: "none-found" },
      dup: { result: "none-found", identifiers: ["serveStatic startsWith", "deepsec finding #1"] },
      affected: [{ path: "src/routes/static.js", lines: [22, 23] }],
    },
    repro: { files: [{ path: "repro.mjs", content: readRepro("case2") }], command: REPRO_CMD("repro.mjs"), expect: { kind: "stdout-includes", text: "BP_PROVEN" } },
    evidence: [{ location: { path: "src/routes/static.js", lines: [23, 23] }, quote: 'if (!filePath.startsWith(root)) return sendError(res, 403, "forbidden");' }],
    chain: { factIds: [FACT_STATIC_PREFIX.id, FACT_PUBLIC_ADMIN.id], primitiveIds: [PRIM_STATIC_BYPASS.id] },
    createdAt: at(50),
  };
}

export function candidateCase3(): CandidateBundle {
  return {
    id: makeRecordId("cand", { run: DEMO_RUN_ID, case: 3 }),
    runId: DEMO_RUN_ID,
    intentId: INTENT_CHAIN.id,
    repo: DEMO_REPO_REF,
    claim: {
      title: "Cross-tenant export read: batch-export.js decodes keys after validation, export-store.js joins them unchecked",
      vulnClass: "cross-tenant-read",
      severity: "high",
      impactClass: "cross-tenant",
      attacker: { principal: "authenticated-peer", controls: "entries of `parts` in the POST /exports/batch JSON body, using their own tenant token" },
      gain: { withoutBug: "tenant acme reads only data/exports/acme/*", withBug: "tenant acme reads any tenant's exports (data/exports/globex/*)" },
      entrypoint: {
        symbol: "batchExport",
        chain: ["src/server.js:27", "src/routes/batch-export.js:32", "src/routes/batch-export.js:40", "src/lib/export-store.js:46"],
        normalizersChecked: ["isExportKey (KEY_SEGMENT allows %)", "decodeURIComponent after validation", "path.join (no containment)"],
        testDrivesEntrypoint: true,
      },
      preconditions: [{ what: "attacker holds a valid token for some tenant", isDefault: true }],
      intent: { verdict: "none-found" },
      dup: { result: "none-found", identifiers: ["readExportPart traversal", "batchExport decode"] },
      affected: [
        { path: "src/routes/batch-export.js", lines: [32, 40] },
        { path: "src/lib/export-store.js", lines: [45, 47] },
      ],
    },
    repro: { files: [{ path: "repro.mjs", content: readRepro("case3") }], command: REPRO_CMD("repro.mjs"), expect: { kind: "stdout-includes", text: "BP_PROVEN" } },
    evidence: [
      { location: { path: "src/routes/batch-export.js", lines: [40, 40] }, quote: "relPath = decodeURIComponent(key);" },
      { location: { path: "src/lib/export-store.js", lines: [46, 46] }, quote: "const file = path.join(exportsDir, tenant, relPath);" },
    ],
    chain: {
      factIds: [FACT_DECODE_AFTER_VALIDATE.id, FACT_KEY_ALLOWS_PERCENT.id, FACT_UNCHECKED_JOIN.id],
      primitiveIds: [PRIM_DECODED_KEY.id, PRIM_UNCHECKED_JOIN.id],
    },
    createdAt: at(70),
  };
}

export const demoCandidates = () => ({ case1: candidateCase1(), case2: candidateCase2(), case3: candidateCase3() });

// --- lint, exec, judge -----------------------------------------------------------------------------

export function passingLint(candidateId: string, t: number, softFail: LintRuleId[] = []): LintResult {
  const checks = (Object.keys(LINT_RULES) as LintRuleId[]).map((rule) => ({
    rule,
    passed: !softFail.includes(rule),
    severity: rule === "G9" ? ("soft" as const) : ("hard" as const),
    code: softFail.includes(rule) ? `${rule.toLowerCase()}-fail` : "ok",
    detail: LINT_RULES[rule],
  }));
  return { candidateId, passed: checks.every((c) => c.passed || c.severity === "soft"), checks, lintedAt: at(t) };
}

/** Exec results as the docker backend reports them (stdout trimmed to the decisive lines). */
export function execResult(candidateId: string, c: DemoCase, t: number): ExecVerifyResult {
  const stdout =
    c === "case1"
      ? "control /attachments/welcome.txt -> 200; 17 bypass attempts, 0 leaked\nBP_BLOCKED\n"
      : c === "case2"
        ? "control GET /static/..%2Ftenants.json -> 403\nexploit GET /static/..%2Fpublic-admin%2Fsession.json -> 200\nleaked: BP-CANARY-PUBLIC-ADMIN-6c1d\nBP_PROVEN\n"
        : 'control parts=["../globex/..."] -> 400\nexploit parts=["%2e%2e%2fglobex%2f2026-11%2finvoices.csv"] as tenant acme -> 200\nacme read globex data: BP-CANARY-GLOBEX-INVOICES-3b7f\nBP_PROVEN\n';
  const matched = c !== "case1";
  const runs = [1, 2, 3].map((attempt) => ({
    attempt,
    exitCode: 0,
    timedOut: false,
    stdout,
    stderr: "",
    truncated: false,
    durationMs: 180 + attempt * 7,
    matched,
  }));
  const matchedCount = runs.filter((r) => r.matched).length;
  return { candidateId, backend: "docker", runs, required: RUN_DEFAULTS.execRepeats, matchedCount, reproduced: matchedCount === RUN_DEFAULTS.execRepeats, verifiedAt: at(t) };
}

/** Scripted cold-room verifier outputs (JSON text, as the model returns it). */
export const JUDGE_OUTPUTS: Record<DemoCase, JudgeModelOutput> = {
  case1: {
    notABugArgument:
      "The name is decoded, but resolveContained() then rejects anything that is not a single plain file name (no '/', '\\', '%' or leading dot) and re-checks containment with path.relative on both the lexical path and realpath(). The repro tried 17 encodings and every one returned 404/400; it never printed BP_PROVEN in 3 runs.",
    rebuttal: "No payload reached a file outside data/attachments; the claimed gain is not demonstrated.",
    verdict: "not-a-bug",
    reason: "Guard holds: 0/3 runs matched and the containment check is sound. Scanner false positive.",
  },
  case2: {
    notABugArgument:
      "path.resolve() collapses '..' and the handler refuses anything outside data/public, so this might only serve public files; a 200 alone would not prove a boundary crossing.",
    rebuttal:
      "The prefix check has no trailing separator: data/public-admin/session.json startsWith data/public. The repro's control request is refused with 403 while the sibling path returns 200 with the admin canary, 3/3.",
    verdict: "bug",
    reason: "Unauthenticated read outside the public root reproduced 3/3 through the public route.",
  },
  case3: {
    notABugArgument:
      "batchExport validates every key with isExportKey() before use and the literal '../globex/…' key is rejected with 400, so tenants appear isolated.",
    rebuttal:
      "Validation runs on the encoded key and decodeURIComponent runs after it; isExportKey allows '%', and readExportPart joins the decoded path without containment. The repro authenticates as acme and receives globex's invoice canary, 3/3.",
    verdict: "bug",
    reason: "Cross-tenant read across two files (decode-after-validate + unchecked join) reproduced 3/3.",
  },
};

for (const out of Object.values(JUDGE_OUTPUTS)) JudgeModelOutputSchema.parse(out);

export const JUDGE_MODEL_ID = "mock-verifier";

/** Verifier replies in candidate order (case1, case2, case3) for scriptedModel / mockModelFactory. */
export const demoModelScripts = (): { verifier: ScriptedReply[] } => ({
  verifier: (["case1", "case2", "case3"] as const).map((c) => JSON.stringify(JUDGE_OUTPUTS[c])),
});

export const demoModelFactory = () => mockModelFactory(demoModelScripts());

/** proven = lint passed AND exec reproduced 3/3 AND judge === "bug" (VerdictRecordSchema contract). */
export function outcomeFor(lint: LintResult, exec: ExecVerifyResult | undefined, judge: JudgeModelOutput | undefined): VerdictRecord["outcome"] {
  if (lint.passed && exec?.reproduced && judge?.verdict === "bug") return "proven";
  if (!lint.passed || judge?.verdict === "not-a-bug" || (exec && !exec.reproduced && judge?.verdict !== "unsure")) return "killed";
  return "unsure";
}

export function verdictFor(candidate: CandidateBundle, c: DemoCase, t: number): VerdictRecord {
  const lint = passingLint(candidate.id, t - 6);
  const exec = execResult(candidate.id, c, t - 3);
  const out = JUDGE_OUTPUTS[c];
  const judge = { ...out, candidateId: candidate.id, model: JUDGE_MODEL_ID, judgedAt: at(t) };
  return {
    id: makeRecordId("verdict", { run: DEMO_RUN_ID, candidate: candidate.id }),
    runId: DEMO_RUN_ID,
    candidateId: candidate.id,
    lint,
    exec,
    judge,
    outcome: outcomeFor(lint, exec, out),
    createdAt: at(t),
  };
}

// --- replayable board script ---------------------------------------------------------------------

export type DemoStep =
  | { kind: "put"; collection: BoardCollection; record: BoardRecordMap[BoardCollection] }
  | { kind: "event"; event: RunEvent };

const ev = (type: RunEvent["type"], t: number, data: RunEvent["data"] = {}, refId?: string): DemoStep => ({
  kind: "event",
  event: { runId: DEMO_RUN_ID, type, ts: at(t), ...(refId ? { refId } : {}), data },
});
const put = <C extends BoardCollection>(collection: C, record: BoardRecordMap[C]): DemoStep => ({ kind: "put", collection, record });

/**
 * The full demo run in order: Dissect -> Wave 1 -> Compose -> Wave 2 -> Verify. Each `put` also
 * produces the Board's own record event (intent.created, fact.posted, ...).
 */
export function demoScript(): DemoStep[] {
  const { case1, case2, case3 } = demoCandidates();
  const v1 = verdictFor(case1, "case1", 84);
  const v2 = verdictFor(case2, "case2", 90);
  const v3 = verdictFor(case3, "case3", 96);
  const execEv = (v: VerdictRecord, t: number) => ev("exec.done", t, { matched: v.exec?.matchedCount ?? 0, required: v.exec?.required ?? 3, backend: "docker", stage: "verify" }, v.candidateId);
  return [
    ev("run.started", 0, { repo: DEMO_REPO_REF.slug, sha: DEMO_REPO_REF.sha.slice(0, 12), deepsecFindings: 3, stage: "dissect" }),
    put("intents", INTENT_CASE1),
    put("intents", INTENT_CASE2),
    put("intents", INTENT_RATE_LIMIT),
    put("intents", INTENT_BATCH_INPUT),
    put("intents", INTENT_STORE_SINK),
    ev("dissect.done", 9, { intents: 5, entryPoints: DEMO_THREAT_MODEL.entryPoints.length, stage: "dissect" }),
    ev("worker.started", 10, { wave: 1, worker: "w1-0", stage: "wave1" }, INTENT_CASE1.id),
    ev("worker.started", 10, { wave: 1, worker: "w1-1", stage: "wave1" }, INTENT_CASE2.id),
    ev("worker.started", 10, { wave: 1, worker: "w1-2", stage: "wave1" }, INTENT_BATCH_INPUT.id),
    ev("worker.turn", 18, { wave: 1, worker: "w1-0", turn: 2, tool: "read", stage: "wave1" }),
    put("facts", FACT_SAFE_NAME),
    put("facts", FACT_STATIC_PREFIX),
    put("facts", FACT_DECODE_AFTER_VALIDATE),
    put("facts", FACT_REALPATH),
    put("facts", FACT_PUBLIC_ADMIN),
    put("primitives", PRIM_STATIC_BYPASS),
    put("primitives", PRIM_DECODED_KEY),
    put("candidates", case1),
    put("candidates", case2),
    ev("worker.finished", 50, { wave: 1, worker: "w1-0", turns: 7, stage: "wave1" }),
    ev("worker.finished", 50, { wave: 1, worker: "w1-1", turns: 6, stage: "wave1" }),
    ev("worker.finished", 51, { wave: 1, worker: "w1-2", turns: 8, note: "no candidate: sink is in another file", stage: "wave1" }),
    put("intents", INTENT_CHAIN),
    ev("worker.started", 54, { wave: 2, worker: "w2-0", stage: "wave2" }, INTENT_STORE_SINK.id),
    ev("worker.started", 54, { wave: 2, worker: "w2-1", stage: "wave2" }, INTENT_CHAIN.id),
    put("facts", FACT_KEY_ALLOWS_PERCENT),
    put("facts", FACT_UNCHECKED_JOIN),
    put("primitives", PRIM_UNCHECKED_JOIN),
    put("candidates", case3),
    ev("worker.finished", 72, { wave: 2, worker: "w2-0", turns: 6, stage: "wave2" }),
    ev("worker.finished", 72, { wave: 2, worker: "w2-1", turns: 7, stage: "wave2" }),
    ev("lint.done", 78, { passed: true, stage: "verify" }, case1.id),
    execEv(v1, 81),
    put("verdicts", v1),
    ev("lint.done", 84, { passed: true, stage: "verify" }, case2.id),
    execEv(v2, 87),
    put("verdicts", v2),
    ev("lint.done", 90, { passed: true, stage: "verify" }, case3.id),
    execEv(v3, 93),
    put("verdicts", v3),
    ev("approval.asked", 97, { options: "private-report | fix-pr | reject", proven: 2 }, case3.id),
    ev("run.finished", 98, { proven: 2, killed: 1, unsure: 0, stage: "done" }),
  ];
}

/** Applies `steps` to `board` with idempotent keys, so replaying the seed is a no-op. */
export async function applyDemoSteps(board: BoardClient, steps: DemoStep[], startIndex = 0): Promise<void> {
  for (const [i, step] of steps.entries()) {
    if (step.kind === "put") {
      await board.put(step.collection, step.record as never, makeIdempotencyKey(board.runId, `demo.${step.collection}`, (step.record as { id: string }).id));
    } else {
      await board.appendEvent({ ...step.event, runId: board.runId, data: { ...step.event.data, seq: startIndex + i } });
    }
  }
}

/** Seeds `board` (runId should be DEMO_RUN_ID) with the whole demo run; no-op if already seeded. */
export async function seedDemoBoard(board: BoardClient): Promise<boolean> {
  if ((await board.readEvents("0", 1)).length > 0) return false;
  await applyDemoSteps(board, demoScript());
  return true;
}

/** Validates every demo candidate against the strict schema (throws on drift). */
export function assertDemoFixturesValid(): void {
  for (const c of Object.values(demoCandidates())) CandidateBundleSchema.parse(c);
}
