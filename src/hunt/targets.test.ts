import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseSlugPathMap, resolveTarget, snapshotRepo, TargetError } from "./targets.js";

const base = mkdtempSync(path.join(tmpdir(), "bp-targets-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

describe("parseSlugPathMap / resolveTarget", () => {
  it("parses slug=path lists and resolves relative paths from cwd", () => {
    const m = parseSlugPathMap("a/b=rel/dir, c/d=/abs/x;\ne/f=y", "/base");
    expect([...m]).toEqual([
      ["a/b", "/base/rel/dir"],
      ["c/d", "/abs/x"],
      ["e/f", "/base/y"],
    ]);
    expect(parseSlugPathMap(undefined).size).toBe(0);
  });

  it("rejects malformed entries", () => {
    expect(() => parseSlugPathMap("no-equals")).toThrow(TargetError);
    expect(() => parseSlugPathMap("bad slug=/x")).toThrow(TargetError);
    expect(() => parseSlugPathMap("a/b=")).toThrow(TargetError);
  });

  it("needs a mapped, existing checkout; the deepsec export is optional but must exist when mapped", () => {
    const dir = mkdtempSync(path.join(base, "t-"));
    expect(() => resolveTarget("a/b", {})).toThrow(/no local checkout mapped/);
    expect(() => resolveTarget("a/b", { BURDENPROOF_REPO_DIRS: `a/b=${dir}/missing` })).toThrow(/not a directory/);
    expect(resolveTarget("a/b", { BURDENPROOF_REPO_DIRS: `a/b=${dir}` })).toEqual({ slug: "a/b", dir, deepsecFile: null });
    expect(() => resolveTarget("a/b", { BURDENPROOF_REPO_DIRS: `a/b=${dir}`, BURDENPROOF_DEEPSEC_FILES: `a/b=${dir}/nope.json` })).toThrow(/does not exist/);
  });
});

describe("snapshotRepo", () => {
  it("snapshots the committed HEAD tree of a git subdirectory (uncommitted edits excluded, dirty flagged)", () => {
    const repo = mkdtempSync(path.join(base, "git-"));
    git(repo, "init", "-q");
    mkdirSync(path.join(repo, "app", "src"), { recursive: true });
    writeFileSync(path.join(repo, "app", "src", "a.js"), "committed\n");
    writeFileSync(path.join(repo, "app", "package-lock.json"), "{}\n");
    writeFileSync(path.join(repo, "outside.txt"), "x\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    const sha = git(repo, "rev-parse", "HEAD");
    writeFileSync(path.join(repo, "app", "src", "a.js"), "EDITED\n");
    writeFileSync(path.join(repo, "app", "untracked.js"), "u\n");

    const dest = path.join(base, "snap-git");
    const s = snapshotRepo("o/app", path.join(repo, "app"), dest);
    expect(s).toMatchObject({ repo: { slug: "o/app", sha }, source: "git", dirty: true, install: "npm-ci-ignore-scripts" });
    expect(readFileSync(path.join(dest, "src", "a.js"), "utf8")).toBe("committed\n");
    expect(existsSync(path.join(dest, "untracked.js"))).toBe(false);
    expect(existsSync(path.join(dest, "outside.txt"))).toBe(false);
    expect(existsSync(path.join(dest, ".git"))).toBe(false);
    expect(() => snapshotRepo("o/app", path.join(repo, "app"), dest)).toThrow(/already exists/);
  });

  it("copies a non-git directory and pins it by content hash (no lockfile -> no install)", () => {
    const dir = mkdtempSync(path.join(base, "plain-"));
    mkdirSync(path.join(dir, "node_modules", "x"), { recursive: true });
    writeFileSync(path.join(dir, "node_modules", "x", "i.js"), "skip\n");
    writeFileSync(path.join(dir, "index.js"), "hello\n");
    const a = snapshotRepo("o/plain", dir, path.join(base, "snap-a"));
    const b = snapshotRepo("o/plain", dir, path.join(base, "snap-b"));
    expect(a.source).toBe("content-hash");
    expect(a.install).toBe("none");
    expect(a.repo.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(b.repo.sha).toBe(a.repo.sha);
    expect(existsSync(path.join(base, "snap-a", "node_modules"))).toBe(false);
    writeFileSync(path.join(dir, "index.js"), "changed\n");
    expect(snapshotRepo("o/plain", dir, path.join(base, "snap-c")).repo.sha).not.toBe(a.repo.sha);
  });
});
