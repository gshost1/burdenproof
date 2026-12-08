/**
 * Sandbox backends. Step-only code (imports Node builtins): instantiate inside a `"use step"`
 * from plain SandboxConfig, never from a workflow body.
 */
import { SandboxConfigSchema } from "../contracts/schemas.js";
import type { SandboxConfig, SandboxRunner } from "../contracts/types.js";
import { DockerSandboxRunner, type DockerSandboxOptions } from "./docker.js";
import { VercelSandboxRunner, type VercelSandboxOptions } from "./vercel.js";

export * from "./common.js";
export * from "./docker.js";
export * from "./vercel.js";

export interface CreateSandboxRunnerOptions {
  docker?: DockerSandboxOptions;
  vercel?: VercelSandboxOptions;
}

export function createSandboxRunner(config: SandboxConfig, opts: CreateSandboxRunnerOptions = {}): SandboxRunner {
  const cfg = SandboxConfigSchema.parse(config);
  switch (cfg.backend) {
    case "docker":
      return new DockerSandboxRunner(cfg, opts.docker);
    case "vercel":
      return new VercelSandboxRunner(cfg, opts.vercel);
  }
}
