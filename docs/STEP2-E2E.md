# Step 2: live E2E on `demo-target`

Live runs of the full hunt (dissect → wave 1 → compose → wave 2 → split verifier → approvals) against
`demo-target`. They used OpenCode Go (`subq-savant-1.4-free` for the dissector and workers,
`deepseek-v4.1-flash` for the verifier) and the hardened `docker` sandbox. Driver:
`npx tsx scripts/run-demo-hunt.ts --json <out>`. The live Board is served by `pnpm web` on
`127.0.0.1:4317`.

## Result: two consecutive runs on the same commit (`331629e`)

| | run 1 `run-20261208-043526-64981b` | run 2 `run-20261208-044151-1debd3` |
|---|---|---|
| total | 343.6 s | 341.1 s |
| prepare / dissect | 3.1 s / 135.0 s | 4.8 s / 96.0 s |
| wave 1 / compose / wave 2 | 78.3 s / 10.4 s / 75.0 s | 115.0 s / 6.8 s / 82.0 s |
| verify (exec 3/3 + judge) | 41.1 s | 36.1 s |
| Case 1 (scary FP, attachments) | never proven: the worker posted 3 guard facts and submitted no candidate | never proven: same |
| Case 2 (single-file, static prefix) | **PROVEN** 3/3, judge `bug` | **PROVEN** 3/3, judge `bug` |
| Case 3 (two-file, export key) | **PROVEN** 3/3, judge `bug` (two candidates, one per one-surface intent; chain spans `batch-export.js` → `export-store.js`) | **PROVEN** 3/3, judge `bug` (chain spans both files) |
| deepsec "no rate limit" seed | exec 3/3, judge `not-a-bug` → **KILLED** | exec 3/3, judge `not-a-bug` → **KILLED** |
| exec errors | 0 | 0 |

The verifier judge received only the repo at the SHA, the repro, the structured claim and the exec
output. It killed the hardening-only seed even though its repro matched 3/3.

## Board chaining: partial

- **Run 1, attempt 5 (`ca28a0f`):** the compose path worked structurally. Compose read a wave-1
  fact (the guard in `batch-export.js`) and created a wave-2 chain intent that cited it. A wave-2
  worker then submitted a candidate for the two-file bug. Exec killed it 0/3 only because the repro
  command used a relative path. That is fixed by `G7_RELATIVE_REPRO_PATH` (see below).
- **The two clean runs:** the dissector wrote one-surface intents, but the wave-1 workers still
  followed the flow into the second file and proved the two-file bug themselves. Compose correctly
  found nothing left to chain (0 intents).

The case-3 bug is proven via a cross-file chain in both clean runs, but not through
compose → wave 2. Forcing it would mean banning wave-1 workers from reading outside their targets,
or demo-specific steering. Neither was done.

## Fixes found by the live runs (all general)

1. **Silent reasoning stall.** At the default effort, Savant reasoned for more than 180–300 s on
   the 30 KB dissect prompt (headers timeout). Fixes:
   - Responses-API roles now send `reasoning.effort=low`. This needs `forceReasoning`, because the
     AI SDK drops the effort for unknown model ids. Override with `BURDENPROOF_REASONING_EFFORT`.
   - A per-attempt timeout with retry (`BURDENPROOF_MODEL_ATTEMPT_TIMEOUT_MS`, default 180 s).
   - Dissect now takes about 55–135 s.
2. **Workers out of turns.** Workers burned all 8 turns exploring and recorded 0 candidates. Fixes:
   - Every turn carries a turn-budget note.
   - The final turn offers only `record`.
   - The prompt says each bash call is a fresh container.
   - Submitting a candidate pre-checks G1–G8 and returns any failures to the worker.
3. **Compose ignored unfinished intents.** Compose treated an intent that ended without a candidate
   as covered. It now sees each intent's status and candidate outcome.
4. **Repro path mismatch.** The new gate rule `G7_RELATIVE_REPRO_PATH` rejects a `node r.mjs`
   command when the files live in `/tmp/bp-repro` and the cwd is the repo root. The worker sees
   this through the pre-check.
5. **Hardening judged as a bug.** The judge now lists missing hardening (rate limits, quotas) as a
   not-a-bug case unless it grants data or rights.

## Cost, leaks, web

- **OpenCode Go usage** (`GET /v1/usage`) stayed at rolling 0 %, weekly 2 %, monthly 51 % before
  the first live run, between runs and after run 2. Cost: $0. No Vercel AI Gateway or Vercel
  Sandbox calls were made.
- **Docker:** `docker ps -a` and `docker images` match the pre-run baseline. Every sandbox
  container was removed, and the only burdenproof container is `burdenproof-redis-1`.
- **Web endpoints** on `127.0.0.1:4317`:
  - `/` returns 200 HTML.
  - `/api/runs` lists all registered runs, newest first.
  - `/api/runs/:id` returns the state (run 1: 3 proven, 1 killed).
  - An unknown id returns 404.
  - `/api/runs/:id/events` streams SSE Board events.

## Known gaps

- Duplicate proven candidates for one bug: run 1 has two candidates for case 3. Findings are not
  yet deduplicated by sink.
- Case 3 does not reliably go through compose → wave 2 (see above).
- Wave durations depend on Savant latency. Expect about 6 min per run.
