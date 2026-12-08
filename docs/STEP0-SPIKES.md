# Step 0 spikes (2026-12-08, $0)

All four pass. Nothing was spent on Vercel AI Gateway or Vercel Sandbox.

| Spike | Result | Command |
|---|---|---|
| 1 OpenCode Go models | PASS (with API-route caveat) | `pnpm -s tsx scripts/spikes/spike1-opencode.ts` |
| 2 eve workflow skeleton | PASS (mock) | `pnpm eval:mock`, `pnpm build` |
| 3 Docker two-phase sandbox | PASS | `pnpm -s tsx scripts/spikes/spike3-docker.ts` |
| 4 Redis Board | PASS | `docker compose up -d redis && pnpm -s tsx scripts/spikes/spike4-redis.ts` |

## 1. OpenCode Go

- **Base URL:** `https://opencode.ai/inference/go/openai/v1`. Usage: `GET https://opencode.ai/inference/go/v1/usage` (Bearer key). It returns rolling, weekly and monthly `percent` and `resetsAt`.
- **Headers:** `Authorization: Bearer <key>`, `User-Agent: burdenproof/0.1`, `x-opencode-session: <runId>-<role>`. The key is read from `~/.config/burdenproof/opencode-go.key` with `.trim()` and is never logged.
- **`subq-savant-1.4-free` (Dissector, Workers, root):**
  - Must use the **Responses API**: `createOpenAI({baseURL, apiKey, headers}).responses(model)` with `providerOptions.openai.store = false`.
  - Tool loops over Chat Completions fail. The Go translation layer returns 400 `input/N/output must be string` on the second turn.
  - Load test: 20 requests at concurrency 3 (10 tool calls, 10 JSON).
    - 20/20 OK, 0 × 429, 0 empty text.
    - Latency: p50 10.1 s, p95 24.6 s, max 24.9 s.
    - Wall time 84 s.
  - Usage before and after the run: weekly 2% → 2%. The run did not visibly move the meter.
- **`deepseek-v4.1-flash` (Verifier):**
  - Works over **Chat Completions** via `@ai-sdk/openai-compatible` with `supportsStructuredOutputs: true`.
  - Results: JSON 1/1 (42 s), tool call 1/1 (2.8 s).
  - It is **not** a free model: it draws on the Go plan allowance (list price $0.15 in / $0.60 out per M tokens). There is no extra charge while the plan allowance lasts.
  - `BURDENPROOF_VERIFIER_MODEL=subq-savant-1.4-free` switches the verifier to Savant over Responses (the "cold-room execution verification" pitch).
- **Rules carried into `src/config.ts`:**
  - Never combine tool calls and `json_schema` in one request.
  - Back off on 429 and on empty text.
  - Max concurrency 3 per role.

## 2. eve 1.9.0 workflow skeleton

- **Shape:** `agent/tools/hunt.ts` is a `defineWorkflowTool` with a `"use workflow"` body:
  - `prepareRunStep` (allowlist + run id) is a `"use step"`.
  - Three `workerStep`s fan out with `Promise.allSettled`.
  - `ctx.ask` offers `private-report | fix-pr | reject`, with the essential text in `prompt`.
  - The steps live in `agent/lib/hunt-steps.ts`, because files under `agent/tools/` become tools. They take and return plain JSON and build model clients inside the step.
- **Eval:** `evals/hunt-spike.eval.ts` runs a mock root model (`mockModel`, no key, `AI_GATEWAY_API_KEY` unset):
  - The root model calls `hunt`.
  - The run parks on the ask, and the eval answers `reject`.
  - The tool output must show 3 workers OK and decision `reject`.
  - Result: `✓ hunt-spike gates 5/5`.
- **eve quirks found:**
  1. A `defineDynamic` model that isn't in the Gateway catalog (including `mockModel`) must return `{ model, modelContextWindowTokens }`.
  2. Anything reachable from a `"use workflow"` body can't import Node builtins, or `eve build` fails. `src/contracts/helpers.ts` uses `node:crypto`, so the body imports `src/contracts/schemas.js`, not `index.js`. `eve eval` did not catch this; `eve build` did.
  3. `getStepMetadata()` throws `NotInStepContextError` inside a `"use step"` under `eve eval`. The steps use it best-effort, and idempotency keys come from `makeIdempotencyKey(runId, step, payload)`.

## 3. Docker two-phase sandbox

- **Phase A `prepareRepo`:**
  - Runs `npm ci --ignore-scripts` with network allowed for the install only. Took 21.6 s.
  - A hostile `postinstall` did not run.
- **Phase B (fresh container per exec):** flags are `--network none --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m --cap-drop=ALL --security-opt no-new-privileges --user 65534:65534 --pids-limit 64 --memory 512m --cpus 1`. Each was checked:
  - node_modules usable offline.
  - Network blocked (`EAI_AGAIN`).
  - Root filesystem read-only.
  - `/tmp` noexec (rc 126).
  - uid 65534, `CapEff 0`, `NoNewPrivs 1`.
  - 16 KB output cap truncates.
  - Timeout kills (exit 137).
  - Pids limit holds (144 of 200 forks fail).
  - Zero leaked containers after `docker rm -f` in `finally`.
- **Mounts:** none of the Docker socket or secrets. Base image `node:24-bookworm-slim`, pinned by digest in `src/config.ts`.

## 4. Redis Board

- **Setup:** `docker-compose.yml` runs Redis 8.4.0 (digest-pinned).
  - Read-only, tmpfs data, `cap_drop ALL`.
  - Published on `127.0.0.1:6379` only; connecting from the public IP is refused.
  - `protected-mode` is off inside the container. Rootless Docker forwards from a non-loopback address, so protected mode would refuse every client. The loopback publish is the access control.
- **Idempotent put (Lua):**
  - Steps: idempotency key check → `SET EX` → `HSET` record → `XADD` event (MAXLEN ~10000) → `EXPIRE`.
  - Test: 10 concurrent replays → 1 record, 1 event, and every caller gets the first record.
- **Atomic caps (Lua):**
  - 50 concurrent +1 against max 20 → 20 allowed.
  - Token cap never exceeds max (9,729 / 10,000 accepted).
  - Turns 8/12.
- **Keys:** `bp:<runId>:<collection>`, `bp:<runId>:events`, `bp:<runId>:idem:<runId>:<step>:<hash16>`, `bp:<runId>:cap:<name>[:scope]`. TTL 7 days.

## `@vercel/sandbox` 5.2.0 API (read from the installed `.d.ts`, not called)

- **Create:**
  ```ts
  Sandbox.create({
    source?: { type: "git", url, depth?, revision? } | { type: "tarball", url } | { type: "snapshot", snapshotId },
    image?: "vercel/sandbox/universal",
    timeout?: number,
    resources?: { vcpus },
    networkPolicy?: NetworkPolicy,
    ports?, env?, name?, tags?,
    token?, teamId?, projectId?,
  })
  ```
  - There is no `runtime` option; the frozen `SandboxConfig` uses `image`.
  - Memory is 2048 MB per vCPU.
  - Credentials come from Vercel OIDC or from `{ token, teamId, projectId }`.
- **Network policy:**
  - `NetworkPolicy = "allow-all" | "deny-all" | { allow?: string[] | Record<domain, rules[]>, subnets... }`.
  - The default is full internet access, so it must always be passed.
  - Change it at runtime with `sandbox.update({ networkPolicy })`. `updateNetworkPolicy` is deprecated.
  - Flow: install with `{ allow: ["registry.npmjs.org"] }`, then `update({ networkPolicy: "deny-all" })` before any exec.
- **Exec:**
  - `sandbox.runCommand({ cmd, args?, cwd?, env?, sudo?, signal? })` returns a `CommandFinished` with `exitCode`, `await stdout()` and `await stderr()`.
  - Alternative form: `runCommand(cmd, args, { timeoutMs, signal })`. `timeoutMs` kills with SIGKILL.
- **Files:** `sandbox.writeFiles([{ path, content, mode? }])`, `sandbox.readFile({ path })`, `sandbox.fs.readFile`.
- **Stop:** `sandbox.stop()`. `Sandbox.create` also returns an `AsyncDisposable`.
