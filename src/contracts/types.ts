/**
 * FROZEN in Step 0. Do not edit without updating the contracts tests.
 * Data types are inferred from ./schemas.ts; service interfaces (SandboxRunner, ModelFactory,
 * BoardClient) are declared here and implemented by WT1 (Infra).
 */
import type { LanguageModel } from "ai";
import type { z } from "zod";
import type * as S from "./schemas.js";

// --- data -------------------------------------------------------------------------------------

export type RunId = z.infer<typeof S.RunIdSchema>;
export type RecordId = z.infer<typeof S.RecordIdSchema>;
export type RepoRef = z.infer<typeof S.RepoRefSchema>;
export type CodeLocation = z.infer<typeof S.CodeLocationSchema>;

export type DeepsecSeverity = z.infer<typeof S.DeepsecSeveritySchema>;
export type DeepsecConfidence = z.infer<typeof S.DeepsecConfidenceSchema>;
export type DeepsecFinding = z.infer<typeof S.DeepsecFindingSchema>;
export type DeepsecExport = z.infer<typeof S.DeepsecExportSchema>;

export type ThreatModel = z.infer<typeof S.ThreatModelSchema>;
export type HuntIntent = z.infer<typeof S.HuntIntentSchema>;
export type HuntIntentSource = z.infer<typeof S.HuntIntentSourceSchema>;
export type BoardFact = z.infer<typeof S.BoardFactSchema>;
export type BoardPrimitive = z.infer<typeof S.BoardPrimitiveSchema>;
export type StructuredClaim = z.infer<typeof S.StructuredClaimSchema>;
export type Repro = z.infer<typeof S.ReproSchema>;
export type CandidateBundle = z.infer<typeof S.CandidateBundleSchema>;
export type LintRuleId = z.infer<typeof S.LintRuleIdSchema>;
export type LintCheck = z.infer<typeof S.LintCheckSchema>;
export type LintResult = z.infer<typeof S.LintResultSchema>;
export type ExecRun = z.infer<typeof S.ExecRunSchema>;
export type ExecVerifyResult = z.infer<typeof S.ExecVerifyResultSchema>;
export type JudgeModelOutput = z.infer<typeof S.JudgeModelOutputSchema>;
export type JudgeVerdict = z.infer<typeof S.JudgeVerdictSchema>;
export type ApprovalOption = z.infer<typeof S.ApprovalOptionSchema>;
export type ApprovalDecision = z.infer<typeof S.ApprovalDecisionSchema>;
export type VerdictRecord = z.infer<typeof S.VerdictRecordSchema>;
export type RunEventType = z.infer<typeof S.RunEventTypeSchema>;
export type RunEvent = z.infer<typeof S.RunEventSchema>;

export type ModelRole = z.infer<typeof S.ModelRoleSchema>;
export type RoleModelConfig = z.infer<typeof S.RoleModelConfigSchema>;
export type ModelProviderConfig = z.infer<typeof S.ModelProviderConfigSchema>;
export type SandboxBackend = z.infer<typeof S.SandboxBackendSchema>;
export type SandboxConfig = z.infer<typeof S.SandboxConfigSchema>;
export type CapName = z.infer<typeof S.CapNameSchema>;
export type CapsConfig = z.infer<typeof S.CapsConfigSchema>;
export type BoardConfig = z.infer<typeof S.BoardConfigSchema>;
export type AppConfig = z.infer<typeof S.AppConfigSchema>;

// --- SandboxRunner (WT1: src/sandbox/docker.ts, src/sandbox/vercel.ts) --------------------------

export interface PrepareRepoInput {
  repo: RepoRef;
  /** Host path of a clean checkout at `repo.sha`. Never mounted into exec containers. */
  checkoutDir: string;
  /** Phase A only: install deps with scripts disabled (`npm ci --ignore-scripts`). */
  install: "npm-ci-ignore-scripts" | "none";
}

/** Serializable handle; safe to return from one "use step" and pass to another. */
export interface PreparedRepo {
  backend: SandboxBackend;
  repo: RepoRef;
  /** docker: image tag (`bp-repo-<runId>-<sha12>`); vercel: snapshot id. */
  handle: string;
  /** Absolute path of the repo inside the sandbox (e.g. `/repo`). */
  workdir: string;
}

export interface ExecRequest {
  /** `sh -c` command, cwd = workdir. */
  command: string;
  /** Written under /tmp/bp-repro before the command runs. Paths are repo-relative style. */
  files?: { path: string; content: string }[];
  /** Defaults to SandboxConfig.timeoutMs (30s). */
  timeoutMs?: number;
}

export interface ExecResult {
  /** null when killed (timeout) before exit. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Either stream hit outputCapBytes. */
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

/**
 * Two-phase sandbox. Phase A (`prepareRepo`) may use the network for dependency install only.
 * Phase B (`exec`) runs every Worker/Verifier command in a fresh, network-less, throwaway sandbox
 * and always cleans it up. Implementations must never mount the Docker socket, host secrets,
 * or the key file.
 */
export interface SandboxRunner {
  readonly backend: SandboxBackend;
  prepareRepo(input: PrepareRepoInput): Promise<PreparedRepo>;
  exec(prepared: PreparedRepo, request: ExecRequest): Promise<ExecResult>;
  /** Removes the Phase A artifact (image/snapshot). Idempotent. */
  dispose(prepared: PreparedRepo): Promise<void>;
}

// --- ModelFactory (WT1: src/models/opencode-go.ts, src/models/gateway.ts) -----------------------

export interface ModelCallSettings {
  /** Pass to generateText/streamText as `providerOptions`. (Savant/responses: `{ openai: { store: false } }`.) */
  providerOptions: Record<string, Record<string, unknown>>;
  maxRetries: number;
}

/**
 * Builds AI SDK models from plain config. Construct it INSIDE each "use step" from
 * `ModelProviderConfig` (never pass a live factory or model across a step boundary).
 * Rules every caller relies on: never combine tools and JSON output in one request; tool
 * results are strings; retry with backoff on 429 and on empty text.
 */
export interface ModelFactory {
  readonly kind: ModelProviderConfig["kind"];
  /** `sessionId` becomes the OpenCode Go `x-opencode-session` header (stable per conversation). */
  model(role: ModelRole, opts?: { sessionId?: string }): LanguageModel;
  settings(role: ModelRole): ModelCallSettings;
  roleConfig(role: ModelRole): RoleModelConfig;
}

// --- BoardClient (WT1: src/board/) -----------------------------------------------------------

export type BoardCollection = "intents" | "facts" | "primitives" | "candidates" | "verdicts";

export interface BoardRecordMap {
  intents: HuntIntent;
  facts: BoardFact;
  primitives: BoardPrimitive;
  candidates: CandidateBundle;
  verdicts: VerdictRecord;
}

export interface PutResult<T> {
  /** false = replay of an earlier write with the same idempotency key; nothing was changed. */
  created: boolean;
  /** The stored record (the first one written for this key). */
  record: T;
}

export interface CapResult {
  allowed: boolean;
  /** Counter value after the call (unchanged when not allowed). */
  value: number;
  max: number;
}

/**
 * Redis-backed shared run state. Keys: `bp:<runId>:<collection>` (hash id -> JSON),
 * `bp:<runId>:events` (stream), `bp:<runId>:idem:<idempotencyKey>`, `bp:<runId>:cap:<name>[:<scope>]`.
 * `put` is atomic (Lua): one write + one event per idempotency key, replays return the first record.
 * `incrCap` is atomic (Lua): never overshoots `max`; rejected increments leave the counter as is.
 */
export interface BoardClient {
  readonly runId: RunId;
  put<C extends BoardCollection>(collection: C, record: BoardRecordMap[C], idempotencyKey: string): Promise<PutResult<BoardRecordMap[C]>>;
  get<C extends BoardCollection>(collection: C, id: RecordId): Promise<BoardRecordMap[C] | null>;
  list<C extends BoardCollection>(collection: C): Promise<BoardRecordMap[C][]>;
  /** Partial update of an intent's status (claim/done/drop); atomic compare-and-set on `from`. */
  setIntentStatus(id: RecordId, from: HuntIntent["status"], to: HuntIntent["status"]): Promise<boolean>;
  appendEvent(event: RunEvent): Promise<string>;
  /** Reads events after a stream id (`"0"` for all); used by the live web board. */
  readEvents(afterId: string, count?: number): Promise<{ id: string; event: RunEvent }[]>;
  incrCap(cap: CapName, delta: number, scope?: string): Promise<CapResult>;
  close(): Promise<void>;
}
