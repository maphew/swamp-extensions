/**
 * Agent task dispatch behavior.
 *
 * Replaces the shell dispatch cluster that used to live in a swamp repo's
 * `.kilo/agents/` directory (`ready-queue.sh`, `run-task.sh`, `bd-sweep.sh`):
 *
 *   - `filterQueue` reads the `bd ready` queue, drops work a human must unblock,
 *     checks each remaining issue is not already covered by a local or remote
 *     branch, and writes a typed `manifest` resource of dispatch candidates.
 *   - `dispatch` runs one headless agent on one task in a target checkout:
 *     it branches from the base branch, launches the agent inside the target
 *     repo (loading that repo's own `AGENTS.md`), and expects the agent to
 *     commit, push, and land the change onto the base branch (a PR only when
 *     the task prompt explicitly asks for one).
 *   - `sweep` fans out over a manifest's candidates with a single method call,
 *     so one behavior lock covers the whole sweep instead of one lock per
 *     issue.
 *
 * A dispatched agent gets a distinct `BEADS_ACTOR` (`<agent>-<branch>`) so
 * concurrent runs cannot silently double-claim a bead, mirroring the old
 * `run-task.sh` guarantee.
 *
 *   - `run` is the runner primitive: given a prompt, a checkout and an agent,
 *     it builds that agent's invocation and runs it, capturing stdout, stderr
 *     and the exit code. It does no git work and makes no plan — it is the one
 *     authority on *how* a headless agent is launched, so every caller that
 *     needs an agent (this behavior's `dispatch`/`sweep`, `@maphew/pr-sweep`'s
 *     review batches, or a foreman agent's ad-hoc work) gets identical
 *     invocations instead of a copy of the same switch statement.
 *
 * `git` and `bd` are subprocess dependencies, exactly as in `@maphew/bd` and
 * `@maphew/handoff`. `dispatch` and `sweep` use no cross-behavior `runModel`,
 * so the behavior is portable to any Git checkout and any beads repository;
 * `run` is callable on its own by another extension, which does declare this
 * one under `dependencies`.
 *
 * `timeoutSeconds` on `run`/`dispatch`/`sweep` bounds the agent process with a
 * wall-clock ceiling (0, the default, disables it). When the ceiling is hit
 * the agent process is killed and the result records `timedOut: true` with a
 * non-zero exit code, so a runaway session cannot hold a dispatch forever.
 *
 * @module
 */

import { z } from "npm:zod@4";

// ---------- schemas ---------------------------------------------------------

/** A supported headless agent binary. */
export type Agent = "claude" | "codex" | "opencode" | "kilo" | "pi";

const AgentSchema = z.enum(["claude", "codex", "opencode", "kilo", "pi"]);

/** One dispatchable issue: where to work, what branch, which agent, what task. */
export interface Candidate {
  /** Bead id, e.g. myswamp-xcy. */
  id: string;
  /** Issue title. */
  title: string;
  /** Priority 0-4. */
  priority: number;
  /** bd issue type (task, bug, feature, ...). */
  issueType: string;
  /** Local checkout the agent runs in. */
  workdir: string;
  /** Feature branch the agent creates. */
  branch: string;
  /** Base branch to branch from. */
  base: string;
  /** Headless agent to run. */
  agent: Agent;
  /** Model for the agent, in provider/model form; empty uses the agent default. */
  model: string;
  /** Free-form task prompt for the agent. */
  task: string;
}

const CandidateSchema = z.object({
  id: z.string().describe("Bead id, e.g. myswamp-xcy"),
  title: z.string().describe("Issue title"),
  priority: z.number().int().min(0).max(4).describe("Priority (0-4)"),
  issueType: z.string().describe("bd issue type (task, bug, feature, ...)"),
  workdir: z.string().describe("Local checkout the agent runs in"),
  branch: z.string().describe("Feature branch the agent creates"),
  base: z.string().describe("Base branch to branch from"),
  agent: AgentSchema.describe("Headless agent to run"),
  model: z.string().default("").describe(
    "Model for the agent in provider/model form; empty uses the agent's default",
  ),
  task: z.string().describe("Free-form task prompt for the agent"),
});

/** An issue dropped from the queue, with the reason it was dropped. */
export interface Dropped {
  /** Bead id. */
  id: string;
  /** Why the issue was not dispatched. */
  reason: string;
}

const DroppedSchema = z.object({
  id: z.string().describe("Bead id"),
  reason: z.string().describe("Why the issue was not dispatched"),
});

/** The filtered ready queue and the disposition of the issues that were read. */
export interface Manifest {
  /** ISO-8601 timestamp of the filter run. */
  generatedAt: string;
  /** Base branch recorded on every candidate. */
  base: string;
  /** Default agent recorded on every candidate. */
  agent: Agent;
  /** Issues ready to dispatch. */
  candidates: Candidate[];
  /** Issues skipped as blocked, covered, or non-implementation. */
  dropped: Dropped[];
  /** Issue ids with no workdir mapping (silently un-dispatchable). */
  unmapped: string[];
  /** True when the bd ready probe hit its read ceiling. */
  truncated: boolean;
}

const ManifestSchema = z.object({
  generatedAt: z.string().describe("ISO-8601 timestamp of the filter run"),
  base: z.string().describe("Base branch recorded on every candidate"),
  agent: AgentSchema.describe("Default agent recorded on every candidate"),
  candidates: z.array(CandidateSchema).describe("Issues ready to dispatch"),
  dropped: z.array(DroppedSchema).describe(
    "Issues skipped as blocked, covered, or non-implementation",
  ),
  unmapped: z.array(z.string()).describe(
    "Issue ids with no workdir mapping (silently un-dispatchable)",
  ),
  truncated: z.boolean().describe(
    "True when the bd ready probe hit its read ceiling",
  ),
});

/** The outcome of one agent dispatch. */
interface DispatchResult {
  /** Bead id when known, else null. */
  issueId: string | null;
  /** Checkout the agent ran in. */
  workdir: string;
  /** Feature branch the agent created. */
  branch: string;
  /** Base branch the feature branch was cut from. */
  base: string;
  /** Headless agent that was run. */
  agent: Agent;
  /** Model passed to the agent, or empty when it used its default. */
  model: string;
  /** BEADS_ACTOR exported to the agent for double-claim protection. */
  actor: string;
  /** ISO-8601 start timestamp. */
  startedAt: string;
  /** ISO-8601 finish timestamp. */
  finishedAt: string;
  /** Wall-clock duration in milliseconds. */
  durationMs: number;
  /** Agent exit code. */
  exitCode: number;
  /** True when the agent exited zero. */
  success: boolean;
  /** True when the agent was killed for exceeding timeoutSeconds. */
  timedOut: boolean;
  /** Sandbox worktree created for this dispatch, or null when it ran in the mapped checkout. */
  sandbox: string | null;
  /** True when a sandbox was created and removed after a successful run. */
  sandboxRemoved: boolean;
  /** Agent stdout. */
  stdout: string;
  /** Agent stderr, or the preflight failure. */
  stderr: string;
}

const DispatchResultSchema = z.object({
  issueId: z.string().nullable().describe("Bead id when known, else null"),
  workdir: z.string().describe("Checkout the agent ran in"),
  branch: z.string().describe("Feature branch the agent created"),
  base: z.string().describe("Base branch the feature branch was cut from"),
  agent: AgentSchema.describe("Headless agent that was run"),
  model: z.string().default("").describe(
    "Model passed to the agent, or empty when it used its default",
  ),
  actor: z.string().describe(
    "BEADS_ACTOR exported to the agent for double-claim protection",
  ),
  startedAt: z.string().describe("ISO-8601 start timestamp"),
  finishedAt: z.string().describe("ISO-8601 finish timestamp"),
  durationMs: z.number().int().describe("Wall-clock duration in milliseconds"),
  exitCode: z.number().int().describe("Agent exit code"),
  success: z.boolean().describe("True when the agent exited zero"),
  timedOut: z.boolean().default(false).describe(
    "True when the agent was killed for exceeding timeoutSeconds",
  ),
  sandbox: z.string().nullable().default(null).describe(
    "Sandbox worktree created for this dispatch, or null when it ran in the mapped checkout",
  ),
  sandboxRemoved: z.boolean().default(false).describe(
    "True when a sandbox was created and removed after a successful run",
  ),
  stdout: z.string().describe("Agent stdout"),
  stderr: z.string().describe("Agent stderr, or the preflight failure"),
});

/** One row of a sweep summary. */
export interface SweepRow {
  /** Bead id. */
  id: string;
  /** Feature branch the agent created. */
  branch: string;
  /** Checkout the agent ran in. */
  workdir: string;
  /** True when the agent exited zero. */
  success: boolean;
  /** Agent exit code. */
  exitCode: number;
}

const SweepRowSchema = z.object({
  id: z.string().describe("Bead id"),
  branch: z.string().describe("Feature branch the agent created"),
  workdir: z.string().describe("Checkout the agent ran in"),
  success: z.boolean().describe("True when the agent exited zero"),
  exitCode: z.number().int().describe("Agent exit code"),
});

/** Aggregate outcome of a fan-out sweep. */
export interface SweepSummary {
  /** ISO-8601 timestamp of the sweep run. */
  sweptAt: string;
  /** Candidates in the manifest. */
  candidateCount: number;
  /** Dispatches that exited zero. */
  succeeded: number;
  /** Dispatches that did not exit zero. */
  failed: number;
  /** Per-candidate outcome. */
  results: SweepRow[];
}

const SweepSummarySchema = z.object({
  sweptAt: z.string().describe("ISO-8601 timestamp of the sweep run"),
  candidateCount: z.number().int().describe("Candidates in the manifest"),
  succeeded: z.number().int().describe("Dispatches that exited zero"),
  failed: z.number().int().describe("Dispatches that did not exit zero"),
  results: z.array(SweepRowSchema).describe("Per-candidate outcome"),
});

/** One worktree found under a sandbox root. */
export interface SandboxInfo {
  /** Worktree path. */
  path: string;
  /** Main checkout the worktree was added from. */
  source: string;
  /** Branch checked out in the worktree. */
  branch: string;
  /** Base branch the worktree is compared against. */
  base: string;
  /** True when the worktree has uncommitted changes. */
  dirty: boolean;
  /** Commits on the branch that are not on `origin/<base>`. */
  ahead: number;
  /** True when HEAD is already an ancestor of `origin/<base>`. */
  merged: boolean;
  /** Pull request state from `gh` (OPEN, CLOSED, MERGED), or null when unknown. */
  prState: string | null;
  /** True when pruneSandboxes would remove it. */
  removable: boolean;
  /** Why it is not removable, or null when it is. */
  reason: string | null;
}

const SandboxInfoSchema = z.object({
  path: z.string().describe("Worktree path"),
  source: z.string().describe("Main checkout the worktree was added from"),
  branch: z.string().describe("Branch checked out in the worktree"),
  base: z.string().describe("Base branch the worktree is compared against"),
  dirty: z.boolean().describe("True when the worktree has uncommitted changes"),
  ahead: z.number().int().describe(
    "Commits on the branch that are not on origin/<base>",
  ),
  merged: z.boolean().describe(
    "True when HEAD is already an ancestor of origin/<base>",
  ),
  prState: z.string().nullable().describe(
    "Pull request state from gh, or null when unknown",
  ),
  removable: z.boolean().describe("True when pruneSandboxes would remove it"),
  reason: z.string().nullable().describe(
    "Why it is not removable, or null when it is",
  ),
});

/** The read-only sandbox listing. */
export interface SandboxListing {
  /** Root that was scanned. */
  sandboxRoot: string;
  /** ISO-8601 scan timestamp. */
  scannedAt: string;
  /** Worktrees found under the root. */
  sandboxes: SandboxInfo[];
}

const SandboxListingSchema = z.object({
  sandboxRoot: z.string().describe("Root that was scanned"),
  scannedAt: z.string().describe("ISO-8601 scan timestamp"),
  sandboxes: z.array(SandboxInfoSchema).describe(
    "Worktrees found under the root",
  ),
});

/** Outcome of a sandbox prune. */
export interface SandboxPrune {
  /** Root that was scanned. */
  sandboxRoot: string;
  /** True when nothing was removed. */
  dryRun: boolean;
  /** ISO-8601 scan timestamp. */
  scannedAt: string;
  /** Worktrees considered. */
  scanned: number;
  /** Paths removed (or that would be removed on a dry run). */
  removed: string[];
  /** Paths left in place, with the reason. */
  kept: Array<{ path: string; reason: string }>;
  /** True when `git worktree prune` was run against every source repo. */
  pruned: boolean;
}

const SandboxPruneSchema = z.object({
  sandboxRoot: z.string().describe("Root that was scanned"),
  dryRun: z.boolean().describe("True when nothing was removed"),
  scannedAt: z.string().describe("ISO-8601 scan timestamp"),
  scanned: z.number().int().describe("Worktrees considered"),
  removed: z.array(z.string()).describe(
    "Paths removed (or that would be removed on a dry run)",
  ),
  kept: z.array(z.object({
    path: z.string(),
    reason: z.string(),
  })).describe("Paths left in place, with the reason"),
  pruned: z.boolean().describe(
    "True when git worktree prune was run against every source repo",
  ),
});

/** Arguments for the `sandboxes` method. */
const SandboxesArgsSchema = z.object({
  sandboxRoot: z.string().min(1).describe(
    "Directory that holds sandbox worktrees, one per dispatch",
  ),
  base: z.string().default("").describe(
    "Base branch to compare against; empty detects origin/HEAD, falling back to main",
  ),
  gitCommand: z.string().default("git").describe("Path to the git CLI"),
  ghCommand: z.string().default("gh").describe(
    "Path to the GitHub CLI, used to read PR state; a missing gh is not an error",
  ),
});

/** Arguments for the `pruneSandboxes` method. */
const PruneSandboxesArgsSchema = z.object({
  sandboxRoot: z.string().min(1).describe(
    "Directory that holds sandbox worktrees, one per dispatch",
  ),
  dryRun: z.boolean().default(true).describe(
    "Report what would be removed without removing anything",
  ),
  base: z.string().default("").describe(
    "Base branch to compare against; empty detects origin/HEAD, falling back to main",
  ),
  gitCommand: z.string().default("git").describe("Path to the git CLI"),
  ghCommand: z.string().default("gh").describe(
    "Path to the GitHub CLI, used to read PR state; a missing gh is not an error",
  ),
});

/** Arguments for the `filterQueue` method. */
const FilterArgsSchema = z.object({
  workdirMap: z.preprocess(
    (value) => coerceWorkdirMap(value),
    z.record(z.string(), z.string()),
  ).describe(
    "Map of issue-id prefix to local checkout path; issues with no mapping are reported, not dispatched",
  ),
  maxItems: z.number().int().min(0).default(0).describe(
    "Optional cap on candidates (0 = unlimited)",
  ),
  base: z.string().default("main").describe("Base branch for new branches"),
  agent: AgentSchema.default("kilo").describe("Default headless agent"),
  model: z.string().default("").describe(
    "Model for the agent in provider/model form; empty uses the agent's default",
  ),
  bdCommand: z.string().default("bd").describe("Path to the beads CLI"),
  bdDir: z.string().default(".").describe(
    "Project directory containing a .beads/ database",
  ),
  gitCommand: z.string().default("git").describe("Path to the git CLI"),
});

/** Arguments for the `dispatch` method. */
const timeoutSecondsField = () =>
  z.number().int().min(0).default(0).describe(
    "Wall-clock ceiling for the agent process in seconds; 0 (default) disables it. When the ceiling is exceeded the agent process is killed and the run reports timedOut=true with a non-zero exit code",
  );

const DispatchArgsSchema = z.object({
  workdir: z.string().min(1).describe("Local checkout the agent runs in"),
  branch: z.string().min(1).describe("Feature branch to create"),
  task: z.string().min(1).describe("Task prompt for the agent"),
  agent: AgentSchema.default("kilo").describe("Headless agent binary to run"),
  model: z.string().default("").describe(
    "Model for the agent in provider/model form; empty uses the agent's default",
  ),
  mainBranch: z.string().default("main").describe(
    "Base branch to branch from",
  ),
  issueId: z.string().optional().describe(
    "Bead id the task belongs to, for result naming and reporting",
  ),
  sandboxRoot: z.string().default("").describe(
    "Create a git worktree per dispatch under this root instead of running in the checkout; empty keeps the direct-checkout behaviour",
  ),
  keepSandbox: z.boolean().default(false).describe(
    "Keep the sandbox worktree even after a successful run (failed runs are always kept)",
  ),
  timeoutSeconds: timeoutSecondsField(),
  gitCommand: z.string().default("git").describe("Path to the git CLI"),
});

/** Arguments for the `run` method: launch one agent process, nothing else. */
const RunArgsSchema = z.object({
  prompt: z.string().min(1).describe(
    "The task prompt handed to the agent",
  ),
  systemPrompt: z.string().default("").describe(
    "Instruction prepended to the task prompt (the run contract); empty means the task prompt alone",
  ),
  workdir: z.string().min(1).describe("Checkout the agent runs in"),
  agent: AgentSchema.default("kilo").describe("Headless agent binary to run"),
  model: z.string().default("").describe(
    "Model for the agent in provider/model form; empty uses the agent's default",
  ),
  actor: z.string().default("").describe(
    "BEADS_ACTOR exported to the agent. Empty means no actor is exported, which is right for callers that do their own bookkeeping; dispatch/sweep derive one per branch.",
  ),
  timeoutSeconds: timeoutSecondsField(),
});

/** Outcome of one `run` invocation. */
const RunResultSchema = z.object({
  workdir: z.string().describe("Checkout the agent ran in"),
  agent: AgentSchema.describe("Headless agent that was run"),
  binary: z.string().describe("Resolved agent binary"),
  model: z.string().default("").describe(
    "Model passed to the agent, or empty when it used its default",
  ),
  actor: z.string().describe("BEADS_ACTOR exported, or empty"),
  startedAt: z.string().describe("ISO-8601 start timestamp"),
  finishedAt: z.string().describe("ISO-8601 finish timestamp"),
  durationMs: z.number().int().describe("Wall-clock duration in milliseconds"),
  exitCode: z.number().int().describe("Agent exit code"),
  success: z.boolean().describe("True when the agent exited zero"),
  timedOut: z.boolean().default(false).describe(
    "True when the agent was killed for exceeding timeoutSeconds",
  ),
  stdout: z.string().describe("Agent stdout"),
  stderr: z.string().describe("Agent stderr"),
});

/** Arguments for the `sweep` method. */
const SweepArgsSchema = z.object({
  candidates: z.array(CandidateSchema).default([]).describe(
    "Candidates from filterQueue (wire from data.latest(...).attributes.candidates)",
  ),
  model: z.string().default("").describe(
    "Model for candidates that do not carry their own; empty uses the agent's default",
  ),
  sandboxRoot: z.string().default("").describe(
    "Create a git worktree per candidate under this root; empty uses each candidate's mapped checkout",
  ),
  keepSandbox: z.boolean().default(false).describe(
    "Keep sandbox worktrees even after a successful run (failed runs are always kept)",
  ),
  timeoutSeconds: timeoutSecondsField(),
  gitCommand: z.string().default("git").describe("Path to the git CLI"),
});

// ---------- pure helpers ----------------------------------------------------

/** Labels that mean a human must act before an agent can proceed. */
const DEFAULT_SKIP_LABELS = [
  "waiting-on-user",
  "blocked",
  "needs-human",
  "wontfix",
  "duplicate",
];

/**
 * Issue types that are not dispatchable work on their own.
 *
 * `spike` is investigation, not implementation. `epic` and `convoy` are
 * containers: bd returns them from `bd ready` (verified on 1.3.1, where a
 * parent epic and its child are both ready), and an agent handed one has no
 * concrete deliverable — it would invent scope. Their children are the
 * dispatchable units and are queued individually; the container closes when
 * they close.
 */
const DEFAULT_SKIP_TYPES = ["spike", "epic", "convoy"];

/**
 * Cap on the `bd ready` probe so a truncated queue is visible, not silent.
 *
 * The limit counts rows AFTER bd applies `--exclude-type`, so a queue full of
 * containers can no longer hide dispatchable work behind the ceiling.
 */
const BD_READY_LIMIT = 500;

/** A normalized bd issue, accepting both snake_case and camelCase bd output. */
export interface NormalizedIssue {
  /** Bead id. */
  id: string;
  /** Issue title. */
  title: string;
  /** Issue description (empty string when absent). */
  description: string;
  /** Priority 0-4. */
  priority: number;
  /** bd issue type. */
  issueType: string;
  /** Number of open dependencies blocking the issue. */
  dependencyCount: number;
  /** Labels attached to the issue. */
  labels: string[];
}

/** Normalize one `bd ready --json` record, tolerating snake_case or camelCase. */
export function normalizeBdIssue(
  raw: Record<string, unknown>,
): NormalizedIssue {
  const labels = Array.isArray(raw.labels)
    ? raw.labels.map((label) => String(label))
    : [];
  return {
    id: String(raw.id ?? ""),
    title: String(raw.title ?? ""),
    description: typeof raw.description === "string" ? raw.description : "",
    priority: Number(raw.priority ?? 2),
    issueType: String(raw.issue_type ?? raw.issueType ?? "task"),
    dependencyCount: Number(raw.dependency_count ?? raw.dependencyCount ?? 0),
    labels,
  };
}

/** Why an issue must not be dispatched, or null when it is actionable. */
export function skipReason(
  issue: NormalizedIssue,
  opts: { skipLabels?: string[]; skipTypes?: string[] } = {},
): string | null {
  const skipLabels = opts.skipLabels ?? DEFAULT_SKIP_LABELS;
  const skipTypes = opts.skipTypes ?? DEFAULT_SKIP_TYPES;
  for (const label of issue.labels) {
    const lower = label.toLowerCase();
    const hit = skipLabels.find((token) => lower.includes(token.toLowerCase()));
    if (hit) return `label:${hit}`;
  }
  if (skipTypes.includes(issue.issueType)) return `type:${issue.issueType}`;
  if (issue.dependencyCount > 0) return "blocked-by-dependencies";
  return null;
}

/** Pick the checkout for an issue by longest matching prefix; null if none. */
export function matchWorkdir(
  issueId: string,
  workdirMap: Record<string, string>,
): string | null {
  let best: string | null = null;
  let bestLength = -1;
  for (const [prefix, workdir] of Object.entries(workdirMap)) {
    if (issueId.startsWith(prefix) && prefix.length > bestLength) {
      best = workdir;
      bestLength = prefix.length;
    }
  }
  return best;
}

/** Coerce a workdir map supplied as an object or a JSON string into an object. */
export function coerceWorkdirMap(value: unknown): Record<string, string> {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error(
        "workdirMap must be an object mapping issue-id prefix to checkout path",
      );
    }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const out: Record<string, string> = {};
    for (
      const [key, val] of Object.entries(parsed as Record<string, unknown>)
    ) {
      out[key] = String(val);
    }
    return out;
  }
  throw new Error(
    "workdirMap must be an object mapping issue-id prefix to checkout path",
  );
}

/** Repo-scoped, slash-safe branch name for an issue. */
export function branchNameFor(issueId: string): string {
  return `bd/${issueId.replace(/\//g, "-")}`;
}

/** The per-dispatch bd actor, `<agent>-<branch>` with slashes flattened. */
export function actorFor(agent: string, branch: string): string {
  return `${agent}-${branch.replace(/\//g, "-")}`;
}

/** Make an arbitrary string safe as a data instance name. */
export function sanitizeInstanceName(value: string): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "unknown";
}

/** Normalise `.` and `..` path segments without importing a node:path dependency. */
export function normalizePath(path: string): string {
  const absolute = path.startsWith("/");
  const parts: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!absolute) {
        parts.push("..");
      }
      continue;
    }
    parts.push(segment);
  }
  const joined = parts.join("/");
  if (absolute) return `/${joined}`;
  return joined || ".";
}

/** The directory name a dispatch's worktree gets under its sandbox root. */
export function sandboxNameFor(
  sourceWorkdir: string,
  issueId: string,
): string {
  const trimmed = normalizePath(sourceWorkdir).replace(/\/+$/, "");
  const last = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  const repo = last && last !== "." && last !== ".." ? last : "repo";
  return `${repo}-${sanitizeInstanceName(issueId || "task")}`;
}

/**
 * Resolve `<sandboxRoot>/<repo>-<id>`. A relative root is resolved against the
 * source checkout, so `../.worktrees` means "beside the repo" regardless of
 * where swamp was invoked.
 */
export function sandboxPathFor(
  sandboxRoot: string,
  sourceWorkdir: string,
  issueId: string,
): string {
  const source = normalizePath(sourceWorkdir).replace(/\/+$/, "");
  const root = sandboxRoot.startsWith("/")
    ? normalizePath(sandboxRoot)
    : normalizePath(`${source}/${sandboxRoot}`);
  return `${root.replace(/\/+$/, "")}/${sandboxNameFor(source, issueId)}`;
}

/**
 * Whether a clean sandbox is safe to prune: merged into the base, or its PR is
 * closed/merged. Dirty worktrees are never removable, and an unknown PR state
 * is not evidence of closure.
 */
export function sandboxVerdict(opts: {
  dirty: boolean;
  merged: boolean;
  prState: string | null;
}): { removable: boolean; reason: string | null } {
  if (opts.dirty) {
    return { removable: false, reason: "uncommitted changes" };
  }
  if (opts.merged) return { removable: true, reason: null };
  const state = opts.prState?.toUpperCase() ?? null;
  if (state === "MERGED" || state === "CLOSED") {
    return { removable: true, reason: null };
  }
  return {
    removable: false,
    reason: state ? `PR is ${state.toLowerCase()}` : "branch not merged",
  };
}

/**
 * Build the agent task prompt for a ready issue.
 *
 * The default contract is to **land** the work: push the branch and
 * fast-forward the base, rather than opening a pull request. A PR leaves the
 * change invisible to the repo's own automation, and workers used to close
 * their bd issue on PR-open, so closed work never reached the base branch
 * (myswamp-2t7x). The issue therefore stays in_progress until the change is
 * actually on the base branch.
 */
export function buildTaskPrompt(
  issue: { id: string; title: string; description: string },
  workdir: string,
  base: string,
): string {
  return `Work on bd issue ${issue.id}: ${issue.title}\n\n` +
    `${issue.description}\n\n` +
    `Context: this is a swamp automation repo. Use \`bd show ${issue.id}\` ` +
    `for full detail. When the work is verified, commit it and land it on ` +
    `${base} (\`git push origin <branch>:${base}\`, no force-push), then ` +
    `close the issue naming the commit. Open a pull request against ` +
    `${workdir}'s ${base} branch only if this task explicitly asks for one. ` +
    `Leave the issue in_progress until the change is on ${base}: an open PR ` +
    `is not a landing. Run the repo's quality gates ` +
    `(deno check / swamp model validate) before pushing.`;
}

/**
 * Runtime instruction the agent runs under. It lives only in the dispatched
 * process, never written into the target repo, so the target's own `AGENTS.md`
 * stays authoritative.
 */
export function runnerInstruction(candidate: {
  workdir: string;
  branch: string;
  base: string;
}): string {
  return `You are working in ${candidate.workdir} on branch ${candidate.branch}, branched from ${candidate.base} of
the fork \`origin\` (upstream is \`upstream\`). Do the requested task, then:
commit your changes with a clear conventional message and land them on
\`${candidate.base}\` by pushing the branch to it
(\`git push origin ${candidate.branch}:${candidate.base}\`). Never force-push and never
rewrite shared history. Open a pull request with \`gh pr create\` instead only
when the task explicitly asks for one. Follow this repo's own AGENTS.md
conventions. Leave the bd issue in_progress until the change is on
\`${candidate.base}\`, then close it naming the commit. If you cannot land the
change (for example CI failures you cannot fix, or a push the remote rejects),
stop, leave the issue in_progress, and report why. The dispatcher checks that
\`origin/${candidate.base}\` contains \`${candidate.branch}\`; a run that only opens a PR, or
whose push is rejected, is recorded as not landed.

Only act on ${candidate.workdir} — do not touch swamp's control-plane repo.`;
}

/** The binary and argument vector for one headless-agent invocation. */
export interface AgentInvocation {
  /** The agent binary to execute. */
  binary: string;
  /** Arguments to pass to the agent binary. */
  args: string[];
}

/**
 * Build the headless-agent command for one of the supported binaries. The
 * invocations mirror the retired `.kilo/agents/run-task.sh` reference driver:
 * claude/codex take the whole prompt positionally, opencode takes the task as
 * its argument and the instruction as `--system-prompt`, and kilo gets the
 * prompt after `--`. pi runs non-interactively with `--print`, takes the
 * instruction as `--system-prompt`, trusts project-local context with
 * `--approve` (the headless equivalent of the other agents' permission flags),
 * and takes the task after `--`.
 */
export function buildAgentInvocation(
  agent: Agent,
  opts: {
    prompt: string;
    systemPrompt: string;
    workingDir: string;
    model?: string;
  },
): AgentInvocation {
  const full = opts.systemPrompt
    ? `${opts.systemPrompt}\n\n${opts.prompt}`
    : opts.prompt;
  const model = opts.model?.trim() ?? "";
  switch (agent) {
    case "claude": {
      const modelArgs = model ? ["--model", model] : [];
      return {
        binary: "claude",
        args: [
          "-p",
          "--dangerously-skip-permissions",
          ...modelArgs,
          full,
        ],
      };
    }
    case "codex": {
      const modelArgs = model ? ["-m", model] : [];
      return {
        binary: "codex",
        args: [
          "exec",
          "--dangerously-bypass-approvals-and-sandbox",
          ...modelArgs,
          full,
        ],
      };
    }
    case "opencode": {
      const modelArgs = model ? ["-m", model] : [];
      return {
        binary: "opencode",
        args: [
          ...modelArgs,
          opts.prompt,
          `--system-prompt=${opts.systemPrompt}`,
        ],
      };
    }
    case "pi": {
      const modelArgs = model ? ["--model", model] : [];
      const systemPrompt = opts.systemPrompt
        ? ["--system-prompt", opts.systemPrompt]
        : [];
      return {
        binary: "pi",
        args: [
          "--print",
          "--mode",
          "text",
          ...modelArgs,
          ...systemPrompt,
          "--approve",
          "--",
          opts.prompt,
        ],
      };
    }
    case "kilo":
    default: {
      const modelArgs = model ? ["-m", model] : [];
      return {
        binary: "kilo",
        args: [
          "run",
          "--auto",
          "--dir",
          opts.workingDir,
          ...modelArgs,
          "--",
          full,
        ],
      };
    }
  }
}

/** Render a filtered queue as a markdown report. */
export function renderManifestReport(manifest: Manifest): string {
  const lines: string[] = [
    "# bd ready queue",
    "",
    `Generated: ${manifest.generatedAt}`,
    `Base: ${manifest.base} · Agent: ${manifest.agent}`,
    "",
    `- Candidates: ${manifest.candidates.length}`,
    `- Dropped: ${manifest.dropped.length}`,
    `- Unmapped: ${manifest.unmapped.length}`,
  ];
  if (manifest.truncated) {
    lines.push(
      `- Warning: the bd ready probe reached its ${BD_READY_LIMIT}-issue ceiling`,
    );
  }
  lines.push("", "## Candidates", "");
  if (manifest.candidates.length === 0) {
    lines.push("_None._");
  } else {
    lines.push("| Issue | Priority | Type | Workdir | Branch |");
    lines.push("| ----- | -------- | ---- | ------- | ------ |");
    for (const c of manifest.candidates) {
      lines.push(
        `| ${c.id} | ${c.priority} | ${c.issueType} | \`${c.workdir}\` | \`${c.branch}\` |`,
      );
    }
  }
  if (manifest.dropped.length > 0) {
    lines.push("", "## Dropped", "");
    for (const d of manifest.dropped) lines.push(`- ${d.id} — ${d.reason}`);
  }
  if (manifest.unmapped.length > 0) {
    lines.push(
      "",
      "## Unmapped",
      "",
      manifest.unmapped.map((id) => `\`${id}\``).join(", "),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Render a sweep as a markdown report. */
export function renderSweepReport(summary: SweepSummary): string {
  const lines: string[] = [
    "# Agent dispatch sweep",
    "",
    `Swept: ${summary.sweptAt}`,
    "",
    `- Candidates: ${summary.candidateCount}`,
    `- Succeeded: ${summary.succeeded}`,
    `- Failed: ${summary.failed}`,
    "",
    "## Results",
    "",
  ];
  if (summary.results.length === 0) {
    lines.push("_Nothing to dispatch._");
  } else {
    lines.push("| Issue | Branch | Workdir | Result | Exit |");
    lines.push("| ----- | ------ | ------- | ------ | ---- |");
    for (const r of summary.results) {
      lines.push(
        `| ${r.id} | \`${r.branch}\` | \`${r.workdir}\` | ${
          r.success ? "ok" : "failed"
        } | ${r.exitCode} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

// ---------- subprocess helpers ---------------------------------------------

/** Result of a subprocess invocation. */
export interface RunResult {
  code: number;
  success: boolean;
  stdout: string;
  stderr: string;
  /** True when the process was killed for exceeding opts.timeoutMs. */
  timedOut?: boolean;
}

/** Injectable subprocess runner; tests pass a fake to avoid spawning real git/bd/agent binaries. */
export type CommandRunner = (
  binary: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
) => Promise<RunResult>;

const decoder = new TextDecoder();

async function runCommand(
  binary: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: Record<string, string>;
    signal?: AbortSignal;
    runner?: CommandRunner;
    timeoutMs?: number;
  } = {},
): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? 0;
  const timeoutSignal = timeoutMs > 0
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  const signal = timeoutSignal
    ? (opts.signal
      ? AbortSignal.any([opts.signal, timeoutSignal])
      : timeoutSignal)
    : opts.signal;

  const exec = (async (): Promise<RunResult> => {
    if (opts.runner) {
      return await opts.runner(binary, args, {
        cwd: opts.cwd,
        env: opts.env,
        signal,
        timeoutMs: opts.timeoutMs,
      });
    }
    try {
      // swamp-quality-ignore deno-command: git, bd, and the agent CLIs are the dispatch contract.
      const command = new Deno.Command(binary, {
        args,
        cwd: opts.cwd,
        env: opts.env,
        stdout: "piped",
        stderr: "piped",
        signal,
      });
      const output = await command.output();
      return {
        code: output.code,
        success: output.success,
        stdout: decoder.decode(output.stdout),
        stderr: decoder.decode(output.stderr),
      };
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) {
        return {
          code: 127,
          success: false,
          stdout: "",
          stderr: `${binary}: command not found`,
        };
      }
      throw err;
    }
  })();

  if (!timeoutSignal) return exec;

  const timeoutResult = new Promise<RunResult>((resolve) => {
    timeoutSignal.addEventListener(
      "abort",
      () =>
        resolve({
          code: 124,
          success: false,
          stdout: "",
          stderr: `${binary}: timed out after ${Math.round(timeoutMs / 1000)}s`,
          timedOut: true,
        }),
      { once: true },
    );
  });
  // If the timeout wins the race, a late rejection from exec must not surface
  // as an unhandled rejection.
  exec.catch(() => {});
  const result = await Promise.race([exec, timeoutResult]);
  if (timeoutSignal.aborted && !result.timedOut) {
    return {
      ...result,
      code: result.code === 0 ? 124 : result.code,
      success: false,
      timedOut: true,
      stderr: result.stderr
        ? `${result.stderr}\n${binary}: timed out after ${
          Math.round(timeoutMs / 1000)
        }s`
        : `${binary}: timed out after ${Math.round(timeoutMs / 1000)}s`,
    };
  }
  return result;
}

/** Run a bd command and return its stdout, throwing a diagnostic on failure. */
async function runBd(
  bdCommand: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  runner?: CommandRunner,
): Promise<RunResult> {
  const result = await runCommand(bdCommand, args, { cwd, signal, runner });
  if (!result.success) {
    const detail = (result.stderr.trim() || result.stdout.trim()).slice(
      0,
      2000,
    );
    throw new Error(
      `bd ${args.join(" ")} failed (exit ${result.code}): ${detail}`,
    );
  }
  return result;
}

interface GitContext {
  gitCommand: string;
  workdir: string;
  signal?: AbortSignal;
  runner?: CommandRunner;
}

async function git(
  ctx: GitContext,
  args: string[],
): Promise<RunResult> {
  return await runCommand(ctx.gitCommand, args, {
    cwd: ctx.workdir,
    signal: ctx.signal,
    runner: ctx.runner,
  });
}

function gitCtx(
  gitCommand: string,
  workdir: string,
  signal?: AbortSignal,
  runner?: CommandRunner,
): GitContext {
  return { gitCommand, workdir, signal, runner };
}

async function gitStrict(ctx: GitContext, args: string[]): Promise<RunResult> {
  const result = await git(ctx, args);
  if (!result.success) {
    const detail = (result.stderr.trim() || result.stdout.trim()).slice(
      0,
      2000,
    );
    throw new Error(
      `git ${args.join(" ")} failed (exit ${result.code}): ${detail}`,
    );
  }
  return result;
}

/**
 * True when a local or remote branch named `branch` already exists. Returns a
 * human-readable reason, or null when the branch is free. A missing `git`
 * binary skips the guard rather than failing the whole queue.
 */
async function branchConflict(
  gitCommand: string,
  workdir: string,
  branch: string,
  signal?: AbortSignal,
  runner?: CommandRunner,
): Promise<string | null> {
  const ctx: GitContext = gitCtx(gitCommand, workdir, signal, runner);
  const local = await git(ctx, [
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${branch}`,
  ]);
  if (local.code === 0) return `branch ${branch} already exists locally`;
  if (local.code === 127) return null;
  const remote = await git(ctx, [
    "ls-remote",
    "--exit-code",
    "--heads",
    "origin",
    branch,
  ]);
  if (remote.code === 0) return `branch ${branch} already exists on origin`;
  if (remote.code === 127) return null;
  return null;
}

// ---------- sandbox helpers -------------------------------------------------

/** Create the worktree for one dispatch, preflighting the branch first. */
async function createSandbox(
  candidate: Candidate,
  path: string,
  deps: DispatchDeps,
): Promise<void> {
  const source: GitContext = gitCtx(
    deps.gitCommand,
    candidate.workdir,
    deps.signal,
    deps.commandRunner,
  );
  const inside = await git(source, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.success || inside.stdout.trim() !== "true") {
    throw new Error(`Not a git checkout: ${candidate.workdir}`);
  }
  const conflict = await branchConflict(
    deps.gitCommand,
    candidate.workdir,
    candidate.branch,
    deps.signal,
    deps.commandRunner,
  );
  if (conflict) throw new Error(conflict);
  try {
    const stat = await Deno.stat(path);
    if (stat) {
      throw new Error(`Sandbox path already exists: ${path}`);
    }
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  await gitStrict(source, ["fetch", "origin"]);
  await gitStrict(source, [
    "worktree",
    "add",
    "-b",
    candidate.branch,
    path,
    `origin/${candidate.base}`,
  ]);
}

/** Remove one sandbox after a successful run, refusing to discard uncommitted work. */
async function removeSandbox(
  path: string,
  sourceWorkdir: string,
  deps: DispatchDeps,
): Promise<void> {
  await gitStrict(
    gitCtx(deps.gitCommand, sourceWorkdir, deps.signal, deps.commandRunner),
    ["worktree", "remove", path],
  );
}

/** Absolute form of a path, resolving a relative one against the process cwd. */
function absolutePath(path: string): string {
  if (path.startsWith("/")) return normalizePath(path);
  return normalizePath(`${Deno.cwd().replace(/\/+$/, "")}/${path}`);
}

/** Directory name from an absolute or relative path. */
function dirName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  return slash > 0 ? trimmed.slice(0, slash) : "/";
}

/** Resolve the branch a sandbox should be compared against. */
async function detectBase(
  gitCommand: string,
  workdir: string,
  explicit: string,
  signal?: AbortSignal,
  runner?: CommandRunner,
): Promise<string> {
  if (explicit) return explicit;
  const ctx: GitContext = gitCtx(gitCommand, workdir, signal, runner);
  const remoteHead = await git(ctx, [
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  const ref = remoteHead.stdout.trim();
  if (remoteHead.success && ref.startsWith("origin/")) {
    return ref.slice("origin/".length);
  }
  return "main";
}

/** Read a PR's state for `branch`, or null when gh cannot answer. */
async function ghPrState(
  ghCommand: string,
  workdir: string,
  branch: string,
  signal?: AbortSignal,
  runner?: CommandRunner,
): Promise<string | null> {
  if (!branch || branch === "HEAD") return null;
  const result = await runCommand(
    ghCommand,
    ["pr", "view", branch, "--json", "state", "--jq", ".state"],
    { cwd: workdir, signal, runner },
  );
  if (!result.success) return null;
  const state = result.stdout.trim().toUpperCase();
  return state || null;
}

/** Inspect one directory as a sandbox worktree. */
async function inspectSandbox(
  path: string,
  opts: {
    base: string;
    gitCommand: string;
    ghCommand: string;
    signal?: AbortSignal;
    runner?: CommandRunner;
  },
): Promise<SandboxInfo | null> {
  const ctx: GitContext = gitCtx(
    opts.gitCommand,
    path,
    opts.signal,
    opts.runner,
  );
  const inside = await git(ctx, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.success || inside.stdout.trim() !== "true") return null;

  const branchResult = await git(ctx, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchResult.stdout.trim() || "HEAD";
  const common = await git(ctx, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const source = common.success ? dirName(common.stdout.trim()) : "";
  const base = await detectBase(
    opts.gitCommand,
    path,
    opts.base,
    opts.signal,
    opts.runner,
  );
  const status = await git(ctx, ["status", "--porcelain"]);
  const dirty = status.success && status.stdout.trim() !== "";
  const aheadResult = await git(ctx, [
    "rev-list",
    "--count",
    `origin/${base}..HEAD`,
  ]);
  const ahead = aheadResult.success
    ? Number(aheadResult.stdout.trim()) || 0
    : 0;
  const merged =
    (await git(ctx, ["merge-base", "--is-ancestor", "HEAD", `origin/${base}`]))
      .code === 0;
  const prState = await ghPrState(
    opts.ghCommand,
    path,
    branch,
    opts.signal,
    opts.runner,
  );
  const verdict = sandboxVerdict({ dirty, merged, prState });
  return {
    path,
    source,
    branch,
    base,
    dirty,
    ahead,
    merged,
    prState,
    removable: verdict.removable,
    reason: verdict.reason,
  };
}

/** List candidate sandbox directories under a root, one level deep. */
async function listSandboxDirs(sandboxRoot: string): Promise<string[]> {
  const dirs: string[] = [];
  try {
    for await (const entry of Deno.readDir(sandboxRoot)) {
      if (!entry.isDirectory || entry.name.startsWith(".")) continue;
      dirs.push(`${sandboxRoot.replace(/\/+$/, "")}/${entry.name}`);
    }
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return [];
    throw err;
  }
  return dirs.sort();
}

// ---------- dispatch core ---------------------------------------------------

interface Logger {
  info: (msg: string, props?: Record<string, unknown>) => void;
  warn: (msg: string, props?: Record<string, unknown>) => void;
  error: (msg: string, props?: Record<string, unknown>) => void;
}

interface DispatchDeps {
  gitCommand: string;
  signal?: AbortSignal;
  traceHeaders?: Readonly<Record<string, string>>;
  logger: Logger;
  commandRunner?: CommandRunner;
  timeoutSeconds?: number;
}

/** Reset the checkout onto a fresh branch, preflighting every destructive step. */
async function setupBranch(
  candidate: Candidate,
  deps: DispatchDeps,
): Promise<void> {
  const ctx: GitContext = gitCtx(
    deps.gitCommand,
    candidate.workdir,
    deps.signal,
    deps.commandRunner,
  );

  const inside = await git(ctx, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.success || inside.stdout.trim() !== "true") {
    throw new Error(`Not a git checkout: ${candidate.workdir}`);
  }
  const remote = await git(ctx, ["remote", "get-url", "origin"]);
  if (!remote.success) {
    throw new Error(`No 'origin' remote in ${candidate.workdir}`);
  }
  const status = await git(ctx, ["status", "--porcelain"]);
  if (!status.success) {
    throw new Error(
      `Could not read git status in ${candidate.workdir}: ${status.stderr.trim()}`,
    );
  }
  if (status.stdout.trim() !== "") {
    throw new Error(
      `Refusing to run: ${candidate.workdir} has uncommitted changes`,
    );
  }
  const local = await git(ctx, [
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${candidate.branch}`,
  ]);
  if (local.code === 0) {
    throw new Error(
      `Local branch '${candidate.branch}' already exists in ${candidate.workdir}; refusing to reset it`,
    );
  }
  const remoteBranch = await git(ctx, [
    "ls-remote",
    "--exit-code",
    "--heads",
    "origin",
    candidate.branch,
  ]);
  if (remoteBranch.code === 0) {
    throw new Error(
      `Branch '${candidate.branch}' already exists on origin; refusing to reset it`,
    );
  }

  await gitStrict(ctx, ["fetch", "origin"]);
  await gitStrict(ctx, ["checkout", candidate.base]);
  await gitStrict(ctx, ["reset", "--hard", `origin/${candidate.base}`]);
  await gitStrict(ctx, ["checkout", "-b", candidate.branch]);
}

/** Options that turn dispatch into a worktree minting operation. */
interface SandboxOptions {
  sandboxRoot: string;
  keepSandbox: boolean;
}

/** Run one agent dispatch, returning a result even when preflight fails. */
/**
 * Whether `branch`'s tip is contained in `origin/<base>`.
 *
 * Dispatch's contract is to land on the base, not to open a PR. A headless
 * agent can exit 0 after obeying "if you cannot land, stop and report", so a
 * clean exit is not evidence that anything arrived; treating it as success
 * used to mark the run ok and delete its sandbox. Fetch the base and ask git
 * whether the branch is an ancestor of it.
 */
export async function branchLanded(
  opts: { workdir: string; branch: string; base: string },
  ctx: { gitCommand: string; signal?: AbortSignal; runner?: CommandRunner },
): Promise<boolean> {
  const gitCtxLocal: GitContext = {
    gitCommand: ctx.gitCommand,
    workdir: opts.workdir,
    signal: ctx.signal,
    runner: ctx.runner,
  };
  const fetched = await git(gitCtxLocal, [
    "fetch",
    "--quiet",
    "origin",
    opts.base,
  ]);
  if (fetched.code !== 0) return false;
  const contained = await git(gitCtxLocal, [
    "merge-base",
    "--is-ancestor",
    opts.branch,
    `origin/${opts.base}`,
  ]);
  return contained.code === 0;
}

async function dispatchOne(
  candidate: Candidate,
  deps: DispatchDeps,
  sandboxOpts?: SandboxOptions,
): Promise<DispatchResult> {
  const startedAt = new Date().toISOString();
  const actor = actorFor(candidate.agent, candidate.branch);
  let stdout = "";
  let stderr = "";
  let exitCode = 1;
  let success = false;
  let timedOut = false;
  let sandbox: string | null = null;
  let created = false;
  let sandboxRemoved = false;
  let runCandidate = candidate;

  try {
    if (candidate.branch === candidate.base) {
      throw new Error(
        `branch must differ from base (both are '${candidate.base}')`,
      );
    }
    if (sandboxOpts?.sandboxRoot) {
      sandbox = sandboxPathFor(
        sandboxOpts.sandboxRoot,
        absolutePath(candidate.workdir),
        candidate.id || candidate.branch,
      );
      deps.logger.info("Creating sandbox {sandbox} from {source}", {
        sandbox,
        source: candidate.workdir,
      });
      await createSandbox(candidate, sandbox, deps);
      created = true;
      runCandidate = { ...candidate, workdir: sandbox };
    } else {
      await setupBranch(candidate, deps);
    }

    deps.logger.info(
      "Dispatching {agent} on {branch} in {workdir} (model {model})",
      {
        agent: candidate.agent,
        model: candidate.model || "(default)",
        branch: candidate.branch,
        workdir: runCandidate.workdir,
      },
    );
    const result = await runAgentProcess({
      prompt: candidate.task,
      systemPrompt: runnerInstruction(runCandidate),
      workdir: runCandidate.workdir,
      agent: candidate.agent,
      model: candidate.model,
      actor,
      timeoutSeconds: deps.timeoutSeconds ?? 0,
    }, deps);
    stdout = result.stdout;
    stderr = result.stderr;
    exitCode = result.exitCode;
    success = result.success;
    timedOut = result.timedOut;
    if (!success) {
      deps.logger.error("Agent {agent} exited {code} on {branch}", {
        agent: candidate.agent,
        code: result.exitCode,
        branch: candidate.branch,
        stderr: stderr.slice(0, 2000),
      });
    } else {
      const landed = await branchLanded(
        {
          workdir: runCandidate.workdir,
          branch: candidate.branch,
          base: candidate.base,
        },
        {
          gitCommand: deps.gitCommand,
          signal: deps.signal,
          runner: deps.commandRunner,
        },
      );
      if (!landed) {
        success = false;
        const reason =
          `${candidate.branch} is not contained in origin/${candidate.base}: ` +
          `the run exited 0 but nothing landed, so the issue is not done.`;
        stderr = stderr ? `${stderr}\n${reason}` : reason;
        deps.logger.error("Dispatch did not land on {base}", {
          branch: candidate.branch,
          base: candidate.base,
          workdir: runCandidate.workdir,
        });
      }
    }
  } catch (err) {
    stderr = err instanceof Error ? err.message : String(err);
    deps.logger.error("Dispatch failed on {branch}: {error}", {
      branch: candidate.branch,
      error: stderr,
    });
  }

  if (created && sandbox) {
    if (!success) {
      deps.logger.warn(
        "Sandbox {sandbox} kept so the failed run can be inspected",
        { sandbox },
      );
    } else if (sandboxOpts?.keepSandbox) {
      deps.logger.info("Sandbox {sandbox} kept (keepSandbox)", { sandbox });
    } else {
      try {
        await removeSandbox(sandbox, candidate.workdir, deps);
        sandboxRemoved = true;
        deps.logger.info("Sandbox {sandbox} removed after success", {
          sandbox,
        });
      } catch (err) {
        deps.logger.warn(
          "Sandbox {sandbox} left in place: {error}",
          { sandbox, error: err instanceof Error ? err.message : String(err) },
        );
      }
    }
  }

  const finishedAt = new Date().toISOString();
  return {
    issueId: candidate.id || null,
    workdir: runCandidate.workdir,
    branch: candidate.branch,
    base: candidate.base,
    agent: candidate.agent,
    model: candidate.model,
    actor,
    startedAt,
    finishedAt,
    durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
    exitCode,
    success,
    timedOut,
    sandbox,
    sandboxRemoved,
    stdout,
    stderr,
  };
}

/**
 * Launch one headless agent. This is the runner primitive: no git, no plan, no
 * bookkeeping beyond the process itself. `dispatch` branches and then calls it;
 * `sweep` calls it per candidate; another extension calls it through
 * `runModel` when it wants an agent but owns its own git workflow.
 *
 * A non-zero exit is reported in the result, never thrown: the caller decides
 * whether an agent that failed is fatal (dispatch does) or one row of a sweep.
 */
async function run(
  args: z.infer<typeof RunArgsSchema>,
  ctx: {
    writeResource: (
      spec: string,
      instance: string,
      data: Record<string, unknown>,
    ) => Promise<{ name: string }>;
    signal: AbortSignal;
    traceHeaders?: Readonly<Record<string, string>>;
    logger: Logger;
    commandRunner?: CommandRunner;
  },
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const parsed = RunArgsSchema.parse(args);
  const result = await runAgentProcess(parsed, {
    signal: ctx.signal,
    traceHeaders: ctx.traceHeaders,
    logger: ctx.logger,
    commandRunner: ctx.commandRunner,
  });
  const instance = `run-${sanitizeInstanceName(parsed.actor || parsed.agent)}`;
  const handle = await ctx.writeResource("run", instance, { ...result });
  return { dataHandles: [handle] };
}

async function collectExpiredRunData(
  _args: Record<string, never>,
  ctx: { signal: AbortSignal; logger: Logger },
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const result = await runCommand("swamp", ["data", "gc", "--json"], {
    signal: ctx.signal,
  });
  if (!result.success) {
    throw new Error(
      `swamp data gc failed (exit ${result.code}): ${result.stderr.trim()}`,
    );
  }
  ctx.logger.info("Collected expired swamp data", {
    output: result.stdout.trim().slice(0, 2000),
  });
  return { dataHandles: [] };
}

/**
 * The process-level half of a dispatch: build the invocation, export the actor
 * and trace context, run it, capture the streams. Shared by `run` and by
 * `dispatchOne` so an ad-hoc run and a dispatched one cannot drift apart.
 */
async function runAgentProcess(
  args: z.infer<typeof RunArgsSchema>,
  deps: {
    signal?: AbortSignal;
    traceHeaders?: Readonly<Record<string, string>>;
    logger: Logger;
    commandRunner?: CommandRunner;
  },
): Promise<z.infer<typeof RunResultSchema>> {
  const startedAt = new Date().toISOString();
  const { binary, args: argv } = buildAgentInvocation(args.agent, {
    prompt: args.prompt,
    systemPrompt: args.systemPrompt,
    workingDir: args.workdir,
    model: args.model,
  });

  const env: Record<string, string> = {};
  if (args.actor) env.BEADS_ACTOR = args.actor;
  if (deps.traceHeaders?.traceparent) {
    env.TRACEPARENT = deps.traceHeaders.traceparent;
  }
  if (deps.traceHeaders?.tracestate) {
    env.TRACESTATE = deps.traceHeaders.tracestate;
  }

  deps.logger.info("Running {binary} in {workdir} (model {model})", {
    binary,
    workdir: args.workdir,
    model: args.model || "(default)",
  });
  const result = await runCommand(binary, argv, {
    cwd: args.workdir,
    env: Object.keys(env).length > 0 ? env : undefined,
    signal: deps.signal,
    runner: deps.commandRunner,
    timeoutMs: args.timeoutSeconds > 0 ? args.timeoutSeconds * 1000 : undefined,
  });
  if (!result.success) {
    deps.logger.error("{binary} exited {code}", {
      binary,
      code: result.code,
      stderr: result.stderr.slice(0, 2000),
    });
  }

  const finishedAt = new Date().toISOString();
  return {
    workdir: args.workdir,
    agent: args.agent,
    binary,
    model: args.model,
    actor: args.actor,
    startedAt,
    finishedAt,
    durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
    exitCode: result.code,
    success: result.success,
    timedOut: result.timedOut ?? false,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/** A candidate derived from ad-hoc `dispatch` arguments. */
function candidateFromArgs(
  args: z.infer<typeof DispatchArgsSchema>,
): Candidate {
  return {
    id: args.issueId ?? "",
    title: "",
    priority: 2,
    issueType: "task",
    workdir: args.workdir,
    branch: args.branch,
    base: args.mainBranch,
    agent: args.agent,
    model: args.model,
    task: args.task,
  };
}

// ---------- methods ---------------------------------------------------------

async function filterQueue(
  args: z.infer<typeof FilterArgsSchema>,
  ctx: {
    writeResource: (
      spec: string,
      instance: string,
      data: Record<string, unknown>,
    ) => Promise<{ name: string }>;
    createFileWriter: (
      spec: string,
      instance: string,
    ) => { writeText: (text: string) => Promise<{ name: string }> };
    signal: AbortSignal;
    logger: Logger;
    commandRunner?: CommandRunner;
  },
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const parsed = FilterArgsSchema.parse(args);
  ctx.logger.info("Filtering the bd ready queue in {bdDir}", {
    bdDir: parsed.bdDir,
  });
  const { stdout } = await runBd(
    parsed.bdCommand,
    [
      "ready",
      "--json",
      "--limit",
      String(BD_READY_LIMIT),
      // Push the container cut into bd so BD_READY_LIMIT counts only
      // dispatchable rows. The label cut stays client-side on purpose:
      // skipReason matches labels by substring (needs-human matches
      // needs-human-review) while `bd ready --exclude-label` is exact, so
      // moving it would silently change which issues are dropped.
      // skipReason remains as the backstop for types bd did not exclude.
      "--exclude-type",
      DEFAULT_SKIP_TYPES.join(","),
    ],
    parsed.bdDir,
    ctx.signal,
    ctx.commandRunner,
  );

  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new Error("bd ready --json did not return valid JSON");
  }
  if (!Array.isArray(raw)) {
    throw new Error("bd ready --json did not return an array");
  }
  const issues = (raw as Record<string, unknown>[]).map(normalizeBdIssue);
  const truncated = issues.length >= BD_READY_LIMIT;

  const candidates: Candidate[] = [];
  const dropped: Array<{ id: string; reason: string }> = [];
  const unmapped: string[] = [];

  for (const issue of issues) {
    const reason = skipReason(issue);
    if (reason) {
      dropped.push({ id: issue.id, reason });
      continue;
    }
    const workdir = matchWorkdir(issue.id, parsed.workdirMap);
    if (!workdir) {
      unmapped.push(issue.id);
      continue;
    }
    const branch = branchNameFor(issue.id);
    const conflict = await branchConflict(
      parsed.gitCommand,
      workdir,
      branch,
      ctx.signal,
      ctx.commandRunner,
    );
    if (conflict) {
      dropped.push({ id: issue.id, reason: conflict });
      continue;
    }
    candidates.push({
      id: issue.id,
      title: issue.title,
      priority: issue.priority,
      issueType: issue.issueType,
      workdir,
      branch,
      base: parsed.base,
      agent: parsed.agent,
      model: parsed.model,
      task: buildTaskPrompt(issue, workdir, parsed.base),
    });
  }

  const capped = parsed.maxItems > 0
    ? candidates.slice(0, parsed.maxItems)
    : candidates;
  for (const extra of candidates.slice(capped.length)) {
    dropped.push({
      id: extra.id,
      reason: `capped by maxItems=${parsed.maxItems}`,
    });
  }

  const manifest: Manifest = {
    generatedAt: new Date().toISOString(),
    base: parsed.base,
    agent: parsed.agent,
    candidates: capped,
    dropped,
    unmapped,
    truncated: truncated || capped.length < candidates.length,
  };

  const report = renderManifestReport(manifest);
  const manifestHandle = await ctx.writeResource("manifest", "manifest", {
    ...manifest,
  });
  const reportHandle = await ctx.createFileWriter("report", "report-manifest")
    .writeText(report);

  if (unmapped.length > 0) {
    ctx.logger.warn(
      "Dropped {count} ready issue(s) with no workdir mapping: {ids}",
      { count: unmapped.length, ids: unmapped.join(", ") },
    );
  }
  ctx.logger.info(
    "bd ready queue filtered: {candidates} candidate(s), {dropped} dropped",
    { candidates: capped.length, dropped: dropped.length },
  );
  return { dataHandles: [manifestHandle, reportHandle] };
}

async function dispatch(
  args: z.infer<typeof DispatchArgsSchema>,
  ctx: {
    writeResource: (
      spec: string,
      instance: string,
      data: Record<string, unknown>,
    ) => Promise<{ name: string }>;
    signal: AbortSignal;
    traceHeaders?: Readonly<Record<string, string>>;
    logger: Logger;
    commandRunner?: CommandRunner;
  },
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const parsed = DispatchArgsSchema.parse(args);
  const candidate = candidateFromArgs(parsed);
  const deps: DispatchDeps = {
    gitCommand: parsed.gitCommand,
    signal: ctx.signal,
    traceHeaders: ctx.traceHeaders,
    logger: ctx.logger,
    commandRunner: ctx.commandRunner,
    timeoutSeconds: parsed.timeoutSeconds,
  };
  const result = await dispatchOne(candidate, deps, {
    sandboxRoot: parsed.sandboxRoot,
    keepSandbox: parsed.keepSandbox,
  });
  const instance = `dispatch-${
    sanitizeInstanceName(parsed.issueId ?? parsed.branch)
  }`;
  const handle = await ctx.writeResource("dispatch", instance, { ...result });
  if (!result.success) {
    throw new Error(
      `Agent dispatch failed (exit ${result.exitCode}) on ${parsed.branch}: ${
        result.stderr.trim().slice(0, 2000)
      }`,
    );
  }
  return { dataHandles: [handle] };
}

async function sweep(
  args: z.infer<typeof SweepArgsSchema>,
  ctx: {
    writeResource: (
      spec: string,
      instance: string,
      data: Record<string, unknown>,
    ) => Promise<{ name: string }>;
    createFileWriter: (
      spec: string,
      instance: string,
    ) => { writeText: (text: string) => Promise<{ name: string }> };
    signal: AbortSignal;
    traceHeaders?: Readonly<Record<string, string>>;
    logger: Logger;
    commandRunner?: CommandRunner;
  },
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const parsed = SweepArgsSchema.parse(args);
  const deps: DispatchDeps = {
    gitCommand: parsed.gitCommand,
    signal: ctx.signal,
    traceHeaders: ctx.traceHeaders,
    logger: ctx.logger,
    commandRunner: ctx.commandRunner,
    timeoutSeconds: parsed.timeoutSeconds,
  };

  // Iterations are serialized on purpose: setupBranch force-resets the
  // checkout, so parallel dispatch against the same workdir would race.
  const handles: Array<{ name: string }> = [];
  const rows: SweepSummary["results"] = [];
  let succeeded = 0;
  let failed = 0;

  for (const candidate of parsed.candidates) {
    const effective = parsed.model && !candidate.model
      ? { ...candidate, model: parsed.model }
      : candidate;
    const result = await dispatchOne(effective, deps, {
      sandboxRoot: parsed.sandboxRoot,
      keepSandbox: parsed.keepSandbox,
    });
    const instance = `dispatch-${
      sanitizeInstanceName(candidate.id || candidate.branch)
    }`;
    handles.push(
      await ctx.writeResource("dispatch", instance, { ...result }),
    );
    if (result.success) succeeded++;
    else failed++;
    rows.push({
      id: candidate.id || candidate.branch,
      branch: candidate.branch,
      workdir: candidate.workdir,
      success: result.success,
      exitCode: result.exitCode,
    });
  }

  const summary: SweepSummary = {
    sweptAt: new Date().toISOString(),
    candidateCount: parsed.candidates.length,
    succeeded,
    failed,
    results: rows,
  };
  const summaryHandle = await ctx.writeResource("sweep", "sweep", {
    ...summary,
  });
  const reportHandle = await ctx.createFileWriter("report", "report-sweep")
    .writeText(renderSweepReport(summary));

  ctx.logger.info(
    "Sweep dispatched {count} candidate(s): {ok} ok, {bad} failed",
    {
      count: summary.candidateCount,
      ok: succeeded,
      bad: failed,
    },
  );
  return { dataHandles: [summaryHandle, reportHandle, ...handles] };
}

/**
 * List the worktrees under a sandbox root without changing anything. Dirty
 * state, commits ahead of the base, and PR state make teardown a one-command
 * decision instead of a guess.
 */
async function sandboxes(
  args: z.infer<typeof SandboxesArgsSchema>,
  ctx: {
    writeResource: (
      spec: string,
      instance: string,
      data: Record<string, unknown>,
    ) => Promise<{ name: string }>;
    signal: AbortSignal;
    logger: Logger;
    commandRunner?: CommandRunner;
  },
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const parsed = SandboxesArgsSchema.parse(args);
  const dirs = await listSandboxDirs(parsed.sandboxRoot);
  const found: SandboxInfo[] = [];
  for (const dir of dirs) {
    const info = await inspectSandbox(dir, {
      base: parsed.base,
      gitCommand: parsed.gitCommand,
      ghCommand: parsed.ghCommand,
      signal: ctx.signal,
      runner: ctx.commandRunner,
    });
    if (info) found.push(info);
  }
  const listing: SandboxListing = {
    sandboxRoot: parsed.sandboxRoot,
    scannedAt: new Date().toISOString(),
    sandboxes: found,
  };
  const handle = await ctx.writeResource("sandboxes", "sandboxes-current", {
    ...listing,
  });
  ctx.logger.info("Found {count} sandbox(es) under {root}", {
    count: found.length,
    root: parsed.sandboxRoot,
  });
  return { dataHandles: [handle] };
}

/**
 * Remove clean sandboxes whose branch is merged or whose PR is closed/merged.
 * Dry-run by default: a destructive teardown must be asked for explicitly.
 */
async function pruneSandboxes(
  args: z.infer<typeof PruneSandboxesArgsSchema>,
  ctx: {
    writeResource: (
      spec: string,
      instance: string,
      data: Record<string, unknown>,
    ) => Promise<{ name: string }>;
    signal: AbortSignal;
    logger: Logger;
    commandRunner?: CommandRunner;
  },
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const parsed = PruneSandboxesArgsSchema.parse(args);
  const deps: DispatchDeps = {
    gitCommand: parsed.gitCommand,
    signal: ctx.signal,
    logger: ctx.logger,
    commandRunner: ctx.commandRunner,
  };
  const dirs = await listSandboxDirs(parsed.sandboxRoot);
  const infos: SandboxInfo[] = [];
  for (const dir of dirs) {
    const info = await inspectSandbox(dir, {
      base: parsed.base,
      gitCommand: parsed.gitCommand,
      ghCommand: parsed.ghCommand,
      signal: ctx.signal,
      runner: ctx.commandRunner,
    });
    if (info) infos.push(info);
  }

  const removed: string[] = [];
  const kept: Array<{ path: string; reason: string }> = [];
  for (const info of infos) {
    if (!info.removable) {
      kept.push({ path: info.path, reason: info.reason ?? "not removable" });
      continue;
    }
    if (!info.source) {
      kept.push({
        path: info.path,
        reason: "cannot determine source checkout",
      });
      continue;
    }
    if (parsed.dryRun) {
      removed.push(info.path);
      continue;
    }
    try {
      await removeSandbox(info.path, info.source, deps);
      removed.push(info.path);
    } catch (err) {
      kept.push({
        path: info.path,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const sources = new Set(
    infos.filter((i) => removed.includes(i.path) && i.source).map((i) =>
      i.source
    ),
  );
  let pruned = false;
  if (!parsed.dryRun) {
    for (const source of sources) {
      const result = await git(
        gitCtx(
          parsed.gitCommand,
          source,
          ctx.signal,
          ctx.commandRunner,
        ),
        ["worktree", "prune"],
      );
      if (result.success) pruned = true;
    }
  }

  const outcome: SandboxPrune = {
    sandboxRoot: parsed.sandboxRoot,
    dryRun: parsed.dryRun,
    scannedAt: new Date().toISOString(),
    scanned: infos.length,
    removed,
    kept,
    pruned,
  };
  const handle = await ctx.writeResource("prune", "prune-current", {
    ...outcome,
  });
  ctx.logger.info(
    parsed.dryRun
      ? "Dry run: {count} sandbox(es) would be removed under {root}"
      : "Removed {count} sandbox(es) under {root}",
    { count: removed.length, root: parsed.sandboxRoot },
  );
  return { dataHandles: [handle] };
}

// ---------- behavior definition ---------------------------------------------

/** Swamp behavior definition for agent task dispatch. */
export const model = {
  type: "@maphew/agent-task",
  version: "2026.12.11.1",
  globalArguments: z.object({}),
  upgrades: [
    {
      toVersion: "2026.10.15.1",
      description:
        "Initial release: filterQueue / dispatch / sweep methods extracted from .kilo/agents ready-queue.sh, run-task.sh, and bd-sweep.sh",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.18.1",
      description:
        "Add the `run` runner primitive (one agent process, no git) and route dispatch through it; other extensions call `run` via runModel instead of copying buildAgentInvocation",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.21.1",
      description:
        "Treat container issue types (epic, convoy) as non-dispatchable: bd ready returns them, and an agent handed one has no concrete deliverable. Their children stay dispatchable and are queued individually; no schema or resource changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.22.1",
      description:
        "Own the checkout lifecycle: dispatch/sweep can mint a git worktree per dispatch under sandboxRoot (removed after success, kept on failure or keepSandbox), dispatch results record the sandbox path, and new sandboxes/pruneSandboxes methods make teardown a one-command decision",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.23.1",
      description:
        "Add an optional `model` input to run/dispatch/sweep/filterQueue: candidates carry it through the manifest, buildAgentInvocation passes it as the agent's model flag (-m for kilo/opencode/codex, --model for claude), and results record the model used. Empty keeps the agent's configured default",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.1",
      description:
        "Add `pi` as a dispatchable agent (headless `pi --print --mode text`, instruction via --system-prompt, --model for the model flag). Change the dispatch contract from opening a PR to landing on the base, keep the bd issue in_progress until the change is on the base, and verify with branchLanded() that origin/<base> contains the candidate branch before reporting success or removing the sandbox",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.1",
      description:
        "Expire raw agent run logs after one day and schedule daily garbage collection",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.11.1",
      description:
        "Add an optional `timeoutSeconds` input to run/dispatch/sweep: a wall-clock ceiling (seconds, 0 = disabled, the default) enforced by the runner, which kills the agent process when it is exceeded and reports timedOut=true with a non-zero exit code. Run results and dispatch results record `timedOut`",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  checks: {
    "git-usable": {
      description: "Verify the git CLI resolves before a dispatch runs",
      labels: ["dependency"],
      execute: async () => {
        const result = await runCommand("git", ["--version"]);
        if (!result.success) {
          return {
            pass: false,
            errors: [
              "The git CLI is not runnable. Install git or fix PATH before dispatching.",
            ],
          };
        }
        return { pass: true };
      },
    },
  },
  resources: {
    run: {
      description:
        "Short-lived outcome of one raw agent invocation (`run`), retained for one day",
      schema: RunResultSchema,
      lifetime: "1d" as const,
      garbageCollection: 20,
    },
    manifest: {
      description: "Filtered bd ready queue of dispatch candidates",
      schema: ManifestSchema,
      lifetime: "30d" as const,
      garbageCollection: 20,
    },
    dispatch: {
      description: "Outcome of one headless-agent dispatch",
      schema: DispatchResultSchema,
      lifetime: "30d" as const,
      garbageCollection: 20,
    },
    sweep: {
      description: "Aggregate outcome of a fan-out agent sweep",
      schema: SweepSummarySchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    sandboxes: {
      description: "Read-only listing of worktrees under a sandbox root",
      schema: SandboxListingSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    prune: {
      description: "Outcome of a sandbox prune (dry-run by default)",
      schema: SandboxPruneSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
  },
  files: {
    report: {
      description: "Markdown dispatch report",
      contentType: "text/markdown",
      lifetime: "30d" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    filterQueue: {
      description:
        "Filter the bd ready queue into a typed dispatch manifest, dropping blocked, non-implementation, and branch-covered issues",
      arguments: FilterArgsSchema,
      execute: filterQueue,
    },
    dispatch: {
      description:
        "Branch a target checkout and run one headless agent on a task",
      arguments: DispatchArgsSchema,
      execute: dispatch,
    },
    sweep: {
      description:
        "Dispatch every candidate in a manifest serially under one behavior lock",
      arguments: SweepArgsSchema,
      execute: sweep,
    },
    run: {
      description:
        "Run one headless agent on a prompt in a checkout, and nothing else: no branching, no source control, no plan. The runner primitive other extensions call through `runModel` when they own their own git workflow.",
      arguments: RunArgsSchema,
      execute: run,
    },
    collectExpiredRunData: {
      description:
        "Run swamp data garbage collection to remove resources past their declared lifetime",
      arguments: z.object({}),
      execute: collectExpiredRunData,
    },
    sandboxes: {
      description:
        "List the worktrees under a sandbox root with dirty state, commits ahead, and PR state; read-only",
      arguments: SandboxesArgsSchema,
      execute: sandboxes,
    },
    pruneSandboxes: {
      description:
        "Remove clean sandbox worktrees whose branch is merged or whose PR is closed/merged, then git worktree prune; dry-run by default",
      arguments: PruneSandboxesArgsSchema,
      execute: pruneSandboxes,
    },
  },
};
