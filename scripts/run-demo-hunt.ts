/**
 * Runs the full hunt pipeline once, outside eve, with the same step functions the `hunt` workflow
 * sequences, and prints a structured summary (durations, Board chaining trace, exec results,
 * verdicts). Live by default: OpenCode Go models, Docker sandbox, Redis Board.
 *
 *   pnpm exec tsx scripts/run-demo-hunt.ts [--repo owner/name] [--approve private-report|reject] [--json out.json]
 *
 * Defaults (only when the variable is unset) point at the bundled demo target and its deepsec
 * export, so `tsx scripts/run-demo-hunt.ts` needs nothing else. Any other repo works the same way via
 * HUNT_ALLOWED_REPOS + BURDENPROOF_REPO_DIRS (+ BURDENPROOF_DEEPSEC_FILES).
 *
 * The approval question the eve workflow asks the operator is answered by `--approve` here.
 * Cleanup (sandbox artifact + host snapshot) always runs. Watch it live with `pnpm web`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { BoardFact, BoardPrimitive, CandidateBundle, HuntIntent, VerdictRecord } from "../src/contracts/index.js";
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
  withDuplicates,
  type ApprovalAnswer,
  type VerifyJudgeOutputJson,
} from "../src/hunt/pipeline.js";
import { withRuntime } from "../src/hunt/runtime.js";

// The schema-compat notice (propertyNames dropped for OpenAI) repeats on every worker turn; it is
// informational only, so keep the run log readable.
(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

const DEFAULT_REPO = "burdenproof/demo-target";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const repo = arg("repo") ?? DEFAULT_REPO;
const approve = (arg("approve") ?? "private-report") as ApprovalAnswer;
if (approve !== "private-report" && approve !== "reject") throw new Error("--approve must be private-report or reject");
const jsonOut = arg("json");

const env: Record<string, string | undefined> = { ...process.env };
if (repo === DEFAULT_REPO) {
  env.HUNT_ALLOWED_REPOS ??= DEFAULT_REPO;
  env.BURDENPROOF_REPO_DIRS ??= `${DEFAULT_REPO}=demo-target`;
  env.BURDENPROOF_DEEPSEC_FILES ??= `${DEFAULT_REPO}=fixtures/demo-deepsec.json`;
}
env.BURDENPROOF_MODEL_PROVIDER ??= "opencode-go";
env.BURDENPROOF_SANDBOX ??= "docker";

const durations: Record<string, number> = {};
async function timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  process.stdout.write(`… ${name}\n`);
  try {
    return await fn();
  } finally {
    durations[name] = Math.round(performance.now() - t0);
    process.stdout.write(`  ${name}: ${(durations[name]! / 1000).toFixed(1)}s\n`);
  }
}

const loc = (l: { path: string; lines?: [number, number] | undefined }) => (l.lines ? `${l.path}:${l.lines[0]}-${l.lines[1]}` : l.path);

interface ChainTrace {
  composeIntent: { id: string; title: string; dependsOn: string[] };
  dependsOn: { id: string; kind: string; at: string; from: string }[];
  wave2Candidates: { id: string; title: string; chainFiles: string[]; chain: string[]; outcome: string | null }[];
}

function traceChains(intents: HuntIntent[], facts: BoardFact[], prims: BoardPrimitive[], cands: CandidateBundle[], verdicts: VerdictRecord[]): ChainTrace[] {
  const factBy = new Map(facts.map((f) => [f.id, f]));
  const primBy = new Map(prims.map((p) => [p.id, p]));
  const intentBy = new Map(intents.map((i) => [i.id, i]));
  const describe = (id: string) => {
    const f = factBy.get(id);
    if (f) return { id, kind: `fact:${f.kind}`, at: loc(f.location), from: `${intentBy.get(f.intentId)?.source ?? "?"} intent ${f.intentId} (${f.workerId})` };
    const p = primBy.get(id);
    if (p) {
      const origins = [...new Set(p.factIds.map((fid) => factBy.get(fid)?.workerId).filter(Boolean))].join(",");
      return { id, kind: `primitive:${p.kind}`, at: loc(p.location), from: `facts ${p.factIds.join(",")} (${origins || "?"})` };
    }
    return { id, kind: "missing", at: "-", from: "-" };
  };
  return intents
    .filter((i) => i.source === "compose")
    .map((i) => ({
      composeIntent: { id: i.id, title: i.title, dependsOn: i.dependsOn },
      dependsOn: i.dependsOn.map(describe),
      wave2Candidates: cands
        .filter((c) => c.intentId === i.id)
        .map((c) => {
          const ids = [...(c.chain?.factIds ?? []), ...(c.chain?.primitiveIds ?? [])];
          const files = new Set<string>();
          for (const id of ids) {
            const r = factBy.get(id) ?? primBy.get(id);
            if (r) files.add(r.location.path);
          }
          return { id: c.id, title: c.claim.title, chainFiles: [...files], chain: ids, outcome: verdicts.find((v) => v.candidateId === c.id)?.outcome ?? null };
        }),
    }));
}

async function main() {
  const started = Date.now();
  const prep = await timed("prepare", () => prepareHunt({ repo }, { env }));
  const ctx = prep.ctx;
  console.log(`run ${ctx.runId}  ${ctx.repo.slug}@${ctx.repo.sha.slice(0, 12)}  models=${ctx.config.models.kind} sandbox=${ctx.infra === "mock" ? "mock" : ctx.config.sandbox.backend}  deepsec seeds=${prep.deepsec.imported}`);

  let error: string | null = null;
  const judged: VerifyJudgeOutputJson[] = [];
  const execErrors: { candidateId: string; error: string }[] = [];
  const waves: unknown[] = [];
  let composeCreated = 0;
  try {
    const dissect = await timed("dissect", () => dissectHunt(ctx, prep.seedIntents));
    console.log(`  threat model: ${dissect.threatModel.summary.slice(0, 200)}`);
    console.log(`  intents: ${dissect.intents.length} (${dissect.created} new)${dissect.warnings.length ? `  warnings: ${dissect.warnings.join(" | ")}` : ""}`);
    const w1 = await timed("wave1", () => waveHunt(ctx, 1));
    waves.push(w1);
    if (ctx.config.run.waves >= 2) {
      const compose = await timed("compose", () => composeHunt(ctx, dissect.threatModel));
      composeCreated = compose.created;
      console.log(`  compose: ${compose.created} chain intent(s)${compose.skipped ? " (skipped)" : ""}${compose.warnings.length ? `  warnings: ${compose.warnings.join(" | ")}` : ""}`);
      waves.push(await timed("wave2", () => waveHunt(ctx, 2)));
    }
    const candidates = await listCandidatesHunt(ctx);
    await timed("verify", async () => {
      const settled = await Promise.allSettled(
        candidates.map(async (c) => {
          const exec = await verifyExecHunt(ctx, c.id);
          return verifyJudgeHunt(ctx, exec);
        }),
      );
      settled.forEach((s, i) => {
        if (s.status === "fulfilled") judged.push(s.value);
        else execErrors.push({ candidateId: candidates[i]!.id, error: String(s.reason instanceof Error ? s.reason.message : s.reason).slice(0, 300) });
      });
    });
  } catch (e) {
    error = e instanceof Error ? e.message.slice(0, 300) : String(e).slice(0, 300);
  } finally {
    const c = await cleanupHunt(ctx);
    console.log(`  cleanup: disposed=${c.disposed} removedWorkDir=${c.removedWorkDir}`);
  }

  const approvals: { candidateId: string; decision: ApprovalAnswer; report: string | null }[] = [];
  const dedup = judged.some((x) => x.approval) ? await dedupeFindingsHunt(ctx) : { groups: [], duplicateOf: {} as Record<string, string>, uniqueProven: 0 };
  for (const g of dedup.groups) if (g.duplicates.length) console.log(`  dedup: ${g.sink} canonical ${g.canonical}, duplicates ${g.duplicates.join(",")}`);
  try {
    for (const j of judged.filter((x) => x.approval && !dedup.duplicateOf[x.candidateId])) {
      const dups = dedup.groups.find((g) => g.canonical === j.candidateId)?.duplicates ?? [];
      if (dups.length) console.log(`  ask: ${withDuplicates(j.approval!, dups).title}`);
      const r = await recordApprovalHunt(ctx, j.candidateId, approve);
      approvals.push({ candidateId: j.candidateId, decision: approve, report: r.report?.markdown ?? null });
    }
  } catch (e) {
    error ??= e instanceof Error ? e.message.slice(0, 300) : String(e).slice(0, 300);
  }
  const count = (o: string) => judged.filter((j) => j.verdict.outcome === o).length;
  await finishHunt(ctx, { proven: count("proven"), duplicates: Object.keys(dedup.duplicateOf).length, killed: count("killed"), unsure: count("unsure") + execErrors.length, candidates: judged.length + execErrors.length, error });

  const board = await withRuntime(ctx, async ({ board }) => ({
    intents: await board.list("intents"),
    facts: await board.list("facts"),
    primitives: await board.list("primitives"),
    candidates: await board.list("candidates"),
    verdicts: await board.list("verdicts"),
  }));
  const chains = traceChains(board.intents, board.facts, board.primitives, board.candidates, board.verdicts);
  const candBy = new Map(board.candidates.map((c) => [c.id, c]));
  const intentBy = new Map(board.intents.map((i) => [i.id, i]));
  const findings = judged.map((j) => {
    const c = candBy.get(j.candidateId);
    const v = j.verdict;
    return {
      candidateId: j.candidateId,
      title: c?.claim.title ?? "?",
      severity: c?.claim.severity ?? "?",
      intentSource: c ? (intentBy.get(c.intentId)?.source ?? "?") : "?",
      wave: c ? (intentBy.get(c.intentId)?.wave ?? null) : null,
      lint: v.lint.passed ? "pass" : `fail ${v.lint.checks.filter((c) => !c.passed && c.severity === "hard").map((c) => c.code).join(",")}`,
      exec: v.exec ? { matched: `${v.exec.matchedCount}/${v.exec.required}`, exitCodes: v.exec.runs.map((r) => r.exitCode), ms: v.exec.runs.map((r) => r.durationMs) } : null,
      judge: v.judge ? { verdict: v.judge.verdict, model: v.judge.model, reason: v.judge.reason.slice(0, 240) } : null,
      outcome: v.outcome,
      duplicateOf: dedup.duplicateOf[j.candidateId] ?? null,
      note: j.note,
    };
  });

  const summary = {
    runId: ctx.runId,
    repo: `${ctx.repo.slug}@${ctx.repo.sha}`,
    models: ctx.config.models.kind,
    sandbox: ctx.infra === "mock" ? "mock" : ctx.config.sandbox.backend,
    status: error ? "failed" : "done",
    error,
    dedup: dedup.groups,
    totalMs: Date.now() - started,
    durationsMs: durations,
    deepsec: prep.deepsec,
    board: { intents: board.intents.length, facts: board.facts.length, primitives: board.primitives.length, candidates: board.candidates.length, verdicts: board.verdicts.length, composeCreated },
    waves,
    chains,
    findings,
    execErrors,
    approvals,
    boardUrl: `http://127.0.0.1:${env.BP_WEB_PORT ?? 4317}/?run=${ctx.runId}`,
  };

  console.log("\n=== summary ===");
  console.log(`run ${summary.runId}  status=${summary.status}  total ${(summary.totalMs / 1000).toFixed(1)}s`);
  console.log(`durations: ${Object.entries(durations).map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}s`).join(", ")}`);
  console.log(`board: ${JSON.stringify(summary.board)}`);
  for (const ch of chains) {
    console.log(`chain intent ${ch.composeIntent.id}: ${ch.composeIntent.title}`);
    for (const d of ch.dependsOn) console.log(`  <- ${d.id} [${d.kind}] ${d.at}  from ${d.from}`);
    for (const c of ch.wave2Candidates) console.log(`  -> wave-2 candidate ${c.id} files=[${c.chainFiles.join(", ")}] outcome=${c.outcome}  ${c.title}`);
  }
  for (const f of findings) {
    console.log(`${f.outcome.toUpperCase().padEnd(7)} ${f.candidateId} [${f.intentSource}/w${f.wave}] ${f.severity}  ${f.title}`);
    console.log(`        lint ${f.lint}  exec ${f.exec ? `${f.exec.matched} exit=${f.exec.exitCodes.join(",")}` : "-"}  judge ${f.judge ? `${f.judge.verdict} (${f.judge.model})` : "-"}`);
    if (f.judge) console.log(`        ${f.judge.reason}`);
  }
  for (const e of execErrors) console.log(`ERROR   ${e.candidateId}: ${e.error}`);
  for (const a of approvals) console.log(`approval ${a.candidateId}: ${a.decision}${a.report ? ` -> ${a.report}` : ""}`);
  console.log(`live board: ${summary.boardUrl}  (pnpm web)`);
  if (jsonOut) {
    const out = resolve(jsonOut);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(`summary json: ${out}`);
  }
  if (error) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});
