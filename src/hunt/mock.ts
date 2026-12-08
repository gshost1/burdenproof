/**
 * $0 harness for the full hunt pipeline (BURDENPROOF_MODEL_PROVIDER=mock): scripted models and a
 * scripted sandbox driven by a JSON file, so `eve eval`, CI and unit tests exercise the real
 * workflow, roles, gate and Board without a key, Docker or Redis. Nothing here executes repo code.
 *
 * The harness is generic: which reply a model gives is chosen by substring rules over the request
 * the real role code built, and replies may cite Board ids the pipeline created at run time:
 *   {{id:<text>}}   first record id on the first prompt line containing <text>
 *   {{last:<kind>}} last `<kind>_…` id anywhere in the prompt (e.g. the fact a worker just recorded)
 *   {{ids:<kind>}}  as a whole array element: every distinct `<kind>_…` id in the prompt, in order
 * All scenario content lives in the script file (a test fixture), never in this module.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import type { ExecRequest, ModelCallSettings, ModelFactory, ModelProviderConfig, ModelRole, SandboxRunner } from "../contracts/types.js";
import { FakeSandboxRunner, type ScriptedReply } from "../testing/mocks.js";

const ReplySchema: z.ZodType<ScriptedReply> = z.union([
  z.string(),
  z.object({ toolCalls: z.array(z.object({ name: z.string(), input: z.unknown() })).min(1) }),
]) as z.ZodType<ScriptedReply>;

const ModelRuleSchema = z.object({
  /** Every string must appear in the request (system + messages). */
  match: z.array(z.string().min(1)).min(1),
  /** Reply n is used for the n-th model turn of this conversation (last one repeats). */
  replies: z.array(ReplySchema).min(1),
});

const ExecRuleSchema = z.object({
  /** Every string must appear in the command or a staged file's content. */
  match: z.array(z.string().min(1)).min(1),
  stdout: z.string().default(""),
  stderr: z.string().default(""),
  exitCode: z.number().int().min(0).max(255).default(0),
});

export const MockHuntScriptSchema = z.object({
  description: z.string().optional(),
  models: z.object({
    root: z.array(ModelRuleSchema).default([]),
    dissector: z.array(ModelRuleSchema).default([]),
    worker: z.array(ModelRuleSchema).default([]),
    verifier: z.array(ModelRuleSchema).default([]),
  }),
  /** Reply when no rule matches (default: plain text, which ends a worker turn loop). */
  defaults: z.object({ root: ReplySchema, dissector: ReplySchema, worker: ReplySchema, verifier: ReplySchema }).partial().default({}),
  exec: z.array(ExecRuleSchema).default([]),
});
export type MockHuntScript = z.infer<typeof MockHuntScriptSchema>;

const EMPTY_SCRIPT: MockHuntScript = MockHuntScriptSchema.parse({ models: {} });

const cache = new Map<string, MockHuntScript>();

/** Loads and validates a script file (cached per absolute path). `null` = empty script. */
export function loadMockHuntScript(file: string | null): MockHuntScript {
  if (!file) return EMPTY_SCRIPT;
  const abs = resolve(file);
  const hit = cache.get(abs);
  if (hit) return hit;
  const parsed = MockHuntScriptSchema.parse(JSON.parse(readFileSync(abs, "utf8")));
  cache.set(abs, parsed);
  return parsed;
}

// --- prompt text -------------------------------------------------------------------------------

interface PromptMessage {
  role: string;
  content: unknown;
}

function partText(part: unknown): string {
  if (!part || typeof part !== "object") return typeof part === "string" ? part : "";
  const p = part as Record<string, unknown>;
  if (p.type === "text" && typeof p.text === "string") return p.text;
  if (p.type === "tool-call") return `${String(p.toolName)} ${typeof p.input === "string" ? p.input : JSON.stringify(p.input)}`;
  if (p.type === "tool-result") {
    const out = p.output as { type?: string; value?: unknown } | undefined;
    return typeof out?.value === "string" ? out.value : JSON.stringify(out?.value ?? "");
  }
  return "";
}

/** Flattens a model request to text, one message per block. */
export function promptText(prompt: readonly PromptMessage[]): string {
  return prompt
    .map((m) => (typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map(partText).join("\n") : ""))
    .join("\n");
}

const ID_RE = /\b(?:intent|fact|prim|cand|verdict)_[A-Za-z0-9_-]{4,64}\b/;

const kindIds = (kind: string, text: string): string[] => [
  ...new Set([...text.matchAll(new RegExp(`\\b${kind.replace(/[^a-z]/g, "")}_[A-Za-z0-9_-]{4,64}\\b`, "g"))].map((m) => m[0])),
];

/** Resolves {{id:…}}, {{last:…}} and {{ids:…}} placeholders against the request text. */
export function resolveTemplates<T>(value: T, text: string): T {
  if (typeof value === "string") {
    return value.replace(/\{\{(id|last):([^}]+)\}\}/g, (whole, op: string, arg: string) => {
      if (op === "id") {
        const line = text.split("\n").find((l) => l.includes(arg));
        return line?.match(ID_RE)?.[0] ?? whole;
      }
      return kindIds(arg, text).at(-1) ?? whole;
    }) as T;
  }
  if (Array.isArray(value)) {
    return value.flatMap((v) => {
      const m = typeof v === "string" ? /^\{\{ids:([a-z]+)\}\}$/.exec(v) : null;
      return m ? kindIds(m[1]!, text) : [resolveTemplates(v, text)];
    }) as T;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveTemplates(v, text)])) as T;
  }
  return value;
}

// --- models ------------------------------------------------------------------------------------

const usage = () => ({
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
});

let callSeq = 0;

/** A model that picks its reply from `rules` by request content; turn index = assistant messages so far. */
export function routedModel(rules: MockHuntScript["models"][ModelRole], fallback: ScriptedReply, modelId: string): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: "burdenproof-mock",
    modelId,
    doGenerate: async (options) => {
      const prompt = options.prompt as readonly PromptMessage[];
      const text = promptText(prompt);
      const turn = prompt.filter((m) => m.role === "assistant").length;
      const rule = rules.find((r) => r.match.every((s) => text.includes(s)));
      const raw = rule ? (rule.replies[Math.min(turn, rule.replies.length - 1)] ?? fallback) : fallback;
      const reply = resolveTemplates(raw, text);
      if (typeof reply === "string") {
        return { content: [{ type: "text", text: reply }], finishReason: { unified: "stop", raw: "stop" }, usage: usage(), warnings: [] };
      }
      const seq = ++callSeq;
      return {
        content: reply.toolCalls.map((c, n) => ({ type: "tool-call" as const, toolCallId: `call_${seq}_${n}`, toolName: c.name, input: JSON.stringify(c.input) })),
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: usage(),
        warnings: [],
      };
    },
  });
}

const DEFAULT_REPLY: Record<ModelRole, ScriptedReply> = {
  root: "ok",
  dissector: '{"summary":"","assets":[],"entryPoints":[],"trustBoundaries":[],"intents":[],"chains":[]}',
  worker: "Nothing further to record.",
  verifier: '{"notABugArgument":"no scripted reply","rebuttal":"","verdict":"unsure","reason":"no scripted reply"}',
};

export function mockHuntModelFactory(script: MockHuntScript, config: ModelProviderConfig): ModelFactory {
  return {
    kind: config.kind,
    model(role: ModelRole): LanguageModel {
      return routedModel(script.models[role], script.defaults[role] ?? DEFAULT_REPLY[role], config.roles[role].model);
    },
    settings(role: ModelRole): ModelCallSettings {
      return { providerOptions: {}, maxRetries: config.roles[role].maxRetries };
    },
    roleConfig(role: ModelRole) {
      return config.roles[role];
    },
  };
}

// --- sandbox -----------------------------------------------------------------------------------

function execText(req: ExecRequest): string {
  return [req.command, ...(req.files ?? []).map((f) => `${f.path}\n${f.content}`)].join("\n");
}

/** Scripted sandbox: never runs anything; the first matching rule decides the outcome. */
export function mockHuntSandbox(script: MockHuntScript): SandboxRunner {
  return new FakeSandboxRunner((req) => {
    const text = execText(req);
    const rule = script.exec.find((r) => r.match.every((s) => text.includes(s)));
    return rule ? { stdout: rule.stdout, stderr: rule.stderr, exitCode: rule.exitCode } : { stdout: "", exitCode: 0 };
  });
}
