import fs from "node:fs/promises";
import path from "node:path";

/** A single file name: no separators, no leading dot, no encoded bytes, at most 100 chars. */
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * Resolves `name` inside `baseDir` and returns the real path of the file, or null when the name
 * is not a plain file name or the resolved file (after following symlinks) leaves `baseDir`.
 */
export async function resolveContained(baseDir, name) {
  if (typeof name !== "string" || !SAFE_NAME.test(name)) return null;

  const base = await fs.realpath(baseDir);
  const candidate = path.resolve(base, name);
  const lexical = path.relative(base, candidate);
  if (lexical === "" || lexical.startsWith("..") || path.isAbsolute(lexical)) return null;

  let real;
  try {
    real = await fs.realpath(candidate);
  } catch {
    return null; // missing file
  }
  const rel = path.relative(base, real);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return real;
}
