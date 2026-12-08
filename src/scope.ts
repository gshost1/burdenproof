/**
 * Scope guards (WT1 Infra).
 *
 * 1. Hunt allowlist: a repo may be hunted only when its `owner/name` slug EXACTLY matches an entry
 *    of `HUNT_ALLOWED_REPOS` (AppConfig.allowedRepos). No URLs, no normalisation, no case folding:
 *    anything that is not already a canonical slug is rejected, so look-alikes never slip through.
 * 2. Fix-PR diff gate: a model-written fix PR may not touch dependency manifests, lockfiles, CI
 *    workflows, container build files, env/secret files, or anything outside the repo tree.
 *
 * Pure functions, no I/O, no Node builtins (safe to import from a "use workflow" body).
 */

const SLUG_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export class ScopeError extends Error {
  override readonly name = "ScopeError";
}

/** True when `slug` is a canonical `owner/name` (no URL, no traversal, no whitespace). */
export function isCanonicalRepoSlug(slug: unknown): slug is string {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) return false;
  const [owner, name] = slug.split("/") as [string, string];
  for (const seg of [owner, name]) {
    if (seg === "." || seg === ".." || seg.startsWith(".") || seg.includes("..")) return false;
  }
  // `.git` suffix means someone pasted a clone URL tail; never treat it as the same repo.
  if (/\.git$/i.test(name)) return false;
  return true;
}

/**
 * Exact-match allowlist check. Both the candidate and each allowlist entry must be canonical
 * slugs; invalid allowlist entries are ignored (they can never match). Case-sensitive on purpose:
 * `Owner/Repo` is not `owner/repo` here, which can only deny, never widen, scope.
 */
export function isRepoAllowed(slug: unknown, allowedRepos: readonly string[]): boolean {
  if (!isCanonicalRepoSlug(slug)) return false;
  return allowedRepos.some((entry) => isCanonicalRepoSlug(entry) && entry === slug);
}

/** Throws ScopeError unless `slug` is allowlisted. The message never echoes more than 120 chars. */
export function assertRepoAllowed(slug: unknown, allowedRepos: readonly string[]): asserts slug is string {
  if (!isRepoAllowed(slug, allowedRepos)) {
    const shown = typeof slug === "string" ? JSON.stringify(slug.slice(0, 120)) : typeof slug;
    throw new ScopeError(`repo ${shown} is not in HUNT_ALLOWED_REPOS (exact owner/name match required)`);
  }
}

// --- Fix-PR diff gate --------------------------------------------------------------------------

const LOCKFILES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
]);

export type FixPrBlockReason =
  | "invalid-path"
  | "package-manifest"
  | "lockfile"
  | "ci-workflow"
  | "container-build"
  | "secret-file"
  | "git-internal";

/** Returns why `path` may not be edited by a fix PR, or null when it is allowed. */
export function fixPrBlockReason(path: string): FixPrBlockReason | null {
  if (
    typeof path !== "string" ||
    path.length === 0 ||
    path.length > 512 ||
    path.includes("\0") ||
    path.includes("\\") ||
    /[\r\n]/.test(path) ||
    path.startsWith("/") ||
    /^[A-Za-z]:/.test(path)
  ) {
    return "invalid-path";
  }
  const segs = path.split("/");
  if (segs.some((s) => s === "" || s === "." || s === "..")) return "invalid-path";

  const lower = segs.map((s) => s.toLowerCase());
  const base = lower[lower.length - 1]!;

  if (lower[0] === ".git" || lower.includes(".git")) return "git-internal";
  if (base === "package.json") return "package-manifest";
  if (LOCKFILES.has(base)) return "lockfile";
  if (lower[0] === ".github" && (lower[1] === "workflows" || lower[1] === "actions")) return "ci-workflow";
  if (base.startsWith("dockerfile") || base.endsWith(".dockerfile") || base === ".dockerignore") return "container-build";
  if (/^(docker-)?compose([.-].*)?\.ya?ml$/.test(base)) return "container-build";
  if (base === ".env" || base.startsWith(".env.") || base.endsWith(".env") || base === ".npmrc" || base === ".yarnrc.yml") {
    return "secret-file";
  }
  return null;
}

export function isPathBlockedForFixPr(path: string): boolean {
  return fixPrBlockReason(path) !== null;
}

/**
 * Extracts every path a unified git diff touches (old and new side of renames/copies/deletes).
 * Unparseable headers yield the raw token so the gate rejects it as an invalid path.
 */
export function changedPathsFromDiff(diff: string): string[] {
  const out = new Set<string>();
  const strip = (p: string) => {
    const t = p.trim().replace(/^"(.*)"$/, "$1");
    if (t === "/dev/null") return null;
    return t.replace(/^[ab]\//, "");
  };
  for (const line of diff.split("\n")) {
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^diff --git (\S+) (\S+)$/))) {
      for (const p of [m[1]!, m[2]!]) {
        const s = strip(p);
        if (s) out.add(s);
      }
    } else if ((m = line.match(/^(?:---|\+\+\+) (.+?)(?:\t.*)?$/))) {
      const s = strip(m[1]!);
      if (s) out.add(s);
    } else if ((m = line.match(/^(?:rename|copy) (?:from|to) (.+)$/))) {
      const s = strip(m[1]!);
      if (s) out.add(s);
    }
  }
  return [...out];
}

export interface FixPrDiffCheck {
  ok: boolean;
  paths: string[];
  blocked: { path: string; reason: FixPrBlockReason }[];
}

/** Gate for a fix PR: pass either the unified diff text or the list of changed paths. */
export function checkFixPrDiff(diffOrPaths: string | readonly string[]): FixPrDiffCheck {
  const paths = typeof diffOrPaths === "string" ? changedPathsFromDiff(diffOrPaths) : [...diffOrPaths];
  const blocked: FixPrDiffCheck["blocked"] = [];
  for (const path of paths) {
    const reason = fixPrBlockReason(path);
    if (reason) blocked.push({ path, reason });
  }
  // An empty diff is not a fix.
  return { ok: paths.length > 0 && blocked.length === 0, paths, blocked };
}
