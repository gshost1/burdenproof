import { describe, expect, it } from "vitest";
import { sandboxConfig } from "../config.js";
import { DockerSandboxRunner, VercelSandboxRunner, createSandboxRunner } from "./index.js";

describe("createSandboxRunner", () => {
  it("defaults to docker", () => {
    const r = createSandboxRunner(sandboxConfig({}));
    expect(r).toBeInstanceOf(DockerSandboxRunner);
    expect(r.backend).toBe("docker");
  });
  it("selects vercel via config without touching the network", () => {
    const r = createSandboxRunner(sandboxConfig({ BURDENPROOF_SANDBOX: "vercel" }));
    expect(r).toBeInstanceOf(VercelSandboxRunner);
    expect(r.backend).toBe("vercel");
  });
  it("rejects invalid config", () => {
    expect(() => createSandboxRunner({ backend: "vercel", networkPolicy: "allow-all" } as never)).toThrow();
  });
});
