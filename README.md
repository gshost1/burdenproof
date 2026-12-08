# burdenproof

**deepsec finds, burdenproof proves.**

AI security scanners produce plausible findings faster than anyone can triage them. burdenproof takes
those findings (a [`deepsec`](https://github.com/vercel-labs/deepsec) export, or its own dissection of
the repo) and puts the burden of proof on the claim. A finding reaches a human only after both of these:

1. **Execution proof.** Its repro passes 3 out of 3 times, each run in a fresh container with no network.
2. **A cold-room verdict.** A verifier from a different model family argues "not a bug" first, sees only
   the code at the commit plus the claim, repro and exec output, and still says `bug`.

Everything else is killed or marked `unsure`, and the reason is shown on a live Board.

Built on [eve](https://eve.dev) `1.9.0` for the eve Builder Challenge.

## How it works

```mermaid
flowchart LR
  DS[deepsec export<br/>optional seeds] --> D
  R[allowlisted repo@SHA] --> D[Dissector<br/>threat model + intents]
  D --> B[(Board<br/>Redis: intents, facts,<br/>primitives, candidates,<br/>verdicts, events)]
  B --> W1[Wave 1<br/>3 workers]
  W1 --> B
  B --> C[Compose<br/>cross-file chain intents]
  C --> B
  B --> W2[Wave 2<br/>3 workers]
  W2 --> B
  B --> G[G1–G9 lint gate]
  G --> X[verifyExec<br/>repro 3/3, --network none<br/>no LLM]
  X --> J[verifyJudge<br/>cold-room verifier]
  J --> DD[dedup by sink]
  DD --> A{ctx.ask<br/>operator}
  A -->|private report| P[.burdenproof/reports]
  A -->|reject| K[discarded]
```

- **Dissector** always runs, even with a deepsec export. deepsec findings become seed intents. The
  dissector adds its own intents from a threat model, so cross-file surfaces get covered too.
- **Workers** (3 per wave, 2 waves, `Promise.allSettled`) have four tools: `read`, `bash` (each call
  runs in a fresh offline container), `board` and `record`. All repo content is framed as untrusted
  data. Output is capped at 16 KB and each worker gets at most 8 turns.
- **The Board** is shared run state in Redis. Workers post facts (source, sink, guard…) and
  primitives. Between waves, **Compose** reads them and creates chain intents that span files.
- **G1–G9 gate** (`src/lint/gate.ts`) is deterministic. It rejects candidates with a trusted attacker,
  no new capability, fewer than 2 `file:line` hops to the sink, too many non-default preconditions,
  hardening-only impact (such as a missing rate limit), or a repro that is not self-contained.
  When a worker submits, G1–G8 are pre-checked and any failures go back to the worker.
- **verifyExec** runs the repro N=3 times in fresh hardened containers. It makes no model calls, so a
  judge retry never spawns containers again.
- **verifyJudge** is the cold-room verifier. It gets `repo@SHA` excerpts of the affected files, the
  structured claim, the repro and the exec output. It gets **no worker prose**. It argues
  "not a bug" first, then returns `bug | not-a-bug | unsure`. `proven` means the gate passed, exec
  matched 3/3 and the verdict is `bug`.
- **Dedup by sink** (`src/hunt/dedup.ts`): two workers can prove the same bug from different intents.
  Proven candidates with the same `vulnClass` whose sinks (last chain hop) are in the same file and
  within 5 lines are grouped. The operator is asked once per bug, and the duplicates stay on the
  Board, marked `duplicate of …`.
- **`ctx.ask`** asks the operator about each proven bug: *Private report* (Markdown + JSON written
  locally under `.burdenproof/reports/`, mode `0600`) or *Reject*. Nothing is filed or sent anywhere.

## Verified results on `demo-target`

`demo-target/` is a zero-build Node 24 ESM file-sharing service with three planted cases and a
deepsec-shaped export (`fixtures/demo-deepsec.json`). There were two consecutive live runs on the
same commit, using OpenCode Go models and the `docker` sandbox. Full log: [`docs/STEP2-E2E.md`](docs/STEP2-E2E.md).

| Case | Run 1 | Run 2 |
|---|---|---|
| 1. Scary false positive (attachments path check that is actually guarded) | not proven: the worker posted guard facts and submitted no candidate | same |
| deepsec "no rate limit" seed | exec 3/3, cold-room verdict `not-a-bug`, **killed** (hardening, no new capability) | **killed** |
| 2. Single-file bug (static-prefix containment bypass) | **proven 3/3**, verdict `bug` | **proven 3/3** |
| 3. Two-file cross-tenant bug (`batch-export.js` → `export-store.js`) | **proven 3/3**, verdict `bug` (chain spans both files) | **proven 3/3** |
| Exec errors / leaked containers | 0 / 0 | 0 / 0 |
| Wall time / cost | 344 s / $0 | 341 s / $0 |

In run 1, two workers proved case 3 separately. Sink dedup (added after Step 2) folds those into one
question to the operator. Case 3 was chained by workers that followed the flow across files. It did not
reliably go through Compose → Wave 2 (see "Known gaps" in the E2E doc).

## Why it runs local-first

The point is to **run repros that untrusted code and models wrote**, so isolation comes first:

- **Two-phase sandbox.** Phase A installs dependencies once (`npm ci --ignore-scripts`; network is
  allowed for the install only) and freezes them into an image. Phase B runs every worker and verifier
  command in a fresh throwaway container:
  `--network none --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m --cap-drop=ALL --security-opt no-new-privileges --user 65534:65534 --pids-limit 64 --memory 512m --cpus 1`,
  with a 30 s timeout, 16 KB of output, and `docker rm -f` in `finally`. No Docker socket, no secrets,
  no key files are mounted.
- **Loopback only.** Redis (`docker compose`) and the live Board UI bind `127.0.0.1`. To watch from a
  laptop: `ssh -L 4317:127.0.0.1:4317 <host>`.
- **$0 by default.** It uses the OpenCode Go subscription models and local Docker. No per-request billing.

## Backends (all selectable by config)

| | Backend | Status |
|---|---|---|
| Sandbox | `docker` (default) | Implemented, **live-verified** end to end |
| Sandbox | `vercel` (`@vercel/sandbox`, `networkPolicy: "deny-all"` for exec, snapshot after install) | Implemented, **unit-tested against mocks only** (not run on paid cloud) |
| Models | `opencode-go` (default): `subq-savant-1.4-free` (dissector, workers, root chat) + `deepseek-v4.1-flash` (verifier) | Implemented, **live-verified** |
| Models | `gateway` (Vercel AI Gateway via `@ai-sdk/gateway`, per-role model ids) | Implemented, **unit-tested against mocks only**. The default ids are placeholders, so set `BURDENPROOF_GATEWAY_MODEL_<ROLE>` |

Switch with `BURDENPROOF_SANDBOX=docker|vercel` and `BURDENPROOF_MODEL_PROVIDER=opencode-go|gateway|mock`.
The workers and the verifier come from different model families, which is the "cross-family" part of
the cold room. Retries (429s, empty text, per-attempt timeouts) are handled in one place
(`src/models/reliability.ts`). The SDK's own retries are off so they do not stack.

## eve 1.9.0: what it uses and what it designs around

- **One root chat agent** (`agent/agent.ts`, model from the same factory via `defineDynamic`), a
  read-only `inspectBoard` tool, and one **`hunt` workflow tool** (`defineWorkflowTool`,
  `agent/tools/hunt.ts`).
- **`"use workflow"` + `"use step"`**: prepare, dissect, wave 1, compose, wave 2, `verifyExecStep`,
  `verifyJudgeStep`, dedup, approval, finish and cleanup are `"use step"` functions in
  `agent/lib/hunt-steps.ts`. Steps pass only plain JSON. Model clients, sandbox runners and Board
  clients are rebuilt inside each step from serializable config.
- **`ctx.ask`** asks one question per proven bug. Cleanup runs *before* the question, so containers and
  snapshots are not kept alive while waiting on a human.
- **`eve eval`**: `pnpm eval:mock` runs the whole workflow against mock models and a mock sandbox
  (`--strict`), and scores the verifier against fixtures.
- **AI SDK providers**: `@ai-sdk/openai` (Responses API for Savant) and `@ai-sdk/openai-compatible`
  (chat for DeepSeek) against OpenCode Go, plus `@ai-sdk/gateway`.

Known eve issues it designs around:

| Issue | What burdenproof does |
|---|---|
| [#6533](https://github.com/vercel/eve/issues/6533): subagent turns can hang when self-hosted | No subagents. Every role is a `"use step"` called from the workflow. |
| [#5099](https://github.com/vercel/eve/issues/5099): interrupted tool calls can replay | Every Board write uses an idempotent `runId:step:hash` key (atomic Lua `put`), so replays return the first record. Caps on turns, tool calls and exec runs are atomic Redis counters. |
| [#6039](https://github.com/vercel/eve/issues/6039): option descriptions are dropped on some channels | The essentials (proof count, repo@sha, claim, verdict) go in `title`, `prompt` *and* the option `label`. |
| [#5752](https://github.com/vercel/eve/issues/5752): `/clear` during an ask breaks the session (closed upstream since) | Uses workflow `ctx.ask` (not `ask_question`) and still does not expose `/clear`. |

## Quickstart

Needs Node 24+, pnpm, and Docker.

```bash
pnpm install
pnpm redis:up                 # docker compose up -d --wait redis (127.0.0.1:6379)

# $0, no keys: mock models + mock sandbox
pnpm typecheck && pnpm test   # BP_INTEGRATION=1 pnpm test adds live Docker/Redis tests
pnpm eval:mock                # eve eval --strict over the full hunt workflow

# Live (needs an OpenCode Go key in ~/.config/burdenproof/opencode-go.key, chmod 600)
pnpm web                      # live Board on http://127.0.0.1:4317
pnpm demo                     # one full hunt on demo-target, outside eve (scripts/run-demo-hunt.ts)

# Through eve (chat: "hunt burdenproof/demo-target")
export HUNT_ALLOWED_REPOS=burdenproof/demo-target
export BURDENPROOF_REPO_DIRS=burdenproof/demo-target=$PWD/demo-target
export BURDENPROOF_DEEPSEC_FILES=burdenproof/demo-target=$PWD/fixtures/demo-deepsec.json
pnpm build && pnpm start      # eve build && eve start
```

Hunting your own repo works the same way. Run `deepsec export --format json --out findings.json`,
then point `HUNT_ALLOWED_REPOS`, `BURDENPROOF_REPO_DIRS` and `BURDENPROOF_DEEPSEC_FILES` at the
checkout and the export. The hunt uses the committed `HEAD` tree (`git archive`), so every sandbox
and verifier sees the same commit.

## Safety

- **Defensive only, allowlist enforced.** `hunt` refuses any repo that is not an exact match in
  `HUNT_ALLOWED_REPOS`, before it touches anything.
- **Untrusted by default.** Repo content, command output, deepsec prose and worker-written Board text
  are wrapped as untrusted data before they reach a prompt. deepsec owner names and emails are dropped at import.
- **No secrets in sandboxes.** Containers get no network, no credentials, no Docker socket and no key
  file.
- **A human decides.** Nothing is filed, posted or pushed. Proven bugs become private local reports
  only if the operator says so.

## Layout

```
agent/            eve app: root agent, hunt workflow tool, "use step" wrappers, inspectBoard
src/hunt/         pipeline (plain-JSON step bodies), sink dedup, targets/snapshots, reports
src/roles/        dissector, worker, verifier-exec, verifier-judge
src/lint/         G1–G9 gate
src/board/        Redis Board (atomic idempotent put, caps, events) + run registry
src/sandbox/      docker + vercel runners
src/models/       opencode-go + gateway factories, retry/backoff
src/importers/    deepsec export importer (schema: docs/DEEPSEC-SCHEMA.md)
src/web/          live Board UI (127.0.0.1, SSE)
demo-target/      planted demo service;  fixtures/: deepsec fixture, mock hunt, repros
evals/            eve eval suites
```
