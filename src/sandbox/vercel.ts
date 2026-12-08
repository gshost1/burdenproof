/**
 * Vercel Sandbox SandboxRunner (WT1 Infra), selectable with BURDENPROOF_SANDBOX=vercel.
 * Built against @vercel/sandbox 5.2.0 (`Sandbox.create`, `runCommand`, `writeFiles`, `update`,
 * `snapshot`, `stop`, `delete`, `Snapshot.get().delete()`). Unit-tested with a mock SDK only.
 *
 * Phase A `prepareRepo`: one install sandbox from `config.image`. The checkout (minus .git and
 *   node_modules, symlinks skipped) is uploaded to /vercel/sandbox/repo. Node >= 24 is checked.
 *   `npm ci --ignore-scripts` runs with network limited to `installNetworkAllow` (the npm registry).
 *   Then the policy switches to deny-all, the filesystem is snapshotted (the snapshot is the
 *   handle), and the install sandbox is stopped and deleted in `finally`.
 * Phase B `exec`: a fresh sandbox per command, created from the snapshot with networkPolicy
 *   deny-all. Repro files go under /tmp/bp-repro, the command runs via `sh -c` in the workdir with
 *   a hard `timeoutMs` (SIGKILL) and streamed per-stream byte caps. Stop + delete in `finally`.
 * `dispose` deletes the snapshot; a missing snapshot is not an error.
 *
 * Credentials come from the SDK's own env lookup (VERCEL_OIDC_TOKEN or VERCEL_TOKEN + team/project)
 * or from `options.credentials`; they are never logged or put in errors.
 */
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, posix } from "node:path";
import { Writable } from "node:stream";
import { RepoRefSchema, SandboxConfigSchema } from "../contracts/schemas.js";
import type { ExecRequest, ExecResult, PreparedRepo, PrepareRepoInput, SandboxConfig, SandboxRunner } from "../contracts/types.js";
import { CappedBuffer, REPRO_DIR, SandboxError, validateExecRequest } from "./common.js";

export type VercelSandboxConfig = Extract<SandboxConfig, { backend: "vercel" }>;

export const VERCEL_WORKDIR = "/vercel/sandbox/repo";
const SNAPSHOT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** Lifetime of the install sandbox (upload + npm ci). */
const INSTALL_SANDBOX_TTL_MS = 15 * 60_000;
const INSTALL_CMD_TIMEOUT_MS = 10 * 60_000;
/** Extra sandbox lifetime beyond the command timeout (boot, file writes, teardown). */
const EXEC_SANDBOX_MARGIN_MS = 120_000;
/** Snapshots expire on their own even if dispose never runs. */
const SNAPSHOT_EXPIRATION_MS = 24 * 3_600_000;
const UPLOAD_BATCH_BYTES = 4 * 1_048_576;
const MAX_UPLOAD_FILES = 20_000;
const MAX_UPLOAD_BYTES = 256 * 1_048_576;

// --- narrow SDK seam (the parts of @vercel/sandbox 5.2.0 we use) ---------------------------------

export type VercelNetworkPolicy = "deny-all" | "allow-all" | { allow: string[] };

export interface VercelRunParams {
  cmd: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdout?: Writable;
  stderr?: Writable;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface VercelCommandFinished {
  exitCode: number | null;
  stdout(): Promise<string>;
  stderr(): Promise<string>;
}

export interface VercelSandboxLike {
  runCommand(params: VercelRunParams): Promise<VercelCommandFinished>;
  writeFiles(files: { path: string; content: string | Uint8Array }[]): Promise<void>;
  update(params: { networkPolicy: VercelNetworkPolicy }): Promise<void>;
  snapshot(opts?: { expiration?: number }): Promise<{ snapshotId: string }>;
  stop(): Promise<unknown>;
  delete(opts?: { deleteOrphanSnapshots?: boolean }): Promise<void>;
}

export interface VercelCreateParams {
  image?: string;
  source?: { type: "snapshot"; snapshotId: string };
  timeout: number;
  resources: { vcpus: number };
  networkPolicy: VercelNetworkPolicy;
  tags: Record<string, string>;
}

export interface VercelSdk {
  createSandbox(params: VercelCreateParams): Promise<VercelSandboxLike>;
  /** Resolves when deleted; rejects with `notFound: true` (or a 404 APIError) when missing. */
  deleteSnapshot(snapshotId: string): Promise<void>;
}

export interface VercelCredentials {
  token: string;
  teamId: string;
  projectId: string;
}

/** Real SDK, loaded lazily so importing this module never pulls @vercel/sandbox into a workflow body. */
export function realVercelSdk(credentials?: VercelCredentials): VercelSdk {
  const load = () => import("@vercel/sandbox");
  return {
    async createSandbox(params) {
      const { Sandbox } = await load();
      const base = { timeout: params.timeout, resources: params.resources, networkPolicy: params.networkPolicy, tags: params.tags, ...(credentials ?? {}) };
      const sb = params.source
        ? await Sandbox.create({ ...base, source: params.source })
        : await Sandbox.create({ ...base, ...(params.image ? { image: params.image } : {}) });
      return sb as unknown as VercelSandboxLike;
    },
    async deleteSnapshot(snapshotId) {
      const { Snapshot } = await load();
      const snap = await Snapshot.get({ snapshotId, ...(credentials ?? {}) });
      await snap.delete();
    },
  };
}

function isNotFound(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const o = e as { notFound?: unknown; response?: { status?: unknown }; status?: unknown };
  return o.notFound === true || o.response?.status === 404 || o.status === 404;
}

/** Error text without anything that could carry credentials (no request objects, just the message). */
function errText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/(bearer\s+|token[=:]\s*)[^\s"']+/gi, "$1[redacted]").slice(0, 500);
}

function cappedSink(cap: number): { sink: Writable; buf: CappedBuffer } {
  const buf = new CappedBuffer(cap);
  const sink = new Writable({
    write(chunk: Buffer | string, _enc, cb) {
      buf.push(chunk);
      cb();
    },
  });
  return { sink, buf };
}

/** Parses `v24.1.0` → 24; null if unparseable. */
export function nodeMajor(versionOutput: string): number | null {
  const m = /^v(\d+)\./.exec(versionOutput.trim());
  return m ? Number(m[1]) : null;
}

interface UploadFile {
  rel: string;
  abs: string;
  size: number;
}

/** Regular files under `root`, excluding .git and node_modules; symlinks are skipped (never followed). */
export async function listUploadFiles(root: string): Promise<UploadFile[]> {
  const out: UploadFile[] = [];
  let total = 0;
  const walk = async (dir: string, rel: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const abs = join(dir, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) await walk(abs, r);
      else if (ent.isFile()) {
        const st = await lstat(abs);
        total += st.size;
        out.push({ rel: r, abs, size: st.size });
        if (out.length > MAX_UPLOAD_FILES) throw new SandboxError(`prepareRepo: more than ${MAX_UPLOAD_FILES} files to upload`);
        if (total > MAX_UPLOAD_BYTES) throw new SandboxError(`prepareRepo: checkout larger than ${MAX_UPLOAD_BYTES} bytes`);
      }
    }
  };
  await walk(root, "");
  return out;
}

export interface VercelSandboxOptions {
  sdk?: VercelSdk;
  credentials?: VercelCredentials;
}

export class VercelSandboxRunner implements SandboxRunner {
  readonly backend = "vercel" as const;
  private readonly cfg: VercelSandboxConfig;
  private readonly sdk: VercelSdk;

  constructor(config: VercelSandboxConfig, opts: VercelSandboxOptions = {}) {
    const parsed = SandboxConfigSchema.parse(config);
    if (parsed.backend !== "vercel") throw new SandboxError("VercelSandboxRunner needs backend=vercel");
    this.cfg = parsed;
    this.sdk = opts.sdk ?? realVercelSdk(opts.credentials);
  }

  async prepareRepo(input: PrepareRepoInput): Promise<PreparedRepo> {
    const repo = RepoRefSchema.parse(input.repo);
    if (input.install !== "npm-ci-ignore-scripts" && input.install !== "none") throw new SandboxError("prepareRepo: invalid install mode");
    if (!isAbsolute(input.checkoutDir)) throw new SandboxError("prepareRepo: checkoutDir must be absolute");
    const st = await stat(input.checkoutDir).catch(() => null);
    if (!st?.isDirectory()) throw new SandboxError("prepareRepo: checkoutDir is not a directory");

    const files = await listUploadFiles(input.checkoutDir);
    if (input.install === "npm-ci-ignore-scripts" && !files.some((f) => f.rel === "package-lock.json" || f.rel === "npm-shrinkwrap.json")) {
      throw new SandboxError("prepareRepo: npm ci needs package-lock.json or npm-shrinkwrap.json at the repo root");
    }

    const install = input.install === "npm-ci-ignore-scripts";
    const sb = await this.sdk
      .createSandbox({
        image: this.cfg.image,
        timeout: INSTALL_SANDBOX_TTL_MS,
        resources: { vcpus: this.cfg.vcpus },
        networkPolicy: install && this.cfg.installNetworkAllow.length > 0 ? { allow: [...this.cfg.installNetworkAllow] } : "deny-all",
        tags: { app: "burdenproof", phase: "install", sha: repo.sha.slice(0, 12) },
      })
      .catch((e: unknown) => {
        throw new SandboxError(`prepareRepo: Sandbox.create failed: ${errText(e)}`);
      });

    try {
      await this.run(sb, { cmd: "mkdir", args: ["-p", VERCEL_WORKDIR] }, "mkdir");
      let batch: { path: string; content: Uint8Array }[] = [];
      let batchBytes = 0;
      for (const f of files) {
        batch.push({ path: posix.join(VERCEL_WORKDIR, f.rel), content: await readFile(f.abs) });
        batchBytes += f.size;
        if (batchBytes >= UPLOAD_BATCH_BYTES) {
          await sb.writeFiles(batch);
          batch = [];
          batchBytes = 0;
        }
      }
      if (batch.length > 0) await sb.writeFiles(batch);

      const ver = await this.run(sb, { cmd: "node", args: ["--version"] }, "node --version");
      const major = nodeMajor(await ver.stdout());
      if (major === null || major < 24) throw new SandboxError(`prepareRepo: sandbox image ${this.cfg.image} has Node ${major ?? "?"}, need >= 24`);

      if (install) {
        const out = cappedSink(this.cfg.outputCapBytes);
        const err = cappedSink(this.cfg.outputCapBytes);
        const r = await sb.runCommand({
          cmd: "npm",
          args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
          cwd: VERCEL_WORKDIR,
          env: { npm_config_update_notifier: "false" },
          stdout: out.sink,
          stderr: err.sink,
          timeoutMs: INSTALL_CMD_TIMEOUT_MS,
        });
        if (r.exitCode !== 0) throw new SandboxError(`prepareRepo: npm ci failed (exit ${r.exitCode}): ${err.buf.result().text.slice(-2_000)}`);
      }

      await sb.update({ networkPolicy: "deny-all" });
      const snap = await sb.snapshot({ expiration: SNAPSHOT_EXPIRATION_MS });
      if (!SNAPSHOT_ID_RE.test(snap.snapshotId)) throw new SandboxError("prepareRepo: unexpected snapshot id");
      return { backend: "vercel", repo, handle: snap.snapshotId, workdir: VERCEL_WORKDIR };
    } finally {
      await teardown(sb);
    }
  }

  async exec(prepared: PreparedRepo, request: ExecRequest): Promise<ExecResult> {
    this.assertHandle(prepared);
    const req = validateExecRequest(request, this.cfg.timeoutMs);

    const sb = await this.sdk
      .createSandbox({
        source: { type: "snapshot", snapshotId: prepared.handle },
        timeout: req.timeoutMs + EXEC_SANDBOX_MARGIN_MS,
        resources: { vcpus: this.cfg.vcpus },
        networkPolicy: this.cfg.networkPolicy,
        tags: { app: "burdenproof", phase: "exec", sha: prepared.repo.sha.slice(0, 12) },
      })
      .catch((e: unknown) => {
        throw new SandboxError(`exec: Sandbox.create from snapshot failed: ${errText(e)}`);
      });

    try {
      if (req.files.length > 0) {
        const dirs = [...new Set(req.files.map((f) => posix.dirname(posix.join(REPRO_DIR, f.path))))];
        await this.run(sb, { cmd: "mkdir", args: ["-p", ...dirs] }, "mkdir repro dir");
        await sb.writeFiles(req.files.map((f) => ({ path: posix.join(REPRO_DIR, f.path), content: f.content })));
      }

      const out = cappedSink(this.cfg.outputCapBytes);
      const err = cappedSink(this.cfg.outputCapBytes);
      const controller = new AbortController();
      const hard = setTimeout(() => controller.abort(), req.timeoutMs + 15_000);
      const t0 = performance.now();
      let exitCode: number | null = null;
      let aborted = false;
      try {
        const r = await sb.runCommand({
          cmd: "sh",
          args: ["-c", req.command],
          cwd: prepared.workdir,
          env: { HOME: "/tmp" },
          stdout: out.sink,
          stderr: err.sink,
          timeoutMs: req.timeoutMs,
          signal: controller.signal,
        });
        exitCode = r.exitCode;
      } catch (e) {
        if (!controller.signal.aborted) throw new SandboxError(`exec: runCommand failed: ${errText(e)}`);
        aborted = true;
      } finally {
        clearTimeout(hard);
      }
      const durationMs = Math.round(performance.now() - t0);
      // The SDK SIGKILLs at timeoutMs; a kill at or after the deadline is a timeout.
      const timedOut = aborted || ((exitCode === null || exitCode === 137) && durationMs >= req.timeoutMs);
      const o = out.buf.result();
      const e = err.buf.result();
      return { exitCode: timedOut ? null : exitCode, stdout: o.text, stderr: e.text, truncated: o.truncated || e.truncated, timedOut, durationMs };
    } finally {
      await teardown(sb);
    }
  }

  async dispose(prepared: PreparedRepo): Promise<void> {
    this.assertHandle(prepared);
    try {
      await this.sdk.deleteSnapshot(prepared.handle);
    } catch (e) {
      if (isNotFound(e)) return;
      throw new SandboxError(`dispose: snapshot delete failed: ${errText(e)}`);
    }
  }

  private async run(sb: VercelSandboxLike, params: VercelRunParams, what: string) {
    const r = await sb.runCommand({ ...params, timeoutMs: params.timeoutMs ?? 60_000 });
    if (r.exitCode !== 0) {
      const stderr = await r.stderr().catch(() => "");
      throw new SandboxError(`${what} failed (exit ${r.exitCode}): ${stderr.slice(0, 500)}`);
    }
    return r;
  }

  private assertHandle(prepared: PreparedRepo) {
    if (prepared.backend !== "vercel") throw new SandboxError(`prepared repo is for backend ${prepared.backend}, not vercel`);
    if (!SNAPSHOT_ID_RE.test(prepared.handle)) throw new SandboxError("invalid vercel snapshot handle");
    if (prepared.workdir !== VERCEL_WORKDIR) throw new SandboxError("invalid vercel workdir");
  }
}

/** Stop then delete; the snapshot survives (deleteOrphanSnapshots defaults to false). Never throws. */
async function teardown(sb: VercelSandboxLike) {
  await sb.stop().catch(() => undefined);
  await sb.delete({ deleteOrphanSnapshots: false }).catch(() => undefined);
}
