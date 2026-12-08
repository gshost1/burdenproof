import { describe, expect, it } from "vitest";
import {
  assertRepoAllowed,
  changedPathsFromDiff,
  checkFixPrDiff,
  fixPrBlockReason,
  isCanonicalRepoSlug,
  isPathBlockedForFixPr,
  isRepoAllowed,
  ScopeError,
} from "./scope.js";

const ALLOWED = ["burdenproof/demo-target", "acme/other-repo"];

describe("isRepoAllowed", () => {
  it("accepts exact matches", () => {
    expect(isRepoAllowed("burdenproof/demo-target", ALLOWED)).toBe(true);
    expect(isRepoAllowed("acme/other-repo", ALLOWED)).toBe(true);
  });

  it.each([
    ["case trick", "Burdenproof/demo-target"],
    ["upper name", "burdenproof/DEMO-TARGET"],
    ["https url", "https://github.com/burdenproof/demo-target"],
    ["git url", "git@github.com:burdenproof/demo-target.git"],
    ["github.com prefix", "github.com/burdenproof/demo-target"],
    [".git suffix", "burdenproof/demo-target.git"],
    ["extra segment", "burdenproof/demo-target/extra"],
    ["leading slash", "/burdenproof/demo-target"],
    ["trailing slash", "burdenproof/demo-target/"],
    ["traversal", "burdenproof/../demo-target"],
    ["dot-dot owner", "../demo-target"],
    ["leading whitespace", " burdenproof/demo-target"],
    ["trailing whitespace", "burdenproof/demo-target "],
    ["newline", "burdenproof/demo-target\n"],
    ["prefix only", "burdenproof/demo"],
    ["superstring", "burdenproof/demo-target2"],
    ["empty", ""],
    ["no slash", "demo-target"],
    ["backslash", "burdenproof\\demo-target"],
    ["unicode lookalike", "burdenproof/demo‐target"],
  ])("rejects %s", (_label, slug) => {
    expect(isRepoAllowed(slug, ALLOWED)).toBe(false);
  });

  it("rejects non-strings", () => {
    expect(isRepoAllowed(undefined, ALLOWED)).toBe(false);
    expect(isRepoAllowed(42, ALLOWED)).toBe(false);
    expect(isRepoAllowed({ slug: "burdenproof/demo-target" }, ALLOWED)).toBe(false);
  });

  it("empty allowlist allows nothing", () => {
    expect(isRepoAllowed("burdenproof/demo-target", [])).toBe(false);
  });

  it("ignores malformed allowlist entries", () => {
    expect(isRepoAllowed("a/b", ["https://github.com/a/b", " a/b", "a/b/"])).toBe(false);
    expect(isRepoAllowed("../x", ["../x"])).toBe(false);
  });

  it("canonical slug check", () => {
    expect(isCanonicalRepoSlug("owner/name")).toBe(true);
    expect(isCanonicalRepoSlug("owner/.hidden")).toBe(false);
    expect(isCanonicalRepoSlug("owner/a..b")).toBe(false);
  });
});

describe("assertRepoAllowed", () => {
  it("passes for allowlisted repos and throws ScopeError otherwise", () => {
    expect(() => assertRepoAllowed("burdenproof/demo-target", ALLOWED)).not.toThrow();
    expect(() => assertRepoAllowed("evil/repo", ALLOWED)).toThrow(ScopeError);
    expect(() => assertRepoAllowed("x".repeat(5000), ALLOWED)).toThrow(/not in HUNT_ALLOWED_REPOS/);
  });

  it("truncates the echoed slug", () => {
    try {
      assertRepoAllowed("y".repeat(5000), ALLOWED);
    } catch (e) {
      expect((e as Error).message.length).toBeLessThan(250);
    }
  });
});

describe("fix-PR diff gate", () => {
  it.each([
    ["package.json", "package-manifest"],
    ["packages/api/package.json", "package-manifest"],
    ["pnpm-lock.yaml", "lockfile"],
    ["package-lock.json", "lockfile"],
    ["yarn.lock", "lockfile"],
    ["bun.lock", "lockfile"],
    ["bun.lockb", "lockfile"],
    ["npm-shrinkwrap.json", "lockfile"],
    ["sub/dir/yarn.lock", "lockfile"],
    [".github/workflows/ci.yml", "ci-workflow"],
    [".GitHub/Workflows/release.yaml", "ci-workflow"],
    [".github/actions/setup/action.yml", "ci-workflow"],
    ["Dockerfile", "container-build"],
    ["Dockerfile.prod", "container-build"],
    ["services/web/dockerfile", "container-build"],
    ["app.dockerfile", "container-build"],
    ["docker-compose.yml", "container-build"],
    ["docker-compose.override.yaml", "container-build"],
    ["compose.yaml", "container-build"],
    [".env", "secret-file"],
    [".env.local", "secret-file"],
    ["config/production.env", "secret-file"],
    [".npmrc", "secret-file"],
    ["../outside.js", "invalid-path"],
    ["src/../../etc/passwd", "invalid-path"],
    ["/etc/passwd", "invalid-path"],
    ["C:/x.js", "invalid-path"],
    ["src\\a.js", "invalid-path"],
    ["src//a.js", "invalid-path"],
    ["./src/a.js", "invalid-path"],
    ["", "invalid-path"],
    [".git/config", "git-internal"],
    ["sub/.git/hooks/pre-commit", "git-internal"],
  ])("blocks %s (%s)", (path, reason) => {
    expect(fixPrBlockReason(path)).toBe(reason);
    expect(isPathBlockedForFixPr(path)).toBe(true);
  });

  it.each(["src/routes/download.js", "lib/auth/session.ts", "test/download.test.js", "README.md", ".github/CODEOWNERS", "docs/env.md"])(
    "allows %s",
    (path) => {
      expect(fixPrBlockReason(path)).toBeNull();
    },
  );

  it("parses unified diffs including renames and deletes", () => {
    const diff = [
      "diff --git a/src/a.js b/src/a.js",
      "index 1..2 100644",
      "--- a/src/a.js",
      "+++ b/src/a.js",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "diff --git a/old.js b/new.js",
      "similarity index 90%",
      "rename from old.js",
      "rename to new.js",
      "diff --git a/gone.js b/gone.js",
      "deleted file mode 100644",
      "--- a/gone.js",
      "+++ /dev/null",
    ].join("\n");
    expect(changedPathsFromDiff(diff).sort()).toEqual(["gone.js", "new.js", "old.js", "src/a.js"]);
    expect(checkFixPrDiff(diff)).toMatchObject({ ok: true, blocked: [] });
  });

  it("rejects a diff that touches a lockfile or workflow", () => {
    const diff = [
      "diff --git a/src/a.js b/src/a.js",
      "--- a/src/a.js",
      "+++ b/src/a.js",
      "diff --git a/package-lock.json b/package-lock.json",
      "--- a/package-lock.json",
      "+++ b/package-lock.json",
      "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
    ].join("\n");
    const r = checkFixPrDiff(diff);
    expect(r.ok).toBe(false);
    expect(r.blocked.map((b) => b.reason).sort()).toEqual(["ci-workflow", "lockfile"]);
  });

  it("rejects a rename that smuggles a file out of the tree", () => {
    const r = checkFixPrDiff(["src/a.js", "../../home/user/.ssh/authorized_keys"]);
    expect(r.ok).toBe(false);
    expect(r.blocked[0]?.reason).toBe("invalid-path");
  });

  it("an empty diff is not ok", () => {
    expect(checkFixPrDiff("").ok).toBe(false);
    expect(checkFixPrDiff([]).ok).toBe(false);
  });
});
