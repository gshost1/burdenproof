/**
 * Read-only access to the repo under test. Two implementations:
 *  - `sandboxRepoReader`: reads through `SandboxRunner.exec` (fresh network-less container per
 *    call), so the host never parses repo files itself.
 *  - `memoryRepoReader`: in-memory map, for tests and evals.
 * Paths are validated with RepoPathSchema before use; output is byte-capped.
 */
import { capBytes } from "../contracts/helpers.js";
import { LIMITS, RepoPathSchema } from "../contracts/schemas.js";
import type { PreparedRepo, SandboxRunner } from "../contracts/types.js";
import { countLines } from "../lint/gate.js";

export interface FileSlice {
  path: string;
  /** 1-based inclusive range actually returned. */
  startLine: number;
  endLine: number;
  totalLines: number;
  text: string;
  truncated: boolean;
}

export interface RepoReader {
  /** Repo-relative file paths (no node_modules/.git), at most `limit`. */
  listFiles(limit?: number): Promise<string[]>;
  /** null when the file does not exist or the path is unsafe. */
  readFile(path: string, range?: { startLine?: number; endLine?: number }): Promise<FileSlice | null>;
}

export const MAX_SLICE_LINES = 400;
const IGNORED_DIR_RE = /(?:^|\/)(?:node_modules|\.git|\.eve|\.output|dist|build|coverage|vendor)(?:\/|$)/;

function safePath(path: string): string | null {
  const p = path.trim().replace(/^\.\//, "");
  return RepoPathSchema.safeParse(p).success ? p : null;
}

function clampRange(total: number, range?: { startLine?: number; endLine?: number }): [number, number] {
  const start = Math.max(1, Math.floor(range?.startLine ?? 1));
  const wantedEnd = Math.floor(range?.endLine ?? start + MAX_SLICE_LINES - 1);
  const end = Math.max(start, Math.min(total, wantedEnd, start + MAX_SLICE_LINES - 1));
  return [start, end];
}

function slice(path: string, content: string, range?: { startLine?: number; endLine?: number }): FileSlice {
  const total = countLines(content);
  const [start, end] = clampRange(total, range);
  const lines = content.split("\n").slice(start - 1, end);
  const numbered = lines.map((l, i) => `${String(start + i).padStart(5, " ")}  ${l}`).join("\n");
  const capped = capBytes(numbered, LIMITS.outputBytes);
  return { path, startLine: start, endLine: end, totalLines: total, text: capped.text, truncated: capped.truncated };
}

export function memoryRepoReader(files: Readonly<Record<string, string>>): RepoReader {
  return {
    async listFiles(limit = 500) {
      return Object.keys(files)
        .filter((p) => safePath(p) && !IGNORED_DIR_RE.test(p))
        .sort()
        .slice(0, limit);
    },
    async readFile(path, range) {
      const p = safePath(path);
      if (!p || !Object.hasOwn(files, p)) return null;
      return slice(p, files[p] ?? "", range);
    },
  };
}

/** POSIX single-quote shell escaping. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function sandboxRepoReader(sandbox: SandboxRunner, prepared: PreparedRepo): RepoReader {
  return {
    async listFiles(limit = 500) {
      const n = Math.max(1, Math.min(2_000, Math.floor(limit)));
      const r = await sandbox.exec(prepared, {
        command: `find . -type f -not -path '*/node_modules/*' -not -path '*/.git/*' 2>/dev/null | sed 's|^\\./||' | LC_ALL=C sort | head -n ${n * 2}`,
      });
      if (r.exitCode !== 0) return [];
      return r.stdout
        .split("\n")
        .map((l) => l.trim())
        .filter((p) => p && safePath(p) && !IGNORED_DIR_RE.test(p))
        .slice(0, n);
    },
    async readFile(path, range) {
      const p = safePath(path);
      if (!p) return null;
      // Line count first, then the slice; `--` stops option parsing for odd file names.
      const r = await sandbox.exec(prepared, {
        command: `test -f ${shQuote(p)} || exit 3; wc -l < ${shQuote(p)}; echo '---BP---'; cat -- ${shQuote(p)}`,
      });
      if (r.exitCode !== 0) return null;
      const sep = r.stdout.indexOf("---BP---\n");
      if (sep < 0) return null;
      const content = r.stdout.slice(sep + "---BP---\n".length);
      const s = slice(p, content, range);
      const wc = Number.parseInt(r.stdout.slice(0, sep).trim(), 10);
      // The sandbox caps stdout at 16 KB; trust `wc` for the real total.
      if (Number.isFinite(wc) && wc > s.totalLines) return { ...s, totalLines: wc, truncated: true };
      return r.truncated ? { ...s, truncated: true } : s;
    },
  };
}

/** Line counts for G3 range checks (missing files are simply absent from the map). */
export async function collectLineCounts(reader: RepoReader, paths: readonly string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const p of new Set(paths)) {
    const s = await reader.readFile(p, { startLine: 1, endLine: 1 });
    if (s) out[s.path] = s.totalLines;
  }
  return out;
}

/** `file:line` chain refs -> file paths. */
export function chainFiles(chain: readonly string[]): string[] {
  return chain.map((c) => c.replace(/:~?\d+$/, "").replace(/^\.\//, "")).filter((p) => safePath(p));
}
