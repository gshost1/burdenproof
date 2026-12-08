import fs from "node:fs/promises";
import path from "node:path";

/**
 * Tenant CSV exports live under `<exportsDir>/<tenant>/<period>/<file>.csv`.
 *
 * Export keys are the URL-safe form clients see in `GET /exports`: `<period>/<file>` with each
 * segment percent-encoded (`2026-11/Q4%20forecast.csv`).
 */

const KEY_SEGMENT = /^[A-Za-z0-9%][A-Za-z0-9._%-]{0,119}$/;

/** True for a well-formed export key: 1-3 segments, no empty / `.` / `..` segments. */
export function isExportKey(key) {
  if (typeof key !== "string" || key.length === 0 || key.length > 240) return false;
  const segments = key.split("/");
  if (segments.length > 3) return false;
  return segments.every((s) => s !== "." && s !== ".." && KEY_SEGMENT.test(s));
}

export function toExportKey(relPath) {
  return relPath.split(path.sep).map(encodeURIComponent).join("/");
}

/** Lists a tenant's export files as export keys, newest period first. */
export async function listExportKeys(exportsDir, tenant) {
  const tenantDir = path.join(exportsDir, tenant);
  let entries;
  try {
    entries = await fs.readdir(tenantDir, { recursive: true, withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".csv"))
    .map((e) => toExportKey(path.relative(tenantDir, path.join(e.parentPath, e.name))))
    .sort()
    .reverse();
}

/**
 * Reads one export part for `tenant`. `relPath` is the on-disk relative path of a key that
 * already passed isExportKey() at the API boundary, so it is joined as is.
 */
export async function readExportPart(exportsDir, tenant, relPath) {
  const file = path.join(exportsDir, tenant, relPath);
  const body = await fs.readFile(file, "utf8");
  return { path: relPath, bytes: Buffer.byteLength(body), body };
}
