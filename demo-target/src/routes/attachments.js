import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { resolveContained } from "../lib/safe-path.js";
import { contentTypeFor, sendError } from "../lib/http.js";

/**
 * GET /attachments/:name — public share links for note attachments.
 * `?download=1` sets Content-Disposition so browsers save the file instead of showing it.
 */
export function createAttachmentHandler({ attachmentsDir }) {
  return async function getAttachment(req, res, params, url) {
    let name;
    try {
      name = decodeURIComponent(params.name);
    } catch {
      return sendError(res, 400, "bad name encoding");
    }

    const filePath = await resolveContained(attachmentsDir, name);
    if (!filePath) return sendError(res, 404, "attachment not found");

    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return sendError(res, 404, "attachment not found");

    const headers = {
      "content-type": contentTypeFor(filePath),
      "content-length": stat.size,
      "x-content-type-options": "nosniff",
    };
    if (url.searchParams.get("download") === "1") {
      headers["content-disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
    }
    res.writeHead(200, headers);
    createReadStream(filePath).pipe(res);
  };
}
