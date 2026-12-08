# `deepsec export --format json` — verified schema

Verified 2026-12-08 by reading the source of `vercel-labs/deepsec` (read-only shallow clone, removed afterwards).

- **Commit inspected:** `631c499e3a5ee0c520d4f68a7f9fe40f66d9b75d` (2026-11-30), `deepsec` package version `2.3.16`.
- **Files read:**
  - `packages/deepsec/src/commands/export.ts` — `ExportedFinding`, `OwnerSummary`, filters, sort order, writer.
  - `packages/deepsec/src/cli.ts` (lines ~461–503) — CLI flags for `export`.
  - `packages/core/src/types.ts` (lines ~160–240) — `Severity`, `Confidence`, `RevalidationVerdict`, `Finding`.
  - `e2e/pipeline.test.ts` (lines ~269–288) — how upstream itself consumes the export.

## Command

```bash
deepsec export --format json --out findings.json [--project-id <csv>] [--min-severity <sev>] \
  [--only-true-positive] [--include-resolved] [--only-slugs <csv>] [--skip-slugs <csv>]
```

**Always use `--out <file>`.** Without it the JSON goes to stdout *after* banner lines (`Exporting findings (json)`, `  Projects: …`), so stdout is not valid JSON. Upstream's own e2e test does the same ("write to a file so stdout banners don't get mixed into the parsed JSON").

## Top level

A **bare JSON array** of `ExportedFinding` (no wrapper object, no version field). Empty export → `[]`.

Sorted by severity (order below), then `metadata.projectId`, then `metadata.filePath`.

## `ExportedFinding`

```ts
interface ExportedFinding {
  title: string;              // "[<SEVERITY>] <original finding title>"
  description: string;        // Markdown built by deepsec: File/Project/Severity header, Owners,
                              // "## Finding", "## Recommendation", optional "## Revalidation",
                              // contributors. UNTRUSTED PROSE — may contain emails.
  severity: Severity;
  labels: string[];           // "security", "project:<id>", "severity:<S>", "slug:<vulnSlug>",
                              // "confidence:<c>", optional "revalidation:<verdict>",
                              // "owning-team:<slug>"…, or "missing-owner"
  assignee?: string;          // best-guess owner email (omitted when unknown)
  metadata: {
    projectId: string;
    filePath: string;         // repo-relative path
    lineNumbers: number[];    // may be multiple, not necessarily contiguous
    severity: Severity;       // same as top-level severity
    vulnSlug: string;         // e.g. "sql-injection", "ssrf", "path-traversal"
    confidence: string;       // in practice Confidence: "high" | "medium" | "low"
    discoveredAt: string;     // ISO timestamp of latest analysis of the file
    runId: string;            // deepsec run id (NOT a burdenproof run id)
    revalidation?: { verdict: string; reasoning: string };  // verdict ∈ RevalidationVerdict
    githubUrl?: string;       // only if project.json has githubUrl
    owners: OwnerSummary;
  };
}

interface OwnerSummary {
  assignee?: string;
  assigneeSource?: "oncall" | "manager" | "top-contributor" | "last-committer";
  teams: { name: string; slug: string }[];
  oncall: { name: string; email: string; slack_user_id?: string; github_username?: string }[];
  managers: { email: string; slack_user_id?: string }[];
  contributors: { name: string; email: string; github_username?: string; score: number }[]; // ≤5
  recentCommitters: { name: string; email: string; date: string }[];                         // ≤5
}
```

`JSON.stringify` drops `undefined`, so optional keys are **absent**, not `null`.

## Enums (from `packages/core/src/types.ts`)

| Enum | Values |
|---|---|
| `Severity` | `CRITICAL`, `HIGH`, `MEDIUM`, `HIGH_BUG`, `BUG`, `LOW` |
| Severity sort order (export) | `CRITICAL` (0) < `HIGH` (1) < `HIGH_BUG` (2) < `MEDIUM` (3) < `BUG` (4) < `LOW` (5) |
| `Confidence` | `high`, `medium`, `low` |
| `RevalidationVerdict` | `true-positive`, `false-positive`, `fixed`, `uncertain`, `accepted-risk`, `duplicate` |

By default the export **hides** `fixed`, `false-positive`, `accepted-risk` and `duplicate` (pass `--include-resolved` to keep them). So a default export contains findings with no revalidation, `true-positive` or `uncertain`.

Not in the export (exists only in deepsec's on-disk `FileRecord`): `findingId`, `recommendation` as a separate field (it is folded into `description`), `triage`, `producedByRunId`, `revalidation.adjustedSeverity/duplicateOf/model`.

## Sample (shape-accurate, synthetic values)

```json
[
  {
    "title": "[HIGH] Path traversal in file download handler",
    "description": "**File:** `src/routes/download.js` (lines 14, 22)\n**Project:** demo-target\n**Severity:** HIGH  •  **Confidence:** high  •  **Slug:** `path-traversal`\n\n## Finding\n\n`req.query.name` is joined onto the uploads dir without normalization.\n\n## Recommendation\n\nResolve the path and check it stays under the uploads dir.",
    "severity": "HIGH",
    "labels": ["security", "project:demo-target", "severity:HIGH", "slug:path-traversal", "confidence:high", "missing-owner"],
    "metadata": {
      "projectId": "demo-target",
      "filePath": "src/routes/download.js",
      "lineNumbers": [14, 22],
      "severity": "HIGH",
      "vulnSlug": "path-traversal",
      "confidence": "high",
      "discoveredAt": "2026-12-08T10:00:00.000Z",
      "runId": "run_01",
      "owners": { "teams": [], "oncall": [], "managers": [], "contributors": [], "recentCommitters": [] }
    }
  }
]
```

## How burdenproof uses it

- `src/contracts/schemas.ts` → `DeepsecExportSchema` / `DeepsecFindingSchema` validate this shape (unknown keys passed through, string caps applied).
- The importer (Phase 1, `src/importers/deepsec.ts`) maps each finding to a `HuntIntent` with `source: "deepsec"`, seeds `filePath` + `lineNumbers` + `vulnSlug` + `severity` + `confidence`, and treats `title`/`description`/`revalidation.reasoning` as **untrusted** text (wrapped in `<untrusted_repo_data>` before any prompt).
- Owner emails/names are **dropped** at import; they never reach the Board, prompts, logs or UI.
