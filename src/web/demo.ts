/**
 * Serves the live board over a MemoryBoard that replays the deterministic demo-target run
 * (fixtures/mock-models.ts). $0, no Redis, no model key. For UI work and the demo recording:
 *
 *   pnpm exec tsx src/web/demo.ts            # replays step by step (BP_DEMO_STEP_MS, default 700)
 *   pnpm exec tsx src/web/demo.ts --instant  # seeds the finished run at once
 *
 * Binds 127.0.0.1:${BP_WEB_PORT:-4317}; from a laptop: ssh -L 4317:127.0.0.1:4317 <vps>.
 */
import { applyDemoSteps, DEMO_CAPS, DEMO_RUN_ID, DEMO_THREAT_MODEL, demoScript, type DemoStep } from "../../fixtures/mock-models.js";
import type { BoardClient } from "../contracts/index.js";
import { MemoryBoard } from "../testing/mocks.js";
import { startBoardWeb } from "./server.js";

/** Moves the cap meters roughly as a real run would. */
async function spend(board: BoardClient, step: DemoStep) {
  if (step.kind !== "event") return;
  const t = step.event.type;
  if (t === "worker.turn" || t === "worker.started") {
    await board.incrCap("llmCalls", 2);
    await board.incrCap("toolCalls", 3);
    await board.incrCap("tokens", 14_000);
  } else if (t === "worker.finished") {
    await board.incrCap("llmCalls", 4);
    await board.incrCap("toolCalls", 9);
    await board.incrCap("tokens", 41_000);
  } else if (t === "dissect.done") {
    await board.incrCap("llmCalls", 2);
    await board.incrCap("tokens", 38_000);
  } else if (t === "exec.done") {
    await board.incrCap("execRuns", 3);
  } else if (t === "lint.done") {
    await board.incrCap("llmCalls", 1);
    await board.incrCap("tokens", 9_000);
  }
}

async function main() {
  const instant = process.argv.includes("--instant");
  const stepMs = Number(process.env.BP_DEMO_STEP_MS ?? 700);
  const board = new MemoryBoard(DEMO_RUN_ID, DEMO_CAPS);
  const web = await startBoardWeb({ board, meta: { repo: DEMO_THREAT_MODEL.repo, caps: DEMO_CAPS, threatModel: DEMO_THREAT_MODEL } });
  console.log(`burdenproof live board: ${web.url}  (Ctrl-C to stop)`);

  const stop = async () => {
    await web.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const steps = demoScript();
  for (const [i, step] of steps.entries()) {
    await applyDemoSteps(board, [step], i);
    await spend(board, step);
    if (!instant) await new Promise((r) => setTimeout(r, stepMs));
  }
  console.log("demo run replayed; board stays up.");
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
