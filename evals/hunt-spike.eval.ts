import { defineEval } from "eve/evals";
import { equals, includes } from "eve/evals/expect";

/**
 * Full hunt workflow at $0 (pnpm eval:mock): the root agent calls `hunt`, which runs prepare ->
 * dissect -> wave 1 -> compose -> wave 2 -> verifyExec + verifyJudge as "use step"s against the
 * scripted models/sandbox in fixtures/mock-hunt.json, then parks on one ctx.ask per proven finding.
 */
export default defineEval({
  description: "hunt workflow: dissect, 2 waves, Board chaining, split verifier, ctx.ask per proven finding",
  tags: ["mock", "hunt"],
  async test(t) {
    const first = await t.send("Hunt burdenproof/demo-target");
    first.calledTool("hunt", { status: "pending", count: 1 });
    first.session.requireInteraction({
      toolName: "hunt",
      optionIds: ["private-report", "reject"],
      prompt: /PROVEN 3\/3 in burdenproof\/demo-target@[0-9a-f]{12}/,
    });

    // Two proven findings -> two questions; eve surfaces a parallel ask once the earlier one settles.
    let done = await first.session.respondAll("reject");
    let asked = 1;
    while (done.session.pendingInteractions.length > 0 && asked < 6) {
      asked++;
      done = await done.session.respondAll("reject");
    }
    t.check(asked, equals(2));
    t.succeeded();
    t.calledTool("hunt", {
      count: 1,
      output: (out) => {
        const o = (out ?? {}) as {
          status?: string;
          intents?: { compose: number };
          waves?: { wave: number }[];
          findings?: { outcome: string; repro: string; judge: string | null; decision: string | null }[];
          counts?: { proven: number; killed: number; unsure: number };
        };
        const proven = o.findings?.filter((f) => f.outcome === "proven") ?? [];
        return (
          o.status === "done" &&
          o.waves?.length === 2 &&
          (o.intents?.compose ?? 0) >= 1 &&
          o.counts?.proven === 2 &&
          o.counts?.killed === 1 &&
          proven.every((f) => f.repro === "3/3" && f.judge === "bug" && f.decision === "reject")
        );
      },
    });
    t.check(done.reply, includes("hunt finished"));
  },
});
