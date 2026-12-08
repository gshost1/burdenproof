import { describe, expect, it } from "vitest";
import type { HuntIntent } from "../contracts/types.js";
import { selectWaveIntents } from "./schedule.js";

type I = Pick<HuntIntent, "id" | "source" | "wave" | "status" | "priority">;
const mk = (id: string, p: Partial<I> = {}): I => ({ id, wave: 1, source: "dissector", status: "open", priority: 3, ...p });
const seed = (id: string, priority = 3, p: Partial<I> = {}) => mk(id, { source: "deepsec", priority, ...p });
const diss = (id: string, priority = 1, p: Partial<I> = {}) => mk(id, { source: "dissector", priority, ...p });
const chain = (id: string, priority = 2, p: Partial<I> = {}) => mk(id, { source: "compose", wave: 2, priority, ...p });
const ids = (xs: readonly I[]) => xs.map((x) => x.id);

/** Marks the given intents as worked (what a worker does to its intent). */
const work = (all: I[], picked: readonly I[]): I[] => all.map((i) => (picked.some((p) => p.id === i.id) ? { ...i, status: "done" } : i));

describe("selectWaveIntents: no deepsec seeds (baseline unchanged)", () => {
  it("wave 1 is plain priority order over open wave-1 intents", () => {
    const all = [diss("a", 4), diss("b", 2), diss("c", 1, { status: "done" }), diss("d", 2), chain("e", 1), diss("f", 1)];
    expect(ids(selectWaveIntents(all, 1, 3))).toEqual(["f", "b", "d"]);
  });
  it("wave 2 puts compose chains first, then the rest by priority", () => {
    const all = [diss("a", 4), diss("b", 2), chain("c", 3), chain("d", 1), diss("f", 1)];
    expect(ids(selectWaveIntents(all, 2, 3))).toEqual(["d", "c", "f"]);
    expect(ids(selectWaveIntents(all, 2, 5))).toEqual(["d", "c", "f", "b", "a"]);
  });
});

describe("selectWaveIntents: demo-target shape (1 seed + 5 dissector)", () => {
  const all = [seed("s1", 3), diss("d1", 1), diss("d2", 1), diss("d3", 2), diss("d4", 2), diss("d5", 3)];
  it("wave 1 gives the seed one slot and the top two dissector intents the rest", () => {
    expect(ids(selectWaveIntents(all, 1, 3))).toEqual(["d1", "d2", "s1"]);
  });
  it("wave 2 behaves as before once the seed is worked", () => {
    const after = [...work(all, selectWaveIntents(all, 1, 3)), chain("c1")];
    expect(ids(selectWaveIntents(after, 2, 3))).toEqual(["c1", "d3", "d4"]);
  });
});

describe("selectWaveIntents: many seeds + many dissector (4 seeds + 6 dissector)", () => {
  const seeds = [seed("s1", 3), seed("s2", 3), seed("s3", 4), seed("s4", 4)];
  const dissector = [diss("d1", 1), diss("d2", 1), diss("d3", 1), diss("d4", 2), diss("d5", 2), diss("d6", 2)];
  const all = [...seeds, ...dissector];

  it("before the fix this starved every seed; now wave 1 gives seeds 2 of 3 slots and the dissector 1", () => {
    const w1 = selectWaveIntents(all, 1, 3);
    expect(ids(w1)).toEqual(["d1", "s1", "s2"]);
  });

  it("wave 2 keeps at least one slot for the remaining seeds alongside compose chains", () => {
    const after1 = [...work(all, selectWaveIntents(all, 1, 3)), chain("c1", 1), chain("c2", 2), chain("c3", 3)];
    const w2 = selectWaveIntents(after1, 2, 3);
    expect(ids(w2)).toEqual(["c1", "c2", "s3"]);
  });

  it("wave 2 gives remaining seeds every slot the chains do not need", () => {
    const after1 = [...work(all, selectWaveIntents(all, 1, 3)), chain("c1", 1)];
    expect(ids(selectWaveIntents(after1, 2, 3))).toEqual(["c1", "s3", "s4"]);
    const noChains = work(all, selectWaveIntents(all, 1, 3));
    expect(ids(selectWaveIntents(noChains, 2, 3))).toEqual(["d2", "s3", "s4"]);
  });

  it("across both waves every seed is worked (4/4 with 2x3 slots and one chain)", () => {
    const w1 = selectWaveIntents(all, 1, 3);
    const after1 = [...work(all, w1), chain("c1", 1)];
    const w2 = selectWaveIntents(after1, 2, 3);
    const worked = new Set([...ids(w1), ...ids(w2)]);
    expect(seeds.every((s) => worked.has(s.id))).toBe(true);
  });
});

describe("selectWaveIntents: only deepsec seeds", () => {
  const all = [seed("s1", 2), seed("s2", 3), seed("s3", 4), seed("s4", 5)];
  it("wave 1 gives every slot to seeds, by priority", () => {
    expect(ids(selectWaveIntents(all, 1, 3))).toEqual(["s1", "s2", "s3"]);
  });
  it("wave 2 picks up the leftover seed", () => {
    const after = work(all, selectWaveIntents(all, 1, 3));
    expect(ids(selectWaveIntents(after, 2, 3))).toEqual(["s4"]);
  });
});

describe("selectWaveIntents: edge cases", () => {
  it("slots === 1: wave 1 takes the seed, wave 2 keeps the slot for a chain", () => {
    const all = [seed("s1", 4), seed("s2", 4), diss("d1", 1), chain("c1", 3)];
    expect(ids(selectWaveIntents(all, 1, 1))).toEqual(["s1"]);
    expect(ids(selectWaveIntents(all, 2, 1))).toEqual(["c1"]);
    expect(ids(selectWaveIntents([seed("s1", 4), diss("d1", 1)], 2, 1))).toEqual(["s1"]);
  });

  it("fewer intents than slots: returns all open ones, no padding", () => {
    expect(ids(selectWaveIntents([seed("s1", 3), diss("d1", 1)], 1, 3))).toEqual(["d1", "s1"]);
    expect(ids(selectWaveIntents([seed("s1", 3), chain("c1")], 2, 3))).toEqual(["c1", "s1"]);
    expect(selectWaveIntents([], 1, 3)).toEqual([]);
  });

  it("more seeds than slots minus one: dissector still keeps exactly one wave-1 slot", () => {
    const all = [seed("s1", 3), seed("s2", 3), seed("s3", 3), seed("s4", 3), diss("d1", 1), diss("d2", 1)];
    expect(ids(selectWaveIntents(all, 1, 4))).toEqual(["d1", "s1", "s2", "s3"]);
  });

  it("dissector shortfall: extra seeds fill the slots", () => {
    const all = [seed("s1", 3), seed("s2", 3), seed("s3", 3), seed("s4", 3), diss("d1", 1)];
    expect(ids(selectWaveIntents(all, 1, 5))).toEqual(["d1", "s1", "s2", "s3", "s4"]);
  });

  it("claimed, done and dropped intents are never selected", () => {
    const all = [
      seed("s1", 1, { status: "done" }),
      seed("s2", 1, { status: "claimed" }),
      seed("s3", 1, { status: "dropped" }),
      seed("s4", 4),
      diss("d1", 1, { status: "done" }),
      diss("d2", 2),
      diss("d3", 2),
      chain("c1", 1, { status: "claimed" }),
    ];
    expect(ids(selectWaveIntents(all, 1, 3))).toEqual(["d2", "d3", "s4"]);
    expect(ids(selectWaveIntents(all, 2, 3))).toEqual(["d2", "d3", "s4"]);
  });

  it("zero or negative slots selects nothing", () => {
    expect(selectWaveIntents([seed("s1"), diss("d1")], 1, 0)).toEqual([]);
    expect(selectWaveIntents([seed("s1"), chain("c1")], 2, -1)).toEqual([]);
  });

  it("is deterministic and does not mutate its input", () => {
    const all = [seed("s1", 3), diss("d1", 1), diss("d2", 2), chain("c1")];
    const copy = structuredClone(all);
    expect(selectWaveIntents(all, 1, 3)).toEqual(selectWaveIntents(all, 1, 3));
    expect(all).toEqual(copy);
  });
});
