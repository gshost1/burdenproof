import { defineAgent } from "eve";
import { mockModel } from "eve/evals";
import { defineDynamic } from "eve/models";
import type { ModelFactory } from "../src/contracts/types.js";
import { loadConfig } from "../src/config.js";
import { createModelFactory } from "../src/models/index.js";

/**
 * Root chat model, from the same model factory the hunt roles use (OpenCode Go by default,
 * AI Gateway with BURDENPROOF_MODEL_PROVIDER=gateway). BURDENPROOF_MODEL_PROVIDER=mock (CI,
 * `pnpm eval:mock`) uses eve's mockModel, which calls the `hunt` tool once and then summarises it.
 */
const huntScript = mockModel({
  modelId: "burdenproof-root-mock",
  provider: "burdenproof-mock",
  respond: ({ toolResults, tools, lastUserMessage }) => {
    const repo = /([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/.exec(lastUserMessage ?? "")?.[1];
    if (repo && toolResults.length === 0 && tools.some((t) => t.name === "hunt")) {
      return { toolCalls: [{ name: "hunt", input: { repo } }] };
    }
    return `hunt finished: ${JSON.stringify(toolResults.at(-1)?.output ?? null).slice(0, 4_000)}`;
  },
});

type JsonValueLike = string | number | boolean | null | JsonValueLike[] | { [k: string]: JsonValueLike };
type JsonObjectLike = { [k: string]: JsonValueLike };

let cached: { key: string; factory: ModelFactory } | undefined;

export default defineAgent({
  model: defineDynamic(() => {
    const cfg = loadConfig();
    if (cfg.models.kind === "mock") return { model: huntScript, modelContextWindowTokens: 1_000_000 };
    const key = JSON.stringify(cfg.models);
    if (cached?.key !== key) cached = { key, factory: createModelFactory(cfg.models) };
    const { factory } = cached;
    return {
      model: factory.model("root"),
      modelContextWindowTokens: factory.roleConfig("root").contextWindowTokens,
      // Plain JSON (e.g. { openai: { store: false } } for Savant over the Responses API).
      modelOptions: { providerOptions: JSON.parse(JSON.stringify(factory.settings("root").providerOptions)) as Record<string, JsonObjectLike> },
    };
  }),
});
