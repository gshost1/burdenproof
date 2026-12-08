# eve Ecosystem & Technical Notes (re-audited 2026-12-05)

Factual reference pulled from `vercel/eve` (`v1.9.0` on npm as of 2026-12-05), `eve.dev/integrations`, and `vercel.com/templates/eve` so new ideas avoid duplicating official templates and avoid known bugs.

## 1. Core `eve` Primitives
- **Requirements:** Node 24+ (manual install pins Node 26), `pnpm` recommended, Vercel CLI for deploy.
- **Scaffold:** `npx eve@latest init <name> --non-interactive` (writes `package.json`, `agent/`, `AGENTS.md`; read generated `AGENTS.md` first).
- **Commands:** `npx eve dev` (`--resume`), `eve build && eve start`, `eve link && eve deploy`, `eve add channel/<name> | tool/<name>`, `eve extension init <name>`, `eve eval`.
- **File layout:** `agent/instructions.md` (or `instructions.ts` via `defineDynamic`), `agent/agent.ts` (`defineAgent`), `agent/tools/*.ts`, `agent/skills/*.md`, `agent/subagents/<name>/`, `agent/channels/*.ts`, `agent/schedules/*.ts`, `agent/hooks/*.ts`, `agent/lib/*.ts`, `evals/`.
- **Durability:** Every session is a Workflow SDK run (`session > turn > step`; default idle timeout 30 days). Local world persists to `.eve/.workflow-data`.
  - Idle wait: end turn; next inbound message wakes the same session.
  - `sleep` tool (`eve add tool/sleep`): pauses turn at zero compute; steering interrupts it.
  - Workflow tool (`defineWorkflowTool`): `execute` / `task` / `serve` with `"use workflow"` body + `"use step"` helpers, `createHook`, `createWebhook`, `sleep`, `ctx.ask`.
  - Dynamic schedules (`defineDynamicSchedules`): delay / single / cron. **Local caveat:** `eve dev` has no background clock for dynamic schedules (needs `vc dev`, Vercel deployment, or a custom `ScheduleProvider`).
- **Channels & routing:** One root agent across channels; each channel address = its own session. Proactive sends via `ctx.to(channel, target).send(...)` from root tools or workflow `"use step"` helpers (`ctx.to()` throws inside subagents).
- **HITL:** `ctx.ask({ prompt, title, display, options })` inside a workflow tool, or built-in `ask_question`, or tool `approval: always()`.
- **Evals:** `evals/evals.config.ts` + `evals/*.eval.ts` (`defineEval`, `t.calledTool`, `t.toolOrder`, `t.judge`, `mockModel`, tool stubs with `allowToolStubs: true`).

## 2. Already Shipped by Vercel / Partners (Avoid Duplicating)
- **Official packages:** `eve-agent-browser`, `eve-agent-desktop` (already official — don't pitch a plain agent-desktop wrapper), `eve-computer-use`, `eve-board`, `eve-catalog`, `eve-code`, `eve-git`, `eve-recall` (Recall.ai meeting bot), `eve-self-improvement`, `eve-self-modification`, `eve-custom-skills`, `eve-slack-canvas`, `eve-video`, `tracing`.
- **Official templates:** Coding Agent, Software Factory, Company Brain (Slack), Data Agent (dbt/DuckDB), Marketing Team, Incident Response Agent, Voice Agent, Web Chat, Mem0 Agent, BELL Stack (personal browser + messaging assistant), Discord Community Agent, Slack Starter.
- **Integrations / channels already listed:** Slack, Telegram, Discord, Teams, GitHub, Linear, Twilio (inbound SMS + speech-transcribed calls; **outbound realtime voice calls NOT supported**), Photon/Linq/Blooio/Sendblue (iMessage), Resend (threaded email), Gmail (labelled threads), WhatsApp/Kapso, X, plus ~60 MCP connections (Stripe, Notion, Linear, Sentry, Datadog, Firecrawl, Tavily, Supabase, Neon, Zapier, Make, Shopify, etc.) and memory providers (Upstash, Supermemory, claude-mem, etc.).
- **Existing public challenge repos seen on GitHub (Dec 1):** `paper-desk` (arXiv paper -> video script), `eve-viberaven` (pre-deploy data consistency). *(Unconfirmed: X posts tagging `@eve` were not searched.)*
- **Registry gaps spotted (Dec 1):** no Google Calendar / Cal.com / Zoom connection; no HAR/record-to-OpenAPI-connection tool; no simulated-user QA/trace-to-eval harness (Jetty grades turns but doesn't simulate); no native MLflow eval reporter (`#5210`); no native realtime voice channel (`#637`).

## 3. Known `vercel/eve` Bugs to Design Around (re-checked 2026-12-05)
- **`#6533` (open, p1):** subagent `turnStep` can hang indefinitely in self-hosted `eve start` / Docker sandbox. Prefer root sessions + workflow tools over heavy subagent orchestration, and deploy on Vercel Workflow.
- **`#5752` (open):** cancel or `/clear` while `ask_question` is dispatching leaves a stale hook and breaks the session. Prefer workflow `ctx.ask` and don't expose `/clear`.
- **`#6039` (open):** `ask_question` option `description` is dropped on Telegram, Teams, and Chat SDK cards. Put key text in `label` and `prompt`.
- **`#6368` (closed/fixed):** crash right after approving a workflow-tool call dropping the call is now closed.
- **`#5099` (open):** interrupted tool calls can replay without replay policy — make side-effecting tools idempotent with `idempotencyKey` + ledger.
- **`#6152` / `#4943` (open):** parallel tools sharing one interactive OAuth connector can trigger sign-in loops.
- **`#6299` (closed/fixed):** noisy 401s cancelling expired local runs in `eve dev` is now closed.
- **`#5386` (fixed in >=1.6.1):** SIGKILL recovery lease wait fixed; still verify on Day 1 if demoing crash recovery.
- **`#6566` (closed/fixed):** parallel `eve eval` module cache corruption is closed (still run sequentially for clean logs).
- **Version drift:** any `eve` version upgrade strands local `.eve/.workflow-data` sessions. Pin exact `eve@1.9.0` from Day 1.
- **Registry Resend template gotcha:** uses `createMemoryState()` by default (loses subscriptions on restart); swap to `@chat-adapter/state-redis` if using Chat SDK adapters across restarts.
