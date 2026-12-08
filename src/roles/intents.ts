/**
 * Pure helpers for HuntIntent normalisation and de-duplication, shared by the deepsec importer,
 * the Dissector (pass 1) and the compose pass. No I/O.
 */
import { RepoPathSchema, VulnClassSchema } from "../contracts/schemas.js";
import type { CodeLocation, HuntIntent } from "../contracts/types.js";

/** Normalises a scanner/model path to repo-relative POSIX, or returns null when unsafe. */
export function normalizeRepoPath(raw: string): string | null {
  let p = raw.trim().replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  p = p.replace(/\/{2,}/g, "/").replace(/\/\.(?=\/|$)/g, "");
  if (p.endsWith("/")) p = p.slice(0, -1);
  if (/[\u0000-\u001f]/.test(p) || /^[A-Za-z]:/.test(p)) return null;
  return RepoPathSchema.safeParse(p).success ? p : null;
}

/** Normalises any slug-ish text to a VulnClassSchema kebab-case slug (fallback `unclassified`). */
export function normalizeVulnClass(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return VulnClassSchema.safeParse(slug).success ? slug : "unclassified";
}

/** Line range from scanner line numbers (ignores 0/negative/non-integers). */
export function linesFromNumbers(nums: readonly number[]): [number, number] | undefined {
  const valid = nums.filter((n) => Number.isInteger(n) && n >= 1);
  if (!valid.length) return undefined;
  return [Math.min(...valid), Math.max(...valid)];
}

function rangesOverlap(a: CodeLocation["lines"], b: CodeLocation["lines"]): boolean {
  // A location without lines covers the whole file.
  if (!a || !b) return true;
  return a[0] <= b[1] && b[0] <= a[1];
}

export function locationsOverlap(a: CodeLocation, b: CodeLocation): boolean {
  return a.path === b.path && rangesOverlap(a.lines, b.lines);
}

/** Same vuln class and at least one overlapping target. */
export function intentsOverlap(a: Pick<HuntIntent, "vulnClass" | "targets">, b: Pick<HuntIntent, "vulnClass" | "targets">): boolean {
  if (a.vulnClass !== b.vulnClass) return false;
  return a.targets.some((ta) => b.targets.some((tb) => locationsOverlap(ta, tb)));
}

/**
 * Keeps the first intent of every overlapping group (callers order by precedence first).
 * Returns kept intents in input order plus the dropped ones with the id they collided with.
 */
export function dedupeIntents<T extends Pick<HuntIntent, "id" | "vulnClass" | "targets">>(
  intents: readonly T[],
): { kept: T[]; dropped: { intent: T; duplicateOf: string }[] } {
  const kept: T[] = [];
  const dropped: { intent: T; duplicateOf: string }[] = [];
  for (const it of intents) {
    const dup = kept.find((k) => k.id === it.id || intentsOverlap(k, it));
    if (dup) dropped.push({ intent: it, duplicateOf: dup.id });
    else kept.push(it);
  }
  return { kept, dropped };
}

const SOURCE_RANK: Record<HuntIntent["source"], number> = { deepsec: 0, dissector: 1, compose: 2 };

/** Priority ascending (1 = most urgent), then deepsec before dissector before compose, stable. */
export function sortIntents<T extends Pick<HuntIntent, "priority" | "source">>(intents: readonly T[]): T[] {
  return intents
    .map((it, i) => ({ it, i }))
    .sort((a, b) => a.it.priority - b.it.priority || SOURCE_RANK[a.it.source] - SOURCE_RANK[b.it.source] || a.i - b.i)
    .map((x) => x.it);
}
