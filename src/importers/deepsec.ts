/**
 * `deepsec export --format json` -> HuntIntent[] (schema: docs/DEEPSEC-SCHEMA.md).
 *
 * Privacy: owner/person data (`assignee`, `metadata.owners`, the Owners/contributors lines of the
 * markdown description) is dropped here and never reaches the Board, prompts, logs or UI. Emails
 * are redacted from every text field that is kept. All kept text is still UNTRUSTED and must be
 * wrapped with `wrapUntrusted` before it enters a prompt (see `formatDeepsecSeedForPrompt`).
 */
import { capChars, makeRecordId, redactEmails, wrapUntrusted } from "../contracts/helpers.js";
import { DeepsecFindingSchema, HuntIntentSchema, LIMITS, RunIdSchema } from "../contracts/schemas.js";
import type { DeepsecFinding, DeepsecSeverity, HuntIntent, RunId } from "../contracts/types.js";
import { dedupeIntents, linesFromNumbers, normalizeRepoPath, normalizeVulnClass, sortIntents } from "../roles/intents.js";

export const SEVERITY_PRIORITY: Record<DeepsecSeverity, number> = {
  CRITICAL: 1,
  HIGH: 2,
  HIGH_BUG: 2,
  MEDIUM: 3,
  BUG: 3,
  LOW: 4,
};

/** Revalidation verdicts that mean "nothing left to prove"; skipped unless `includeResolved`. */
export const RESOLVED_VERDICTS = ["fixed", "false-positive", "accepted-risk", "duplicate"] as const;

export interface DeepsecImportOptions {
  runId: RunId;
  /** Keep findings whose revalidation verdict is resolved/non-actionable. Default false. */
  includeResolved?: boolean;
  /** Keep at most this many intents after sorting (highest priority first). */
  maxIntents?: number;
  /** ISO timestamp for `createdAt` (injectable for deterministic tests). */
  now?: string;
}

export type DeepsecImportWarningCode = "invalid-finding" | "unsafe-path" | "resolved" | "duplicate" | "over-limit" | "invalid-intent";

export interface DeepsecImportWarning {
  /** Index in the deepsec export array. */
  index: number;
  code: DeepsecImportWarningCode;
  /** Short, email-free description. Never contains the raw scanner text. */
  detail: string;
}

export interface DeepsecImportResult {
  intents: HuntIntent[];
  warnings: DeepsecImportWarning[];
  stats: { total: number; imported: number; skipped: number };
}

/** Parses the raw export (string or already-parsed JSON). Tolerates banner lines before the array. */
export function parseDeepsecJson(raw: string | unknown): unknown[] {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      // `deepsec export` without --out prints banner lines before the JSON on stdout.
      const start = raw.search(/^\s*\[/m);
      if (start < 0) throw new Error("deepsec export is not valid JSON");
      try {
        value = JSON.parse(raw.slice(start));
      } catch {
        throw new Error("deepsec export is not valid JSON");
      }
    }
  }
  if (!Array.isArray(value)) throw new Error("deepsec export must be a bare JSON array (deepsec export --format json --out <file>)");
  if (value.length > 5_000) throw new Error("deepsec export has more than 5000 findings");
  return value;
}

const PERSON_LINE_RE = /\b(?:owners?|owning[- ]team|assignee|on-?call|managers?|contributors?|committers?|recent committers|authors?|slack|github[_ ]username)\b/i;

/** Pulls the `## <name>` section body out of deepsec's markdown, or null. */
function section(md: string, name: string): string | null {
  const re = new RegExp(`^##\\s+${name}\\s*$`, "im");
  const m = re.exec(md);
  if (!m) return null;
  const rest = md.slice(m.index + m[0].length);
  const next = rest.search(/^##\s+/m);
  return (next < 0 ? rest : rest.slice(0, next)).trim() || null;
}

/** Description text safe to keep: the Finding section (or person-free lines), emails redacted. */
export function sanitizeDeepsecDescription(description: string): string {
  const md = description.slice(0, 200_000);
  const finding = section(md, "Finding");
  const body = finding ?? md.split("\n").filter((line) => !PERSON_LINE_RE.test(line)).join("\n");
  return capChars(redactEmails(body).trim(), LIMITS.deepsecDescription);
}

function cleanTitle(title: string): string {
  return redactEmails(title.replace(/^\s*\[[A-Z_]+\]\s*/, ""))
    .replace(/\s+/g, " ")
    .trim();
}

function buildHypothesis(f: DeepsecFinding, path: string, lines: [number, number] | undefined): string {
  const where = lines ? `${path} (lines ${lines[0]}-${lines[1]})` : path;
  const parts = [`deepsec reported ${f.metadata.vulnSlug.slice(0, 80)} (${f.severity}, confidence ${f.metadata.confidence}) in ${where}.`];
  const desc = sanitizeDeepsecDescription(f.description);
  if (desc) parts.push(`Scanner finding: ${desc}`);
  const rv = f.metadata.revalidation;
  if (rv) parts.push(`Scanner revalidation (${rv.verdict}): ${capChars(redactEmails(rv.reasoning).trim(), 1_000)}`);
  parts.push("Prove it with a deterministic repro against the public entrypoint, or kill it.");
  return capChars(parts.join("\n\n"), LIMITS.long - 20);
}

/**
 * Maps a deepsec export to validated, de-duplicated, priority-sorted wave-1 HuntIntents.
 * Never throws on individual bad findings (they become warnings); throws only when the export
 * itself is not a JSON array.
 */
export function importDeepsec(raw: string | unknown, opts: DeepsecImportOptions): DeepsecImportResult {
  const runId = RunIdSchema.parse(opts.runId);
  const now = opts.now ?? new Date().toISOString();
  const items = parseDeepsecJson(raw);
  const warnings: DeepsecImportWarning[] = [];
  const candidates: (HuntIntent & { seed: NonNullable<HuntIntent["seed"]> })[] = [];

  items.forEach((item, index) => {
    const parsed = DeepsecFindingSchema.safeParse(item);
    if (!parsed.success) {
      warnings.push({ index, code: "invalid-finding", detail: `finding does not match the deepsec schema (${parsed.error.issues.length} issue(s))` });
      return;
    }
    // Only fields we keep are read below; assignee and metadata.owners are never touched again.
    const f = parsed.data;
    const verdict = f.metadata.revalidation?.verdict;
    if (verdict && !opts.includeResolved && (RESOLVED_VERDICTS as readonly string[]).includes(verdict)) {
      warnings.push({ index, code: "resolved", detail: `revalidation verdict ${verdict}` });
      return;
    }
    const path = normalizeRepoPath(f.metadata.filePath);
    if (!path) {
      warnings.push({ index, code: "unsafe-path", detail: "filePath is not a safe repo-relative path" });
      return;
    }
    const lines = linesFromNumbers(f.metadata.lineNumbers);
    const vulnClass = normalizeVulnClass(f.metadata.vulnSlug);
    const title = capChars(cleanTitle(f.title) || `${vulnClass} in ${path}`, LIMITS.title - 20);
    const intent = {
      id: makeRecordId("intent", { runId, source: "deepsec", path, vulnClass, lines: lines ?? null }),
      runId,
      source: "deepsec" as const,
      wave: 1 as const,
      title,
      hypothesis: buildHypothesis(f, path, lines),
      vulnClass,
      targets: [lines ? { path, lines } : { path }],
      seed: {
        deepsecIndex: index,
        vulnSlug: capChars(redactEmails(f.metadata.vulnSlug), 180),
        severity: f.severity,
        confidence: f.metadata.confidence,
        ...(verdict ? { revalidation: verdict } : {}),
      },
      dependsOn: [],
      priority: SEVERITY_PRIORITY[f.severity],
      status: "open" as const,
      createdAt: now,
    };
    const valid = HuntIntentSchema.safeParse(intent);
    if (!valid.success) {
      warnings.push({ index, code: "invalid-intent", detail: "mapped intent failed validation" });
      return;
    }
    candidates.push({ ...valid.data, seed: intent.seed });
  });

  const { kept, dropped } = dedupeIntents(sortIntents(candidates));
  for (const d of dropped) {
    warnings.push({ index: d.intent.seed.deepsecIndex, code: "duplicate", detail: `overlaps ${d.duplicateOf}` });
  }
  let intents: HuntIntent[] = kept;
  if (opts.maxIntents !== undefined && intents.length > opts.maxIntents) {
    for (const extra of kept.slice(opts.maxIntents)) {
      warnings.push({ index: extra.seed.deepsecIndex, code: "over-limit", detail: `beyond maxIntents=${opts.maxIntents}` });
    }
    intents = kept.slice(0, Math.max(0, opts.maxIntents));
  }
  warnings.sort((a, b) => a.index - b.index);
  return { intents, warnings, stats: { total: items.length, imported: intents.length, skipped: items.length - intents.length } };
}

/**
 * Prompt-safe rendering of a deepsec-seeded intent: enum seed fields in clear, all scanner text
 * inside `<untrusted_repo_data>` blocks.
 */
export function formatDeepsecSeedForPrompt(intent: HuntIntent): string {
  const lines: string[] = [];
  if (intent.seed) {
    const s = intent.seed;
    lines.push(
      `deepsec seed #${s.deepsecIndex}: severity=${s.severity} confidence=${s.confidence}${s.revalidation ? ` revalidation=${s.revalidation}` : ""} class=${intent.vulnClass}`,
    );
  }
  lines.push(`targets: ${intent.targets.map((t) => (t.lines ? `${t.path}:${t.lines[0]}-${t.lines[1]}` : t.path)).join(", ")}`);
  lines.push(wrapUntrusted(`deepsec:intent[${intent.id}].title`, intent.title, LIMITS.title));
  lines.push(wrapUntrusted(`deepsec:intent[${intent.id}].hypothesis`, intent.hypothesis, LIMITS.long));
  return lines.join("\n");
}
