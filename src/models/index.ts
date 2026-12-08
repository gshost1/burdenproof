/**
 * Model factories. Step-only code: build the factory inside a `"use step"` from the plain
 * ModelProviderConfig (never pass a factory or model object across a step boundary).
 */
import { ModelProviderConfigSchema } from "../contracts/schemas.js";
import type { ModelFactory, ModelProviderConfig, ModelRole } from "../contracts/types.js";
import { mockModelFactory, type ScriptedReply } from "../testing/mocks.js";
import { createGatewayModelFactory, type GatewayOptions } from "./gateway.js";
import { createOpencodeGoModelFactory, type OpencodeGoOptions } from "./opencode-go.js";

export * from "./gateway.js";
export * from "./opencode-go.js";
export * from "./reliability.js";

export interface CreateModelFactoryOptions {
  opencodeGo?: OpencodeGoOptions;
  gateway?: GatewayOptions;
  /** Per-role scripted replies for kind=mock. */
  mockScripts?: Partial<Record<ModelRole, ScriptedReply[]>>;
}

export function createModelFactory(config: ModelProviderConfig, opts: CreateModelFactoryOptions = {}): ModelFactory {
  const cfg = ModelProviderConfigSchema.parse(config);
  switch (cfg.kind) {
    case "opencode-go":
      return createOpencodeGoModelFactory(cfg, opts.opencodeGo);
    case "gateway":
      return createGatewayModelFactory(cfg, opts.gateway);
    case "mock":
      return mockModelFactory(opts.mockScripts ?? {}, cfg);
  }
}
