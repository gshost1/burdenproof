import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Defaults for a local checkout. Every value can be overridden through createServer(options). */
export const DEFAULTS = Object.freeze({
  host: "127.0.0.1",
  port: Number(process.env.PORT ?? 8080),
  dataDir: path.resolve(here, "..", "data"),
  maxBodyBytes: 64 * 1024,
});

export function resolveConfig(options = {}) {
  const dataDir = path.resolve(options.dataDir ?? DEFAULTS.dataDir);
  return {
    host: options.host ?? DEFAULTS.host,
    port: options.port ?? DEFAULTS.port,
    maxBodyBytes: options.maxBodyBytes ?? DEFAULTS.maxBodyBytes,
    dataDir,
    publicDir: path.join(dataDir, "public"),
    attachmentsDir: path.join(dataDir, "attachments"),
    exportsDir: path.join(dataDir, "exports"),
    tenantsFile: path.join(dataDir, "tenants.json"),
  };
}
