import { isExportKey, listExportKeys, readExportPart } from "../lib/export-store.js";
import { HttpError, readJsonBody, sendError, sendJson } from "../lib/http.js";

const MAX_PARTS = 20;

/**
 * GET  /exports        -> { tenant, keys: ["2026-11/Q4%20forecast.csv", ...] }
 * POST /exports/batch  -> body { parts: [key, ...] }; returns every part's CSV in one response
 *                         so the dashboard can build a zip client-side.
 * Both require `Authorization: Bearer <tenant token>`.
 */
export function createExportRoutes({ exportsDir, tenantFor, maxBodyBytes }) {
  function requireTenant(req) {
    const tenant = tenantFor(req);
    if (!tenant) throw new HttpError(401, "missing or unknown API token");
    return tenant;
  }

  async function listExports(req, res) {
    const tenant = requireTenant(req);
    sendJson(res, 200, { tenant, keys: await listExportKeys(exportsDir, tenant) });
  }

  async function batchExport(req, res) {
    const tenant = requireTenant(req);
    const body = await readJsonBody(req, maxBodyBytes);
    const parts = body?.parts;
    if (!Array.isArray(parts) || parts.length === 0 || parts.length > MAX_PARTS) {
      return sendError(res, 400, `parts must be an array of 1-${MAX_PARTS} export keys`);
    }
    for (const key of parts) {
      if (!isExportKey(key)) return sendError(res, 400, "invalid export key");
    }

    const results = [];
    for (const key of parts) {
      // Keys arrive URL-encoded (see GET /exports); files on disk use the plain names.
      let relPath;
      try {
        relPath = decodeURIComponent(key);
      } catch {
        return sendError(res, 400, "invalid export key");
      }
      try {
        results.push({ key, ...(await readExportPart(exportsDir, tenant, relPath)) });
      } catch (err) {
        if (err?.code === "ENOENT" || err?.code === "EISDIR") return sendError(res, 404, `export not found: ${key}`);
        throw err;
      }
    }
    sendJson(res, 200, { tenant, parts: results });
  }

  return { listExports, batchExport };
}
