import { defineTool } from "eve/tools";
import { z } from "zod";
import { inspectBoard } from "../../src/hunt/inspect.js";

/** Read-only view of a hunt's Board (latest run by default). Never writes. */
export default defineTool({
  description:
    "Read-only: list recent hunt runs, or show one run's Board (intents, facts, primitives, candidates, verdicts, recent events). Omit runId for the latest run.",
  inputSchema: z.object({
    runId: z.string().max(64).optional().describe("Run id; omit for the latest run"),
    collection: z.enum(["runs", "summary", "intents", "facts", "primitives", "candidates", "verdicts", "events"]).default("summary"),
  }),
  async execute({ runId, collection }) {
    return inspectBoard({ runId, collection });
  },
});
