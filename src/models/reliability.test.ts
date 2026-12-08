import { APICallError, type LanguageModelV4GenerateResult, type LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { generateText, streamText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { AttemptTimeoutError, DEFAULT_ATTEMPT_TIMEOUT_MS, Semaphore, attemptTimeoutFromEnv, isEmptyResult, retryAfterMs, sharedSemaphore, withReliability, resetSharedSemaphores } from "./reliability.js";

const usage = () => ({
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
});
const textResult = (text: string): LanguageModelV4GenerateResult => ({
  content: text ? [{ type: "text", text }] : [],
  finishReason: { unified: "stop", raw: "stop" },
  usage: usage(),
  warnings: [],
});
const rateLimited = (headers: Record<string, string> = {}) =>
  new APICallError({ message: "Too Many Requests", url: "https://x/v1/responses", requestBodyValues: {}, statusCode: 429, responseHeaders: headers, isRetryable: true });

function fakeSleep() {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms) };
}

describe("Semaphore", () => {
  it("never exceeds its limit and hands slots over in order", async () => {
    const s = new Semaphore(3);
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const release = await s.acquire();
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        order.push(i);
        active--;
        release();
        release(); // double release is a no-op
      }),
    );
    expect(peak).toBe(3);
    expect(order).toHaveLength(10);
    expect(s.inFlight).toBe(0);
  });
  it("sharedSemaphore is keyed and process-wide", () => {
    resetSharedSemaphores();
    expect(sharedSemaphore("a", 3)).toBe(sharedSemaphore("a", 9));
    expect(sharedSemaphore("a", 3)).not.toBe(sharedSemaphore("b", 3));
    expect(() => new Semaphore(0)).toThrow();
  });
});

describe("retry helpers", () => {
  it("parses retry-after seconds, ms and dates", () => {
    expect(retryAfterMs(rateLimited({ "Retry-After": "2" }))).toBe(2_000);
    expect(retryAfterMs(rateLimited({ "retry-after-ms": "150" }))).toBe(150);
    expect(retryAfterMs(rateLimited({ "retry-after": new Date(10_000).toUTCString() }), 7_000)).toBe(3_000);
    expect(retryAfterMs(rateLimited())).toBeUndefined();
  });
  it("detects empty results", () => {
    expect(isEmptyResult(textResult(""))).toBe(true);
    expect(isEmptyResult(textResult("  \n"))).toBe(true);
    expect(isEmptyResult({ ...textResult(""), content: [{ type: "reasoning", text: "hmm" }] })).toBe(true);
    expect(isEmptyResult(textResult("ok"))).toBe(false);
    expect(isEmptyResult({ ...textResult(""), structuredOutputText: '{"a":1}' })).toBe(false);
    expect(isEmptyResult({ ...textResult(""), content: [{ type: "tool-call", toolCallId: "1", toolName: "read", input: "{}" }] })).toBe(false);
  });
});

describe("reliability middleware: generate", () => {
  it("backs off on 429 (honouring retry-after) then succeeds", async () => {
    let calls = 0;
    const inner = new MockLanguageModelV4({
      doGenerate: async () => {
        calls++;
        if (calls === 1) throw rateLimited({ "retry-after": "1" });
        if (calls === 2) throw rateLimited();
        return textResult("done");
      },
    });
    const { waits, sleep } = fakeSleep();
    const model = withReliability(inner, { semaphore: new Semaphore(3), sleep, random: () => 0, baseDelayMs: 100 });
    const r = await generateText({ model, prompt: "hi", maxRetries: 0 });
    expect(r.text).toBe("done");
    expect(calls).toBe(3);
    expect(waits).toEqual([1_000, 200]);
  });

  it("gives up after `retries` 429s and rethrows the API error", async () => {
    let calls = 0;
    const inner = new MockLanguageModelV4({
      doGenerate: async () => {
        calls++;
        throw rateLimited();
      },
    });
    const { sleep } = fakeSleep();
    const model = withReliability(inner, { semaphore: new Semaphore(1), sleep, retries: 2 });
    await expect(generateText({ model, prompt: "hi", maxRetries: 0 })).rejects.toThrow(/Too Many Requests/);
    expect(calls).toBe(3);
  });

  it("does not retry other errors", async () => {
    let calls = 0;
    const inner = new MockLanguageModelV4({
      doGenerate: async () => {
        calls++;
        throw new APICallError({ message: "bad request", url: "u", requestBodyValues: {}, statusCode: 400, isRetryable: false });
      },
    });
    const model = withReliability(inner, { semaphore: new Semaphore(1), sleep: fakeSleep().sleep });
    await expect(generateText({ model, prompt: "hi", maxRetries: 0 })).rejects.toThrow(/bad request/);
    expect(calls).toBe(1);
  });

  it("retries empty text, then returns the last result when still empty", async () => {
    let calls = 0;
    const inner = new MockLanguageModelV4({
      doGenerate: async () => {
        calls++;
        return textResult(calls === 2 ? "second time lucky" : "");
      },
    });
    const model = withReliability(inner, { semaphore: new Semaphore(1), sleep: fakeSleep().sleep });
    expect((await generateText({ model, prompt: "hi", maxRetries: 0 })).text).toBe("second time lucky");

    calls = 10;
    const always = new MockLanguageModelV4({ doGenerate: async () => textResult("") });
    const m2 = withReliability(always, { semaphore: new Semaphore(1), sleep: fakeSleep().sleep, retries: 2 });
    expect((await generateText({ model: m2, prompt: "hi", maxRetries: 0 })).text).toBe("");
    expect(always.doGenerateCalls).toHaveLength(3);
  });

  it("caps concurrency across model instances sharing a semaphore", async () => {
    let active = 0;
    let peak = 0;
    const sem = new Semaphore(3);
    const mk = () =>
      withReliability(
        new MockLanguageModelV4({
          doGenerate: async () => {
            active++;
            peak = Math.max(peak, active);
            await new Promise((r) => setTimeout(r, 10));
            active--;
            return textResult("ok");
          },
        }),
        { semaphore: sem },
      );
    await Promise.all(Array.from({ length: 9 }, () => generateText({ model: mk(), prompt: "x", maxRetries: 0 })));
    expect(peak).toBe(3);
    expect(sem.inFlight).toBe(0);
  });
});

describe("reliability middleware: stream", () => {
  const parts: LanguageModelV4StreamPart[] = [
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: "he" },
    { type: "text-delta", id: "t", delta: "llo" },
    { type: "text-end", id: "t" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usage() },
  ];

  it("holds the slot until the stream ends and retries a 429 before the first byte", async () => {
    let calls = 0;
    const sem = new Semaphore(1);
    let inFlightDuring = -1;
    const inner = new MockLanguageModelV4({
      doStream: async () => {
        calls++;
        if (calls === 1) throw rateLimited();
        inFlightDuring = sem.inFlight;
        return {
          stream: new ReadableStream({
            start(c) {
              for (const p of parts) c.enqueue(p);
              c.close();
            },
          }),
        };
      },
    });
    const model = withReliability(inner, { semaphore: sem, sleep: fakeSleep().sleep });
    const r = streamText({ model, prompt: "hi", maxRetries: 0 });
    expect(await r.text).toBe("hello");
    expect(calls).toBe(2);
    expect(inFlightDuring).toBe(1);
    expect(sem.inFlight).toBe(0);
  });

  it("releases the slot when the stream errors", async () => {
    const sem = new Semaphore(1);
    const inner = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(c) {
            c.enqueue({ type: "text-start", id: "t" });
            c.error(new Error("socket hang up"));
          },
        }),
      }),
    });
    const model = withReliability(inner, { semaphore: sem, sleep: fakeSleep().sleep });
    const r = streamText({ model, prompt: "hi", maxRetries: 0, onError: () => {} });
    await r.consumeStream();
    expect(sem.inFlight).toBe(0);
  });
});

/** A model call that only settles when its abort signal fires (a stalled upstream request). */
const hangUntilAborted = (signal: AbortSignal | undefined) =>
  new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true }));

describe("reliability middleware: attempt timeout", () => {
  it("aborts a stalled generate attempt and retries it", async () => {
    let calls = 0;
    const inner = new MockLanguageModelV4({
      doGenerate: async (opts) => {
        calls++;
        if (calls === 1) return hangUntilAborted(opts.abortSignal);
        return textResult("second attempt");
      },
    });
    const sem = new Semaphore(1);
    const model = withReliability(inner, { semaphore: sem, sleep: fakeSleep().sleep, attemptTimeoutMs: 30 });
    expect((await generateText({ model, prompt: "hi", maxRetries: 0 })).text).toBe("second attempt");
    expect(calls).toBe(2);
    expect(sem.inFlight).toBe(0);
  });

  it("gives up with AttemptTimeoutError after `retries` stalled attempts", async () => {
    const inner = new MockLanguageModelV4({ doGenerate: async (opts) => hangUntilAborted(opts.abortSignal) });
    const model = withReliability(inner, { semaphore: new Semaphore(1), sleep: fakeSleep().sleep, attemptTimeoutMs: 20, retries: 1 });
    await expect(generateText({ model, prompt: "hi", maxRetries: 0 })).rejects.toThrow(AttemptTimeoutError);
    expect(inner.doGenerateCalls).toHaveLength(2);
  });

  it("does not retry when the caller aborts", async () => {
    const inner = new MockLanguageModelV4({ doGenerate: async (opts) => hangUntilAborted(opts.abortSignal) });
    const model = withReliability(inner, { semaphore: new Semaphore(1), sleep: fakeSleep().sleep, attemptTimeoutMs: 5_000 });
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(new Error("caller cancelled")), 20);
    await expect(generateText({ model, prompt: "hi", maxRetries: 0, abortSignal: ctl.signal })).rejects.toThrow(/caller cancelled/);
    expect(inner.doGenerateCalls).toHaveLength(1);
  });

  it("guards only the opening of a stream", async () => {
    let calls = 0;
    const inner = new MockLanguageModelV4({
      doStream: async (opts) => {
        calls++;
        if (calls === 1) return hangUntilAborted(opts.abortSignal);
        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            async start(c) {
              c.enqueue({ type: "text-start", id: "t" });
              // Slower than the attempt timeout, but the stream is already open.
              await new Promise((r) => setTimeout(r, 60));
              c.enqueue({ type: "text-delta", id: "t", delta: "slow ok" });
              c.enqueue({ type: "text-end", id: "t" });
              c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usage() });
              c.close();
            },
          }),
        };
      },
    });
    const model = withReliability(inner, { semaphore: new Semaphore(1), sleep: fakeSleep().sleep, attemptTimeoutMs: 30 });
    expect(await streamText({ model, prompt: "hi", maxRetries: 0 }).text).toBe("slow ok");
    expect(calls).toBe(2);
  });

  it("reads BURDENPROOF_MODEL_ATTEMPT_TIMEOUT_MS", () => {
    expect(attemptTimeoutFromEnv({})).toBe(DEFAULT_ATTEMPT_TIMEOUT_MS);
    expect(attemptTimeoutFromEnv({ BURDENPROOF_MODEL_ATTEMPT_TIMEOUT_MS: "0" })).toBe(0);
    expect(attemptTimeoutFromEnv({ BURDENPROOF_MODEL_ATTEMPT_TIMEOUT_MS: "90000" })).toBe(90_000);
    expect(attemptTimeoutFromEnv({ BURDENPROOF_MODEL_ATTEMPT_TIMEOUT_MS: "soon" })).toBe(DEFAULT_ATTEMPT_TIMEOUT_MS);
  });
});
