/**
 * Reliability middleware shared by every real model backend:
 *   - per-model concurrency limit (process-wide semaphore keyed by provider:role:model; default 3),
 *   - backoff + retry on HTTP 429 (honours `retry-after` / `retry-after-ms`),
 *   - backoff + retry on an empty generate result (no text, no tool call, no structured output),
 *     a known Savant free-tier failure mode,
 *   - optional per-attempt timeout (no response within `attemptTimeoutMs`): the attempt is aborted
 *     and retried like a 429, so one stalled upstream request cannot hang a step for minutes.
 * Streams hold their slot until the stream finishes, errors or is cancelled; 429s before the first
 * byte are retried, mid-stream emptiness is not (output may already be consumed).
 */
import { APICallError, type LanguageModelV4, type LanguageModelV4GenerateResult, type LanguageModelV4Middleware, type LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";

export class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];
  constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("Semaphore limit must be a positive integer");
  }
  get inFlight() {
    return this.active;
  }
  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) await new Promise<void>((r) => this.waiters.push(r));
    else this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next(); // hand the slot over directly
      else this.active--;
    };
  }
}

const semaphores = new Map<string, Semaphore>();

/** Process-wide limiter per key; the first caller's limit wins (all callers share role config). */
export function sharedSemaphore(key: string, limit: number): Semaphore {
  let s = semaphores.get(key);
  if (!s) {
    s = new Semaphore(limit);
    semaphores.set(key, s);
  }
  return s;
}

/** Test hook. */
export function resetSharedSemaphores() {
  semaphores.clear();
}

export interface ReliabilityOptions {
  /** Semaphore shared by every model instance with the same key. */
  semaphore: Semaphore;
  /** Extra attempts on 429 / empty results (on top of the first call). Default 3. */
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Abort and retry an attempt that has not produced a response (generate) or opened its stream
   *  within this many ms. 0 / undefined = no timeout. The caller's own abortSignal still wins. */
  attemptTimeoutMs?: number;
}

/** Default per-attempt timeout for real backends; BURDENPROOF_MODEL_ATTEMPT_TIMEOUT_MS overrides (0 = off). */
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 180_000;

export function attemptTimeoutFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env.BURDENPROOF_MODEL_ATTEMPT_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_ATTEMPT_TIMEOUT_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_ATTEMPT_TIMEOUT_MS;
}

export class AttemptTimeoutError extends Error {
  override readonly name = "AttemptTimeoutError";
  constructor(readonly timeoutMs: number) {
    super(`model attempt timed out after ${timeoutMs} ms`);
  }
}

/** One attempt's abort signal: the caller's signal plus our timer. `clear()` stops the timer. */
function attemptSignal(outer: AbortSignal | undefined, timeoutMs: number | undefined) {
  if (!timeoutMs || timeoutMs <= 0) return { signal: outer, timedOut: () => false, stopTimer: () => {}, clear: () => {} };
  const ctl = new AbortController();
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    ctl.abort(new AttemptTimeoutError(timeoutMs));
  }, timeoutMs);
  const onOuter = () => ctl.abort(outer?.reason);
  if (outer?.aborted) ctl.abort(outer.reason);
  else outer?.addEventListener("abort", onOuter, { once: true });
  return {
    signal: ctl.signal,
    timedOut: () => fired && !outer?.aborted,
    /** Stream opened: no more timeout, but the caller's signal keeps reaching the request. */
    stopTimer: () => clearTimeout(timer),
    clear: () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onOuter);
    },
  };
}

export const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A 429 from any provider: AI SDK APICallError, or a provider wrapper (e.g. GatewayRateLimitError) carrying statusCode. */
export function isRateLimited(e: unknown): boolean {
  if (APICallError.isInstance(e)) return e.statusCode === 429;
  return typeof e === "object" && e !== null && (e as { statusCode?: unknown }).statusCode === 429;
}

/** The APICallError with response headers, either the error itself or its cause (gateway wraps it). */
function headerSource(e: unknown): APICallError | undefined {
  if (APICallError.isInstance(e)) return e;
  const cause = typeof e === "object" && e !== null ? (e as { cause?: unknown }).cause : undefined;
  return APICallError.isInstance(cause) ? cause : undefined;
}

/** Delay requested by the server, in ms, if any (capped by the caller). */
export function retryAfterMs(e: APICallError, now = Date.now()): number | undefined {
  const h = e.responseHeaders ?? {};
  const get = (k: string) => Object.entries(h).find(([name]) => name.toLowerCase() === k)?.[1];
  const ms = get("retry-after-ms");
  if (ms !== undefined && Number.isFinite(Number(ms))) return Math.max(0, Number(ms));
  const ra = get("retry-after");
  if (ra === undefined) return undefined;
  if (/^\d+(\.\d+)?$/.test(ra.trim())) return Math.max(0, Number(ra) * 1_000);
  const at = Date.parse(ra);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

export function isEmptyResult(r: LanguageModelV4GenerateResult): boolean {
  if (r.structuredOutputText && r.structuredOutputText.trim().length > 0) return false;
  return !r.content.some((c) => (c.type === "text" && c.text.trim().length > 0) || c.type === "tool-call");
}

export function reliabilityMiddleware(opts: ReliabilityOptions): LanguageModelV4Middleware {
  const retries = opts.retries ?? 3;
  const base = opts.baseDelayMs ?? 1_000;
  const max = opts.maxDelayMs ?? 30_000;
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  const backoff = (attempt: number, e?: unknown) => {
    const src = e === undefined ? undefined : headerSource(e);
    const server = src ? retryAfterMs(src) : undefined;
    const exp = base * 2 ** attempt;
    return Math.min(max, server ?? exp + Math.floor(random() * base));
  };

  return {
    specificationVersion: "v4",
    async wrapGenerate({ doGenerate, params, model }) {
      let last: LanguageModelV4GenerateResult | undefined;
      for (let attempt = 0; ; attempt++) {
        const release = await opts.semaphore.acquire();
        const a = attemptSignal(params.abortSignal, opts.attemptTimeoutMs);
        try {
          last = opts.attemptTimeoutMs ? await model.doGenerate({ ...params, abortSignal: a.signal }) : await doGenerate();
        } catch (e) {
          release();
          const timedOut = a.timedOut();
          a.clear();
          if (timedOut && attempt < retries) {
            await sleep(backoff(attempt));
            continue;
          }
          if (timedOut) throw new AttemptTimeoutError(opts.attemptTimeoutMs!);
          if (isRateLimited(e) && attempt < retries) {
            await sleep(backoff(attempt, e));
            continue;
          }
          throw e;
        }
        a.clear();
        release();
        if (!isEmptyResult(last) || attempt >= retries) return last;
        await sleep(backoff(attempt));
      }
    },
    async wrapStream({ doStream, params, model }) {
      for (let attempt = 0; ; attempt++) {
        const release = await opts.semaphore.acquire();
        let result: Awaited<ReturnType<typeof doStream>>;
        // The timer only guards opening the stream; once it is open the caller's signal governs it.
        const a = attemptSignal(params.abortSignal, opts.attemptTimeoutMs);
        try {
          result = opts.attemptTimeoutMs ? await model.doStream({ ...params, abortSignal: a.signal }) : await doStream();
          a.stopTimer();
        } catch (e) {
          release();
          const timedOut = a.timedOut();
          a.clear();
          if (timedOut && attempt < retries) {
            await sleep(backoff(attempt));
            continue;
          }
          if (timedOut) throw new AttemptTimeoutError(opts.attemptTimeoutMs!);
          if (isRateLimited(e) && attempt < retries) {
            await sleep(backoff(attempt, e));
            continue;
          }
          throw e;
        }
        const reader = result.stream.getReader();
        const stream = new ReadableStream<LanguageModelV4StreamPart>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) {
                a.clear();
                release();
                controller.close();
              } else controller.enqueue(value);
            } catch (err) {
              a.clear();
              release();
              controller.error(err);
            }
          },
          async cancel(reason) {
            a.clear();
            release();
            await reader.cancel(reason);
          },
        });
        return { ...result, stream };
      }
    },
  };
}

/**
 * Prefixes the call's `user-agent` with ours. Provider-level headers lose to the call-level
 * `user-agent` that generateText/streamText set, so this has to run as call middleware.
 */
export function userAgentMiddleware(userAgent: string): LanguageModelV4Middleware {
  return {
    specificationVersion: "v4",
    transformParams: async ({ params }) => {
      const headers: Record<string, string | undefined> = {};
      let current = "";
      for (const [k, v] of Object.entries(params.headers ?? {})) {
        if (k.toLowerCase() === "user-agent") current = v ?? "";
        else headers[k] = v;
      }
      headers["user-agent"] = [userAgent, current].filter(Boolean).join(" ");
      return { ...params, headers };
    },
  };
}

/** Wraps `model` with the reliability middleware. */
export function withReliability(model: LanguageModelV4, opts: ReliabilityOptions): LanguageModelV4 {
  return wrapLanguageModel({ model, middleware: reliabilityMiddleware(opts) }) as LanguageModelV4;
}
