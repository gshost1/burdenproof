import http from "node:http";
import { startServer } from "../src/server.js";

export const ACME = "acme-demo-token-0001";

export async function withServer(fn) {
  const app = await startServer({ port: 0 });
  try {
    return await fn(app.url);
  } finally {
    await app.close();
  }
}

/** Raw request (no URL normalisation), so tests control the exact request path. */
export function request(baseUrl, { method = "GET", path = "/", headers = {}, body } = {}) {
  const { hostname, port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: hostname, port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.end(typeof body === "string" ? body : JSON.stringify(body));
    else req.end();
  });
}
