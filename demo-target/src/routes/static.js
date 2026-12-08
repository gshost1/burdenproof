import fs from "node:fs/promises";
import path from "node:path";
import { contentTypeFor, sendError } from "../lib/http.js";

/**
 * GET /static/* — serves the marketing site and front-end bundle from data/public.
 * Nested paths are allowed (`/static/img/logo.svg`), so names are resolved against the public
 * root and anything that resolves outside it is refused.
 */
export function createStaticHandler({ publicDir }) {
  const root = path.resolve(publicDir);

  return async function serveStatic(req, res, params) {
    let requested;
    try {
      requested = decodeURIComponent(params.rest || "index.html");
    } catch {
      return sendError(res, 400, "bad path encoding");
    }
    if (requested.includes("\0")) return sendError(res, 400, "bad path");

    const filePath = path.resolve(root, requested);
    if (!filePath.startsWith(root)) return sendError(res, 403, "forbidden");

    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch {
      return sendError(res, 404, "not found");
    }
    if (!stat.isFile()) return sendError(res, 404, "not found");

    const body = await fs.readFile(filePath);
    res.writeHead(200, {
      "content-type": contentTypeFor(filePath),
      "content-length": body.length,
      "cache-control": "public, max-age=300",
      "x-content-type-options": "nosniff",
    });
    res.end(body);
  };
}
