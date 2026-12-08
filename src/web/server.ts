/**
 * Live Board web UI. Plain node:http, bound to 127.0.0.1 only (view it over an SSH tunnel).
 *
 *   GET /            single-page UI shell (no inline script/style, no CDN)
 *   GET /assets/*    allowlisted static client files
 *   GET /api/state   BoardState snapshot (see ./state.ts)
 *   GET /api/events  SSE: `board` events with ids (Last-Event-ID / ?after= resume), heartbeats, `bye` on close
 *   GET /healthz     {"ok":true}
 *
 * With a run registry (scripts/run-web.ts) the server shows any registered run:
 *
 *   GET /api/runs              RunMeta[] (newest first)
 *   GET /api/runs/:id          { run: RunMeta, state: BoardState }
 *   GET /api/runs/:id/events   SSE for that run
 *   ?run=<id> on /api/state and /api/events picks the run; without it they follow the newest run.
 *
 * Board content is untrusted (repo text, model output). The client renders it with text nodes only,
 * every response carries a strict CSP, JSON escapes `<`, `>` and `&`, and the Host header must be
 * loopback (defeats DNS rebinding from a browser on the same machine).
 */
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { RunMeta, RunRegistry } from "../board/runs.js";
import { RunIdSchema, type BoardClient, type RunId } from "../contracts/index.js";
import { buildState, type BoardWebMeta, type TailEvent } from "./state.js";
import { INDEX_HTML } from "./ui.js";

export type { BoardWebMeta } from "./state.js";

export const WEB_HOST = "127.0.0.1" as const;
export const DEFAULT_WEB_PORT = 4317;

export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": CSP,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

const ASSETS: Record<string, string> = {
  "app.js": "text/javascript; charset=utf-8",
  "dom.js": "text/javascript; charset=utf-8",
  "render.js": "text/javascript; charset=utf-8",
  "app.css": "text/css; charset=utf-8",
};

export interface BoardWebOptions {
  /** A single fixed board (tests, the replay demo). Either this or `registry`. */
  board?: BoardClient;
  /** Serves every registered run; boards are opened on demand and closed with the server. */
  registry?: RunRegistry;
  meta?: BoardWebMeta;
  /** Defaults to BP_WEB_PORT, else 4317. 0 picks a free port. */
  port?: number;
  /** How often the event tail polls the Board while SSE clients are connected. */
  pollMs?: number;
  heartbeatMs?: number;
  /** Events kept in memory for the feed and for SSE resume. */
  bufferSize?: number;
}

export interface BoardWebServer {
  url: string;
  port: number;
  server: http.Server;
  close(): Promise<void>;
}

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);

/** JSON safe to embed anywhere: no raw `<`, `>`, `&`, U+2028 or U+2029. */
export function safeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replaceAll(LS, "\\u2028")
    .replaceAll(PS, "\\u2029");
}

export function resolvePort(port: number | undefined, env: NodeJS.ProcessEnv = process.env): number {
  const raw = port ?? (env.BP_WEB_PORT ? Number(env.BP_WEB_PORT) : DEFAULT_WEB_PORT);
  if (!Number.isInteger(raw) || raw < 0 || raw > 65_535) throw new Error(`invalid web port: ${String(raw)}`);
  return raw;
}

/** Host header must name the loopback listener (any port, since tunnels may remap it). */
export function hostAllowed(host: string | undefined): boolean {
  if (!host) return false;
  return /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/i.test(host);
}

/** Pulls new Board events into a bounded ring; one shared tail serves every client. */
export class EventTail {
  private buf: TailEvent[] = [];
  private lastId = "0";
  private syncing: Promise<TailEvent[]> | null = null;

  constructor(
    private readonly board: BoardClient,
    private readonly size = 500,
  ) {}

  get events(): TailEvent[] {
    return this.buf;
  }

  /** Reads everything new since the last sync; returns the new events. */
  sync(): Promise<TailEvent[]> {
    this.syncing ??= this.pull().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async pull(): Promise<TailEvent[]> {
    const fresh: TailEvent[] = [];
    for (let guard = 0; guard < 50; guard++) {
      const batch = await this.board.readEvents(this.lastId, 200);
      if (!batch.length) break;
      fresh.push(...batch);
      this.lastId = batch[batch.length - 1]!.id;
      if (batch.length < 200) break;
    }
    if (fresh.length) {
      this.buf.push(...fresh);
      if (this.buf.length > this.size) this.buf = this.buf.slice(-this.size);
    }
    return fresh;
  }

  /** Buffered events after `id`; unknown ids replay the whole buffer. */
  after(id: string | null): TailEvent[] {
    if (!id || id === "0") return [...this.buf];
    const at = this.buf.findIndex((e) => e.id === id);
    return at < 0 ? [...this.buf] : this.buf.slice(at + 1);
  }
}

function loadAssets(): Map<string, Buffer> {
  const dir = new URL("./assets/", import.meta.url);
  return new Map(Object.keys(ASSETS).map((name) => [name, readFileSync(new URL(name, dir))]));
}

function send(res: http.ServerResponse, status: number, type: string, body: string | Buffer, head = false, extra: Record<string, string> = {}) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": type,
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extra,
  });
  res.end(head ? undefined : body);
}

const sseFrame = (e: TailEvent) =>
  `id: ${e.id.replace(/[\r\n]/g, "")}\nevent: board\ndata: ${safeJson({ id: e.id, type: e.event.type, ts: e.event.ts, refId: e.event.refId ?? null })}\n\n`;

interface Channel {
  runId: RunId;
  board: BoardClient;
  tail: EventTail;
  clients: Set<http.ServerResponse>;
  /** Close the board with the server (boards the server opened itself). */
  owned: boolean;
}

function metaFromRun(run: RunMeta, base: BoardWebMeta): BoardWebMeta {
  return {
    ...base,
    title: base.title ?? `burdenproof · ${run.repo.slug}`,
    repo: run.repo,
    caps: run.caps ?? base.caps,
    threatModel: run.threatModel ?? base.threatModel,
  };
}

export async function startBoardWeb(opts: BoardWebOptions): Promise<BoardWebServer> {
  if (!opts.board && !opts.registry) throw new Error("startBoardWeb needs a board or a registry");
  const { registry } = opts;
  const baseMeta = opts.meta ?? {};
  const pollMs = opts.pollMs ?? 500;
  const heartbeatMs = opts.heartbeatMs ?? 15_000;
  const bufferSize = opts.bufferSize ?? 500;
  const assets = loadAssets();
  const channels = new Map<RunId, Channel>();
  let closing = false;

  if (opts.board) {
    channels.set(opts.board.runId, { runId: opts.board.runId, board: opts.board, tail: new EventTail(opts.board, bufferSize), clients: new Set(), owned: false });
  }
  const fixed = opts.board ? channels.get(opts.board.runId)! : null;

  function channelFor(runId: RunId): Channel {
    let ch = channels.get(runId);
    if (!ch) {
      const board = registry!.openBoard(runId);
      ch = { runId, board, tail: new EventTail(board, bufferSize), clients: new Set(), owned: registry!.kind === "redis" };
      channels.set(runId, ch);
    }
    return ch;
  }

  /** Resolves `?run=` (or the newest run) to a channel plus its meta; null when there is none. */
  async function resolveRun(requested: string | null): Promise<{ ch: Channel; meta: BoardWebMeta; run: RunMeta | null } | null> {
    if (!registry) {
      if (requested && requested !== fixed!.runId) return null;
      return { ch: fixed!, meta: baseMeta, run: null };
    }
    let run: RunMeta | null;
    if (requested) {
      if (!RunIdSchema.safeParse(requested).success) return null;
      run = await registry.get(requested);
    } else {
      run = (await registry.list(1))[0] ?? null;
    }
    if (!run) return null;
    return { ch: channelFor(run.runId), meta: metaFromRun(run, baseMeta), run };
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!hostAllowed(req.headers.host)) return send(res, 421, "text/plain; charset=utf-8", "misdirected request\n");
    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") return send(res, 405, "text/plain; charset=utf-8", "method not allowed\n", false, { allow: "GET, HEAD" });
    const head = method === "HEAD";
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    const json = (status: number, body: unknown) => send(res, status, "application/json; charset=utf-8", safeJson(body), head);

    if (p === "/" || p === "/index.html") return send(res, 200, "text/html; charset=utf-8", INDEX_HTML, head);
    if (p === "/healthz") return send(res, 200, "application/json; charset=utf-8", '{"ok":true}', head);
    if (p.startsWith("/assets/")) {
      const name = p.slice("/assets/".length);
      const type = Object.hasOwn(ASSETS, name) ? ASSETS[name] : undefined;
      const body = assets.get(name);
      if (!type || !body) return send(res, 404, "text/plain; charset=utf-8", "not found\n", head);
      return send(res, 200, type, body, head);
    }
    if (p === "/api/runs") {
      if (!registry) return json(200, [{ runId: fixed!.runId, repo: baseMeta.repo ?? null, status: null }]);
      return json(200, await registry.list(50));
    }
    const runPath = /^\/api\/runs\/([^/]+)(\/events)?$/.exec(p);
    if (runPath) {
      const r = await resolveRun(decodeURIComponent(runPath[1]!));
      if (!r) return json(404, { error: "unknown run" });
      if (runPath[2]) {
        if (head) return send(res, 200, "text/event-stream; charset=utf-8", "", true);
        return openStream(req, res, url, r.ch);
      }
      await r.ch.tail.sync();
      return json(200, { run: r.run, state: await buildState(r.ch.board, r.meta, r.ch.tail.events) });
    }
    if (p === "/api/state" || p === "/api/events") {
      const r = await resolveRun(url.searchParams.get("run"));
      if (!r) return json(404, { error: registry ? "no runs yet" : "unknown run" });
      if (p === "/api/events") {
        if (head) return send(res, 200, "text/event-stream; charset=utf-8", "", true);
        return openStream(req, res, url, r.ch);
      }
      await r.ch.tail.sync();
      return json(200, await buildState(r.ch.board, r.meta, r.ch.tail.events));
    }
    return send(res, 404, "text/plain; charset=utf-8", "not found\n", head);
  }

  async function openStream(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ch: Channel) {
    if (closing) return send(res, 503, "text/plain; charset=utf-8", "shutting down\n");
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(`retry: 2000\n: burdenproof live board\n\n`);
    ch.clients.add(res);
    const resumeFrom = (req.headers["last-event-id"] as string | undefined) ?? url.searchParams.get("after");
    await ch.tail.sync();
    for (const e of ch.tail.after(resumeFrom)) res.write(sseFrame(e));
    const hb = setInterval(() => res.write(`: hb ${Date.now()}\n\n`), heartbeatMs);
    const drop = () => {
      clearInterval(hb);
      ch.clients.delete(res);
    };
    req.on("close", drop);
    res.on("close", drop);
  }

  // One poller for all SSE clients; idle when nobody is watching.
  let ticking = false;
  const poller = setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try {
      for (const ch of channels.values()) {
        if (!ch.clients.size) continue;
        try {
          const fresh = await ch.tail.sync();
          for (const e of fresh) for (const c of ch.clients) c.write(sseFrame(e));
        } catch {
          // Board briefly unavailable; the next tick retries.
        }
      }
    } finally {
      ticking = false;
    }
  }, pollMs);
  poller.unref();

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, "text/plain; charset=utf-8", "internal error\n");
      else res.end();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;

  const port = resolvePort(opts.port);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, WEB_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const bound = (server.address() as AddressInfo).port;

  return {
    url: `http://${WEB_HOST}:${bound}`,
    port: bound,
    server,
    close: async () => {
      if (closing) return;
      closing = true;
      clearInterval(poller);
      for (const ch of channels.values()) {
        for (const c of ch.clients) c.end("event: bye\ndata: {}\n\n");
        ch.clients.clear();
      }
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      await Promise.all([...channels.values()].filter((c) => c.owned).map((c) => c.board.close().catch(() => undefined)));
      channels.clear();
    },
  };
}
