import { describe, expect, it } from "vitest";
import { generateText } from "ai";
import { MockHuntScriptSchema, mockHuntSandbox, promptText, resolveTemplates, routedModel } from "./mock.js";

const TEXT = [
  "prim_aaaa1111 [primitive:sink] src/a.js :: x facts=fact_bbbb2222",
  "fact_cccc3333 [fact:dataflow] src/b.js :: y",
  "OK fact fact_dddd4444",
].join("\n");

describe("resolveTemplates", () => {
  it("resolves {{id:}}, {{last:}} and array-spread {{ids:}} against the request text", () => {
    expect(resolveTemplates("{{id:[primitive:sink]}}", TEXT)).toBe("prim_aaaa1111");
    expect(resolveTemplates("{{last:fact}}", TEXT)).toBe("fact_dddd4444");
    expect(resolveTemplates({ ids: ["{{ids:fact}}", "keep"] }, TEXT)).toEqual({ ids: ["fact_bbbb2222", "fact_cccc3333", "fact_dddd4444", "keep"] });
    expect(resolveTemplates("{{id:not there}}", TEXT)).toBe("{{id:not there}}");
  });
});

describe("routedModel", () => {
  it("routes by substring rules and advances one reply per assistant turn", async () => {
    const rules = [{ match: ["alpha"], replies: ["first", "second"] }];
    const m = routedModel(rules, "fallback", "mock");
    expect((await generateText({ model: m, prompt: "alpha here" })).text).toBe("first");
    expect(
      (await generateText({ model: m, messages: [{ role: "user", content: "alpha" }, { role: "assistant", content: "first" }, { role: "user", content: "go on" }] })).text,
    ).toBe("second");
    expect((await generateText({ model: m, prompt: "beta" })).text).toBe("fallback");
  });

  it("flattens tool calls and results into the routed text", () => {
    const text = promptText([
      { role: "assistant", content: [{ type: "tool-call", toolName: "record", input: { a: 1 } }] },
      { role: "tool", content: [{ type: "tool-result", output: { type: "text", value: "OK fact fact_eeee5555" } }] },
    ]);
    expect(text).toContain('record {"a":1}');
    expect(text).toContain("OK fact fact_eeee5555");
  });
});

describe("mockHuntSandbox", () => {
  it("never executes anything; the first rule matching command or staged files decides", async () => {
    const script = MockHuntScriptSchema.parse({ models: {}, exec: [{ match: ["MARKER"], stdout: "BP_PROVEN\n" }] });
    const sb = mockHuntSandbox(script);
    const prepared = await sb.prepareRepo({ repo: { slug: "o/r", sha: "a".repeat(40) }, checkoutDir: "/tmp", install: "none" });
    expect((await sb.exec(prepared, { command: "node r.mjs", files: [{ path: "r.mjs", content: "// MARKER" }] })).stdout).toBe("BP_PROVEN\n");
    expect((await sb.exec(prepared, { command: "ls" })).stdout).toBe("");
  });
});
