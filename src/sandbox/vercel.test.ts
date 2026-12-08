import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sandboxConfig } from "../config.js";
import type { PreparedRepo } from "../contracts/types.js";
import { SandboxError } from "./common.js";
import {
  VERCEL_WORKDIR,
  VercelSandboxRunner,
  listUploadFiles,
  nodeMajor,
  type VercelCommandFinished,
  type VercelCreateParams,
  type VercelNetworkPolicy,
  type VercelRunParams,
  type VercelSandboxConfig,
  type VercelSandboxLike,
  type VercelSdk,
} from "./vercel.js";

const CFG = sandboxConfig({ BURDENPROOF_SANDBOX: "vercel" }) as VercelSandboxConfig;
const REPO = { slug: "acme/demo-target", sha: "0123456789abcdef0123456789abcdef01234567" };

type RunHandler = (p: VercelRunParams, sb: MockSandbox) => Promise<{ exitCode: number | null; stdout?: string; stderr?: string }>;

function finished(exitCode: number | null, stdout = "", stderr = ""): VercelCommandFinished {
  return { exitCode, stdout: async () => stdout, stderr: async () => stderr };
}

function write(w: Writable | undefined, s: string | undefined) {
  if (w && s) w.write(Buffer.from(s));
}

class MockSandbox implements VercelSandboxLike {
  log: string[] = [];
  files = new Map<string, string>();
  policy: VercelNetworkPolicy;
  stopped = 0;
  deleted: { deleteOrphanSnapshots?: boolean }[] = [];
  constructor(
    readonly params: VercelCreateParams,
    private readonly onRun: RunHandler,
    private readonly snapId = "snap_abc123",
  ) {
    this.policy = params.networkPolicy;
  }
  async runCommand(p: VercelRunParams) {
    this.log.push(`run ${p.cmd} ${(p.args ?? []).join(" ")}`);
    const r = await this.onRun(p, this);
    write(p.stdout, r.stdout);
    write(p.stderr, r.stderr);
    return finished(r.exitCode, p.stdout ? "" : (r.stdout ?? ""), p.stderr ? "" : (r.stderr ?? ""));
  }
  async writeFiles(files: { path: string; content: string | Uint8Array }[]) {
    this.log.push(`write ${files.length}`);
    for (const f of files) this.files.set(f.path, typeof f.content === "string" ? f.content : Buffer.from(f.content).toString("utf8"));
  }
  async update(p: { networkPolicy: VercelNetworkPolicy }) {
    this.log.push(`update ${JSON.stringify(p.networkPolicy)}`);
    this.policy = p.networkPolicy;
  }
  async snapshot() {
    this.log.push("snapshot");
    return { snapshotId: this.snapId };
  }
  async stop() {
    this.log.push("stop");
    this.stopped++;
  }
  async delete(opts?: { deleteOrphanSnapshots?: boolean }) {
    this.log.push("delete");
    this.deleted.push(opts ?? {});
  }
}

const defaultRun: RunHandler = async (p) => {
  if (p.cmd === "node" && p.args?.[0] === "--version") return { exitCode: 0, stdout: "v24.11.0\n" };
  if (p.cmd === "npm") return { exitCode: 0, stdout: "added 0 packages\n" };
  if (p.cmd === "sh") return { exitCode: 0, stdout: "ok\n" };
  return { exitCode: 0 };
};

class MockSdk implements VercelSdk {
  created: MockSandbox[] = [];
  deletedSnapshots: string[] = [];
  snapshotsAlive = new Set<string>(["snap_abc123"]);
  onRun: RunHandler = defaultRun;
  createError: Error | null = null;
  deleteError: unknown = null;
  async createSandbox(params: VercelCreateParams) {
    if (this.createError) throw this.createError;
    const sb = new MockSandbox(params, (p, s) => this.onRun(p, s));
    this.created.push(sb);
    return sb;
  }
  async deleteSnapshot(id: string) {
    if (this.deleteError) throw this.deleteError;
    if (!this.snapshotsAlive.delete(id)) throw Object.assign(new Error("Snapshot not found"), { response: { status: 404 } });
    this.deletedSnapshots.push(id);
  }
}

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bp-vercel-test-"));
  await writeFile(join(dir, "package.json"), "{}");
  await writeFile(join(dir, "package-lock.json"), "{}");
  await mkdir(join(dir, "src"));
  await writeFile(join(dir, "src", "a.js"), "export const a = 1;");
  await mkdir(join(dir, ".git"));
  await writeFile(join(dir, ".git", "HEAD"), "ref");
  await mkdir(join(dir, "node_modules"));
  await writeFile(join(dir, "node_modules", "x.js"), "x");
  await symlink("/etc/passwd", join(dir, "passwd-link"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function prepared(over: Partial<PreparedRepo> = {}): PreparedRepo {
  return { backend: "vercel", repo: REPO, handle: "snap_abc123", workdir: VERCEL_WORKDIR, ...over };
}

describe("vercel sandbox: helpers", () => {
  it("default vercel config is deny-all with registry-only install network", () => {
    expect(CFG.networkPolicy).toBe("deny-all");
    expect(CFG.installNetworkAllow).toEqual(["registry.npmjs.org"]);
  });
  it("nodeMajor", () => {
    expect(nodeMajor("v24.1.0\n")).toBe(24);
    expect(nodeMajor("v22.0.0")).toBe(22);
    expect(nodeMajor("garbage")).toBeNull();
  });
  it("listUploadFiles skips .git, node_modules and symlinks", async () => {
    const files = await listUploadFiles(dir);
    expect(files.map((f) => f.rel)).toEqual(["package-lock.json", "package.json", "src/a.js"]);
  });
});

describe("vercel sandbox: prepareRepo (mock SDK)", () => {
  it("uploads, checks node, installs with registry-only network, then deny-all + snapshot + teardown", async () => {
    const sdk = new MockSdk();
    const runner = new VercelSandboxRunner(CFG, { sdk });
    const p = await runner.prepareRepo({ repo: REPO, checkoutDir: dir, install: "npm-ci-ignore-scripts" });
    expect(p).toEqual({ backend: "vercel", repo: REPO, handle: "snap_abc123", workdir: VERCEL_WORKDIR });

    const sb = sdk.created[0]!;
    expect(sdk.created).toHaveLength(1);
    expect(sb.params.image).toBe("vercel/sandbox/universal");
    expect(sb.params.source).toBeUndefined();
    expect(sb.params.networkPolicy).toEqual({ allow: ["registry.npmjs.org"] });
    expect(sb.params.resources).toEqual({ vcpus: CFG.vcpus });
    expect(Object.keys(sb.params.tags).length).toBeLessThanOrEqual(5);
    expect([...sb.files.keys()].sort()).toEqual([`${VERCEL_WORKDIR}/package-lock.json`, `${VERCEL_WORKDIR}/package.json`, `${VERCEL_WORKDIR}/src/a.js`]);
    expect(sb.log).toEqual([
      `run mkdir -p ${VERCEL_WORKDIR}`,
      "write 3",
      "run node --version",
      "run npm ci --ignore-scripts --no-audit --no-fund",
      'update "deny-all"',
      "snapshot",
      "stop",
      "delete",
    ]);
    expect(sb.policy).toBe("deny-all");
    expect(sb.deleted[0]).toEqual({ deleteOrphanSnapshots: false });
  });

  it("install=none never opens the network", async () => {
    const sdk = new MockSdk();
    await new VercelSandboxRunner(CFG, { sdk }).prepareRepo({ repo: REPO, checkoutDir: dir, install: "none" });
    const sb = sdk.created[0]!;
    expect(sb.params.networkPolicy).toBe("deny-all");
    expect(sb.log.some((l) => l.startsWith("run npm"))).toBe(false);
  });

  it("rejects Node < 24 and still tears down", async () => {
    const sdk = new MockSdk();
    sdk.onRun = async (p) => (p.cmd === "node" ? { exitCode: 0, stdout: "v22.3.0" } : { exitCode: 0 });
    await expect(new VercelSandboxRunner(CFG, { sdk }).prepareRepo({ repo: REPO, checkoutDir: dir, install: "none" })).rejects.toThrow(/Node 22/);
    expect(sdk.created[0]!.log.slice(-2)).toEqual(["stop", "delete"]);
    expect(sdk.created[0]!.log).not.toContain("snapshot");
  });

  it("surfaces npm ci failure (capped stderr) and tears down", async () => {
    const sdk = new MockSdk();
    sdk.onRun = async (p) => (p.cmd === "npm" ? { exitCode: 1, stderr: "npm ERR! lock mismatch" } : defaultRun(p, sdk.created[0]!));
    await expect(
      new VercelSandboxRunner(CFG, { sdk }).prepareRepo({ repo: REPO, checkoutDir: dir, install: "npm-ci-ignore-scripts" }),
    ).rejects.toThrow(/npm ERR! lock mismatch/);
    expect(sdk.created[0]!.stopped).toBe(1);
  });

  it("requires a lockfile for npm ci before creating anything", async () => {
    await rm(join(dir, "package-lock.json"));
    const sdk = new MockSdk();
    await expect(
      new VercelSandboxRunner(CFG, { sdk }).prepareRepo({ repo: REPO, checkoutDir: dir, install: "npm-ci-ignore-scripts" }),
    ).rejects.toThrow(/lock/);
    expect(sdk.created).toHaveLength(0);
  });

  it("wraps create errors without leaking credentials", async () => {
    const sdk = new MockSdk();
    sdk.createError = new Error("401 Unauthorized: Bearer sk_live_SECRET123 rejected");
    const err: unknown = await new VercelSandboxRunner(CFG, { sdk })
      .prepareRepo({ repo: REPO, checkoutDir: dir, install: "none" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxError);
    expect((err as Error).message).not.toContain("sk_live_SECRET123");
  });

  it("rejects non-vercel config", () => {
    expect(() => new VercelSandboxRunner(sandboxConfig({}) as unknown as VercelSandboxConfig, { sdk: new MockSdk() })).toThrow();
  });
});

describe("vercel sandbox: exec (mock SDK)", () => {
  it("runs in a fresh deny-all sandbox from the snapshot and tears it down", async () => {
    const sdk = new MockSdk();
    sdk.onRun = async (p) => (p.cmd === "sh" ? { exitCode: 2, stdout: "out", stderr: "err" } : { exitCode: 0 });
    const runner = new VercelSandboxRunner(CFG, { sdk });
    const r = await runner.exec(prepared(), { command: "node src/a.js" });
    expect(r).toMatchObject({ exitCode: 2, stdout: "out", stderr: "err", truncated: false, timedOut: false });
    const sb = sdk.created[0]!;
    expect(sb.params.source).toEqual({ type: "snapshot", snapshotId: "snap_abc123" });
    expect(sb.params.image).toBeUndefined();
    expect(sb.params.networkPolicy).toBe("deny-all");
    expect(sb.log).toEqual(["run sh -c node src/a.js", "stop", "delete"]);
  });

  it("passes cwd, timeout and writes repro files under /tmp/bp-repro", async () => {
    const sdk = new MockSdk();
    const seen: VercelRunParams[] = [];
    sdk.onRun = async (p) => {
      seen.push(p);
      return { exitCode: 0 };
    };
    await new VercelSandboxRunner(CFG, { sdk }).exec(prepared(), {
      command: "node /tmp/bp-repro/poc/x.mjs",
      timeoutMs: 5_000,
      files: [
        { path: "poc/x.mjs", content: "1" },
        { path: "y.txt", content: "2" },
      ],
    });
    const sb = sdk.created[0]!;
    expect(sb.log[0]).toBe("run mkdir -p /tmp/bp-repro/poc /tmp/bp-repro");
    expect([...sb.files.entries()]).toEqual([
      ["/tmp/bp-repro/poc/x.mjs", "1"],
      ["/tmp/bp-repro/y.txt", "2"],
    ]);
    const sh = seen.find((p) => p.cmd === "sh")!;
    expect(sh.cwd).toBe(VERCEL_WORKDIR);
    expect(sh.timeoutMs).toBe(5_000);
    expect(sh.signal).toBeInstanceOf(AbortSignal);
    expect(sb.params.timeout).toBe(5_000 + 120_000);
  });

  it("caps output per stream", async () => {
    const sdk = new MockSdk();
    sdk.onRun = async () => ({ exitCode: 0, stdout: "y".repeat(50_000), stderr: "e".repeat(10) });
    const r = await new VercelSandboxRunner(CFG, { sdk }).exec(prepared(), { command: "yes" });
    expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(CFG.outputCapBytes);
    expect(r.stderr).toBe("e".repeat(10));
    expect(r.truncated).toBe(true);
  });

  it("reports a SIGKILL at the deadline as a timeout", async () => {
    const sdk = new MockSdk();
    sdk.onRun = async () => {
      await new Promise((r) => setTimeout(r, 1_050));
      return { exitCode: 137 };
    };
    const r = await new VercelSandboxRunner(CFG, { sdk }).exec(prepared(), { command: "sleep 99", timeoutMs: 1_000 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(sdk.created[0]!.stopped).toBe(1);
  });

  it("tears down even when the command errors", async () => {
    const sdk = new MockSdk();
    sdk.onRun = async () => {
      throw new Error("stream reset");
    };
    await expect(new VercelSandboxRunner(CFG, { sdk }).exec(prepared(), { command: "true" })).rejects.toThrow(/stream reset/);
    expect(sdk.created[0]!.log.slice(-2)).toEqual(["stop", "delete"]);
  });

  it("validates handle and request before creating a sandbox", async () => {
    const sdk = new MockSdk();
    const runner = new VercelSandboxRunner(CFG, { sdk });
    await expect(runner.exec(prepared({ handle: "../x" }), { command: "true" })).rejects.toThrow(SandboxError);
    await expect(runner.exec(prepared({ backend: "docker" }), { command: "true" })).rejects.toThrow(SandboxError);
    await expect(runner.exec(prepared({ workdir: "/" }), { command: "true" })).rejects.toThrow(SandboxError);
    await expect(runner.exec(prepared(), { command: "true", files: [{ path: "../../etc/x", content: "" }] })).rejects.toThrow(/path/);
    expect(sdk.created).toHaveLength(0);
  });
});

describe("vercel sandbox: dispose (mock SDK)", () => {
  it("deletes the snapshot once and is idempotent", async () => {
    const sdk = new MockSdk();
    const runner = new VercelSandboxRunner(CFG, { sdk });
    await runner.dispose(prepared());
    await runner.dispose(prepared());
    expect(sdk.deletedSnapshots).toEqual(["snap_abc123"]);
  });
  it("surfaces other errors", async () => {
    const sdk = new MockSdk();
    sdk.deleteError = Object.assign(new Error("500 boom"), { response: { status: 500 } });
    await expect(new VercelSandboxRunner(CFG, { sdk }).dispose(prepared())).rejects.toThrow(/500 boom/);
  });
});
