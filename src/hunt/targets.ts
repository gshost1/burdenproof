/**
 * Where an allowlisted repo lives on this machine, and an exact snapshot of it.
 *
 * Operators map repo slugs to local checkouts (and optional deepsec exports) with env vars:
 *   BURDENPROOF_REPO_DIRS="owner/name=/abs/checkout,owner2/name2=/abs/other"
 *   BURDENPROOF_DEEPSEC_FILES="owner/name=/abs/deepsec-export.json"
 * Nothing here knows about any particular repo. The scope gate (HUNT_ALLOWED_REPOS) still decides
 * what may be hunted; a mapping alone never allows a repo.
 *
 * The snapshot is the committed tree at HEAD (`git archive`), so `repo.sha` is a real commit and
 * every sandbox, worker and verifier sees exactly that commit. Non-git directories get a content
 * hash instead.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { RepoSlugSchema } from "../contracts/schemas.js";
import type { PrepareRepoInput, RepoRef } from "../contracts/types.js";

export class TargetError extends Error {
  override readonly name = "TargetError";
}

type Env = Record<string, string | undefined>;

/** Parses `slug=/abs/path,slug2=/abs/path2` (also accepts newlines/semicolons). Relative paths resolve from `cwd`. */
export function parseSlugPathMap(raw: string | undefined, cwd: string = process.cwd()): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (raw ?? "").split(/[,;\n]/)) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf("=");
    if (eq <= 0) throw new TargetError(`invalid mapping ${JSON.stringify(item.slice(0, 80))} (want owner/name=/path)`);
    const slug = item.slice(0, eq).trim();
    const path = item.slice(eq + 1).trim();
    if (!RepoSlugSchema.safeParse(slug).success) throw new TargetError(`invalid repo slug ${JSON.stringify(slug.slice(0, 80))}`);
    if (!path) throw new TargetError(`empty path for ${slug}`);
    out.set(slug, isAbsolute(path) ? path : resolve(cwd, path));
  }
  return out;
}

export interface TargetLocation {
  slug: string;
  dir: string;
  deepsecFile: string | null;
}

/** Looks up the local checkout (and optional deepsec export) for `slug`. */
export function resolveTarget(slug: string, env: Env = process.env, cwd: string = process.cwd()): TargetLocation {
  const dirs = parseSlugPathMap(env.BURDENPROOF_REPO_DIRS, cwd);
  const dir = dirs.get(slug);
  if (!dir) throw new TargetError(`no local checkout mapped for ${slug} (set BURDENPROOF_REPO_DIRS="${slug}=/abs/path")`);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new TargetError(`checkout for ${slug} is not a directory`);
  const deepsec = parseSlugPathMap(env.BURDENPROOF_DEEPSEC_FILES, cwd).get(slug) ?? null;
  if (deepsec && !existsSync(deepsec)) throw new TargetError(`deepsec export for ${slug} does not exist`);
  return { slug, dir, deepsecFile: deepsec };
}

export interface RepoSnapshot {
  repo: RepoRef;
  /** Absolute directory holding exactly the snapshot (no .git). */
  checkoutDir: string;
  install: PrepareRepoInput["install"];
  /** "git" = committed HEAD tree; "content-hash" = directory copy hashed by content. */
  source: "git" | "content-hash";
  /** True when the working tree had uncommitted changes the snapshot does not include. */
  dirty: boolean;
}

function git(dir: string, args: string[], input?: Buffer): { ok: boolean; stdout: Buffer } {
  const r = spawnSync("git", ["-C", dir, ...args], { input, maxBuffer: 512 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
  return { ok: r.status === 0, stdout: r.stdout ?? Buffer.alloc(0) };
}

const SKIP_DIRS = new Set([".git", "node_modules"]);

function hashTree(dir: string): string {
  const h = createHash("sha1");
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      if (SKIP_DIRS.has(name)) continue;
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) h.update(relative(dir, p)).update("\0").update(readFileSync(p)).update("\0");
    }
  };
  walk(dir);
  return h.digest("hex");
}

/**
 * Copies the target into `destDir` (must not exist yet) at an exact revision and returns its RepoRef.
 * The install mode is `npm-ci-ignore-scripts` only when the snapshot has a lockfile.
 */
export function snapshotRepo(slug: string, dir: string, destDir: string): RepoSnapshot {
  if (existsSync(destDir)) throw new TargetError("snapshot destination already exists");
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  let sha: string;
  let source: RepoSnapshot["source"];
  let dirty = false;
  const head = git(dir, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const prefix = head.ok ? git(dir, ["rev-parse", "--show-prefix"]) : null;
  const top = head.ok ? git(dir, ["rev-parse", "--show-toplevel"]) : null;
  if (head.ok && prefix?.ok && top?.ok) {
    sha = head.stdout.toString("utf8").trim();
    const sub = prefix.stdout.toString("utf8").trim();
    const tree = sub ? `HEAD:${sub.replace(/\/$/, "")}` : "HEAD";
    // From the top level: run inside a subdirectory, `git archive` would re-apply the prefix.
    const tar = git(top.stdout.toString("utf8").trim(), ["archive", "--format=tar", tree]);
    if (!tar.ok) throw new TargetError(`git archive failed for ${slug}`);
    const x = spawnSync("tar", ["-x", "-f", "-", "-C", destDir, "--no-same-owner", "--no-same-permissions"], { input: tar.stdout, stdio: ["pipe", "ignore", "pipe"] });
    if (x.status !== 0) throw new TargetError(`extracting snapshot failed for ${slug}`);
    dirty = git(dir, ["status", "--porcelain", "--untracked-files=no", "--", "."]).stdout.toString("utf8").trim().length > 0;
    source = "git";
  } else {
    cpSync(dir, destDir, { recursive: true, filter: (src) => !SKIP_DIRS.has(src.split(/[\\/]/).pop() ?? "") });
    sha = hashTree(destDir);
    source = "content-hash";
  }
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new TargetError(`could not determine a 40-hex revision for ${slug}`);
  const hasLock = existsSync(join(destDir, "package-lock.json")) || existsSync(join(destDir, "npm-shrinkwrap.json"));
  return { repo: { slug, sha }, checkoutDir: destDir, install: hasLock ? "npm-ci-ignore-scripts" : "none", source, dirty };
}
