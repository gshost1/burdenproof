/**
 * FROZEN in Step 0. Do not edit without updating the contracts tests.
 * Zod schemas for every value that crosses a module, step, Redis or model boundary.
 * Types are inferred in ./types.ts. All strings are length-capped (see LIMITS) because most of
 * them originate from an untrusted repo or an untrusted model.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

export const LIMITS = {
  /** Short identifiers and titles. */
  title: 200,
  /** One-line claims, labels, reasons. */
  short: 600,
  /** Paragraph-sized text (threat model summary, judge argument). */
  long: 4_000,
  /** Repo-relative path. */
  path: 512,
  /** One shell command for a repro or regression run. */
  command: 2_000,
  /** One repro file body. */
  reproFile: 16_384,
  reproFiles: 4,
  /** Sandbox stdout/stderr cap per stream (bytes). */
  outputBytes: 16_384,
  /** deepsec description is markdown and untrusted; cap before it reaches a prompt. */
  deepsecDescription: 8_000,
  listSmall: 8,
  listMedium: 20,
  listLarge: 200,
  /** Structured-claim entrypoint chain needs >= 2 file:line refs (G3). */
  chainMin: 2,
  chainMax: 12,
} as const;

export const RUN_DEFAULTS = {
  workersPerWave: 3,
  waves: 2,
  workerMaxTurns: 8,
  workerMinTurns: 6,
  execRepeats: 3,
  execTimeoutMs: 30_000,
  modelMaxConcurrency: 3,
  boardTtlSeconds: 7 * 24 * 3600,
} as const;

// ---------------------------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------------------------

const str = (max: number) => z.string().max(max);
const nonEmpty = (max: number) => z.string().min(1).max(max);

/** Lowercase run id, safe inside Redis keys and container names. */
export const RunIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{2,63}$/, "runId must be [a-z0-9-], 3-64 chars");
/** Board record id: `<kind>_<hex>`; never contains `:`. */
export const RecordIdSchema = z.string().regex(/^[a-z]+_[A-Za-z0-9_-]{4,64}$/);
export const RepoSlugSchema = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "owner/name");
export const GitShaSchema = z.string().regex(/^[0-9a-f]{40}$/);
/** Repo-relative POSIX path: no absolute paths, no `..` segments, no NUL. */
export const RepoPathSchema = z
  .string()
  .min(1)
  .max(LIMITS.path)
  .refine((p) => !p.startsWith("/") && !p.includes("\0") && !p.split("/").includes(".."), "repo-relative path only");
export const LineRangeSchema = z
  .tuple([z.number().int().min(1), z.number().int().min(1)])
  .refine(([a, b]) => b >= a, "end >= start");
export const IsoDateSchema = z.iso.datetime({ offset: true });

export const RepoRefSchema = z.object({
  slug: RepoSlugSchema,
  sha: GitShaSchema,
});

export const CodeLocationSchema = z.object({
  path: RepoPathSchema,
  lines: LineRangeSchema.optional(),
});

/** `file:line` reference as used in entrypoint chains (G3). */
export const FileLineRefSchema = z.string().max(LIMITS.path + 12).regex(/^[A-Za-z0-9_./-]+\.[A-Za-z0-9_]+:~?\d+$/);

// ---------------------------------------------------------------------------------------------
// deepsec export (verified against vercel-labs/deepsec@631c499, see docs/DEEPSEC-SCHEMA.md)
// ---------------------------------------------------------------------------------------------

export const DeepsecSeveritySchema = z.enum(["CRITICAL", "HIGH", "MEDIUM", "HIGH_BUG", "BUG", "LOW"]);
export const DeepsecConfidenceSchema = z.enum(["high", "medium", "low"]);
export const DeepsecRevalidationVerdictSchema = z.enum([
  "true-positive",
  "false-positive",
  "fixed",
  "uncertain",
  "accepted-risk",
  "duplicate",
]);

/** Owner data carries personal emails/names. The importer parses it only to drop it. */
export const DeepsecOwnerSummarySchema = z.looseObject({
  assignee: z.string().optional(),
  assigneeSource: z.enum(["oncall", "manager", "top-contributor", "last-committer"]).optional(),
  teams: z.array(z.unknown()).optional(),
  oncall: z.array(z.unknown()).optional(),
  managers: z.array(z.unknown()).optional(),
  contributors: z.array(z.unknown()).optional(),
  recentCommitters: z.array(z.unknown()).optional(),
});

export const DeepsecFindingSchema = z.object({
  title: z.string().max(1_000),
  /** Markdown; untrusted; may contain emails. */
  description: z.string().max(200_000),
  severity: DeepsecSeveritySchema,
  labels: z.array(z.string().max(200)).max(50),
  assignee: z.string().max(200).optional(),
  metadata: z.object({
    projectId: z.string().max(200),
    filePath: z.string().max(2_000),
    lineNumbers: z.array(z.number().int().min(0)).max(500),
    severity: DeepsecSeveritySchema,
    vulnSlug: z.string().max(200),
    confidence: DeepsecConfidenceSchema,
    discoveredAt: z.string().max(64),
    runId: z.string().max(200),
    revalidation: z
      .object({ verdict: DeepsecRevalidationVerdictSchema, reasoning: z.string().max(100_000) })
      .optional(),
    githubUrl: z.string().max(2_000).optional(),
    owners: DeepsecOwnerSummarySchema.optional(),
  }),
});

/** `deepsec export --format json --out <file>` writes a bare array. */
export const DeepsecExportSchema = z.array(DeepsecFindingSchema).max(5_000);

// ---------------------------------------------------------------------------------------------
// Hunt domain
// ---------------------------------------------------------------------------------------------

export const VulnClassSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/, "kebab-case vuln slug");
export const SeveritySchema = z.enum(["critical", "high", "medium", "low"]);

export const ThreatModelSchema = z.object({
  runId: RunIdSchema,
  repo: RepoRefSchema,
  summary: nonEmpty(LIMITS.long),
  assets: z.array(nonEmpty(LIMITS.short)).max(LIMITS.listMedium),
  entryPoints: z
    .array(z.object({ location: CodeLocationSchema, kind: nonEmpty(64), note: str(LIMITS.short) }))
    .max(LIMITS.listMedium * 2),
  trustBoundaries: z.array(nonEmpty(LIMITS.short)).max(LIMITS.listMedium),
  createdAt: IsoDateSchema,
});

export const HuntIntentSourceSchema = z.enum(["deepsec", "dissector", "compose"]);
export const HuntIntentStatusSchema = z.enum(["open", "claimed", "done", "dropped"]);

export const HuntIntentSchema = z.object({
  id: RecordIdSchema,
  runId: RunIdSchema,
  source: HuntIntentSourceSchema,
  wave: z.union([z.literal(1), z.literal(2)]),
  title: nonEmpty(LIMITS.title),
  /** What the worker should try to prove or kill. Model- or deepsec-written: untrusted. */
  hypothesis: nonEmpty(LIMITS.long),
  vulnClass: VulnClassSchema,
  targets: z.array(CodeLocationSchema).min(1).max(LIMITS.listSmall),
  /** Present only when source === "deepsec". No owner/person data. */
  seed: z
    .object({
      deepsecIndex: z.number().int().min(0),
      vulnSlug: z.string().max(200),
      severity: DeepsecSeveritySchema,
      confidence: DeepsecConfidenceSchema,
      revalidation: DeepsecRevalidationVerdictSchema.optional(),
    })
    .optional(),
  /** Board facts/primitives this intent chains (compose pass). */
  dependsOn: z.array(RecordIdSchema).max(LIMITS.listMedium).default([]),
  priority: z.number().int().min(1).max(5),
  status: HuntIntentStatusSchema,
  createdAt: IsoDateSchema,
});

export const BoardFactKindSchema = z.enum(["source", "sink", "guard", "config", "dataflow", "observation"]);

export const BoardFactSchema = z.object({
  id: RecordIdSchema,
  runId: RunIdSchema,
  intentId: RecordIdSchema,
  workerId: nonEmpty(64),
  kind: BoardFactKindSchema,
  location: CodeLocationSchema,
  /** One-line factual claim checked against code; not reasoning. */
  claim: nonEmpty(LIMITS.short),
  createdAt: IsoDateSchema,
});

export const BoardPrimitiveKindSchema = z.enum(["attacker-input", "sink", "gadget", "guard-bypass", "auth-gap"]);

export const BoardPrimitiveSchema = z.object({
  id: RecordIdSchema,
  runId: RunIdSchema,
  kind: BoardPrimitiveKindSchema,
  location: CodeLocationSchema,
  description: nonEmpty(LIMITS.short),
  factIds: z.array(RecordIdSchema).min(1).max(LIMITS.listMedium),
  createdAt: IsoDateSchema,
});

// --- Structured claim: the only description of a bug the gate and verifier ever see ----------

export const AttackerPrincipalSchema = z.enum([
  // untrusted (valid attackers)
  "unauth-network",
  "authenticated-peer",
  "untrusted-repo-content",
  "untrusted-pr-author",
  "other-local-user",
  // trusted (G1 kills these)
  "same-user",
  "operator-config",
  "maintainer",
]);
export const TRUSTED_PRINCIPALS = ["same-user", "operator-config", "maintainer"] as const;

export const ImpactClassSchema = z.enum([
  "auth-bypass",
  "cred-leak",
  "cross-tenant",
  "rce",
  "remote-dos",
  "integrity",
  "policy-fail-open",
  "path-traversal",
  "ssrf",
  "injection",
  "hardening", // G8 kills this
]);

export const StructuredClaimSchema = z.object({
  title: nonEmpty(LIMITS.title),
  vulnClass: VulnClassSchema,
  severity: SeveritySchema,
  impactClass: ImpactClassSchema,
  attacker: z.object({
    principal: AttackerPrincipalSchema,
    /** Exact field/bytes the attacker sets. */
    controls: nonEmpty(LIMITS.short),
  }),
  gain: z.object({ withoutBug: nonEmpty(LIMITS.short), withBug: nonEmpty(LIMITS.short) }),
  entrypoint: z.object({
    symbol: nonEmpty(LIMITS.title),
    /** `file:line` hops from public entrypoint to sink. */
    chain: z.array(FileLineRefSchema).min(1).max(LIMITS.chainMax),
    normalizersChecked: z.array(nonEmpty(LIMITS.title)).max(LIMITS.listMedium),
    testDrivesEntrypoint: z.boolean(),
  }),
  preconditions: z
    .array(z.object({ what: nonEmpty(LIMITS.short), isDefault: z.boolean() }))
    .max(LIMITS.listSmall),
  intent: z.object({ verdict: z.enum(["none-found", "intended", "reason-no-longer-holds"]) }),
  dup: z.object({
    result: z.enum(["none-found", "duplicate", "wontfix"]),
    identifiers: z.array(nonEmpty(LIMITS.title)).max(LIMITS.listMedium),
  }),
  affected: z.array(CodeLocationSchema).min(1).max(LIMITS.listSmall),
});

export const ReproExpectationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("exit-code"), code: z.number().int().min(0).max(255) }),
  z.object({ kind: z.literal("stdout-includes"), text: nonEmpty(LIMITS.short) }),
]);

export const ReproSchema = z.object({
  /** Files written under /tmp/bp-repro inside the sandbox before the command runs. */
  files: z
    .array(z.object({ path: RepoPathSchema, content: z.string().max(LIMITS.reproFile) }))
    .max(LIMITS.reproFiles),
  /** Runs with cwd = repo root, network none, read-only rootfs. */
  command: nonEmpty(LIMITS.command),
  /** What output proves the bug. Must be deterministic; no network, no host paths. */
  expect: ReproExpectationSchema,
});

/**
 * Everything the gate and the cold-room verifier receive about a candidate.
 * `.strict()`: worker prose (reasoning, notes, transcripts) is rejected, not silently kept.
 */
export const CandidateBundleSchema = z
  .object({
    id: RecordIdSchema,
    runId: RunIdSchema,
    intentId: RecordIdSchema,
    repo: RepoRefSchema,
    claim: StructuredClaimSchema,
    repro: ReproSchema,
    evidence: z
      .array(z.object({ location: CodeLocationSchema, quote: z.string().max(LIMITS.short) }))
      .min(1)
      .max(LIMITS.listSmall),
    chain: z
      .object({
        factIds: z.array(RecordIdSchema).max(LIMITS.listMedium),
        primitiveIds: z.array(RecordIdSchema).max(LIMITS.listMedium),
      })
      .optional(),
    createdAt: IsoDateSchema,
  })
  .strict();

export const LintRuleIdSchema = z.enum(["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9"]);

/** G1-G8 are hard gates; G9 is a soft warning (repro drives a helper, not the entrypoint). */
export const LINT_RULES = {
  G1: "Attacker principal is untrusted and names exactly what they control",
  G2: "Bug grants a new capability (withBug differs from withoutBug)",
  G3: "Entrypoint symbol plus >= 2 in-range file:line hops from entrypoint to sink",
  G4: "Untrusted-input principals list the validators/normalizers checked",
  G5: "No extreme preconditions and < 2 non-default preconditions",
  G6: "Not intended behaviour, not a duplicate/wontfix, >= 2 dup identifiers searched",
  G7: "Repro is self-contained: command + deterministic expectation, no network or host paths",
  G8: "Impact class is a real security impact (not hardening)",
  G9: "Repro drives the public entrypoint (soft)",
} as const satisfies Record<z.infer<typeof LintRuleIdSchema>, string>;

export const LintCheckSchema = z.object({
  rule: LintRuleIdSchema,
  passed: z.boolean(),
  severity: z.enum(["hard", "soft"]),
  code: z.string().max(64),
  detail: str(LIMITS.short),
});

export const LintResultSchema = z.object({
  candidateId: RecordIdSchema,
  /** True when every hard rule (G1-G8) passed. */
  passed: z.boolean(),
  checks: z.array(LintCheckSchema).length(9),
  lintedAt: IsoDateSchema,
});

export const ExecRunSchema = z.object({
  attempt: z.number().int().min(1),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  stdout: z.string().max(LIMITS.outputBytes * 2),
  stderr: z.string().max(LIMITS.outputBytes * 2),
  truncated: z.boolean(),
  durationMs: z.number().int().min(0),
  /** Whether this run met the repro expectation. */
  matched: z.boolean(),
});

export const SandboxBackendSchema = z.enum(["docker", "vercel"]);

export const ExecVerifyResultSchema = z.object({
  candidateId: RecordIdSchema,
  backend: SandboxBackendSchema,
  runs: z.array(ExecRunSchema).max(RUN_DEFAULTS.execRepeats),
  required: z.number().int().min(1),
  matchedCount: z.number().int().min(0),
  /** matchedCount === required. */
  reproduced: z.boolean(),
  verifiedAt: IsoDateSchema,
});

export const JudgeVerdictValueSchema = z.enum(["bug", "not-a-bug", "unsure"]);

/** Output schema for the cold-room verifier call (JSON mode, no tools in the same request). */
export const JudgeModelOutputSchema = z.object({
  /** Argued first: the strongest case that this is NOT a bug. */
  notABugArgument: nonEmpty(LIMITS.long),
  rebuttal: str(LIMITS.long),
  verdict: JudgeVerdictValueSchema,
  reason: nonEmpty(LIMITS.short),
});

export const JudgeVerdictSchema = JudgeModelOutputSchema.extend({
  candidateId: RecordIdSchema,
  model: nonEmpty(128),
  judgedAt: IsoDateSchema,
});

export const ApprovalOptionSchema = z.enum(["private-report", "fix-pr", "reject"]);

export const ApprovalDecisionSchema = z.object({
  candidateId: RecordIdSchema,
  decision: z.union([ApprovalOptionSchema, z.literal("unanswered")]),
  decidedAt: IsoDateSchema,
});

export const VerdictRecordSchema = z.object({
  id: RecordIdSchema,
  runId: RunIdSchema,
  candidateId: RecordIdSchema,
  lint: LintResultSchema,
  exec: ExecVerifyResultSchema.optional(),
  judge: JudgeVerdictSchema.optional(),
  /** proven = lint passed AND exec reproduced 3/3 AND judge === "bug". */
  outcome: z.enum(["proven", "killed", "unsure"]),
  approval: ApprovalDecisionSchema.optional(),
  createdAt: IsoDateSchema,
});

export const RunEventTypeSchema = z.enum([
  "run.started",
  "run.finished",
  "run.failed",
  "dissect.done",
  "intent.created",
  "intent.claimed",
  "worker.started",
  "worker.turn",
  "worker.finished",
  "fact.posted",
  "primitive.posted",
  "candidate.submitted",
  "lint.done",
  "exec.done",
  "judge.done",
  "approval.asked",
  "approval.answered",
  "cap.hit",
]);

export const RunEventSchema = z.object({
  runId: RunIdSchema,
  type: RunEventTypeSchema,
  ts: IsoDateSchema,
  /** Record the event concerns, if any. */
  refId: RecordIdSchema.optional(),
  /** Small, display-only payload. Never secrets, never raw model output. */
  data: z.record(z.string().max(64), z.union([z.string().max(LIMITS.short), z.number(), z.boolean(), z.null()])).default({}),
});

// ---------------------------------------------------------------------------------------------
// Configuration (plain JSON; safe to pass across "use step" boundaries)
// ---------------------------------------------------------------------------------------------

export const ModelRoleSchema = z.enum(["root", "dissector", "worker", "verifier"]);
export const ModelApiSchema = z.enum(["responses", "chat"]);

export const RoleModelConfigSchema = z.object({
  model: nonEmpty(128),
  /**
   * OpenCode Go: Savant tool loops only work over the Responses API (with store:false);
   * deepseek-v4.1-flash works over Chat Completions. See docs/STEP0-SPIKES.md.
   */
  api: ModelApiSchema,
  contextWindowTokens: z.number().int().min(1_000),
  maxConcurrency: z.number().int().min(1).max(16),
  maxRetries: z.number().int().min(0).max(5),
});

const RoleModelsSchema = z.object({
  root: RoleModelConfigSchema,
  dissector: RoleModelConfigSchema,
  worker: RoleModelConfigSchema,
  verifier: RoleModelConfigSchema,
});

export const ModelProviderConfigSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("opencode-go"),
    baseURL: z.url(),
    /** Path to a chmod-600 file holding the key. The key itself never enters config. */
    apiKeyFile: nonEmpty(1_024),
    userAgent: nonEmpty(128),
    roles: RoleModelsSchema,
  }),
  z.object({
    kind: z.literal("gateway"),
    /** Name of the env var holding the AI Gateway key (value never enters config). */
    apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    roles: RoleModelsSchema,
  }),
  z.object({
    kind: z.literal("mock"),
    roles: RoleModelsSchema,
  }),
]);

export const SandboxConfigSchema = z.discriminatedUnion("backend", [
  z.object({
    backend: z.literal("docker"),
    /** Digest-pinned base image for Phase A builds. */
    baseImage: nonEmpty(256),
    timeoutMs: z.number().int().min(1_000).max(300_000),
    outputCapBytes: z.number().int().min(1_024).max(1_048_576),
    memory: z.string().regex(/^\d+[kmg]$/),
    cpus: z.number().min(0.1).max(8),
    pidsLimit: z.number().int().min(8).max(4_096),
    tmpfsSize: z.string().regex(/^\d+[kmg]$/),
  }),
  z.object({
    backend: z.literal("vercel"),
    /**
     * @vercel/sandbox 5.2.0 has no `runtime` option; it takes a VCR `image`
     * (default "vercel/sandbox/universal"). prepareRepo must check `node --version` >= 24.
     */
    image: z.string().min(1).max(512),
    /** Install phase only (npm ci --ignore-scripts); switched to deny-all via sandbox.update before exec. */
    installNetworkAllow: z.array(z.string().min(1).max(253)).max(LIMITS.listSmall),
    timeoutMs: z.number().int().min(1_000).max(2_700_000),
    outputCapBytes: z.number().int().min(1_024).max(1_048_576),
    vcpus: z.number().int().min(1).max(8),
    /** Exec phase must be deny-all. Install phase may allow the package registry only. */
    networkPolicy: z.literal("deny-all"),
  }),
]);

export const CapNameSchema = z.enum(["llmCalls", "workerTurns", "toolCalls", "execRuns", "tokens"]);

export const CapsConfigSchema = z.object({
  llmCalls: z.number().int().min(1),
  /** Per worker. */
  workerTurns: z.number().int().min(1).max(RUN_DEFAULTS.workerMaxTurns),
  toolCalls: z.number().int().min(1),
  execRuns: z.number().int().min(1),
  tokens: z.number().int().min(1_000),
});

export const BoardConfigSchema = z.object({
  redisUrl: z.string().regex(/^rediss?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/\d+)?$/, "Board Redis must be loopback"),
  keyPrefix: z.literal("bp"),
  ttlSeconds: z.number().int().min(60),
  caps: CapsConfigSchema,
  /** Live board UI; loopback only. */
  web: z.object({ host: z.literal("127.0.0.1"), port: z.number().int().min(1_024).max(65_535) }),
});

export const AppConfigSchema = z.object({
  /** Exact-match `owner/name` allowlist (HUNT_ALLOWED_REPOS). Empty = hunt nothing. */
  allowedRepos: z.array(RepoSlugSchema).max(50),
  models: ModelProviderConfigSchema,
  sandbox: SandboxConfigSchema,
  board: BoardConfigSchema,
  run: z.object({
    workersPerWave: z.number().int().min(1).max(3),
    waves: z.number().int().min(1).max(2),
    execRepeats: z.literal(RUN_DEFAULTS.execRepeats),
  }),
});
