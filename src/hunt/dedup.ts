/**
 * Sink deduplication for proven findings.
 *
 * Two workers can prove the same bug from different intents (e.g. a one-surface intent per file of a
 * two-file chain). Both candidates are real and both stay on the Board untouched; dedup is a pure,
 * derived view over (candidates, verdicts) so it is deterministic, replay-safe and recomputable
 * anywhere (workflow, driver script, web UI) without new Board writes.
 *
 * Sink = the last `file:line` hop of `claim.entrypoint.chain` (G3 requires the chain to end at the
 * sink). Two PROVEN candidates are the same finding when they have the same `vulnClass`, the same
 * normalized sink path and sink lines within SINK_LINE_WINDOW. Grouping is transitive (union-find).
 * The canonical member is the earliest candidate (createdAt, then id); the others carry
 * `duplicateOf` and are not asked about separately.
 *
 * Deliberately conservative: a missed merge only costs the operator one extra question, a false
 * merge would hide a bug. So non-proven candidates are never grouped and vulnClass must match.
 */
import type { CandidateBundle, StructuredClaim, VerdictRecord } from "../contracts/types.js";
import type { ApprovalRequest } from "./pipeline.js";

/** Max distance in lines between two sink hops in the same file to count as one sink. */
export const SINK_LINE_WINDOW = 5;

export interface Sink {
  path: string;
  line: number | null;
}

/** Normalizes a repo-relative path: `\` -> `/`, drops leading `./` and `/`, collapses `//` and `/./`. */
export function normalizeRepoPath(p: string): string {
  let s = p.trim().replaceAll("\\", "/").replace(/\/{2,}/g, "/");
  while (s.includes("/./")) s = s.replace("/./", "/");
  return s.replace(/^(\.\/)+/, "").replace(/^\/+/, "");
}

/** The sink of a claim: last `file:line` hop of the entrypoint chain, else the last affected location. */
export function sinkOf(claim: StructuredClaim): Sink {
  const hop = claim.entrypoint.chain.at(-1);
  if (hop) {
    const m = /^(.*):~?(\d+)$/.exec(hop.trim());
    if (m) return { path: normalizeRepoPath(m[1]!), line: Number(m[2]) };
  }
  const a = claim.affected.at(-1)!;
  return { path: normalizeRepoPath(a.path), line: a.lines ? a.lines[1] : null };
}

/** Stable display key, e.g. `path-traversal@src/lib/store.js:46`. */
export function sinkKey(claim: StructuredClaim): string {
  const s = sinkOf(claim);
  return `${claim.vulnClass}@${s.path}${s.line === null ? "" : `:${s.line}`}`;
}

export function sameSink(a: StructuredClaim, b: StructuredClaim, window = SINK_LINE_WINDOW): boolean {
  if (a.vulnClass !== b.vulnClass) return false;
  const sa = sinkOf(a);
  const sb = sinkOf(b);
  if (sa.path !== sb.path) return false;
  if (sa.line === null || sb.line === null) return sa.line === sb.line;
  return Math.abs(sa.line - sb.line) <= window;
}

export interface SinkGroup {
  /** Sink key of the canonical member. */
  sink: string;
  canonical: string;
  duplicates: string[];
}

export interface DedupResult {
  /** One group per distinct proven sink, ordered by canonical createdAt. */
  groups: SinkGroup[];
  /** duplicate candidate id -> canonical candidate id (canonical ids are absent). */
  duplicateOf: Record<string, string>;
  /** Distinct proven findings (= groups.length). */
  uniqueProven: number;
}

type CandidateLike = Pick<CandidateBundle, "id" | "claim" | "createdAt">;
type VerdictLike = Pick<VerdictRecord, "candidateId" | "outcome">;

const byCreated = (a: CandidateLike, b: CandidateLike) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/** Groups PROVEN candidates by sink. Candidates without a proven verdict are ignored. */
export function dedupeProvenBySink(candidates: readonly CandidateLike[], verdicts: readonly VerdictLike[], window = SINK_LINE_WINDOW): DedupResult {
  const proven = new Set(verdicts.filter((v) => v.outcome === "proven").map((v) => v.candidateId));
  const items = candidates.filter((c) => proven.has(c.id)).sort(byCreated);
  // Union-find over the sorted list; the root is always the earliest member (lowest index).
  const parent = items.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (!sameSink(items[i]!.claim, items[j]!.claim, window)) continue;
      const ri = find(i);
      const rj = find(j);
      if (ri !== rj) parent[Math.max(ri, rj)] = Math.min(ri, rj);
    }
  }
  const groups = new Map<number, SinkGroup>();
  const duplicateOf: Record<string, string> = {};
  items.forEach((c, i) => {
    const r = find(i);
    const g = groups.get(r) ?? { sink: sinkKey(items[r]!.claim), canonical: items[r]!.id, duplicates: [] };
    if (r !== i) {
      g.duplicates.push(c.id);
      duplicateOf[c.id] = g.canonical;
    }
    groups.set(r, g);
  });
  const ordered = [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([, g]) => g);
  return { groups: ordered, duplicateOf, uniqueProven: ordered.length };
}

/** Fold same-sink duplicates into the canonical's ask prompt (title and label unchanged). Pure, so the workflow body can import it. */
export function withDuplicates(approval: ApprovalRequest, duplicates: readonly string[]): ApprovalRequest {
  if (!duplicates.length) return approval;
  return { ...approval, prompt: `${approval.prompt}\nSame sink also proven by ${duplicates.length} duplicate candidate(s): ${duplicates.join(", ")} (not asked separately).` };
}
