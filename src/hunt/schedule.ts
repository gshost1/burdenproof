/**
 * Wave slot scheduling: which open intents get the `slots` workers of a wave. Pure, no I/O, no
 * `node:*` imports, so it is safe to import from `agent/` and trivial to unit-test.
 *
 * Imported deepsec seeds (`source === "deepsec"`) get reserved slots. Their priority comes from
 * deepsec severity, so without a reservation a Dissector that rates its own intents 1-2 can fill
 * every slot and starve the seeds entirely. With zero open seeds the selection is exactly the
 * plain priority order (wave 1) or chains-first order (wave 2).
 */
import type { HuntIntent } from "../contracts/types.js";
import { sortIntents } from "../roles/intents.js";

type Schedulable = Pick<HuntIntent, "id" | "source" | "wave" | "status" | "priority">;

/** Takes `quota` from `reserved`, then fills up to `slots` from `fill`, then from leftover `reserved`. */
function takeWithReserve<T>(reserved: readonly T[], quota: number, fill: readonly T[], slots: number): T[] {
  const head = reserved.slice(0, quota);
  const tail = [...fill, ...reserved.slice(quota)];
  return [...head, ...tail.slice(0, Math.max(0, slots - head.length))];
}

/**
 * Wave 1: open wave-1 intents. Deepsec seeds are reserved first, but when Dissector intents exist
 * and `slots >= 2` at least one slot is left for them. Remaining slots go to Dissector intents by
 * priority, then to extra seeds.
 *
 * Wave 2: open compose (chain) intents keep priority, but when unworked seeds remain and
 * `slots >= 2` at least one slot goes to a seed (more when there are fewer chains than slots - 1).
 * Leftover Dissector intents fill whatever is left.
 *
 * Intents not `open` (claimed, done, dropped) are never selected.
 */
export function selectWaveIntents<T extends Schedulable>(intents: readonly T[], wave: 1 | 2, slots: number): T[] {
  const n = Math.max(0, Math.floor(slots));
  const open = intents.filter((i) => i.status === "open");

  if (wave === 1) {
    const pool = open.filter((i) => i.wave === 1);
    const seeds = sortIntents(pool.filter((i) => i.source === "deepsec"));
    const others = sortIntents(pool.filter((i) => i.source !== "deepsec"));
    const quota = others.length > 0 && n >= 2 ? Math.min(seeds.length, n - 1) : Math.min(seeds.length, n);
    return sortIntents(takeWithReserve(seeds, quota, others, n));
  }

  const chains = sortIntents(open.filter((i) => i.source === "compose"));
  const seeds = sortIntents(open.filter((i) => i.source === "deepsec"));
  const rest = sortIntents(open.filter((i) => i.source !== "compose" && i.source !== "deepsec"));
  // Room kept for chains: all of them, but never the last slot when seeds wait and slots >= 2.
  const chainRoom = seeds.length > 0 && n >= 2 ? Math.min(chains.length, n - 1) : Math.min(chains.length, n);
  const quota = Math.min(seeds.length, n - chainRoom);
  const pickedChains = chains.slice(0, n - quota);
  const others = takeWithReserve(seeds, quota, rest, n - pickedChains.length);
  return [...pickedChains, ...sortIntents(others)];
}
