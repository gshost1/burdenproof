/** Shared request validation for every SandboxRunner backend. */
import { capBytes } from "../contracts/helpers.js";
import { LIMITS, RepoPathSchema } from "../contracts/schemas.js";
import type { ExecRequest } from "../contracts/types.js";

/** Repro files are written here inside the sandbox (tmpfs on docker). */
export const REPRO_DIR = "/tmp/bp-repro";
/** Hard ceiling for any single exec, regardless of request. */
export const MAX_EXEC_TIMEOUT_MS = 300_000;

export class SandboxError extends Error {
  override readonly name = "SandboxError";
}

export interface ValidatedExec {
  command: string;
  files: { path: string; content: string }[];
  timeoutMs: number;
}

/** Validates an ExecRequest (paths, sizes, counts) and resolves the timeout. */
export function validateExecRequest(request: ExecRequest, defaultTimeoutMs: number): ValidatedExec {
  const { command } = request;
  if (typeof command !== "string" || command.trim().length === 0) throw new SandboxError("exec: command is empty");
  if (command.length > LIMITS.command) throw new SandboxError(`exec: command longer than ${LIMITS.command} chars`);
  if (command.includes("\0")) throw new SandboxError("exec: command contains NUL");

  const files = request.files ?? [];
  if (files.length > LIMITS.reproFiles) throw new SandboxError(`exec: more than ${LIMITS.reproFiles} repro files`);
  const seen = new Set<string>();
  for (const f of files) {
    const p = RepoPathSchema.safeParse(f.path);
    if (!p.success || f.path.includes("\\") || f.path.split("/").some((s) => s === "" || s === ".")) {
      throw new SandboxError(`exec: invalid repro file path ${JSON.stringify(String(f.path).slice(0, 80))}`);
    }
    if (typeof f.content !== "string" || Buffer.byteLength(f.content, "utf8") > LIMITS.reproFile) {
      throw new SandboxError(`exec: repro file ${f.path} exceeds ${LIMITS.reproFile} bytes`);
    }
    if (seen.has(f.path)) throw new SandboxError(`exec: duplicate repro file ${f.path}`);
    seen.add(f.path);
  }

  const t = request.timeoutMs ?? defaultTimeoutMs;
  if (!Number.isFinite(t) || t <= 0) throw new SandboxError("exec: timeoutMs must be positive");
  return { command, files: files.map((f) => ({ path: f.path, content: f.content })), timeoutMs: Math.min(Math.floor(t), MAX_EXEC_TIMEOUT_MS) };
}

/**
 * Accumulates a byte stream up to `cap` bytes (+3 so a code point that starts before the cap is
 * kept whole), then decodes and cuts on a code-point boundary with `capBytes`.
 */
export class CappedBuffer {
  private chunks: Buffer[] = [];
  private bytes = 0;
  private overflow = false;

  constructor(private readonly cap: number) {}

  push(chunk: Buffer | string) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    const room = this.cap + 3 - this.bytes;
    if (room <= 0) {
      if (buf.length > 0) this.overflow = true;
      return;
    }
    const take = buf.subarray(0, room);
    this.chunks.push(take);
    this.bytes += take.length;
    if (take.length < buf.length) this.overflow = true;
  }

  result(): { text: string; truncated: boolean } {
    const c = capBytes(Buffer.concat(this.chunks).toString("utf8"), this.cap);
    return { text: c.text, truncated: c.truncated || this.overflow };
  }
}

/** Caps a whole string (used for SDKs that return complete output). */
export function capOutput(text: string, cap: number) {
  return capBytes(text, cap);
}
