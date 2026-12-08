import { describe, expect, it } from "vitest";
import { DEMO_REPO, FakeSandboxRunner } from "../testing/mocks.js";
import { chainFiles, collectLineCounts, memoryRepoReader, sandboxRepoReader, shQuote } from "./repo.js";

const PREPARED = { backend: "docker" as const, repo: { ...DEMO_REPO }, handle: "bp-repo-fake", workdir: "/repo" };

describe("memoryRepoReader", () => {
  const reader = memoryRepoReader({ "a.js": "one\ntwo\nthree\n", "node_modules/x.js": "x" });
  it("returns numbered slices and refuses unsafe paths", async () => {
    const s = await reader.readFile("./a.js", { startLine: 2, endLine: 2 });
    expect(s?.text).toBe("    2  two");
    expect(s?.totalLines).toBe(3);
    expect(await reader.readFile("../etc/passwd")).toBeNull();
    expect(await reader.readFile("/etc/passwd")).toBeNull();
    expect(await reader.readFile("missing.js")).toBeNull();
    expect(await reader.listFiles()).toEqual(["a.js"]);
  });
});

describe("sandboxRepoReader", () => {
  it("quotes paths and parses the wc/cat output", async () => {
    const sandbox = new FakeSandboxRunner((req) => (req.command.startsWith("find") ? { stdout: "src/a.js\nnode_modules/b.js\n../x\n" } : { stdout: "2\n---BP---\nl1\nl2\n" }));
    const reader = sandboxRepoReader(sandbox, PREPARED);
    expect(await reader.listFiles()).toEqual(["src/a.js"]);
    const s = await reader.readFile("src/it's.js");
    expect(s?.text).toBe("    1  l1\n    2  l2");
    expect(s?.totalLines).toBe(2);
    expect(sandbox.execs[1]?.command).toContain(shQuote("src/it's.js"));
    expect(await reader.readFile("../../etc/shadow")).toBeNull();
    expect(sandbox.execs).toHaveLength(2);
  });

  it("returns null for a missing file", async () => {
    const reader = sandboxRepoReader(new FakeSandboxRunner(() => ({ exitCode: 3 })), PREPARED);
    expect(await reader.readFile("nope.js")).toBeNull();
  });
});

describe("chain helpers", () => {
  it("extracts chain files and line counts", async () => {
    expect(chainFiles(["src/a.js:12", "./src/b.js:~4", "../x.js:1"])).toEqual(["src/a.js", "src/b.js"]);
    const counts = await collectLineCounts(memoryRepoReader({ "src/a.js": "1\n2\n" }), ["src/a.js", "src/b.js"]);
    expect(counts).toEqual({ "src/a.js": 2 });
  });
});
