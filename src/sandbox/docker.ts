/**
 * Docker SandboxRunner (WT1 Infra), the default $0 backend. Reference: scripts/spikes/spike3-docker.ts.
 *
 * Phase A `prepareRepo`: copies a clean checkout (no .git, no node_modules) into a private build
 *   context and runs `docker build` with a Dockerfile passed on stdin (the repo's own Dockerfile
 *   and .dockerignore are never used). Network is available ONLY here, for
 *   `npm ci --ignore-scripts`. The result is a local image tag `bp-repo-<slughash>-<sha12>-<rand>`.
 * Phase B `exec`: every command runs in a fresh throwaway container with
 *   `--network none --read-only --tmpfs /tmp:rw,noexec,nosuid,size=<tmpfs> --cap-drop=ALL
 *    --security-opt no-new-privileges --user 65534:65534 --pids-limit <n> --memory <m> --cpus <c>`.
 *   Repro files arrive over stdin (never a bind mount) and are written under /tmp/bp-repro by a
 *   tiny in-container node script that re-checks every path. Wall-clock timeout via `docker kill`,
 *   per-stream byte cap, and `docker rm -f` ALWAYS runs in `finally`.
 * Nothing is ever mounted: no host checkout, no Docker socket, no secrets, no key file.
 */
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cp, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { shortHash } from "../contracts/helpers.js";
import { RepoRefSchema, SandboxConfigSchema } from "../contracts/schemas.js";
import type { ExecRequest, ExecResult, PreparedRepo, PrepareRepoInput, SandboxConfig, SandboxRunner } from "../contracts/types.js";
import { CappedBuffer, REPRO_DIR, SandboxError, validateExecRequest } from "./common.js";

export type DockerSandboxConfig = Extract<SandboxConfig, { backend: "docker" }>;

/** Label on every image/container this backend creates (leak checks: `docker ps -a --filter label=bp.sandbox`). */
export const DOCKER_LABEL = "bp.sandbox";
export const DOCKER_WORKDIR = "/repo";
const HANDLE_RE = /^bp-repo-[a-z0-9]{8}-[0-9a-f]{12}-[0-9a-f]{6}$/;
const BUILD_TIMEOUT_MS = 10 * 60_000;
const CLI_TIMEOUT_MS = 60_000;
/** Grace after `docker kill` before we stop waiting on the docker client itself. */
const KILL_GRACE_MS = 10_000;

// --- docker CLI seam ---------------------------------------------------------------------------

export interface DockerRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface DockerStream {
  exit: Promise<number | null>;
  /** Kills the local docker client process (not the container). */
  kill(): void;
}

/** Everything the runner needs from `docker`. Tests inject a fake; production spawns the CLI. */
export interface DockerCli {
  run(args: string[], opts?: { input?: string; timeoutMs?: number }): Promise<DockerRunResult>;
  stream(args: string[], opts: { input?: string; onStdout(chunk: Buffer): void; onStderr(chunk: Buffer): void }): DockerStream;
}

const CLI_OUTPUT_CAP = 1_048_576;

/** Spawns the real `docker` binary. Args are passed as argv (never through a shell). */
export function spawnDockerCli(binary = "docker"): DockerCli {
  return {
    run(args, opts = {}) {
      return new Promise((resolve) => {
        const child = spawn(binary, args, { stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
        const out = new CappedBuffer(CLI_OUTPUT_CAP);
        const err = new CappedBuffer(CLI_OUTPUT_CAP);
        child.stdout?.on("data", (c: Buffer) => out.push(c));
        child.stderr?.on("data", (c: Buffer) => err.push(c));
        const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? CLI_TIMEOUT_MS);
        child.on("error", (e) => {
          clearTimeout(timer);
          resolve({ code: null, stdout: "", stderr: `spawn ${binary} failed: ${e.message}` });
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout: out.result().text, stderr: err.result().text });
        });
        if (opts.input !== undefined) {
          child.stdin?.on("error", () => {});
          child.stdin?.end(opts.input);
        }
      });
    },
    stream(args, opts) {
      const child = spawn(binary, args, { stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
      child.stdout?.on("data", opts.onStdout);
      child.stderr?.on("data", opts.onStderr);
      if (opts.input !== undefined) {
        child.stdin?.on("error", () => {});
        child.stdin?.end(opts.input);
      }
      const exit = new Promise<number | null>((resolve) => {
        child.on("error", () => resolve(null));
        child.on("close", (code) => resolve(code));
      });
      return { exit, kill: () => child.kill("SIGKILL") };
    },
  };
}

// --- in-container helpers ----------------------------------------------------------------------

/**
 * Runs inside the exec container as uid 65534: reads `[{path, content}]` JSON from stdin and writes
 * each file under /tmp/bp-repro, refusing anything that resolves outside it.
 */
export const REPRO_WRITER_JS = [
  "const fs=require('fs'),path=require('path');",
  `const root=${JSON.stringify(REPRO_DIR)};`,
  "let d='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>{d+=c});",
  "process.stdin.on('end',()=>{fs.mkdirSync(root,{recursive:true});",
  "for(const f of JSON.parse(d)){const p=path.resolve(root,f.path);",
  "if(!p.startsWith(root+'/')){process.stderr.write('bp: repro path escapes '+root+'\\n');process.exit(71)}",
  "fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,f.content)}});",
].join("");

/** `sh -c <this> bp-sh <writerJs> <command>`: write repro files, then exec the command. */
export const EXEC_WITH_FILES_SH = `node -e "$1" || { echo "bp: failed to write repro files" >&2; exit 70; }; exec sh -c "$2"`;

export function hardeningFlags(cfg: DockerSandboxConfig): string[] {
  return [
    "--network", "none",
    "--read-only",
    "--tmpfs", `/tmp:rw,noexec,nosuid,size=${cfg.tmpfsSize}`,
    "--cap-drop=ALL",
    "--security-opt", "no-new-privileges",
    "--user", "65534:65534",
    "--pids-limit", String(cfg.pidsLimit),
    "--memory", cfg.memory,
    "--cpus", String(cfg.cpus),
  ];
}

export function phaseADockerfile(baseImage: string, install: PrepareRepoInput["install"]): string {
  return [
    `FROM ${baseImage}`,
    "ENV npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false",
    `WORKDIR ${DOCKER_WORKDIR}`,
    `COPY repo/ ${DOCKER_WORKDIR}/`,
    ...(install === "npm-ci-ignore-scripts" ? ["RUN npm ci --ignore-scripts --no-audit --no-fund && rm -rf /root/.npm"] : []),
    // Exec runs as nobody: everything readable, nothing writable.
    `RUN chmod -R a+rX,go-w ${DOCKER_WORKDIR}`,
    "",
  ].join("\n");
}

// --- runner ------------------------------------------------------------------------------------

export interface DockerSandboxOptions {
  cli?: DockerCli;
  /** Where Phase A build contexts are staged (default: os.tmpdir()). */
  tmpRoot?: string;
}

export class DockerSandboxRunner implements SandboxRunner {
  readonly backend = "docker" as const;
  private readonly cfg: DockerSandboxConfig;
  private readonly cli: DockerCli;
  private readonly tmpRoot: string;

  constructor(config: DockerSandboxConfig, opts: DockerSandboxOptions = {}) {
    const parsed = SandboxConfigSchema.parse(config);
    if (parsed.backend !== "docker") throw new SandboxError("DockerSandboxRunner needs backend=docker");
    this.cfg = parsed;
    this.cli = opts.cli ?? spawnDockerCli();
    this.tmpRoot = opts.tmpRoot ?? tmpdir();
  }

  async prepareRepo(input: PrepareRepoInput): Promise<PreparedRepo> {
    const repo = RepoRefSchema.parse(input.repo);
    if (input.install !== "npm-ci-ignore-scripts" && input.install !== "none") throw new SandboxError("prepareRepo: invalid install mode");
    if (!isAbsolute(input.checkoutDir)) throw new SandboxError("prepareRepo: checkoutDir must be absolute");
    const st = await stat(input.checkoutDir).catch(() => null);
    if (!st?.isDirectory()) throw new SandboxError("prepareRepo: checkoutDir is not a directory");

    const tag = `bp-repo-${shortHash(repo.slug, 8)}-${repo.sha.slice(0, 12)}-${randomBytes(3).toString("hex")}`;
    const ctx = await mkdtemp(join(this.tmpRoot, "bp-prep-"));
    try {
      await cp(input.checkoutDir, join(ctx, "repo"), {
        recursive: true,
        verbatimSymlinks: true,
        filter: (src) => {
          const b = basename(src);
          return b !== ".git" && b !== "node_modules";
        },
      });
      if (input.install === "npm-ci-ignore-scripts") {
        const hasLock = (await Promise.all(["package-lock.json", "npm-shrinkwrap.json"].map((f) => stat(join(ctx, "repo", f)).then(() => true, () => false)))).some(Boolean);
        if (!hasLock) throw new SandboxError("prepareRepo: npm ci needs package-lock.json or npm-shrinkwrap.json at the repo root");
      }
      const build = await this.cli.run(
        ["build", "--quiet", "--label", `${DOCKER_LABEL}=repo`, "--label", `bp.repo.sha=${repo.sha}`, "-t", tag, "-f", "-", ctx],
        { input: phaseADockerfile(this.cfg.baseImage, input.install), timeoutMs: BUILD_TIMEOUT_MS },
      );
      if (build.code !== 0) {
        await this.cli.run(["image", "rm", "-f", tag]).catch(() => undefined);
        throw new SandboxError(`prepareRepo: docker build failed (exit ${build.code}): ${build.stderr.slice(-2_000)}`);
      }
      return { backend: "docker", repo, handle: tag, workdir: DOCKER_WORKDIR };
    } finally {
      await rm(ctx, { recursive: true, force: true });
    }
  }

  async exec(prepared: PreparedRepo, request: ExecRequest): Promise<ExecResult> {
    this.assertHandle(prepared);
    const req = validateExecRequest(request, this.cfg.timeoutMs);

    const inspect = await this.cli.run(["image", "inspect", "--format", "{{.Id}}", prepared.handle]);
    if (inspect.code !== 0) throw new SandboxError(`exec: prepared image ${prepared.handle} not found (disposed?)`);

    const name = `bp-exec-${randomUUID()}`;
    const withFiles = req.files.length > 0;
    const args = [
      "run",
      ...(withFiles ? ["-i"] : []),
      "--name", name,
      "--label", `${DOCKER_LABEL}=exec`,
      "--pull", "never",
      ...hardeningFlags(this.cfg),
      "--env", "HOME=/tmp",
      "--workdir", prepared.workdir,
      prepared.handle,
      ...(withFiles ? ["sh", "-c", EXEC_WITH_FILES_SH, "bp-sh", REPRO_WRITER_JS, req.command] : ["sh", "-c", req.command]),
    ];

    const out = new CappedBuffer(this.cfg.outputCapBytes);
    const err = new CappedBuffer(this.cfg.outputCapBytes);
    const t0 = performance.now();
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    try {
      const child = this.cli.stream(args, {
        input: withFiles ? JSON.stringify(req.files) : undefined,
        onStdout: (c) => out.push(c),
        onStderr: (c) => err.push(c),
      });
      timer = setTimeout(() => {
        timedOut = true;
        void this.cli.run(["kill", name]).catch(() => undefined);
        grace = setTimeout(() => child.kill(), KILL_GRACE_MS);
      }, req.timeoutMs);
      const code = await child.exit;
      const o = out.result();
      const e = err.result();
      return {
        exitCode: timedOut ? null : code,
        stdout: o.text,
        stderr: e.text,
        truncated: o.truncated || e.truncated,
        timedOut,
        durationMs: Math.round(performance.now() - t0),
      };
    } finally {
      clearTimeout(timer);
      clearTimeout(grace);
      await this.cli.run(["rm", "-f", name]).catch(() => undefined);
    }
  }

  async dispose(prepared: PreparedRepo): Promise<void> {
    this.assertHandle(prepared);
    const r = await this.cli.run(["image", "rm", "-f", prepared.handle]);
    if (r.code !== 0 && !/no such image/i.test(r.stderr)) {
      throw new SandboxError(`dispose: docker image rm failed (exit ${r.code}): ${r.stderr.slice(0, 500)}`);
    }
  }

  private assertHandle(prepared: PreparedRepo) {
    if (prepared.backend !== "docker") throw new SandboxError(`prepared repo is for backend ${prepared.backend}, not docker`);
    if (!HANDLE_RE.test(prepared.handle)) throw new SandboxError("invalid docker handle");
    if (prepared.workdir !== DOCKER_WORKDIR) throw new SandboxError("invalid docker workdir");
  }
}
