import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sandboxConfig } from "../config.js";
import type { PreparedRepo, SandboxConfig } from "../contracts/types.js";
import { REPRO_DIR, SandboxError } from "./common.js";
import {
  DOCKER_LABEL,
  DockerSandboxRunner,
  EXEC_WITH_FILES_SH,
  REPRO_WRITER_JS,
  hardeningFlags,
  phaseADockerfile,
  spawnDockerCli,
  type DockerCli,
  type DockerRunResult,
  type DockerSandboxConfig,
} from "./docker.js";

const CFG: DockerSandboxConfig = {
  backend: "docker",
  baseImage: "node:24-bookworm-slim@sha256:" + "a".repeat(64),
  timeoutMs: 30_000,
  outputCapBytes: 16_384,
  memory: "512m",
  cpus: 1,
  pidsLimit: 64,
  tmpfsSize: "64m",
};
const REPO = { slug: "acme/demo-target", sha: "0123456789abcdef0123456789abcdef01234567" };

interface Call {
  kind: "run" | "stream";
  args: string[];
  input?: string;
}

/** Records every docker invocation; behaviour is scripted per sub-command. */
class FakeCli implements DockerCli {
  calls: Call[] = [];
  runImpl: (args: string[]) => DockerRunResult = () => ({ code: 0, stdout: "", stderr: "" });
  streamImpl: (args: string[], out: (s: string) => void, err: (s: string) => void) => Promise<number | null> = async () => 0;
  killed = 0;

  async run(args: string[], opts: { input?: string } = {}) {
    this.calls.push({ kind: "run", args, input: opts.input });
    return this.runImpl(args);
  }
  stream(args: string[], opts: { input?: string; onStdout(c: Buffer): void; onStderr(c: Buffer): void }) {
    this.calls.push({ kind: "stream", args, input: opts.input });
    const exit = this.streamImpl(
      args,
      (s) => opts.onStdout(Buffer.from(s)),
      (s) => opts.onStderr(Buffer.from(s)),
    );
    return { exit, kill: () => void this.killed++ };
  }
  sub(name: string) {
    return this.calls.filter((c) => c.args[0] === name || (c.args[0] === "image" && c.args[1] === name));
  }
}

async function makeCheckout(withLock = true) {
  const dir = await mkdtemp(join(tmpdir(), "bp-docker-test-"));
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0", type: "module" }));
  if (withLock) {
    await writeFile(
      join(dir, "package-lock.json"),
      JSON.stringify({ name: "demo", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "demo", version: "1.0.0" } } }),
    );
  }
  await writeFile(join(dir, "index.js"), "export const x = 1;\n");
  await mkdir(join(dir, ".git"));
  await writeFile(join(dir, ".git", "config"), "secret-ish");
  await mkdir(join(dir, "node_modules", "evil"), { recursive: true });
  await writeFile(join(dir, "node_modules", "evil", "index.js"), "boom");
  return dir;
}

function prepared(over: Partial<PreparedRepo> = {}): PreparedRepo {
  return { backend: "docker", repo: REPO, handle: "bp-repo-0123abcd-0123456789ab-a1b2c3", workdir: "/repo", ...over };
}

describe("docker sandbox: pure pieces", () => {
  it("hardening flags match the locked architecture exactly", () => {
    expect(hardeningFlags(CFG).join(" ")).toBe(
      "--network none --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m --cap-drop=ALL --security-opt no-new-privileges --user 65534:65534 --pids-limit 64 --memory 512m --cpus 1",
    );
  });

  it("Phase A Dockerfile pins the base, installs with --ignore-scripts only when asked", () => {
    const df = phaseADockerfile(CFG.baseImage, "npm-ci-ignore-scripts");
    expect(df.split("\n")[0]).toBe(`FROM ${CFG.baseImage}`);
    expect(df).toContain("RUN npm ci --ignore-scripts");
    expect(df).toContain("COPY repo/ /repo/");
    expect(phaseADockerfile(CFG.baseImage, "none")).not.toContain("npm ci");
  });

  it("the default config base image is digest-pinned", () => {
    const sb = sandboxConfig({}) as SandboxConfig;
    if (sb.backend === "docker") expect(sb.baseImage).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it("rejects a non-docker config", () => {
    expect(
      () =>
        new DockerSandboxRunner({
          backend: "vercel",
          image: "x",
          installNetworkAllow: [],
          timeoutMs: 1000,
          outputCapBytes: 1024,
          vcpus: 1,
          networkPolicy: "deny-all",
        } as unknown as DockerSandboxConfig),
    ).toThrow();
  });
});

describe("docker sandbox: prepareRepo (fake CLI)", () => {
  it("builds from a clean copy with a stdin Dockerfile and returns a valid handle", async () => {
    const dir = await makeCheckout();
    const cli = new FakeCli();
    const tmpRoot = await mkdtemp(join(tmpdir(), "bp-prep-root-"));
    let ctxSeen = "";
    let ctxListing: string[] = [];
    cli.runImpl = (args) => {
      if (args[0] === "build") {
        ctxSeen = args[args.length - 1]!;
        // Snapshot the staged context synchronously enough for assertions below.
        ctxListing = readdirSync(join(ctxSeen, "repo")) as string[];
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    try {
      const runner = new DockerSandboxRunner(CFG, { cli, tmpRoot });
      const p = await runner.prepareRepo({ repo: REPO, checkoutDir: dir, install: "npm-ci-ignore-scripts" });
      expect(p.backend).toBe("docker");
      expect(p.workdir).toBe("/repo");
      expect(p.handle).toMatch(/^bp-repo-[a-z0-9]{8}-0123456789ab-[0-9a-f]{6}$/);
      const build = cli.calls.find((c) => c.args[0] === "build")!;
      expect(build.args).toEqual(expect.arrayContaining(["-f", "-", "-t", p.handle, "--label", `${DOCKER_LABEL}=repo`]));
      expect(build.input).toContain(`FROM ${CFG.baseImage}`);
      expect(build.input).toContain("npm ci --ignore-scripts");
      expect(ctxListing.sort()).toEqual(["index.js", "package-lock.json", "package.json"]);
      // build context is removed afterwards
      expect(existsSync(ctxSeen)).toBe(false);
      expect(readdirSync(tmpRoot)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("refuses npm ci without a lockfile and cleans the temp dir", async () => {
    const dir = await makeCheckout(false);
    const tmpRoot = await mkdtemp(join(tmpdir(), "bp-prep-root-"));
    const cli = new FakeCli();
    try {
      const runner = new DockerSandboxRunner(CFG, { cli, tmpRoot });
      await expect(runner.prepareRepo({ repo: REPO, checkoutDir: dir, install: "npm-ci-ignore-scripts" })).rejects.toThrow(/lock/);
      expect(cli.calls).toHaveLength(0);
      expect(readdirSync(tmpRoot)).toEqual([]);
      // install: none works without a lockfile
      await expect(runner.prepareRepo({ repo: REPO, checkoutDir: dir, install: "none" })).resolves.toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("removes the half-built tag and throws on build failure", async () => {
    const dir = await makeCheckout();
    const cli = new FakeCli();
    cli.runImpl = (args) => (args[0] === "build" ? { code: 1, stdout: "", stderr: "npm ERR! boom" } : { code: 0, stdout: "", stderr: "" });
    try {
      const runner = new DockerSandboxRunner(CFG, { cli });
      await expect(runner.prepareRepo({ repo: REPO, checkoutDir: dir, install: "npm-ci-ignore-scripts" })).rejects.toThrow(/npm ERR! boom/);
      expect(cli.calls.some((c) => c.args.slice(0, 3).join(" ") === "image rm -f")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates inputs", async () => {
    const runner = new DockerSandboxRunner(CFG, { cli: new FakeCli() });
    await expect(runner.prepareRepo({ repo: REPO, checkoutDir: "relative/dir", install: "none" })).rejects.toThrow(/absolute/);
    await expect(runner.prepareRepo({ repo: REPO, checkoutDir: "/definitely/not/here", install: "none" })).rejects.toThrow(/directory/);
    await expect(runner.prepareRepo({ repo: { slug: "x", sha: "nope" }, checkoutDir: "/tmp", install: "none" })).rejects.toThrow();
  });
});

describe("docker sandbox: exec (fake CLI)", () => {
  it("runs a fresh hardened container and always removes it", async () => {
    const cli = new FakeCli();
    cli.streamImpl = async (_a, out, err) => {
      out("hello\n");
      err("warn\n");
      return 3;
    };
    const runner = new DockerSandboxRunner(CFG, { cli });
    const r = await runner.exec(prepared(), { command: "node index.js" });
    expect(r).toMatchObject({ exitCode: 3, stdout: "hello\n", stderr: "warn\n", truncated: false, timedOut: false });

    const run = cli.calls.find((c) => c.kind === "stream")!;
    const name = run.args[run.args.indexOf("--name") + 1]!;
    expect(name).toMatch(/^bp-exec-/);
    const flags = run.args.join(" ");
    expect(flags).toContain(hardeningFlags(CFG).join(" "));
    expect(flags).toContain("--pull never");
    expect(run.args).not.toContain("-v");
    expect(run.args).not.toContain("--mount");
    expect(run.args).not.toContain("-i");
    expect(run.args.slice(-4)).toEqual([prepared().handle, "sh", "-c", "node index.js"]);
    expect(run.args[run.args.indexOf("--workdir") + 1]).toBe("/repo");
    expect(cli.calls.at(-1)!.args).toEqual(["rm", "-f", name]);
  });

  it("injects repro files over stdin, never via mounts", async () => {
    const cli = new FakeCli();
    const runner = new DockerSandboxRunner(CFG, { cli });
    const files = [{ path: "poc/a.js", content: "console.log('x')" }];
    await runner.exec(prepared(), { command: "node /tmp/bp-repro/poc/a.js", files });
    const run = cli.calls.find((c) => c.kind === "stream")!;
    expect(run.args).toContain("-i");
    expect(run.args.slice(-6)).toEqual(["sh", "-c", EXEC_WITH_FILES_SH, "bp-sh", REPRO_WRITER_JS, "node /tmp/bp-repro/poc/a.js"]);
    expect(JSON.parse(run.input!)).toEqual(files);
    expect(REPRO_WRITER_JS).toContain(JSON.stringify(REPRO_DIR));
  });

  it("caps each stream at outputCapBytes and flags truncation", async () => {
    const cli = new FakeCli();
    cli.streamImpl = async (_a, out) => {
      for (let i = 0; i < 40; i++) out("x".repeat(1_000));
      return 0;
    };
    const runner = new DockerSandboxRunner(CFG, { cli });
    const r = await runner.exec(prepared(), { command: "yes" });
    expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(CFG.outputCapBytes);
    expect(r.truncated).toBe(true);
  });

  it("times out: docker kill, exitCode null, still rm -f", async () => {
    const cli = new FakeCli();
    let release!: (c: number | null) => void;
    cli.streamImpl = () => new Promise((res) => (release = res));
    cli.runImpl = (args) => {
      if (args[0] === "kill") setTimeout(() => release(137), 5);
      return { code: 0, stdout: "", stderr: "" };
    };
    const runner = new DockerSandboxRunner(CFG, { cli });
    const r = await runner.exec(prepared(), { command: "sleep 100", timeoutMs: 50 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    const sargs = cli.calls.find((c) => c.kind === "stream")!.args;
    const name = sargs[sargs.indexOf("--name") + 1]!;
    expect(cli.calls.some((c) => c.args.join(" ") === `kill ${name}`)).toBe(true);
    expect(cli.calls.at(-1)!.args).toEqual(["rm", "-f", name]);
  });

  it("removes the container even if the docker client throws", async () => {
    const cli = new FakeCli();
    cli.streamImpl = async () => {
      throw new Error("client died");
    };
    const runner = new DockerSandboxRunner(CFG, { cli });
    await expect(runner.exec(prepared(), { command: "true" })).rejects.toThrow("client died");
    expect(cli.calls.at(-1)!.args[0]).toBe("rm");
  });

  it("rejects bad handles, unknown images and bad requests before running anything", async () => {
    const cli = new FakeCli();
    const runner = new DockerSandboxRunner(CFG, { cli });
    await expect(runner.exec(prepared({ handle: "alpine; rm -rf /" }), { command: "true" })).rejects.toThrow(SandboxError);
    await expect(runner.exec(prepared({ handle: "node:24" }), { command: "true" })).rejects.toThrow(SandboxError);
    await expect(runner.exec(prepared({ workdir: "/" }), { command: "true" })).rejects.toThrow(SandboxError);
    await expect(runner.exec(prepared({ backend: "vercel" }), { command: "true" })).rejects.toThrow(SandboxError);
    await expect(runner.exec(prepared(), { command: "" })).rejects.toThrow(/empty/);
    await expect(runner.exec(prepared(), { command: "true", files: [{ path: "../x", content: "" }] })).rejects.toThrow(/path/);
    await expect(runner.exec(prepared(), { command: "true", files: [{ path: "/etc/x", content: "" }] })).rejects.toThrow(/path/);
    await expect(
      runner.exec(prepared(), { command: "true", files: Array.from({ length: 5 }, (_, i) => ({ path: `f${i}`, content: "" })) }),
    ).rejects.toThrow(/repro files/);
    await expect(runner.exec(prepared(), { command: "true", files: [{ path: "a", content: "x".repeat(16_385) }] })).rejects.toThrow(/bytes/);
    expect(cli.calls).toHaveLength(0);

    cli.runImpl = (args) => (args[1] === "inspect" ? { code: 1, stdout: "", stderr: "No such image" } : { code: 0, stdout: "", stderr: "" });
    await expect(runner.exec(prepared(), { command: "true" })).rejects.toThrow(/not found/);
    expect(cli.calls.filter((c) => c.kind === "stream")).toHaveLength(0);
  });
});

describe("docker sandbox: dispose (fake CLI)", () => {
  it("is idempotent and tolerates a missing image", async () => {
    const cli = new FakeCli();
    let n = 0;
    cli.runImpl = () => (n++ === 0 ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "Error: No such image: x" });
    const runner = new DockerSandboxRunner(CFG, { cli });
    await runner.dispose(prepared());
    await runner.dispose(prepared());
    expect(cli.calls.map((c) => c.args.join(" "))).toEqual([`image rm -f ${prepared().handle}`, `image rm -f ${prepared().handle}`]);
  });

  it("surfaces real failures and refuses foreign handles", async () => {
    const cli = new FakeCli();
    cli.runImpl = () => ({ code: 1, stdout: "", stderr: "daemon down" });
    const runner = new DockerSandboxRunner(CFG, { cli });
    await expect(runner.dispose(prepared())).rejects.toThrow(/daemon down/);
    await expect(runner.dispose(prepared({ handle: "node:24-bookworm-slim" }))).rejects.toThrow(SandboxError);
  });
});

// --- live docker (BP_INTEGRATION=1) -------------------------------------------------------------

const live = process.env.BP_INTEGRATION === "1";
describe.skipIf(!live)("docker sandbox: live (BP_INTEGRATION=1)", () => {
  const cli = spawnDockerCli();
  const liveCfg = sandboxConfig({}) as DockerSandboxConfig;
  const runner = new DockerSandboxRunner({ ...liveCfg, backend: "docker" }, { cli });
  let dir = "";
  let p: PreparedRepo;

  beforeAll(async () => {
    dir = await makeCheckout();
    p = await runner.prepareRepo({ repo: REPO, checkoutDir: dir, install: "npm-ci-ignore-scripts" });
  }, 300_000);

  afterAll(async () => {
    if (p) await runner.dispose(p);
    if (dir) await rm(dir, { recursive: true, force: true });
    const containers = await cli.run(["ps", "-a", "-q", "--filter", `label=${DOCKER_LABEL}`]);
    const images = await cli.run(["images", "-q", "--filter", `label=${DOCKER_LABEL}`]);
    expect(containers.stdout.trim()).toBe("");
    expect(images.stdout.trim()).toBe("");
  }, 60_000);

  it("runs as nobody with the repo (no .git, no host node_modules) at /repo", async () => {
    const r = await runner.exec(p, { command: "id -u; id -g; pwd; ls -A" });
    expect(r.exitCode).toBe(0);
    const lines = r.stdout.trim().split("\n");
    expect(lines.slice(0, 3)).toEqual(["65534", "65534", "/repo"]);
    expect(lines.slice(3)).not.toContain(".git");
    expect(lines.slice(3)).toContain("index.js");
  });

  it("has no network, a read-only root and a noexec /tmp", async () => {
    const r = await runner.exec(p, {
      command: [
        `node -e "fetch('http://1.1.1.1').then(()=>console.log('NET_OK'),()=>console.log('NET_BLOCKED'))"`,
        "touch /repo/x 2>/dev/null && echo RW || echo RO",
        "printf '#!/bin/sh\\necho EXEC\\n' > /tmp/s && chmod +x /tmp/s && (/tmp/s 2>/dev/null || echo NOEXEC)",
        "cat /proc/self/status | grep -i '^CapEff'",
      ].join("; "),
    });
    expect(r.stdout).toContain("NET_BLOCKED");
    expect(r.stdout).toContain("RO");
    expect(r.stdout).toContain("NOEXEC");
    expect(r.stdout).toMatch(/CapEff:\s+0+\n/);
  });

  it("writes repro files under /tmp/bp-repro and runs them", async () => {
    const r = await runner.exec(p, {
      command: "node /tmp/bp-repro/poc/a.mjs",
      files: [{ path: "poc/a.mjs", content: "import { x } from '/repo/index.js'; console.log('X=' + x);" }],
    });
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe("X=1");
    expect(r.exitCode).toBe(0);
  });

  it("enforces the timeout and the output cap", async () => {
    const t = await runner.exec(p, { command: "sleep 30", timeoutMs: 1_500 });
    expect(t.timedOut).toBe(true);
    expect(t.exitCode).toBeNull();
    expect(t.durationMs).toBeLessThan(15_000);

    const big = await runner.exec(p, { command: "head -c 100000 /dev/zero | tr '\\0' 'y'" });
    expect(big.truncated).toBe(true);
    expect(Buffer.byteLength(big.stdout)).toBeLessThanOrEqual(liveCfg.outputCapBytes);
  }, 30_000);
});
