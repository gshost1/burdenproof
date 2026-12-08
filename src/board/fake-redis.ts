/**
 * In-memory stand-in for the ioredis subset RedisBoard uses (`RedisLike`). It emulates the Board's
 * Lua scripts (matched by identity) with the same semantics, so RedisBoard's key layout, encoding
 * and validation run in `pnpm test` without a Redis server. The real Lua runs in the
 * BP_INTEGRATION=1 test against 127.0.0.1:6379.
 */
import { LUA_APPEND_EVENT, LUA_INCR_CAP, LUA_PUT, LUA_SET_STATUS, type RedisLike } from "./redis.js";

export class FakeRedis implements RedisLike {
  readonly strings = new Map<string, string>();
  readonly hashes = new Map<string, Map<string, string>>();
  readonly streams = new Map<string, { id: string; fields: string[] }[]>();
  readonly ttls = new Map<string, number>();
  readonly calls: { op: string; keys: string[] }[] = [];
  quitCalled = false;
  private lastMs = 0;
  private seq = 0;

  constructor(private readonly clock: () => number = () => Date.now()) {}

  private hash(key: string) {
    let h = this.hashes.get(key);
    if (!h) this.hashes.set(key, (h = new Map()));
    return h;
  }

  private xadd(key: string, fields: string[], maxlen: number): string {
    const ms = Math.max(this.clock(), this.lastMs);
    this.seq = ms === this.lastMs ? this.seq + 1 : 0;
    this.lastMs = ms;
    const id = `${ms}-${this.seq}`;
    let s = this.streams.get(key);
    if (!s) this.streams.set(key, (s = []));
    s.push({ id, fields });
    while (s.length > maxlen) s.shift();
    return id;
  }

  async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    const keys = args.slice(0, numKeys).map(String);
    const argv = args.slice(numKeys).map(String);
    const k = (i: number) => keys[i]!;
    const a = (i: number) => argv[i]!;
    if (script === LUA_PUT) {
      this.calls.push({ op: "put", keys });
      const existing = this.strings.get(k(0));
      if (existing !== undefined) return [0, this.hash(k(1)).get(existing) ?? ""];
      this.strings.set(k(0), a(0));
      this.ttls.set(k(0), Number(a(3)));
      this.hash(k(1)).set(a(0), a(1));
      this.xadd(k(2), ["e", a(2)], Number(a(4)));
      this.ttls.set(k(1), Number(a(3)));
      this.ttls.set(k(2), Number(a(3)));
      return [1, a(1)];
    }
    if (script === LUA_SET_STATUS) {
      this.calls.push({ op: "setStatus", keys });
      const cur = this.hash(k(0)).get(a(0));
      if (cur === undefined) return 0;
      const needle = `"status":"${a(1)}"`;
      const at = cur.indexOf(needle);
      if (at < 0) return 0;
      if (cur.indexOf('"status":', at + needle.length) >= 0 || cur.slice(0, at).includes('"status":')) return 0;
      this.hash(k(0)).set(a(0), `${cur.slice(0, at)}"status":"${a(2)}"${cur.slice(at + needle.length)}`);
      this.ttls.set(k(0), Number(a(3)));
      if (a(4) !== "") this.xadd(k(1), ["e", a(4)], Number(a(5)));
      return 1;
    }
    if (script === LUA_INCR_CAP) {
      this.calls.push({ op: "incrCap", keys });
      const cur = Number(this.strings.get(k(0)) ?? "0");
      const delta = Number(a(0));
      const max = Number(a(1));
      if (cur + delta > max) return [0, cur];
      this.strings.set(k(0), String(cur + delta));
      this.ttls.set(k(0), Number(a(2)));
      return [1, cur + delta];
    }
    if (script === LUA_APPEND_EVENT) {
      this.calls.push({ op: "appendEvent", keys });
      const id = this.xadd(k(0), ["e", a(0)], Number(a(2)));
      this.ttls.set(k(0), Number(a(1)));
      return id;
    }
    throw new Error("FakeRedis: unknown script");
  }

  async hget(key: string, field: string) {
    return this.hashes.get(key)?.get(field) ?? null;
  }

  async hvals(key: string) {
    return [...(this.hashes.get(key)?.values() ?? [])];
  }

  async get(key: string) {
    return this.strings.get(key) ?? null;
  }

  async xrange(key: string, start: string, end: string, _count: "COUNT", count: number): Promise<[string, string[]][]> {
    const cmp = (x: string, y: string) => {
      const [xm, xs] = x.split("-").map(Number) as [number, number];
      const [ym, ys] = y.split("-").map(Number) as [number, number];
      return xm - ym || xs - ys;
    };
    const rows = this.streams.get(key) ?? [];
    const out: [string, string[]][] = [];
    for (const r of rows) {
      if (start !== "-") {
        const exclusive = start.startsWith("(");
        const s = exclusive ? start.slice(1) : start;
        const c = cmp(r.id, s);
        if (exclusive ? c <= 0 : c < 0) continue;
      }
      if (end !== "+" && cmp(r.id, end) > 0) continue;
      out.push([r.id, [...r.fields]]);
      if (out.length >= count) break;
    }
    return out;
  }

  async quit() {
    this.quitCalled = true;
    return "OK";
  }
}
