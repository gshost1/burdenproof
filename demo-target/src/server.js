import http from "node:http";
import { pathToFileURL } from "node:url";
import { resolveConfig } from "./config.js";
import { createRouter } from "./router.js";
import { createTenantResolver } from "./lib/auth.js";
import { sendJson } from "./lib/http.js";
import { createStaticHandler } from "./routes/static.js";
import { createAttachmentHandler } from "./routes/attachments.js";
import { createExportRoutes } from "./routes/batch-export.js";
import { createNoteRoutes } from "./routes/notes.js";

/** Builds the request handler. Exported for tests and for embedding. */
export function createApp(options = {}) {
  const config = resolveConfig(options);
  const tenantFor = createTenantResolver(config.tenantsFile);
  const router = createRouter();

  const notes = createNoteRoutes({ tenantFor, maxBodyBytes: config.maxBodyBytes });
  const exportsApi = createExportRoutes({ exportsDir: config.exportsDir, tenantFor, maxBodyBytes: config.maxBodyBytes });

  router.add("GET", "/healthz", (req, res) => sendJson(res, 200, { ok: true }));
  router.add("GET", "/static/*", createStaticHandler(config));
  router.add("GET", "/attachments/:name", createAttachmentHandler(config));
  router.add("GET", "/api/notes", notes.listNotes);
  router.add("POST", "/api/notes", notes.createNote);
  router.add("GET", "/exports", exportsApi.listExports);
  router.add("POST", "/exports/batch", exportsApi.batchExport);

  return { config, handler: (req, res) => router.handle(req, res) };
}

export function createServer(options = {}) {
  const app = createApp(options);
  const server = http.createServer(app.handler);
  return { server, config: app.config };
}

/** Starts listening; resolves with the bound URL and a close() function. */
export async function startServer(options = {}) {
  const { server, config } = createServer(options);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, resolve);
  });
  const { port } = server.address();
  return {
    server,
    url: `http://${config.host}:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { url } = await startServer();
  console.log(`filedrop listening on ${url}`);
}
