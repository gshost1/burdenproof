// Live board client: renders /api/state, refreshes on each SSE `board` event, and falls back to
// polling when the stream is unavailable. No HTML strings are ever parsed (see dom.js).
import { renderBoard } from "./render.js";

const root = document.getElementById("app");
const POLL_MS = 2000;
let state = null;
let connection = "live";
let pending = null;
let pollTimer = null;
let inflight = false;
let es = null;
// ?run=<id> pins one run; otherwise the board follows the newest run in the registry.
const pinned = new URLSearchParams(location.search).get("run");
const RUN_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;
const runQuery = () => (pinned && RUN_RE.test(pinned) ? `?run=${encodeURIComponent(pinned)}` : "");

async function refresh() {
  if (inflight) return schedule();
  inflight = true;
  try {
    const res = await fetch(`/api/state${runQuery()}`, { cache: "no-store", headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`state ${res.status}`);
    state = await res.json();
    if (connection === "offline") connection = pollTimer ? "polling" : "live";
  } catch {
    connection = "offline";
  } finally {
    inflight = false;
  }
  draw();
}

function draw() {
  if (state) renderBoard(document, root, state, { connection, onJump });
}

function onJump(id) {
  const el = document.getElementById(`rec-${id}`);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.add("flash");
  setTimeout(() => el.classList.remove("flash"), 1400);
}

function schedule() {
  if (pending) return;
  pending = setTimeout(() => {
    pending = null;
    refresh();
  }, 120);
}

function startPolling() {
  if (connection !== "offline") connection = "polling";
  if (!pollTimer) pollTimer = setInterval(refresh, POLL_MS);
  draw();
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

function connect() {
  if (typeof EventSource === "undefined") return startPolling();
  if (es) es.close();
  es = new EventSource(`/api/events${runQuery()}`);
  es.addEventListener("open", () => {
    connection = "live";
    stopPolling();
    schedule();
  });
  es.addEventListener("board", schedule);
  es.addEventListener("bye", () => {
    es.close();
    startPolling();
  });
  es.addEventListener("error", () => {
    // The browser retries on its own (with Last-Event-ID); poll until it is back.
    if (es.readyState === EventSource.CLOSED) setTimeout(connect, POLL_MS);
    startPolling();
  });
}

// Follow mode: when a newer run starts, switch the stream to it.
async function followNewest() {
  if (pinned) return;
  try {
    const res = await fetch("/api/runs", { cache: "no-store", headers: { accept: "application/json" } });
    if (!res.ok) return;
    const runs = await res.json();
    const newest = Array.isArray(runs) && runs[0] && typeof runs[0].runId === "string" ? runs[0].runId : null;
    if (newest && state && newest !== state.runId) {
      connect();
      schedule();
    }
  } catch {
    // offline; the stream handlers already report it
  }
}

refresh();
connect();
setInterval(followNewest, 5000);
