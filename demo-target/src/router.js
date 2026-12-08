import { HttpError, sendError } from "./lib/http.js";

/**
 * Minimal router. Patterns: `/notes`, `/attachments/:name` (one raw path segment) and
 * `/static/*` (the raw rest of the path). Params are passed through still percent-encoded;
 * each handler decodes what it needs.
 */
export function createRouter() {
  const routes = [];

  function add(method, pattern, handler) {
    routes.push({ method, ...compile(pattern), handler });
  }

  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return sendError(res, 400, "bad request");
    }
    let pathMatched = false;
    for (const route of routes) {
      const params = route.match(url.pathname);
      if (!params) continue;
      pathMatched = true;
      if (route.method !== req.method) continue;
      try {
        return await route.handler(req, res, params, url);
      } catch (err) {
        if (err instanceof HttpError) return sendError(res, err.status, err.message);
        if (!res.headersSent) return sendError(res, 500, "internal error");
        return res.destroy();
      }
    }
    return sendError(res, pathMatched ? 405 : 404, pathMatched ? "method not allowed" : "not found");
  }

  return { add, handle };
}

function compile(pattern) {
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1); // keep trailing "/"
    return {
      match: (pathname) => (pathname.startsWith(prefix) ? { rest: pathname.slice(prefix.length) } : null),
    };
  }
  const parts = pattern.split("/");
  return {
    match(pathname) {
      const segs = pathname.split("/");
      if (segs.length !== parts.length) return null;
      const params = {};
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        if (p.startsWith(":")) {
          if (!segs[i]) return null;
          params[p.slice(1)] = segs[i];
        } else if (p !== segs[i]) {
          return null;
        }
      }
      return params;
    },
  };
}
