/**
 * Shared plumbing for the hunt roles: Board caps + events, and the JSON-only model call.
 * Everything here works purely against the frozen BoardClient / ModelFactory interfaces.
 */
import { generateText, NoObjectGeneratedError, Output } from "ai";
import type { z } from "zod";
import { capChars } from "../contracts/helpers.js";
import { LIMITS } from "../contracts/schemas.js";
import type { BoardClient, CapName, ModelFactory, ModelRole, RecordId, RunEvent } from "../contracts/types.js";

export type Clock = () => string;
export const systemClock: Clock = () => new Date().toISOString();

type EventData = RunEvent["data"];

/** Appends a display-only event; strings are capped so the event always validates. */
export async function emit(board: BoardClient, type: RunEvent["type"], refId: RecordId | undefined, data: EventData, now: Clock): Promise<void> {
  const safe: EventData = {};
  for (const [k, v] of Object.entries(data)) safe[k.slice(0, 64)] = typeof v === "string" ? capChars(v, LIMITS.short - 20) : v;
  await board.appendEvent({ runId: board.runId, type, ts: now(), ...(refId ? { refId } : {}), data: safe });
}

export class CapExceededError extends Error {
  constructor(
    readonly cap: CapName,
    readonly value: number,
    readonly max: number,
  ) {
    super(`cap ${cap} reached (${value}/${max})`);
    this.name = "CapExceededError";
  }
}

/**
 * Atomically consumes `delta` of a Board cap. Emits `cap.hit` and returns false when the cap
 * would be exceeded (the counter is left unchanged by the Board).
 */
export async function takeCap(
  board: BoardClient,
  cap: CapName,
  delta: number,
  opts: { scope?: string; refId?: RecordId; who?: string; now: Clock },
): Promise<boolean> {
  const r = await board.incrCap(cap, delta, opts.scope);
  if (r.allowed) return true;
  await emit(board, "cap.hit", opts.refId, { cap, value: r.value, max: r.max, ...(opts.who ? { who: opts.who } : {}) }, opts.now);
  return false;
}

/** Same as takeCap but throws CapExceededError. */
export async function requireCap(board: BoardClient, cap: CapName, delta: number, opts: { scope?: string; refId?: RecordId; who?: string; now: Clock }): Promise<void> {
  const r = await board.incrCap(cap, delta, opts.scope);
  if (r.allowed) return;
  await emit(board, "cap.hit", opts.refId, { cap, value: r.value, max: r.max, ...(opts.who ? { who: opts.who } : {}) }, opts.now);
  throw new CapExceededError(cap, r.value, r.max);
}

/**
 * Records spent tokens. A rejected increment means the run budget is exhausted: the counter is
 * saturated so every later `beforeModelCall` fails fast.
 */
export async function recordTokens(board: BoardClient, used: number | undefined, now: Clock, refId?: RecordId): Promise<void> {
  const n = Math.max(0, Math.round(used ?? 0));
  if (n === 0) return;
  const r = await board.incrCap("tokens", n);
  if (r.allowed) return;
  const rest = r.max - r.value;
  if (rest > 0) await board.incrCap("tokens", rest);
  await emit(board, "cap.hit", refId, { cap: "tokens", value: r.max, max: r.max }, now);
}

/** Checks llmCalls (+1) and that the token budget is not exhausted, before any model call. */
export async function beforeModelCall(board: BoardClient, now: Clock, refId?: RecordId, who?: string): Promise<void> {
  await requireCap(board, "llmCalls", 1, { now, refId, who });
  // Probe: a 1-token reservation fails once the token budget is saturated.
  await requireCap(board, "tokens", 1, { now, refId, who });
}

/** Extracts the first JSON object from model text (tolerates ``` fences and leading prose). */
export function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const body = fenced?.[1]?.trim() ?? trimmed;
  try {
    return JSON.parse(body);
  } catch {
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("model output contains no JSON object");
    return JSON.parse(body.slice(start, end + 1));
  }
}

export interface JsonCallInput<T> {
  board: BoardClient;
  models: ModelFactory;
  role: ModelRole;
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  sessionId?: string;
  now: Clock;
  refId?: RecordId;
  /** Attempts on empty/invalid JSON (each one is a separate capped call). Default 2. */
  attempts?: number;
}

/**
 * One JSON-only model request: `Output.object` and NO tools (OpenCode Go rule: never combine
 * tool calls and json_schema in one request). Falls back to lenient parsing of the raw text,
 * then retries once on empty/invalid output. Caps are checked before every attempt.
 */
export async function generateJson<T>(input: JsonCallInput<T>): Promise<{ value: T; modelId: string }> {
  const { board, models, role, now } = input;
  const settings = models.settings(role);
  const modelId = models.roleConfig(role).model;
  const attempts = Math.max(1, input.attempts ?? 2);
  let lastErr = "no attempt";
  for (let i = 0; i < attempts; i++) {
    await beforeModelCall(board, now, input.refId, role);
    let text: string | undefined;
    let used: number | undefined;
    try {
      const r = await generateText({
        model: models.model(role, input.sessionId ? { sessionId: input.sessionId } : undefined),
        system: input.system,
        prompt: input.prompt,
        output: Output.object({ schema: input.schema }),
        providerOptions: settings.providerOptions as never,
        maxRetries: settings.maxRetries,
      });
      used = r.totalUsage.totalTokens;
      await recordTokens(board, used, now, input.refId);
      const ok = input.schema.safeParse(r.output);
      if (ok.success) return { value: ok.data, modelId };
      text = r.text;
    } catch (e) {
      if (!NoObjectGeneratedError.isInstance(e)) throw e;
      await recordTokens(board, e.usage?.totalTokens, now, input.refId);
      text = e.text;
    }
    try {
      const parsed = input.schema.safeParse(extractJsonObject(text ?? ""));
      if (parsed.success) return { value: parsed.data, modelId };
      lastErr = `schema mismatch: ${parsed.error.issues
        .slice(0, 3)
        .map((x) => `${x.path.join(".")}: ${x.message}`)
        .join("; ")}`;
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
  }
  throw new Error(`${role} returned no valid JSON after ${attempts} attempt(s): ${capChars(lastErr, 300)}`);
}

/** Truncates a string to a schema max length (char based). */
export function fit(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}
