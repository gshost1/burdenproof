import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  candidateCase3,
  DEMO_CAPS,
  DEMO_RUN_ID,
  DEMO_THREAT_MODEL,
  INTENT_CHAIN,
  seedDemoBoard,
  verdictFor,
} from "../../fixtures/mock-models.js";
import { makeIdempotencyKey, makeRecordId, type BoardFact, type BoardPrimitive, type RunEvent } from "../contracts/index.js";
import { FIXED_NOW, makeCandidate, makeIntent, MemoryBoard } from "../testing/mocks.js";
import { clear, h } from "./assets/dom.js";
import { renderBoard, shortId } from "./assets/render.js";
import { FakeDocument, FakeElement } from "./fake-dom.js";
import { CSP, EventTail, hostAllowed, resolvePort, safeJson, startBoardWeb, type BoardWebServer } from "./server.js";
import { buildState, deriveStage, type BoardState } from "./state.js";
import { INDEX_HTML } from "./ui.js";

const XSS = ["<script>alert(1)</script>", "<img src=x onerror=alert(1)>", '"><svg onload=alert(1)>'] as const;
const XSS_ALL = XSS.join(" ");

const servers: BoardWebServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function serve(board: MemoryBoard, extra: Partial<Parameters<typeof startBoardWeb>[0]> = {}) {
  const web = await startBoardWeb({ board, port: 0, meta: { threatModel: DEMO_THREAT_MODEL, caps: DEMO_CAPS }, pollMs: 20, ...extra });
  servers.push(web);
  return web;
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Raw request so the Host header and method can be set freely. */
function request(web: BoardWebServer, path: string, opts: { method?: string; host?: string; headers?: Record<string, string> } = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: web.port, path, method: opts.method ?? "GET", headers: { host: opts.host ?? `127.0.0.1:${web.port}`, ...opts.headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Opens an SSE stream and collects frames until `until(text)` is true. */
function sse(web: BoardWebServer, path: string, until: (text: string) => boolean, headers: Record<string, string> = {}) {
  let text = "";
  let req!: http.ClientRequest;
  let ended = false;
  const done = new Promise<string>((resolve, reject) => {
    req = http.get({ host: "127.0.0.1", port: web.port, path, headers }, (res) => {
      expect(res.headers["content-type"]).toMatch(/^text\/event-stream/);
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        text += c;
        if (until(text)) resolve(text);
      });
      res.on("end", () => {
        ended = true;
        resolve(text);
      });
    });
    req.on("error", reject);
    setTimeout(() => reject(new Error(`sse timeout; got: ${text.slice(0, 400)}`)), 5_000).unref();
  });
  return { done, abort: () => req.destroy(), get text() { return text; }, get ended() { return ended; } };
}

async function hostileBoard() {
  const board = new MemoryBoard(DEMO_RUN_ID, DEMO_CAPS);
  const intent = makeIntent({ id: "intent_xss0001", runId: DEMO_RUN_ID, source: "compose", wave: 2, title: XSS_ALL, hypothesis: XSS_ALL, dependsOn: ["fact_xss0001"] });
  const fact: BoardFact = {
    id: "fact_xss0001", runId: DEMO_RUN_ID, intentId: intent.id, workerId: XSS[2], kind: "sink",
    location: { path: "src/<img src=x onerror=alert(1)>.js", lines: [1, 2] }, claim: XSS_ALL, createdAt: FIXED_NOW,
  };
  const prim: BoardPrimitive = {
    id: "prim_xss0001", runId: DEMO_RUN_ID, kind: "sink", location: { path: "src/a.js" }, description: XSS_ALL, factIds: [fact.id], createdAt: FIXED_NOW,
  };
  const base = makeCandidate({ id: "cand_xss0001", runId: DEMO_RUN_ID, intentId: intent.id });
  const cand = {
    ...base,
    claim: { ...base.claim, title: XSS_ALL, attacker: { ...base.claim.attacker, controls: XSS[1] }, gain: { withoutBug: XSS[0], withBug: XSS[2] }, entrypoint: { ...base.claim.entrypoint, symbol: XSS[0] } },
    repro: { ...base.repro, command: `node -e '${XSS[0]}'` },
    chain: { factIds: [fact.id], primitiveIds: [prim.id] },
  };
  const v = verdictFor(candidateCase3(), "case3", 10);
  const verdict = {
    ...v, id: "verdict_xss0001", candidateId: cand.id,
    judge: { ...v.judge!, candidateId: cand.id, notABugArgument: XSS_ALL, rebuttal: XSS[1], reason: XSS[2], model: XSS[0] },
  };
  await board.put("intents", intent, "k1");
  await board.put("facts", fact, "k2");
  await board.put("primitives", prim, "k3");
  await board.put("candidates", cand, "k4");
  await board.put("verdicts", verdict, "k5");
  const ev: RunEvent = { runId: DEMO_RUN_ID, type: "worker.turn", ts: FIXED_NOW, refId: cand.id, data: { note: XSS_ALL, [XSS[2].slice(0, 20)]: XSS[0], wave: 2 } };
  await board.appendEvent(ev);
  return board;
}

function render(state: BoardState) {
  const doc = new FakeDocument();
  const root = doc.createElement("main");
  renderBoard(doc, root, state, { connection: "live" });
  return root;
}

function assertInert(root: FakeElement) {
  const allowed = new Set(["article", "aside", "b", "button", "code", "div", "em", "footer", "h1", "h2", "h3", "h4", "header", "i", "li", "main", "nav", "ol", "p", "pre", "section", "small", "span", "strong", "time", "ul"]);
  let count = 0;
  for (const el of root.walk()) {
    count++;
    expect(allowed.has(el.tag), `tag ${el.tag}`).toBe(true);
    for (const name of el.attrs.keys()) {
      expect(name, "event-handler attribute").not.toMatch(/^on/i);
      expect(["href", "src", "style", "srcdoc", "action", "formaction"]).not.toContain(name);
    }
  }
  return count;
}

describe("live board server", () => {
  it("binds 127.0.0.1 only and serves healthz with security headers", async () => {
    const web = await serve(new MemoryBoard(DEMO_RUN_ID));
    const addr = web.server.address();
    expect(typeof addr === "object" && addr?.address).toBe("127.0.0.1");
    expect(web.url).toBe(`http://127.0.0.1:${web.port}`);
    const res = await request(web, "/healthz");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true });
    expect(res.headers["content-security-policy"]).toBe(CSP);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
  });

  it("uses a strict CSP and an HTML shell with no inline script, style or data", async () => {
    expect(CSP).toContain("default-src 'none'");
    expect(CSP).toContain("script-src 'self'");
    expect(CSP).toContain("frame-ancestors 'none'");
    expect(CSP).not.toMatch(/unsafe-inline|unsafe-eval|\*|https?:/);
    const web = await serve(new MemoryBoard(DEMO_RUN_ID));
    const res = await request(web, "/");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/html/);
    expect(res.headers["content-security-policy"]).toBe(CSP);
    expect(res.body).toBe(INDEX_HTML);
    for (const m of res.body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      expect(m[1]).toMatch(/src="\/assets\/[a-z]+\.js"/);
      expect(m[2]).toBe("");
    }
    expect(res.body).not.toMatch(/<style|\sstyle=|\son[a-z]+=|https?:\/\//i);
  });

  it("refuses foreign Host headers (DNS rebinding) and non-GET methods", async () => {
    const web = await serve(new MemoryBoard(DEMO_RUN_ID));
    expect((await request(web, "/api/state", { host: "evil.example" })).status).toBe(421);
    expect((await request(web, "/api/state", { host: "127.0.0.1.evil.example" })).status).toBe(421);
    expect((await request(web, "/healthz", { host: `localhost:${web.port}` })).status).toBe(200);
    const post = await request(web, "/api/state", { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.allow).toBe("GET, HEAD");
    expect(hostAllowed(undefined)).toBe(false);
    expect(hostAllowed("[::1]:4317")).toBe(false);
  });

  it("serves only allowlisted assets", async () => {
    const web = await serve(new MemoryBoard(DEMO_RUN_ID));
    const js = await request(web, "/assets/app.js");
    expect(js.status).toBe(200);
    expect(js.headers["content-type"]).toMatch(/^text\/javascript/);
    for (const p of ["/assets/../server.ts", "/assets/%2e%2e/server.ts", "/assets/dom.d.ts", "/assets/", "/assets/constructor", "/assets/__proto__", "/nope"]) {
      expect((await request(web, p)).status, p).toBe(404);
    }
  });

  it("reports the seeded demo run: stages, caps, chain and verdict contrast", async () => {
    const board = new MemoryBoard(DEMO_RUN_ID, DEMO_CAPS);
    await seedDemoBoard(board);
    await board.incrCap("execRuns", 9);
    const web = await serve(board);
    const res = await request(web, "/api/state");
    expect(res.status).toBe(200);
    const state = JSON.parse(res.body) as BoardState;
    expect(state.runId).toBe(DEMO_RUN_ID);
    expect(state.status).toBe("done");
    expect(state.stages.map((s) => s.status)).toEqual(["done", "done", "done", "done", "done"]);
    expect(state.counts).toMatchObject({ proven: 2, killed: 1, unsure: 0, pending: 0, candidates: 3 });
    expect(state.caps.find((c) => c.name === "execRuns")).toEqual({ name: "execRuns", value: 9, max: DEMO_CAPS.execRuns });
    expect(new Set(state.intents.map((i) => i.source))).toEqual(new Set(["deepsec", "dissector", "compose"]));
    const compose = state.intents.find((i) => i.id === INTENT_CHAIN.id);
    expect(compose?.dependsOn.length).toBeGreaterThanOrEqual(2);
    const chain = state.findings.find((f) => f.intentId === INTENT_CHAIN.id);
    expect(chain?.crossFile).toBe(true);
    expect(chain?.files).toEqual(["src/routes/batch-export.js", "src/lib/export-store.js"]);
    expect(chain?.verdict).toMatchObject({ outcome: "proven", exec: { matched: 3, required: 3, reproduced: true }, judge: { verdict: "bug" } });
    const killed = state.findings.find((f) => f.verdict?.outcome === "killed");
    expect(killed?.verdict?.exec?.matched).toBe(0);
    expect(killed?.verdict?.judge?.verdict).toBe("not-a-bug");
    expect(killed?.verdict?.judge?.notABugArgument).toMatch(/resolveContained/);
    expect(killed?.verdict?.lint).toHaveLength(9);
    expect(state.events[0]?.type).toBe("run.finished");
    expect(state.threatModel?.entryPoints.length).toBe(4);
    // repro bodies are not shipped to the browser, only their size
    expect(res.body).not.toContain("BP_TARGET_DIR");
  });

  it("streams events over SSE with resume, heartbeats and a clean close", async () => {
    const board = new MemoryBoard(DEMO_RUN_ID);
    const first = await board.appendEvent({ runId: DEMO_RUN_ID, type: "run.started", ts: FIXED_NOW, data: {} });
    await board.appendEvent({ runId: DEMO_RUN_ID, type: "dissect.done", ts: FIXED_NOW, data: {} });
    const web = await serve(board, { heartbeatMs: 30 });

    const all = sse(web, "/api/events", (t) => t.includes('"type":"intent.created"') && t.includes(": hb "));
    await new Promise((r) => setTimeout(r, 50));
    await board.put("intents", makeIntent({ runId: DEMO_RUN_ID, title: XSS[0] }), "live-1");
    const text = await all.done;
    expect(text).toMatch(/^retry: 2000\n/);
    expect(text).toContain(`id: ${first}\nevent: board\n`);
    expect(text).toContain('"type":"dissect.done"');
    expect(text).not.toContain("<script>");
    all.abort();

    const resumed = sse(web, "/api/events", (t) => t.includes("intent.created"), { "last-event-id": first });
    const rt = await resumed.done;
    expect(rt).not.toContain('"type":"run.started"');
    expect(rt).toContain('"type":"dissect.done"');
    resumed.abort();

    const viaQuery = sse(web, `/api/events?after=${encodeURIComponent(first)}`, (t) => t.includes("intent.created"));
    expect(await viaQuery.done).not.toContain('"type":"run.started"');

    const closing = sse(web, "/api/events", (t) => t.includes("event: bye"));
    await new Promise((r) => setTimeout(r, 50));
    servers.splice(servers.indexOf(web), 1);
    await web.close();
    expect(await closing.done).toContain("event: bye");
    viaQuery.abort();
  });

  it("escapes hostile Board strings in /api/state and SSE JSON", async () => {
    const board = await hostileBoard();
    const web = await serve(board);
    const res = await request(web, "/api/state");
    expect(res.status).toBe(200);
    for (const raw of ["<script", "<img", "<svg", "</script>"]) expect(res.body).not.toContain(raw);
    expect(res.body).toContain("\\u003cscript\\u003ealert(1)\\u003c/script\\u003e");
    const state = JSON.parse(res.body) as BoardState;
    expect(state.intents[0]?.title).toBe(XSS_ALL);
    expect(state.findings[0]?.verdict?.judge?.reason).toBe(XSS[2]);
    expect(safeJson({ a: "<&>\u2028" })).toBe('{"a":"\\u003c\\u0026\\u003e\\u2028"}');
  });
});

describe("live board renderer (DOM builder only)", () => {
  it("renders hostile intents, facts, primitives, claims, judge text and events as inert text", async () => {
    const board = await hostileBoard();
    const tail = new EventTail(board);
    await tail.sync();
    const state = await buildState(board, { threatModel: { ...DEMO_THREAT_MODEL, summary: XSS_ALL } }, tail.events);
    const root = render(state);
    expect(assertInert(root)).toBeGreaterThan(50);
    const html = root.serialize();
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&quot;&gt;&lt;svg onload=alert(1)&gt;");
    expect(html).not.toMatch(/<(script|img|svg)\b/);
    // the payloads survive verbatim as text (nothing stripped, nothing executed)
    const text = root.textContent;
    for (const p of XSS) expect(text).toContain(p);
    // chain chips carry record ids in data-ref and jump on click
    const chip = [...root.walk()].find((e) => e.attrs.get("data-ref") === "fact_xss0001");
    expect(chip?.tag).toBe("button");
    expect(chip?.listeners.get("click")).toHaveLength(1);
  });

  it("renders the demo run with killed vs proven contrast, lint pills and exec badges", async () => {
    const board = new MemoryBoard(DEMO_RUN_ID, DEMO_CAPS);
    await seedDemoBoard(board);
    const tail = new EventTail(board);
    await tail.sync();
    const root = render(await buildState(board, { threatModel: DEMO_THREAT_MODEL, caps: DEMO_CAPS }, tail.events));
    assertInert(root);
    const text = root.textContent;
    expect(text).toContain("KILLED · FALSE POSITIVE");
    expect(text.match(/PROVEN 3\/3 · BUG/g)).toHaveLength(2);
    expect(text).toContain("exec 0/3");
    expect(text).toContain("Argued not-a-bug first: ");
    expect(text).toContain("cross-file · 2 files");
    const cls = [...root.walk()].map((e) => e.attrs.get("class") ?? "");
    expect(cls.filter((c) => c.startsWith("lint-pill ok"))).toHaveLength(27);
    expect(cls).toContain("badge src-deepsec");
    expect(cls).toContain("badge src-dissector");
    expect(cls).toContain("badge src-compose");
    const bars = [...root.walk()].filter((e) => (e.attrs.get("class") ?? "").startsWith("bar"));
    expect(bars).toHaveLength(5);
    for (const b of bars) expect(b.style.width).toMatch(/^\d+(\.\d)?%$/);
  });

  it("h() refuses script tags and event-handler attributes; strings stay text", () => {
    const doc = new FakeDocument();
    expect(() => h(doc, "script")).toThrow(/tag not allowed/);
    expect(() => h(doc, "img", { src: "x" })).toThrow(/tag not allowed/);
    expect(() => h(doc, "div", { onclick: "alert(1)" })).toThrow(/attribute not allowed/);
    expect(() => h(doc, "div", { style: "x" })).toThrow(/attribute not allowed/);
    expect(() => h(doc, "div", { href: "javascript:alert(1)" })).toThrow(/attribute not allowed/);
    const el = h(doc, "div", { title: XSS[2], "data-ref": XSS[0] }, XSS[0], 7, null, [XSS[1]]) as FakeElement;
    expect(el.children.every((c) => !(c instanceof FakeElement))).toBe(true);
    expect(el.textContent).toBe(`${XSS[0]}7${XSS[1]}`);
    expect(el.serialize()).toBe(
      '<div title="&quot;&gt;&lt;svg onload=alert(1)&gt;" data-ref="&lt;script&gt;alert(1)&lt;/script&gt;">&lt;script&gt;alert(1)&lt;/script&gt;7&lt;img src=x onerror=alert(1)&gt;</div>',
    );
    clear(el);
    expect(el.firstChild).toBeNull();
    expect(shortId("intent_abcdef123456")).toBe("intent·abcdef");
  });

  it("client sources never parse HTML or evaluate strings", () => {
    const dir = new URL("./assets/", import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith(".js"));
    expect(files.sort()).toEqual(["app.js", "dom.js", "render.js"]);
    for (const f of files) {
      const src = readFileSync(new URL(f, dir), "utf8");
      for (const bad of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /new Function/, /createContextualFragment/, /DOMParser/, /setAttribute\(\s*["'](on|style|href|src)/i, /\.src\s*=/, /\.href\s*=/]) {
        expect(src, `${f} ${bad}`).not.toMatch(bad);
      }
    }
  });
});

describe("state helpers", () => {
  it("derives the pipeline stage from events", () => {
    const ev = (type: RunEvent["type"], data: RunEvent["data"] = {}, refId?: string) => ({ id: "1", event: { runId: DEMO_RUN_ID, type, ts: FIXED_NOW, data, ...(refId ? { refId } : {}) } });
    expect(deriveStage([], []).stage).toBe("idle");
    expect(deriveStage([ev("run.started")], []).stage).toBe("dissect");
    expect(deriveStage([ev("run.started"), ev("dissect.done")], []).stage).toBe("wave1");
    const compose = makeIntent({ id: makeRecordId("intent", "c"), source: "compose", wave: 2 });
    expect(deriveStage([ev("dissect.done"), ev("intent.created", {}, compose.id)], [compose]).stage).toBe("compose");
    expect(deriveStage([ev("worker.started", { wave: 2 })], []).stage).toBe("wave2");
    expect(deriveStage([ev("worker.started", { wave: 2 }), ev("exec.done")], []).stage).toBe("verify");
    expect(deriveStage([ev("run.started"), ev("run.failed")], [])).toMatchObject({ status: "failed", stage: "dissect" });
    expect(deriveStage([ev("run.started"), ev("run.finished")], [])).toMatchObject({ status: "done", stage: "done" });
  });

  it("resolves the port from BP_WEB_PORT with 4317 default and allows 0", () => {
    expect(resolvePort(undefined, {})).toBe(4317);
    expect(resolvePort(undefined, { BP_WEB_PORT: "5123" })).toBe(5123);
    expect(resolvePort(0, { BP_WEB_PORT: "5123" })).toBe(0);
    expect(() => resolvePort(undefined, { BP_WEB_PORT: "http" })).toThrow(/invalid web port/);
    expect(() => resolvePort(70_000)).toThrow(/invalid web port/);
  });

  it("keeps a bounded event tail and resumes after a known id", async () => {
    const board = new MemoryBoard(DEMO_RUN_ID);
    for (let i = 0; i < 12; i++) await board.appendEvent({ runId: DEMO_RUN_ID, type: "worker.turn", ts: FIXED_NOW, data: { i } });
    const tail = new EventTail(board, 5);
    expect(await tail.sync()).toHaveLength(12);
    expect(tail.events).toHaveLength(5);
    const third = tail.events[2]!.id;
    expect(tail.after(third)).toHaveLength(2);
    expect(tail.after("unknown")).toHaveLength(5);
    expect(await tail.sync()).toHaveLength(0);
    await board.put("intents", makeIntent({ runId: DEMO_RUN_ID }), makeIdempotencyKey(DEMO_RUN_ID, "t", 1));
    expect((await tail.sync()).map((e) => e.event.type)).toEqual(["intent.created"]);
  });
});
