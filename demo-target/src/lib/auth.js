import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";

/**
 * API tokens map to tenants (`data/tenants.json`). The file is loaded once at startup.
 * Returns the tenant id for a request, or null when the bearer token is missing or unknown.
 */
export function createTenantResolver(tenantsFile) {
  const tokens = JSON.parse(readFileSync(tenantsFile, "utf8")).tokens ?? {};
  const entries = Object.entries(tokens).map(([token, tenant]) => [Buffer.from(token), tenant]);

  return function tenantFor(req) {
    const header = String(req.headers.authorization ?? "");
    const match = /^Bearer ([A-Za-z0-9._-]{8,128})$/.exec(header);
    if (!match) return null;
    const presented = Buffer.from(match[1]);
    for (const [token, tenant] of entries) {
      if (token.length === presented.length && timingSafeEqual(token, presented)) return tenant;
    }
    return null;
  };
}
