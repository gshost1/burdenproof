/**
 * Dissector. Always runs, even when deepsec seeds exist, so cross-file surfaces get mapped.
 *  - Pass 1 `runDissectPass`: repo tree + key files -> ThreatModel + wave-1 HuntIntents, merged
 *    and de-duplicated with deepsec seeds, written idempotently to the Board.
 *  - Pass 2 `runComposePass`: between waves, reads wave-1 facts/primitives/intents from the Board
 *    and asks for cross-file chains -> wave-2 `compose` intents with `dependsOn`.
 * Both model calls are JSON-only (Output.object, NO tools in the same request).
 */
import { z } from "zod";
import { makeIdempotencyKey, makeRecordId, UNTRUSTED_PREAMBLE, wrapUntrusted } from "../contracts/helpers.js";
import { HuntIntentSchema, LIMITS, RepoRefSchema, RunIdSchema, ThreatModelSchema } from "../contracts/schemas.js";
import type { BoardClient, BoardFact, BoardPrimitive, CodeLocation, HuntIntent, ModelFactory, RepoRef, RunId, ThreatModel } from "../contracts/types.js";
import { formatDeepsecSeedForPrompt } from "../importers/deepsec.js";
import { emit, fit, generateJson, systemClock, type Clock } from "./common.js";
import { dedupeIntents, intentsOverlap, normalizeRepoPath, normalizeVulnClass, sortIntents } from "./intents.js";
import type { RepoReader } from "./repo.js";

// --- model output schemas (lenient on lengths; we cap and validate afterwards) --------------------

const ModelLocationSchema = z.object({
  path: z.string(),
  startLine: z.number().int().optional(),
  endLine: z.number().int().optional(),
});

const ModelIntentSchema = z.object({
  title: z.string(),
  hypothesis: z.string(),
  vulnClass: z.string(),
  targets: z.array(ModelLocationSchema),
  priority: z.number().int().optional(),
});

export const DissectModelOutputSchema = z.object({
  summary: z.string(),
  assets: z.array(z.string()),
  entryPoints: z.array(z.object({ path: z.string(), startLine: z.number().int().optional(), endLine: z.number().int().optional(), kind: z.string(), note: z.string() })),
  trustBoundaries: z.array(z.string()),
  intents: z.array(ModelIntentSchema),
});
export type DissectModelOutput = z.infer<typeof DissectModelOutputSchema>;

export const ComposeModelOutputSchema = z.object({
  chains: z.array(
    ModelIntentSchema.extend({
      /** Board fact/primitive ids this chain connects. */
      dependsOn: z.array(z.string()),
    }),
  ),
});
export type ComposeModelOutput = z.infer<typeof ComposeModelOutputSchema>;

// --- shared helpers --------------------------------------------------------------------------------

export interface DissectDeps {
  board: BoardClient;
  models: ModelFactory;
  reader: RepoReader;
}

export interface DissectorWarning {
  code: "invalid-intent" | "unsafe-path" | "duplicate" | "over-limit" | "unknown-dependency" | "single-file-chain" | "file-unreadable";
  detail: string;
}

function toLocation(l: z.infer<typeof ModelLocationSchema>): CodeLocation | null {
  const path = normalizeRepoPath(l.path);
  if (!path) return null;
  const s = l.startLine;
  const e = l.endLine ?? s;
  if (s !== undefined && e !== undefined && s >= 1 && e >= s) return { path, lines: [s, e] };
  return { path };
}

function clampPriority(p: number | undefined, fallback: number): number {
  if (p === undefined || !Number.isFinite(p)) return fallback;
  return Math.min(5, Math.max(1, Math.round(p)));
}

function buildIntent(
  m: z.infer<typeof ModelIntentSchema>,
  base: { runId: RunId; source: "dissector" | "compose"; wave: 1 | 2; dependsOn: string[]; now: string; defaultPriority: number },
  warnings: DissectorWarning[],
): HuntIntent | null {
  const targets: CodeLocation[] = [];
  for (const t of m.targets.slice(0, LIMITS.listSmall)) {
    const loc = toLocation(t);
    if (loc) targets.push(loc);
    else warnings.push({ code: "unsafe-path", detail: `dropped unsafe target path in "${fit(m.title, 80)}"` });
  }
  const vulnClass = normalizeVulnClass(m.vulnClass);
  const title = fit(m.title, LIMITS.title);
  const draft = {
    id: makeRecordId("intent", { runId: base.runId, source: base.source, vulnClass, targets, dependsOn: [...base.dependsOn].sort() }),
    runId: base.runId,
    source: base.source,
    wave: base.wave,
    title,
    hypothesis: fit(m.hypothesis, LIMITS.long),
    vulnClass,
    targets,
    dependsOn: base.dependsOn,
    priority: clampPriority(m.priority, base.defaultPriority),
    status: "open" as const,
    createdAt: base.now,
  };
  const r = HuntIntentSchema.safeParse(draft);
  if (!r.success) {
    warnings.push({ code: "invalid-intent", detail: `dropped "${fit(m.title, 80) || "(untitled)"}": ${r.error.issues[0]?.message ?? "invalid"}` });
    return null;
  }
  return r.data;
}

async function putIntents(board: BoardClient, runId: RunId, step: string, intents: readonly HuntIntent[]): Promise<{ intents: HuntIntent[]; created: number }> {
  const stored: HuntIntent[] = [];
  let created = 0;
  for (const it of intents) {
    // Key on the content-derived id only, so a replayed step (new createdAt) is a no-op.
    const r = await board.put("intents", it, makeIdempotencyKey(runId, step, it.id));
    if (r.created) created++;
    stored.push(r.record);
  }
  return { intents: stored, created };
}

// --- Pass 1 ----------------------------------------------------------------------------------------

export interface DissectPassInput {
  runId: RunId;
  repo: RepoRef;
  /** deepsec seeds from `importDeepsec` (may be empty). They take precedence on overlap. */
  seedIntents?: HuntIntent[];
  /** Max dissector-authored intents to keep (default 6). */
  maxNewIntents?: number;
  /** Max files to show the model (default 12) and total prompt budget for file text (chars). */
  maxFiles?: number;
  fileBudgetChars?: number;
  now?: Clock;
}

export interface DissectPassResult {
  threatModel: ThreatModel;
  /** Every wave-1 intent on the Board after this pass (seeds + new), priority-sorted. */
  intents: HuntIntent[];
  created: number;
  warnings: DissectorWarning[];
  filesShown: string[];
}

const KEY_FILE_RE = /(?:^|\/)(?:package\.json|server\.[cm]?[jt]s|app\.[cm]?[jt]s|index\.[cm]?[jt]s|main\.[cm]?[jt]s|routes?\/|handlers?\/|api\/|controllers?\/|middleware\/|auth)/i;
const SOURCE_RE = /\.(?:[cm]?[jt]sx?|py|go|rb|php|java|rs)$/i;
const TEST_RE = /(?:^|\/)(?:test|tests|__tests__|spec|fixtures?|examples?|docs?)\/|\.(?:test|spec)\.[a-z]+$/i;

/** Picks the files the Dissector sees: seed targets first, then likely entry/route files. */
export function selectKeyFiles(all: readonly string[], seeds: readonly HuntIntent[], max: number): string[] {
  const set = new Set(all);
  const picked: string[] = [];
  const add = (p: string) => {
    if (picked.length < max && set.has(p) && !picked.includes(p)) picked.push(p);
  };
  for (const s of seeds) for (const t of s.targets) add(t.path);
  const score = (p: string) => (p === "package.json" ? 0 : KEY_FILE_RE.test(p) ? 1 : SOURCE_RE.test(p) ? 2 : 9);
  const ranked = all.filter((p) => !TEST_RE.test(p) && score(p) < 9).sort((a, b) => score(a) - score(b) || a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
  for (const p of ranked) add(p);
  return picked;
}

export const DISSECT_SYSTEM = [
  UNTRUSTED_PREAMBLE,
  "",
  "You are the Dissector of a defensive security review. You map the attack surface of ONE repository",
  "and write focused hunt intents for workers who will try to prove or kill each one with a sandboxed repro.",
  "Rules:",
  "- Only real attacker principals count: unauthenticated network clients, authenticated peers, untrusted",
  "  repo/PR content, other local users. Operator config, the maintainer and the same user are trusted.",
  "- Prefer concrete source->sink hypotheses naming files and lines. Skip pure hardening ideas.",
  "- Scope each intent to ONE surface (an entrypoint, a guard or a sink) and target the file(s) where it",
  "  lives. Do not pre-assemble multi-file chains: when input is validated or parsed in one file and used in",
  "  another, write an intent for each side. A composition pass chains them later from worker evidence.",
  "- Do not repeat the scanner seeds you are shown; add what they miss.",
  "- vulnClass is a kebab-case slug (path-traversal, ssrf, sql-injection, auth-bypass, prototype-pollution...).",
  "- priority: 1 (most urgent) to 5. Paths are repo-relative.",
  "Return ONLY a JSON object with keys: summary, assets, entryPoints[{path,startLine?,endLine?,kind,note}],",
  "trustBoundaries, intents[{title,hypothesis,vulnClass,targets[{path,startLine?,endLine?}],priority}].",
].join("\n");

export async function runDissectPass(input: DissectPassInput, deps: DissectDeps): Promise<DissectPassResult> {
  const runId = RunIdSchema.parse(input.runId);
  const repo = RepoRefSchema.parse(input.repo);
  const now = input.now ?? systemClock;
  const createdAt = now();
  const seeds = (input.seedIntents ?? []).map((s) => HuntIntentSchema.parse(s));
  const warnings: DissectorWarning[] = [];

  const all = await deps.reader.listFiles(500);
  const files = selectKeyFiles(all, seeds, input.maxFiles ?? 12);
  let budget = input.fileBudgetChars ?? 48_000;
  const fileBlocks: string[] = [];
  const filesShown: string[] = [];
  for (const p of files) {
    if (budget <= 0) break;
    const s = await deps.reader.readFile(p, { startLine: 1, endLine: 400 });
    if (!s) {
      warnings.push({ code: "file-unreadable", detail: p });
      continue;
    }
    const chunk = s.text.slice(0, Math.min(budget, 12_000));
    budget -= chunk.length;
    filesShown.push(p);
    fileBlocks.push(wrapUntrusted(`file:${p}`, `(lines ${s.startLine}-${s.endLine} of ${s.totalLines})\n${chunk}`, 12_500));
  }

  const prompt = [
    `Repository: ${repo.slug} @ ${repo.sha}`,
    "",
    "File tree (first 300 paths):",
    wrapUntrusted("repo:tree", all.slice(0, 300).join("\n"), 20_000),
    "",
    seeds.length ? `Scanner (deepsec) seeds already queued (${seeds.length}):` : "No scanner seeds.",
    ...seeds.slice(0, 20).map((s) => formatDeepsecSeedForPrompt(s)),
    "",
    "Key files:",
    ...fileBlocks,
    "",
    `Write the threat model and up to ${input.maxNewIntents ?? 6} NEW hunt intents as JSON.`,
  ].join("\n");

  const { value } = await generateJson({
    board: deps.board,
    models: deps.models,
    role: "dissector",
    system: DISSECT_SYSTEM,
    prompt,
    schema: DissectModelOutputSchema,
    sessionId: `${runId}-dissector`,
    now,
  });

  const threatModel = ThreatModelSchema.parse({
    runId,
    repo,
    summary: fit(value.summary, LIMITS.long) || "No summary returned.",
    assets: value.assets.map((a) => fit(a, LIMITS.short)).filter(Boolean).slice(0, LIMITS.listMedium),
    entryPoints: value.entryPoints
      .map((e) => {
        const location = toLocation(e);
        return location ? { location, kind: fit(e.kind, 64) || "entry", note: fit(e.note, LIMITS.short) } : null;
      })
      .filter((e): e is NonNullable<typeof e> => e !== null)
      .slice(0, LIMITS.listMedium * 2),
    trustBoundaries: value.trustBoundaries.map((t) => fit(t, LIMITS.short)).filter(Boolean).slice(0, LIMITS.listMedium),
    createdAt,
  });

  const fresh = value.intents
    .map((m) => buildIntent(m, { runId, source: "dissector", wave: 1, dependsOn: [], now: createdAt, defaultPriority: 3 }, warnings))
    .filter((x): x is HuntIntent => x !== null);

  // Seeds first so they win every overlap; then cap the dissector's own additions.
  const { kept, dropped } = dedupeIntents([...sortIntents(seeds), ...sortIntents(fresh)]);
  for (const d of dropped) warnings.push({ code: "duplicate", detail: `${d.intent.source} intent "${fit(d.intent.title, 80)}" overlaps ${d.duplicateOf}` });
  const maxNew = input.maxNewIntents ?? 6;
  const keptSeeds = kept.filter((k) => k.source === "deepsec");
  const keptNew = kept.filter((k) => k.source !== "deepsec");
  for (const extra of keptNew.slice(maxNew)) warnings.push({ code: "over-limit", detail: `dropped "${fit(extra.title, 80)}" beyond maxNewIntents=${maxNew}` });
  const merged = sortIntents([...keptSeeds, ...keptNew.slice(0, maxNew)]);

  const { intents, created } = await putIntents(deps.board, runId, "dissect.intent", merged);
  await emit(deps.board, "dissect.done", undefined, { intents: intents.length, seeds: keptSeeds.length, created, files: filesShown.length }, now);
  return { threatModel, intents, created, warnings, filesShown };
}

// --- Pass 2 (compose) --------------------------------------------------------------------------------

export interface ComposePassInput {
  runId: RunId;
  repo: RepoRef;
  threatModel?: ThreatModel;
  /** Max wave-2 chain intents (default 3). */
  maxIntents?: number;
  now?: Clock;
}

export interface ComposePassResult {
  intents: HuntIntent[];
  created: number;
  warnings: DissectorWarning[];
  /** True when the Board had no wave-1 facts/primitives, so no model call was made. */
  skipped: boolean;
}

export const COMPOSE_SYSTEM = [
  UNTRUSTED_PREAMBLE,
  "",
  "You are the Dissector's composition pass in a defensive security review. Workers posted FACTS and",
  "PRIMITIVES (attacker inputs, sinks, gadgets, guard bypasses, auth gaps) about one repository.",
  "Find CROSS-FILE chains: an attacker-controlled input or bypass in one file that reaches a sink or",
  "gadget in a DIFFERENT file, which no single worker proved on its own.",
  "Each chain must list the Board ids it connects in dependsOn (only ids shown to you) and target the",
  "files involved. An existing intent covers a chain only if it already produced a candidate: when a",
  "wave-1 intent ended WITHOUT a candidate but left facts/primitives, a chain that cites those records is",
  "exactly what wave 2 should finish. Return [] when there is none.",
  "Return ONLY a JSON object: {\"chains\":[{title,hypothesis,vulnClass,targets[{path,startLine?,endLine?}],priority,dependsOn[]}]}.",
].join("\n");

function locLabel(l: CodeLocation): string {
  return l.lines ? `${l.path}:${l.lines[0]}-${l.lines[1]}` : l.path;
}

export async function runComposePass(input: ComposePassInput, deps: Omit<DissectDeps, "reader">): Promise<ComposePassResult> {
  const runId = RunIdSchema.parse(input.runId);
  const repo = RepoRefSchema.parse(input.repo);
  const now = input.now ?? systemClock;
  const createdAt = now();
  const warnings: DissectorWarning[] = [];

  const [allIntents, facts, primitives, candidates] = await Promise.all([
    deps.board.list("intents"),
    deps.board.list("facts"),
    deps.board.list("primitives"),
    deps.board.list("candidates"),
  ]);
  const withCandidate = new Set(candidates.map((c) => c.intentId));
  if (facts.length === 0 && primitives.length === 0) {
    await emit(deps.board, "dissect.done", undefined, { pass: "compose", intents: 0, skipped: true }, now);
    return { intents: [], created: 0, warnings, skipped: true };
  }

  const byId = new Map<string, BoardFact | BoardPrimitive>();
  for (const f of facts) byId.set(f.id, f);
  for (const p of primitives) byId.set(p.id, p);

  // Worker-written text is untrusted: ids/kinds/locations in clear, claims inside the block.
  const factLines = facts.slice(0, 80).map((f) => `${f.id} [fact:${f.kind}] ${locLabel(f.location)} :: ${f.claim}`);
  const primLines = primitives.slice(0, 80).map((p) => `${p.id} [primitive:${p.kind}] ${locLabel(p.location)} facts=${p.factIds.join(",")} :: ${p.description}`);
  const intentLines = allIntents
    .slice(0, 60)
    .map((i) => `${i.id} wave${i.wave} ${i.status} ${withCandidate.has(i.id) ? "candidate" : "no-candidate"} ${i.vulnClass} ${i.targets.map(locLabel).join(",")} :: ${i.title}`);

  const prompt = [
    `Repository: ${repo.slug} @ ${repo.sha}`,
    input.threatModel ? wrapUntrusted("dissector:threat-model", input.threatModel.summary, LIMITS.long) : "",
    "Board primitives:",
    wrapUntrusted("board:primitives", primLines.join("\n") || "(none)", 24_000),
    "Board facts:",
    wrapUntrusted("board:facts", factLines.join("\n") || "(none)", 24_000),
    "Existing intents:",
    wrapUntrusted("board:intents", intentLines.join("\n") || "(none)", 12_000),
    `Return up to ${input.maxIntents ?? 3} cross-file chains as JSON.`,
  ].join("\n");

  const { value } = await generateJson({
    board: deps.board,
    models: deps.models,
    role: "dissector",
    system: COMPOSE_SYSTEM,
    prompt,
    schema: ComposeModelOutputSchema,
    sessionId: `${runId}-compose`,
    now,
  });

  const built: HuntIntent[] = [];
  for (const chain of value.chains) {
    const deps2 = [...new Set(chain.dependsOn.map((d) => d.trim()))].filter((d) => byId.has(d));
    const unknown = chain.dependsOn.filter((d) => !byId.has(d.trim()));
    if (unknown.length) warnings.push({ code: "unknown-dependency", detail: `"${fit(chain.title, 80)}" cited ${unknown.length} unknown id(s)` });
    if (deps2.length === 0) continue;
    const intent = buildIntent(chain, { runId, source: "compose", wave: 2, dependsOn: deps2.slice(0, LIMITS.listMedium), now: createdAt, defaultPriority: 2 }, warnings);
    if (!intent) continue;
    const files = new Set([...intent.targets.map((t) => t.path), ...deps2.map((d) => byId.get(d)?.location.path).filter((p): p is string => !!p)]);
    if (files.size < 2) {
      warnings.push({ code: "single-file-chain", detail: `"${fit(chain.title, 80)}" does not cross files` });
      continue;
    }
    if (allIntents.some((existing) => existing.source === "compose" && existing.id !== intent.id && intentsOverlap(existing, intent))) {
      warnings.push({ code: "duplicate", detail: `"${fit(chain.title, 80)}" overlaps an existing compose intent` });
      continue;
    }
    built.push(intent);
  }
  const { kept, dropped } = dedupeIntents(sortIntents(built));
  for (const d of dropped) warnings.push({ code: "duplicate", detail: `"${fit(d.intent.title, 80)}" overlaps ${d.duplicateOf}` });
  const maxIntents = input.maxIntents ?? 3;
  for (const extra of kept.slice(maxIntents)) warnings.push({ code: "over-limit", detail: `dropped "${fit(extra.title, 80)}" beyond maxIntents=${maxIntents}` });

  const { intents, created } = await putIntents(deps.board, runId, "compose.intent", kept.slice(0, maxIntents));
  await emit(deps.board, "dissect.done", undefined, { pass: "compose", intents: intents.length, created }, now);
  return { intents, created, warnings, skipped: false };
}
