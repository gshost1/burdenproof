/**
 * Spike 1 — OpenCode Go models + stress test.
 *
 * Usage: pnpm tsx scripts/spikes/spike1-opencode.ts [--n 20] [--concurrency 3] [--verifier-calls 2]
 *
 * Reads the key from ~/.config/burdenproof/opencode-go.key (trimmed). Never prints it.
 * Prints only metrics and short, truncated model outputs.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, isStepCount, Output, tool } from "ai";
import { z } from "zod";

const BASE_URL = "https://opencode.ai/inference/go/openai/v1";
const USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
const WORKER_MODEL = "subq-savant-1.4-free";
const VERIFIER_MODEL = "deepseek-v4.1-flash";

const args = process.argv.slice(2);
const arg = (name: string, dflt: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : dflt;
};
const N = arg("n", 20);
const CONCURRENCY = arg("concurrency", 3);
const VERIFIER_CALLS = arg("verifier-calls", 2);

const apiKey = readFileSync(`${homedir()}/.config/burdenproof/opencode-go.key`, "utf8").trim();

/** Chat Completions route (works for deepseek-v4.1-flash; BREAKS Savant tool loops). */
function provider(sessionId: string) {
  return createOpenAICompatible({
    name: "opencode-go",
    baseURL: BASE_URL,
    apiKey,
    // Required: without it the AI SDK drops response_format json_schema (Spike 1 finding).
    supportsStructuredOutputs: true,
    headers: { "User-Agent": "burdenproof/0.1", "x-opencode-session": sessionId },
  });
}

/** Responses route (required for Savant tool loops: Go's chat->responses translation 400s on tool results). */
function responsesProvider(sessionId: string) {
  return createOpenAI({
    name: "opencode-go",
    baseURL: BASE_URL,
    apiKey,
    headers: { "User-Agent": "burdenproof/0.1", "x-opencode-session": sessionId },
  });
}

const API = (process.env.SPIKE_API ?? "auto") as "auto" | "chat" | "responses";
function modelFor(model: string, sessionId: string) {
  const useResponses = API === "responses" || (API === "auto" && model.startsWith("subq-savant"));
  return useResponses ? responsesProvider(sessionId).responses(model) : provider(sessionId).chatModel(model);
}

async function usage() {
  const r = await fetch(USAGE_URL, {
    headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": "burdenproof/0.1" },
  });
  return r.ok ? ((await r.json()) as unknown) : { status: r.status };
}

type Kind = "tool" | "json";
interface Result {
  i: number;
  kind: Kind;
  model: string;
  ms: number;
  ok: boolean;
  status?: number;
  empty: boolean;
  rateLimited: boolean;
  detail: string;
}

const readFileTool = tool({
  description: "Read a file from the repository under test.",
  inputSchema: z.object({ path: z.string().max(200) }),
  // Tool results MUST be plain strings: Go's Savant route rejects JSON-object tool
  // outputs with HTTP 400 "input/N/output: must be string" (Spike 1 finding).
  execute: async ({ path }) =>
    path.includes("auth")
      ? "export function isAdmin(u){ return u.role == 'admin' || u.debug }"
      : "// empty",
});

const VerdictSchema = z.object({
  verdict: z.enum(["bug", "not-a-bug", "unsure"]),
  reason: z.string().max(400),
});

function errInfo(e: unknown): { status?: number; msg: string } {
  const any = e as { statusCode?: number; status?: number; message?: string; responseBody?: string; lastError?: unknown };
  const inner = (any?.lastError ?? any) as typeof any;
  const status = inner?.statusCode ?? inner?.status;
  const body = typeof inner?.responseBody === "string" ? inner.responseBody.slice(0, 300) : "";
  return { status, msg: `${String(inner?.message ?? e).slice(0, 200)} ${body}`.trim() };
}

async function oneCall(i: number, kind: Kind, model: string): Promise<Result> {
  const sid = `bp-spike1-${randomUUID()}`;
  const t0 = performance.now();
  try {
    if (kind === "tool") {
      // (a) tool-calling turn, NO response_format / json_schema
      const r = await generateText({
        model: modelFor(model, sid),
        maxRetries: 0,
        // OpenCode Go doesn't store responses: send full items, never item_reference ids.
        providerOptions: { openai: { store: false } },
        tools: { read_file: readFileTool },
        stopWhen: isStepCount(3),
        prompt:
          "You audit a repo. Call read_file on 'src/auth.js' exactly once, then answer in one short sentence: is there an auth bypass?",
      });
      const calls = r.steps.flatMap((s) => s.toolCalls).length;
      const text = r.text.trim();
      return {
        i, kind, model, ms: performance.now() - t0, ok: calls > 0 && text.length > 0,
        empty: text.length === 0, rateLimited: false,
        detail: `toolCalls=${calls} text=${JSON.stringify(text.slice(0, 80))}`,
      };
    }
    // (b) JSON-output turn, NO tools
    const r = await generateText({
      model: modelFor(model, sid),
      maxRetries: 0,
      output: Output.object({ schema: VerdictSchema }),
      prompt:
        "Claim: `isAdmin` returns true when `u.debug` is truthy, and `u` comes from the request body. Return a JSON verdict.",
    });
    const parsed = VerdictSchema.safeParse(r.output);
    return {
      i, kind, model, ms: performance.now() - t0, ok: parsed.success,
      empty: r.text.trim().length === 0, rateLimited: false,
      detail: parsed.success ? `verdict=${parsed.data.verdict}` : `parse-fail text=${JSON.stringify(r.text.slice(0, 80))}`,
    };
  } catch (e) {
    const { status, msg } = errInfo(e);
    const empty = /empty|no (output|text)|NoObjectGenerated|could not parse/i.test(msg);
    return {
      i, kind, model, ms: performance.now() - t0, ok: false, status,
      empty, rateLimited: status === 429, detail: msg,
    };
  }
}

async function pool<T>(n: number, c: number, fn: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(n);
  let next = 0;
  await Promise.all(
    Array.from({ length: c }, async () => {
      while (next < n) {
        const i = next++;
        out[i] = await fn(i);
      }
    }),
  );
  return out;
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] ?? NaN;
};

console.log("usage.before", JSON.stringify(await usage()));
const t0 = performance.now();
const results = await pool(N, CONCURRENCY, (i) => oneCall(i, i % 2 === 0 ? "tool" : "json", WORKER_MODEL));
const wall = performance.now() - t0;
for (const r of results) {
  console.log(`#${r.i} ${r.kind} ${r.ok ? "OK " : "ERR"} ${Math.round(r.ms)}ms ${r.status ?? ""} ${r.detail}`);
}
const lat = results.map((r) => r.ms);
const summary = {
  model: WORKER_MODEL,
  n: N,
  concurrency: CONCURRENCY,
  wallMs: Math.round(wall),
  ok: results.filter((r) => r.ok).length,
  toolOk: results.filter((r) => r.kind === "tool" && r.ok).length,
  toolTotal: results.filter((r) => r.kind === "tool").length,
  jsonOk: results.filter((r) => r.kind === "json" && r.ok).length,
  jsonTotal: results.filter((r) => r.kind === "json").length,
  rate429: results.filter((r) => r.rateLimited).length,
  emptyText: results.filter((r) => r.empty).length,
  latencyMs: {
    min: Math.round(Math.min(...lat)),
    p50: Math.round(pct(lat, 50)),
    p95: Math.round(pct(lat, 95)),
    max: Math.round(Math.max(...lat)),
  },
};
console.log("summary.worker", JSON.stringify(summary));

const ver: Result[] = [];
for (let i = 0; i < VERIFIER_CALLS; i++) ver.push(await oneCall(i, i % 2 === 0 ? "json" : "tool", VERIFIER_MODEL));
for (const r of ver) {
  console.log(`verifier #${r.i} ${r.kind} ${r.ok ? "OK " : "ERR"} ${Math.round(r.ms)}ms ${r.status ?? ""} ${r.detail}`);
}
console.log("usage.after", JSON.stringify(await usage()));
