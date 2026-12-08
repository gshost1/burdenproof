/**
 * Live Board web UI over Redis: every run registered by the hunt workflow (or scripts/run-demo-hunt.ts)
 * is listed at /api/runs and viewable at /?run=<id>; without ?run= the page follows the newest run.
 *
 *   pnpm web    # BP_REDIS_URL (loopback only, default redis://127.0.0.1:6379), BP_WEB_PORT (default 4317)
 *
 * Binds 127.0.0.1 only; from a laptop: ssh -L 4317:127.0.0.1:4317 <host>.
 */
import { RedisRunRegistry } from "../src/board/runs.js";
import { BoardConfigSchema, RUN_DEFAULTS } from "../src/contracts/index.js";
import { startBoardWeb } from "../src/web/server.js";

async function main() {
  const board = BoardConfigSchema.parse({
    redisUrl: process.env.BP_REDIS_URL?.trim() || "redis://127.0.0.1:6379",
    keyPrefix: "bp",
    ttlSeconds: RUN_DEFAULTS.boardTtlSeconds,
    caps: { llmCalls: 120, workerTurns: RUN_DEFAULTS.workerMaxTurns, toolCalls: 400, execRuns: 60, tokens: 3_000_000 },
    web: { host: "127.0.0.1", port: Number(process.env.BP_WEB_PORT ?? 4317) },
  });
  const registry = new RedisRunRegistry(board);
  const runs = await registry.list(5);
  const web = await startBoardWeb({ registry });
  console.log(`burdenproof live board: ${web.url}  (${runs.length ? `newest run ${runs[0]!.runId}` : "no runs yet"}; Ctrl-C to stop)`);

  const stop = async () => {
    await web.close();
    await registry.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
