// Renders a BoardState snapshot (see ../state.ts) into DOM nodes with the safe builder only.
// All Board strings are untrusted: they reach the page exclusively as text nodes or attribute values.
import { clear, h, setPct } from "./dom.js";

const OUTCOME = {
  proven: { label: "PROVEN BUG", cls: "proven" },
  killed: { label: "KILLED · FALSE POSITIVE", cls: "killed" },
  unsure: { label: "UNSURE", cls: "unsure" },
};

const SOURCE_LABEL = { deepsec: "deepsec", dissector: "dissector", compose: "compose" };

const CAP_LABEL = { llmCalls: "LLM calls", workerTurns: "Worker turns", toolCalls: "Tool calls", execRuns: "Exec runs", tokens: "Tokens" };

/** "intent_3f9a…" -> "intent·3f9a2c" for compact chips. */
export function shortId(id) {
  const s = String(id ?? "");
  const at = s.indexOf("_");
  return at > 0 ? `${s.slice(0, at)}·${s.slice(at + 1, at + 7)}` : s.slice(0, 12);
}

function fmtTime(ts) {
  const m = /T(\d\d:\d\d:\d\d)/.exec(String(ts ?? ""));
  return m ? m[1] : "";
}

function fmtNum(n) {
  if (n === null || n === undefined) return "–";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

function loc(l) {
  if (!l) return "";
  return l.lines ? `${l.path}:${l.lines[0]}${l.lines[1] !== l.lines[0] ? `-${l.lines[1]}` : ""}` : l.path;
}

/** Text for chips that point at another Board record. */
function refLabels(state) {
  const m = new Map();
  for (const f of state.facts) m.set(f.id, `fact · ${f.kind} · ${loc(f.location)}`);
  for (const p of state.primitives) m.set(p.id, `primitive · ${p.kind} · ${loc(p.location)}`);
  for (const i of state.intents) m.set(i.id, `intent · ${i.title}`);
  for (const c of state.findings) m.set(c.id, `candidate · ${c.title}`);
  return m;
}

export function renderBoard(doc, root, state, opts = {}) {
  clear(root);
  const ctx = { doc, state, labels: refLabels(state), onJump: opts.onJump ?? (() => {}) };
  root.appendChild(
    h(doc, "div", { class: "shell" },
      header(ctx, opts.connection ?? "live"),
      pipeline(ctx),
      h(doc, "div", { class: "grid" },
        h(doc, "section", { class: "col col-intents", "aria-label": "Intents" }, intents(ctx)),
        h(doc, "section", { class: "col col-board", "aria-label": "Board" }, boardFacts(ctx)),
        h(doc, "section", { class: "col col-findings", "aria-label": "Findings" }, findings(ctx)),
      ),
      h(doc, "div", { class: "lower" }, caps(ctx), threat(ctx), feed(ctx)),
    ),
  );
}

// --- header & pipeline ---------------------------------------------------------------------

function header({ doc, state }, connection) {
  const s = state;
  const statusText = { idle: "IDLE", running: "LIVE", done: "DONE", failed: "FAILED" }[s.status] ?? "LIVE";
  return h(doc, "header", { class: "top" },
    h(doc, "div", { class: "brand" },
      h(doc, "span", { class: "logo", "aria-hidden": "true" }, "◆"),
      h(doc, "div", null,
        h(doc, "h1", null, s.title, h(doc, "span", { class: "sub" }, " live board")),
        h(doc, "div", { class: "meta" },
          h(doc, "span", { class: "kv" }, "run ", h(doc, "code", null, s.runId)),
          s.repo ? h(doc, "span", { class: "kv" }, "repo ", h(doc, "code", null, `${s.repo.slug}@${String(s.repo.sha).slice(0, 12)}`)) : null,
          h(doc, "span", { class: `pill status-${s.status}` }, statusText),
          h(doc, "span", { class: `pill conn conn-${connection}`, title: "event stream" }, connection === "live" ? "SSE" : connection),
        ),
      ),
    ),
    h(doc, "div", { class: "tally" },
      tally(doc, "proven", s.counts.uniqueProven ?? s.counts.proven, s.counts.duplicates ? `proven (+${s.counts.duplicates} dup)` : "proven"),
      tally(doc, "killed", s.counts.killed, "killed"),
      tally(doc, "unsure", s.counts.unsure, "unsure"),
      tally(doc, "pending", s.counts.pending, "verifying"),
    ),
  );
}

function tally(doc, cls, n, label) {
  return h(doc, "div", { class: `tile tile-${cls}` }, h(doc, "b", null, n), h(doc, "small", null, label));
}

function pipeline({ doc, state }) {
  return h(doc, "nav", { class: "pipeline", "aria-label": "Pipeline" },
    state.stages.map((st, i) =>
      h(doc, "div", { class: `stage stage-${st.status}`, "aria-current": st.status === "active" ? "step" : null },
        h(doc, "span", { class: "dot" }, st.status === "done" ? "✓" : String(i + 1)),
        h(doc, "span", { class: "stage-label" }, st.label),
      ),
    ),
  );
}

// --- intents ---------------------------------------------------------------------------------

function intents(ctx) {
  const { doc, state } = ctx;
  const waves = [1, 2].map((w) => state.intents.filter((i) => i.wave === w));
  return [
    colHead(doc, "Intents", `${state.counts.intents}`),
    waves.map((list, wi) =>
      list.length
        ? h(doc, "div", { class: "wave" },
            h(doc, "h3", null, `Wave ${wi + 1}`),
            h(doc, "ul", { class: "cards" }, list.map((i) => intentCard(ctx, i))),
          )
        : null,
    ),
    state.intents.length ? null : empty(doc, "Waiting for the Dissector…"),
  ];
}

function intentCard(ctx, i) {
  const { doc } = ctx;
  return h(doc, "li", { class: `card intent status-${i.status}`, id: `rec-${i.id}` },
    h(doc, "div", { class: "card-top" },
      h(doc, "span", { class: `badge src-${i.source}` }, SOURCE_LABEL[i.source] ?? i.source),
      i.seed ? h(doc, "span", { class: `badge sev sev-${String(i.seed.severity).toLowerCase()}` }, i.seed.severity) : null,
      h(doc, "span", { class: "badge muted" }, i.vulnClass),
      h(doc, "span", { class: `status status-${i.status}` }, i.status),
    ),
    h(doc, "h4", null, i.title),
    h(doc, "p", { class: "hyp" }, i.hypothesis),
    h(doc, "div", { class: "locs" }, i.targets.map((t) => h(doc, "code", null, loc(t)))),
    i.dependsOn.length ? chainChips(ctx, "chains", i.dependsOn) : null,
  );
}

// --- board: facts & primitives -----------------------------------------------------------------

function boardFacts(ctx) {
  const { doc, state } = ctx;
  return [
    colHead(doc, "Board", `${state.counts.facts} facts · ${state.counts.primitives} primitives`),
    state.primitives.length
      ? h(doc, "div", { class: "group" },
          h(doc, "h3", null, "Primitives"),
          h(doc, "ul", { class: "cards" },
            state.primitives.map((p) =>
              h(doc, "li", { class: `card prim prim-${p.kind}`, id: `rec-${p.id}` },
                h(doc, "div", { class: "card-top" },
                  h(doc, "span", { class: "badge prim-kind" }, p.kind),
                  h(doc, "code", { class: "where" }, loc(p.location)),
                ),
                h(doc, "p", null, p.description),
                chainChips(ctx, "from facts", p.factIds),
              ),
            ),
          ),
        )
      : null,
    state.facts.length
      ? h(doc, "div", { class: "group" },
          h(doc, "h3", null, "Facts"),
          h(doc, "ul", { class: "cards compact" },
            state.facts.map((f) =>
              h(doc, "li", { class: `card fact fact-${f.kind}`, id: `rec-${f.id}` },
                h(doc, "div", { class: "card-top" },
                  h(doc, "span", { class: "badge fact-kind" }, f.kind),
                  h(doc, "code", { class: "where" }, loc(f.location)),
                  h(doc, "small", { class: "who" }, f.workerId),
                ),
                h(doc, "p", null, f.claim),
              ),
            ),
          ),
        )
      : empty(doc, "Workers post facts and primitives here."),
  ];
}

// --- findings --------------------------------------------------------------------------------

function findings(ctx) {
  const { doc, state } = ctx;
  return [
    colHead(doc, "Findings", `${state.counts.candidates} candidates`),
    state.findings.length ? h(doc, "ul", { class: "cards findings" }, state.findings.map((f) => findingCard(ctx, f))) : empty(doc, "No candidates yet."),
  ];
}

function findingCard(ctx, f) {
  const { doc } = ctx;
  const v = f.verdict;
  const o = v ? OUTCOME[v.outcome] ?? OUTCOME.unsure : { label: "VERIFYING…", cls: "pending" };
  const execBadge = v?.exec
    ? h(doc, "span", { class: `exec ${v.exec.reproduced ? "exec-yes" : "exec-no"}`, title: `${v.exec.backend} sandbox, fresh container per run` },
        `exec ${v.exec.matched}/${v.exec.required}`)
    : null;
  return h(doc, "li", { class: `card finding outcome-${o.cls}`, id: `rec-${f.id}` },
    h(doc, "div", { class: "verdict-banner" },
      h(doc, "span", { class: "verdict-label" }, v?.outcome === "proven" && v.exec ? `PROVEN ${v.exec.matched}/${v.exec.required} · BUG` : o.label),
      execBadge,
    ),
    h(doc, "h4", { class: "claim-title" }, f.title),
    h(doc, "div", { class: "card-top" },
      f.intentSource ? h(doc, "span", { class: `badge src-${f.intentSource}` }, SOURCE_LABEL[f.intentSource] ?? f.intentSource) : null,
      h(doc, "span", { class: `badge sev sev-${f.severity}` }, f.severity),
      h(doc, "span", { class: "badge muted" }, f.impactClass),
      f.crossFile ? h(doc, "span", { class: "badge chain-badge" }, `cross-file · ${f.files.length} files`) : null,
      f.duplicateOf ? h(doc, "span", { class: "badge muted dup-badge", title: "Same sink as an earlier proven finding; not asked about separately" }, `duplicate of ${shortId(f.duplicateOf)}`) : null,
    ),
    h(doc, "div", { class: "claim" },
      row(doc, "attacker", `${f.principal} — ${f.controls}`),
      row(doc, "without bug", f.gainWithout),
      row(doc, "with bug", f.gainWith),
    ),
    h(doc, "div", { class: "hops", "aria-label": "Entrypoint to sink" },
      f.chain.map((hop, i) => [i ? h(doc, "span", { class: "arrow", "aria-hidden": "true" }, "→") : null, h(doc, "code", null, hop)]),
    ),
    f.factIds.length || f.primitiveIds.length ? chainChips(ctx, "board chain", [...f.primitiveIds, ...f.factIds]) : null,
    v ? lintPills(doc, v) : null,
    v?.judge ? judge(doc, v.judge) : null,
    h(doc, "div", { class: "repro" },
      h(doc, "small", null, "repro "),
      h(doc, "code", null, f.repro.command),
      h(doc, "small", null, ` expects ${f.repro.expect}`),
    ),
  );
}

function lintPills(doc, v) {
  return h(doc, "div", { class: "lint", "aria-label": "Lint gate" },
    h(doc, "small", { class: "lint-head" }, v.lintPassed ? "gate G1–G9 passed" : "gate failed"),
    v.lint.map((c) =>
      h(doc, "span", { class: `lint-pill ${c.passed ? "ok" : c.severity === "soft" ? "warn" : "bad"}`, title: `${c.rule}: ${c.detail} (${c.code})` }, c.rule),
    ),
  );
}

function judge(doc, j) {
  return h(doc, "div", { class: `judge judge-${j.verdict}` },
    h(doc, "div", { class: "judge-head" },
      h(doc, "small", null, "cold-room verifier"),
      h(doc, "code", null, j.model),
      h(doc, "span", { class: `badge verdict-${j.verdict}` }, j.verdict),
    ),
    h(doc, "p", { class: "argued" }, h(doc, "b", null, "Argued not-a-bug first: "), j.notABugArgument),
    j.rebuttal ? h(doc, "p", { class: "rebuttal" }, h(doc, "b", null, "Rebuttal: "), j.rebuttal) : null,
    h(doc, "p", { class: "reason" }, h(doc, "b", null, "Reason: "), j.reason),
  );
}

// --- lower: caps, threat model, feed -----------------------------------------------------------

function caps({ doc, state }) {
  return h(doc, "section", { class: "panel caps", "aria-label": "Caps" },
    h(doc, "h3", null, "Caps"),
    state.caps.map((c) => {
      const pct = c.value !== null && c.max ? (c.value / c.max) * 100 : 0;
      const bar = h(doc, "span", { class: `bar ${pct >= 90 ? "hot" : pct >= 60 ? "warm" : ""}` });
      setPct(bar, pct);
      return h(doc, "div", { class: "meter" },
        h(doc, "div", { class: "meter-top" }, h(doc, "span", null, CAP_LABEL[c.name] ?? c.name), h(doc, "code", null, `${fmtNum(c.value)} / ${fmtNum(c.max)}`)),
        h(doc, "div", { class: "track" }, bar),
      );
    }),
  );
}

function threat({ doc, state }) {
  const tm = state.threatModel;
  if (!tm) return h(doc, "section", { class: "panel threat" }, h(doc, "h3", null, "Threat model"), empty(doc, "Not published yet."));
  return h(doc, "section", { class: "panel threat", "aria-label": "Threat model" },
    h(doc, "h3", null, "Threat model"),
    h(doc, "p", null, tm.summary),
    h(doc, "ul", { class: "entry" }, tm.entryPoints.map((e) => h(doc, "li", null, h(doc, "code", null, e.kind), " ", h(doc, "small", null, `${e.path} · ${e.note}`)))),
  );
}

function feed({ doc, state }) {
  return h(doc, "section", { class: "panel feed", "aria-label": "Event feed" },
    h(doc, "h3", null, "Live events"),
    state.events.length
      ? h(doc, "ol", { class: "events" },
          state.events.map((e) =>
            h(doc, "li", { class: `ev ev-${e.type.split(".")[0]}` },
              h(doc, "time", { datetime: e.ts }, fmtTime(e.ts)),
              h(doc, "span", { class: "ev-type" }, e.type),
              e.refId ? h(doc, "code", { class: "ev-ref" }, shortId(e.refId)) : null,
              h(doc, "span", { class: "ev-data" },
                Object.entries(e.data)
                  .filter(([k]) => k !== "seq")
                  .map(([k, val]) => `${k}=${val}`)
                  .join("  "),
              ),
            ),
          ),
        )
      : empty(doc, "No events yet."),
  );
}

// --- small pieces ------------------------------------------------------------------------------

function chainChips(ctx, label, ids) {
  const { doc, labels, onJump } = ctx;
  return h(doc, "div", { class: "chips" },
    h(doc, "small", null, `${label} `),
    ids.map((id) => {
      const b = h(doc, "button", { type: "button", class: "chip", "data-ref": id, title: labels.get(id) ?? id }, shortId(id));
      b.addEventListener("click", () => onJump(id));
      return b;
    }),
  );
}

function row(doc, k, val) {
  return h(doc, "div", { class: "row" }, h(doc, "small", null, k), h(doc, "span", null, val));
}

function colHead(doc, title, sub) {
  return h(doc, "header", { class: "col-head" }, h(doc, "h2", null, title), h(doc, "small", null, sub));
}

function empty(doc, text) {
  return h(doc, "p", { class: "empty" }, text);
}
