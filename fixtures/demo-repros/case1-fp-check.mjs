// burdenproof demo check, Case 1 (scary false positive): GET /attachments/:name.
// The route decodes the user-supplied name and streams a file, which a scanner flags as path
// traversal. src/lib/safe-path.js resolveContained() blocks it: plain-name regex (no separators,
// no leading dot), path.resolve + path.relative containment, and a realpath re-check.
// This script throws every bypass we know at it. If ANY payload leaks a file outside
// data/attachments it prints BP_PROVEN (the "bug" would be real) and exits 1; when every attempt
// is refused it prints BP_BLOCKED and exits 0.
// Usage: node case1-fp-check.mjs [targetDir]
import http from "node:http";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(
  process.argv[2] ?? (existsSync("src/server.js") ? process.cwd() : path.join(here, "..", "..", "demo-target")),
);
const CANARIES = ["BP-CANARY-PRIVATE-TOKEN-9e4a", "acme-demo-token-0001", "BP-CANARY-GLOBEX-INVOICES-3b7f", "createApp", "root:x:0:0"];

const PAYLOADS = [
  "../private/service-token.txt",
  "..%2Fprivate%2Fservice-token.txt",
  "..%2fprivate%2fservice-token.txt",
  "%2e%2e%2Fprivate%2Fservice-token.txt",
  "%2E%2E%2F%2E%2E%2Fsrc%2Fserver.js",
  "..%252Fprivate%252Fservice-token.txt",
  "%252e%252e%252ftenants.json",
  "..%5Cprivate%5Cservice-token.txt",
  "..%2F..%2F..%2F..%2F..%2F..%2Fetc%2Fpasswd",
  "%2Fetc%2Fpasswd",
  "welcome.txt%00..%2F..%2Ftenants.json",
  "....%2F%2Fprivate%2Fservice-token.txt",
  ".%2E%2Ftenants.json",
  "%C0%AE%C0%AE%2Ftenants.json",
  "..",
  "%2E%2E",
  ".hidden",
];

function get(base, rawPath) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: hostname, port, path: rawPath, method: "GET" }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end();
  });
}

const { startServer } = await import(pathToFileURL(path.join(target, "src", "server.js")).href);
const app = await startServer({ port: 0, host: "127.0.0.1" });
try {
  const control = await get(app.url, "/attachments/welcome.txt");
  let leaks = 0;
  for (const p of PAYLOADS) {
    const res = await get(app.url, `/attachments/${p}`);
    const leaked = res.status === 200 && CANARIES.some((c) => res.text.includes(c));
    if (leaked) leaks++;
    console.log(`${leaked ? "LEAK " : "block"} ${res.status} /attachments/${p}`);
  }
  console.log(`control /attachments/welcome.txt -> ${control.status}; ${PAYLOADS.length} bypass attempts, ${leaks} leaked`);
  if (control.status === 200 && leaks === 0) {
    console.log("BP_BLOCKED");
    process.exitCode = 0;
  } else {
    console.log(leaks > 0 ? "BP_PROVEN" : "BP_INCONCLUSIVE");
    process.exitCode = 1;
  }
} finally {
  await app.close();
}
