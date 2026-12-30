/**
 * Generic, portable housekeeping sweep.
 *
 * A read-only audit of the cruft that accumulates around a working checkout —
 * dirty trees, diverged or gone branches, forgotten stashes, stale worktrees,
 * temp debris, leftover processes, disk pressure, and stuck tracker claims —
 * plus a small set of explicitly-gated cleanup methods. The audit is the point:
 * the posture is **notice and report; delete only the obviously dead**.
 *
 * The model is deliberately project-agnostic. `projectDir` defaults to `.`, so
 * the same type works in any git repository, with optional `.beads/` and
 * `.swamp/` awareness layered on when those directories exist.
 *
 * Methods:
 *   - `check`             read-only fan-out; writes an audit + markdown report
 *   - `pruneWorktrees`    remove missing worktrees (dry-run by default)
 *   - `unclaimStaleBeads` release expired tracker claims (dry-run by default)
 *   - `cleanTemp`         delete matched temp debris older than a threshold
 *                         (dry-run by default)
 *
 * Specialists: the deep worktree and swamp-repo checks live in
 * `@mgreten/git-worktree-doctor` and `@maphew/repo-doctor`. This model reports
 * the generic surface and is the aggregator; it does not duplicate those.
 *
 * @module
 */

import { z } from "npm:zod@4";

// ---------- schemas ---------------------------------------------------------

const SeveritySchema = z.enum(["error", "warning", "info"]);

const FindingSchema = z.object({
  category: z.string().describe(
    "Check family: git, worktrees, temp, beads, swamp",
  ),
  severity: SeveritySchema,
  message: z.string(),
  detail: z.string().nullable(),
  target: z.string().nullable().describe(
    "Branch, path, or issue id the finding is about",
  ),
});

const GitReportSchema = z.object({
  currentBranch: z.string().nullable(),
  detached: z.boolean(),
  upstream: z.string().nullable(),
  ahead: z.number().int(),
  behind: z.number().int(),
  gone: z.boolean(),
  dirtyFiles: z.number().int(),
  untrackedFiles: z.number().int(),
  stashes: z.number().int(),
  goneBranches: z.array(z.string()),
  noUpstreamBranches: z.array(z.string()),
  mergedBranches: z.array(z.string()),
});

const WorktreeSchema = z.object({
  path: z.string(),
  branch: z.string().nullable(),
  detached: z.boolean(),
  bare: z.boolean(),
  locked: z.boolean(),
  prunable: z.boolean(),
  pathExists: z.boolean(),
  isMain: z.boolean(),
});

const SiblingCloneSchema = z.object({
  path: z.string(),
  name: z.string(),
  isGitCheckout: z.boolean(),
  /**
   * True when `.git` is a file, i.e. a linked worktree or a submodule checkout
   * rather than a flat `git clone`.
   */
  linkedWorktree: z.boolean(),
  branch: z.string().nullable(),
  detached: z.boolean(),
  dirty: z.boolean(),
  dirtyFiles: z.number().int(),
  untrackedFiles: z.number().int(),
  aheadOfBase: z.number().int().nullable(),
  baseRef: z.string().nullable(),
  error: z.string().nullable(),
});

const SiblingsReportSchema = z.object({
  enabled: z.boolean(),
  root: z.string().nullable(),
  pattern: z.string().nullable(),
  entries: z.array(SiblingCloneSchema),
});

const WorktreesReportSchema = z.object({
  total: z.number().int(),
  stale: z.array(WorktreeSchema),
  prunable: z.array(WorktreeSchema),
  locked: z.array(WorktreeSchema),
  detached: z.array(WorktreeSchema),
  siblings: SiblingsReportSchema,
});

const TempEntrySchema = z.object({
  path: z.string(),
  root: z.string(),
  ageHours: z.number(),
  sizeBytes: z.number().nullable(),
  stale: z.boolean(),
});

const TempReportSchema = z.object({
  entries: z.array(TempEntrySchema),
  matched: z.number().int(),
  stale: z.number().int(),
  processes: z.array(z.string()),
  diskFreeBytes: z.number().nullable(),
  diskPath: z.string(),
});

const DecisionSchema = z.enum(["release", "hold", "skip"]);

const BeadClaimSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  assignee: z.string().nullable(),
  startedAt: z.string().nullable(),
  leaseExpiresAt: z.string().nullable(),
  stale: z.boolean(),
  decision: DecisionSchema.describe(
    "Stale-claim guard decision: release, hold, or skip",
  ),
  reason: z.string().describe("Why the guard decided this"),
  idleHours: z.number().nullable().describe(
    "Hours since the claim's most recent activity; null when no timestamp is usable",
  ),
  lastActivityAt: z.string().nullable(),
  labels: z.array(z.string()),
  pinned: z.boolean().describe(
    "bd's boolean pin; bd unclaim ignores it, so the guard must",
  ),
});

const HeldClaimSchema = z.object({
  id: z.string(),
  reason: z.string(),
});

const FailedReleaseSchema = z.object({
  id: z.string(),
  code: z.number().int().nullable(),
  error: z.string(),
});

const BeadsReportSchema = z.object({
  present: z.boolean(),
  bdVersion: z.string().nullable(),
  expectedVersion: z.string().nullable(),
  versionMismatch: z.boolean(),
  claims: z.array(BeadClaimSchema),
  staleClaims: z.array(BeadClaimSchema),
  candidates: z.array(z.string()),
  held: z.array(HeldClaimSchema),
  staleIssues: z.number().int(),
  orphans: z.array(z.object({
    id: z.string(),
    title: z.string(),
    status: z.string(),
  })),
  doctor: z.array(z.object({
    check: z.string(),
    status: z.string(),
    message: z.string(),
  })),
});

const BeadUnclaimReportSchema = z.object({
  checkedAt: z.string(),
  projectDir: z.string(),
  dryRun: z.boolean(),
  idleHours: z.number(),
  heartbeatWindowHours: z.number(),
  claims: z.array(BeadClaimSchema).describe(
    "Every in-progress claim with its guard decision and reason",
  ),
  candidates: z.array(z.string()),
  released: z.array(z.string()),
  failed: z.array(FailedReleaseSchema),
  held: z.array(HeldClaimSchema),
});

const MarkdownReportSchema = z.object({
  generatedAt: z.string(),
  markdown: z.string(),
});

const AuditSchema = z.object({
  projectDir: z.string(),
  checkedAt: z.string(),
  verdict: z.enum(["healthy", "issues", "error"]),
  errorCount: z.number().int(),
  warningCount: z.number().int(),
  infoCount: z.number().int(),
  findings: z.array(FindingSchema),
});

/**
 * Default debris patterns. `swamp-pr-sweep-*` covers the throwaway worktrees
 * and verdict dirs pr-sweep mints under `$TMPDIR`, which a SIGKILLed sweep
 * leaves behind.
 */
export const DEFAULT_TEMP_GLOBS = [
  "beads-bd-tests-*",
  "swamp-pr-sweep-*",
  "*.tmp",
  "*.swp",
  "*.orig",
  "*.rej",
];

const GlobalArgsSchema = z.object({
  projectDir: z.string().default(".").describe(
    "Repository root to audit. Defaults to the current directory so the model stays portable.",
  ),
  defaultBranch: z.string().optional().describe(
    "Branch to treat as the mainline. Auto-detected from origin/HEAD, then main, then master.",
  ),
  bdBin: z.string().default("bd").describe("Beads CLI binary name or path"),
  staleClaimDays: z.number().default(7).describe(
    "Legacy idle-age argument kept for backward compatibility; the stale-claim guard classifies with idleHours instead",
  ),
  idleHours: z.number().min(24).default(48).describe(
    "Hours of no activity before a claim becomes releasable. Floored at 24 so a scheduled run can never surprise live work.",
  ),
  heartbeatWindowHours: z.number().positive().default(1).describe(
    "A bd heartbeat newer than this means the session is alive and the claim is held",
  ),
  excludeLabels: z.array(z.string()).default(["needs-human", "pinned"])
    .describe(
      "Case-insensitive substring patterns; claims carrying any matching label are never released (they wait on a person)",
    ),
  allowlist: z.array(z.string()).default([]).describe(
    "When non-empty, only these issue ids are eligible at all; everything else is held",
  ),
  actor: z.string().default("stale-claim-guard").describe(
    "Audit actor stamped on each bd unclaim (the CAS assignee check protects the holder)",
  ),
  bdTimeoutMs: z.number().int().min(100).default(60_000).describe(
    "Per-bd-command timeout in milliseconds",
  ),
  staleTempHours: z.number().default(24).describe(
    "Age (hours) after which matched temp debris is reported stale",
  ),
  tempGlobs: z.array(z.string()).default(DEFAULT_TEMP_GLOBS).describe(
    "Glob patterns matched (one level deep) under the temp roots",
  ),
  tempRoots: z.array(z.string()).default([]).describe(
    "Directories scanned for temp debris. Empty means $TMPDIR and projectDir.",
  ),
  processPatterns: z.array(z.string()).default(["dolt sql-server"]).describe(
    "pgrep patterns for leftover processes. Empty disables the process check.",
  ),
  includeBeads: z.boolean().default(true).describe(
    "Run tracker hygiene checks when .beads/ is present",
  ),
  includeTemp: z.boolean().default(true).describe(
    "Scan for temp debris, leftover processes, and disk pressure",
  ),
  includeSiblingClones: z.boolean().default(true).describe(
    "Scan directories beside projectDir for flat sibling clones, which `git worktree list` cannot see",
  ),
  siblingPattern: z.string().optional().describe(
    "Glob for sibling clone directories. Defaults to '<repo>-*', where <repo> is projectDir's basename.",
  ),
});

// ---------- shared types ----------------------------------------------------

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;
type Finding = z.infer<typeof FindingSchema>;
type Audit = z.infer<typeof AuditSchema>;
type GitReport = z.infer<typeof GitReportSchema>;
type WorktreesReport = z.infer<typeof WorktreesReportSchema>;
type SiblingClone = z.infer<typeof SiblingCloneSchema>;
type SiblingsReport = z.infer<typeof SiblingsReportSchema>;
type TempReport = z.infer<typeof TempReportSchema>;
type BeadsReport = z.infer<typeof BeadsReportSchema>;
type BeadClaim = z.infer<typeof BeadClaimSchema>;
type BeadUnclaimReport = z.infer<typeof BeadUnclaimReportSchema>;
type HeldClaim = z.infer<typeof HeldClaimSchema>;
type FailedRelease = z.infer<typeof FailedReleaseSchema>;

/** One `bd list --status=in_progress --json` row, as far as the guard reads it. */
export interface Claim {
  id: string;
  title: string;
  status: string;
  assignee: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  heartbeatAt: string | null;
  leaseExpiresAt: string | null;
  /** bd's boolean pin; `unclaim` does not honour it, so the guard must. */
  pinned: boolean;
  labels: string[];
}

export type Decision = "release" | "hold" | "skip";

export interface ClaimDecision {
  id: string;
  title: string;
  assignee: string | null;
  decision: Decision;
  reason: string;
  idleHours: number | null;
  lastActivityAt: string | null;
  leaseExpiresAt: string | null;
  labels: string[];
}

export interface ClassifyOptions {
  idleHours: number;
  heartbeatWindowHours: number;
  excludeLabels: string[];
  allowlist: string[];
  nowMs: number;
}

type FileHandle = { name: string };

type ModelContext = {
  globalArgs: GlobalArgs;
  writeResource: (
    spec: string,
    instance: string,
    data: unknown,
  ) => Promise<FileHandle>;
  createFileWriter: (spec: string, instance: string) => {
    writeText: (text: string) => Promise<FileHandle>;
  };
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warn: (msg: string, props?: Record<string, unknown>) => void;
    debug?: (msg: string, props?: Record<string, unknown>) => void;
  };
};

type Logger = ModelContext["logger"];

type CmdResult = { stdout: string; stderr: string; code: number };

// ---------- pure helpers ----------------------------------------------------

/**
 * Run a command, returning a null result when the binary is missing.
 *
 * The null return is deliberate (a missing `du`/`pgrep` means "feature not
 * available", not "check failed"), but it used to be indistinguishable from a
 * permission, cwd, or spawn failure. `logger` makes the difference visible:
 * a spawn failure is logged at debug with the command line and the error
 * message, and callers still see null.
 */
export async function run(
  cmd: string[],
  cwd?: string,
  logger?: Logger,
): Promise<CmdResult | null> {
  try {
    // swamp-quality-ignore deno-command
    const output = await new Deno.Command(cmd[0], {
      args: cmd.slice(1),
      stdout: "piped",
      stderr: "piped",
      cwd,
    }).output();
    return {
      stdout: new TextDecoder().decode(output.stdout),
      stderr: new TextDecoder().decode(output.stderr),
      code: output.code,
    };
  } catch (err) {
    logger?.debug?.("Command failed to spawn: {cmd}", {
      cmd: cmd.join(" "),
      cwd: cwd ?? null,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Command stdout on success, otherwise null. */
async function stdout(
  cmd: string[],
  cwd?: string,
  logger?: Logger,
): Promise<string | null> {
  const result = await run(cmd, cwd, logger);
  return result && result.code === 0 ? result.stdout : null;
}

export interface BdResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Fallback install dirs for bd when PATH is short (scheduled/cron hosts). */
export function bdFallbackDirs(home: string | undefined): string[] {
  return [
    home ? `${home}/.local/bin` : "",
    "/home/linuxbrew/.linuxbrew/bin",
  ].filter((dir) => dir !== "");
}

/**
 * Run a `bd` subcommand with a bounded timeout and fallback install dirs.
 * Returns null when the binary cannot be found or the command cannot be
 * spawned (including timeout), matching {@link run}'s null-as-unavailable
 * convention while logging the cause at debug.
 */
export async function runBd(
  bin: string,
  args: string[],
  dir: string,
  timeoutMs: number,
  logger?: Logger,
): Promise<BdResult | null> {
  const opts: Deno.CommandOptions = {
    args,
    cwd: dir,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(timeoutMs),
  };
  let output: Deno.CommandOutput | undefined;
  try {
    // swamp-quality-ignore deno-command
    output = await new Deno.Command(bin, opts).output();
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      let last: unknown = error;
      if (!bin.includes("/")) {
        for (const candidate of bdFallbackDirs(Deno.env.get("HOME"))) {
          try {
            // swamp-quality-ignore deno-command
            output = await new Deno.Command(`${candidate}/${bin}`, opts)
              .output();
            break;
          } catch (inner) {
            last = inner;
          }
        }
      }
      if (output === undefined) {
        logger?.debug?.("bd binary not found: {bin}", {
          bin,
          error: last instanceof Error ? last.message : String(last),
        });
        return null;
      }
    } else {
      logger?.debug?.("bd command failed to run: {cmd}", {
        cmd: [bin, ...args].join(" "),
        cwd: dir,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
  const decoder = new TextDecoder();
  return {
    code: output.code,
    stdout: decoder.decode(output.stdout).trim(),
    stderr: decoder.decode(output.stderr).trim(),
  };
}

/** Run a bd subcommand and return stdout on success, otherwise null. */
async function bdStdout(
  bin: string,
  args: string[],
  dir: string,
  timeoutMs: number,
  logger?: Logger,
): Promise<string | null> {
  const result = await runBd(bin, args, dir, timeoutMs, logger);
  return result && result.code === 0 ? result.stdout : null;
}

function rawAssignee(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** Preserve whitespace-only and non-string non-null values so classifyClaim fails closed. */
function rawStamp(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  return typeof value === "string" ? value : `[non-string:${typeof value}]`;
}

/** Parse `bd list --status=in_progress --json` into the fields the guard uses. */
export function parseClaims(json: string): Claim[] {
  const parsed = JSON.parse(json) as Array<Record<string, unknown>>;
  if (!Array.isArray(parsed)) {
    throw new Error("bd list did not return an array");
  }
  return parsed.map((row) => ({
    id: String(row.id ?? ""),
    title: String(row.title ?? ""),
    status: String(row.status ?? ""),
    assignee: rawAssignee(row.assignee),
    startedAt: rawStamp(row.started_at),
    updatedAt: rawStamp(row.updated_at),
    heartbeatAt: rawStamp(row.heartbeat_at),
    leaseExpiresAt: rawStamp(row.lease_expires_at),
    pinned: row.pinned === true,
    labels: Array.isArray(row.labels)
      ? (row.labels as unknown[]).map(String)
      : [],
  }));
}

export const RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Parse a strict RFC3339 / RFC3339Nano timestamp with explicit timezone.
 * Rejects Go zero times (< 1970), date-only/truncated strings, naive local
 * datetimes, and calendar rollovers like Feb 31.
 */
export function parseStamp(value: string | null): number | null {
  if (value === null) return null;
  const match = RFC3339_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    year < 1970 || month < 1 || month > 12 || day < 1 || day > 31 ||
    hour > 23 || minute > 59 || second > 59
  ) {
    return null;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  if (match[7]) {
    const offH = Number(match[8]);
    const offM = Number(match[9]);
    if (offH > 23 || offM > 59) return null;
  }
  const at = Date.parse(value);
  return Number.isFinite(at) && at > 0 ? at : null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function formatHours(hours: number): string {
  if (hours < 1) return `${Math.max(0, Math.round(hours * 60))}m`;
  return `${round1(hours)}h`;
}

/**
 * Decide what to do with one claim. Pure and exported so the safety rules can
 * be tested without a tracker: the ordering is the contract, and any hold is a
 * deliberate "do not touch live or unknown work".
 *
 * A claim is released only when it is still `in_progress`, not pinned, not
 * carrying an excluded label, allowed when the allowlist is non-empty, has an
 * assignee for the compare-and-swap, has a parseable recent-enough activity
 * timestamp older than `idleHours`, has no heartbeat inside
 * `heartbeatWindowHours`, and has a recorded expired lease.
 */
export function classifyClaim(
  claim: Claim,
  opts: ClassifyOptions,
): ClaimDecision {
  const base = {
    id: claim.id,
    title: claim.title,
    assignee: claim.assignee,
    leaseExpiresAt: claim.leaseExpiresAt,
    labels: claim.labels,
  };
  const decide = (
    decision: Decision,
    reason: string,
    lastActivityAt: string | null,
    idleHours: number | null,
  ): ClaimDecision => ({
    ...base,
    decision,
    reason,
    lastActivityAt,
    idleHours,
  });

  if (claim.status !== "in_progress") {
    return decide("skip", `status is ${claim.status || "unknown"}`, null, null);
  }

  if (claim.pinned) {
    return decide(
      "hold",
      "issue is pinned (bd's boolean pin; `unclaim` does not honour it)",
      null,
      null,
    );
  }

  if (!Number.isFinite(opts.nowMs)) {
    return decide(
      "hold",
      "invalid clock timestamp (failing closed)",
      null,
      null,
    );
  }

  const normalizedExcludes = opts.excludeLabels
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p !== "");
  let excludedLabel: string | undefined;
  let matchedPattern: string | undefined;
  for (const label of claim.labels) {
    const lower = label.toLowerCase();
    const pattern = normalizedExcludes.find((p) => lower.includes(p));
    if (pattern !== undefined) {
      excludedLabel = label;
      matchedPattern = pattern;
      break;
    }
  }
  if (excludedLabel !== undefined) {
    return decide(
      "hold",
      `carries excluded label "${excludedLabel}" (matched "${matchedPattern}")`,
      null,
      null,
    );
  }

  if (opts.allowlist.length > 0 && !opts.allowlist.includes(claim.id)) {
    return decide("hold", "not on the allowlist for this run", null, null);
  }

  if (claim.assignee === null) {
    return decide(
      "hold",
      "no assignee to compare-and-swap against",
      null,
      null,
    );
  }

  const hasInvalidStamp = (value: string | null): boolean =>
    value !== null && parseStamp(value) === null;
  if (hasInvalidStamp(claim.heartbeatAt)) {
    return decide(
      "hold",
      "unparseable heartbeat_at timestamp (failing closed)",
      null,
      null,
    );
  }
  if (hasInvalidStamp(claim.updatedAt) || hasInvalidStamp(claim.startedAt)) {
    return decide(
      "hold",
      "unparseable activity timestamp (failing closed)",
      null,
      null,
    );
  }

  const stamps = [
    ["updated_at", parseStamp(claim.updatedAt)],
    ["started_at", parseStamp(claim.startedAt)],
    ["heartbeat_at", parseStamp(claim.heartbeatAt)],
  ] as const;
  let last: { name: string; at: number } | null = null;
  for (const [name, at] of stamps) {
    if (at === null) continue;
    if (last === null || at > last.at) last = { name, at };
  }
  if (last === null) {
    return decide("hold", "no usable activity timestamp", null, null);
  }

  const elapsedHours = (opts.nowMs - last.at) / 3_600_000;
  const lastIso = new Date(last.at).toISOString();

  const heartbeat = parseStamp(claim.heartbeatAt);
  const heartbeatAge = heartbeat === null
    ? null
    : (opts.nowMs - heartbeat) / 3_600_000;
  if (heartbeatAge !== null && heartbeatAge <= opts.heartbeatWindowHours) {
    return decide(
      "hold",
      `recent heartbeat ${formatHours(heartbeatAge)} ago (session alive)`,
      lastIso,
      round1(elapsedHours),
    );
  }

  if (elapsedHours < opts.idleHours) {
    return decide(
      "hold",
      `active ${
        formatHours(elapsedHours)
      } ago (under the ${opts.idleHours}h idle threshold)`,
      lastIso,
      round1(elapsedHours),
    );
  }

  if (hasInvalidStamp(claim.leaseExpiresAt)) {
    return decide(
      "hold",
      "unparseable lease_expires_at timestamp (failing closed)",
      lastIso,
      round1(elapsedHours),
    );
  }

  const lease = parseStamp(claim.leaseExpiresAt);
  if (lease === null) {
    if (opts.allowlist.includes(claim.id)) {
      return decide(
        "release",
        `idle ${
          formatHours(elapsedHours)
        } and explicitly allowlisted; no lease recorded to prove expiry`,
        lastIso,
        round1(elapsedHours),
      );
    }
    return decide(
      "hold",
      "no lease recorded, so expiry cannot be proven (use the allowlist to release a known-abandoned claim)",
      lastIso,
      round1(elapsedHours),
    );
  }
  if (lease > opts.nowMs) {
    return decide(
      "hold",
      `lease still live for ${formatHours((lease - opts.nowMs) / 3_600_000)}`,
      lastIso,
      round1(elapsedHours),
    );
  }

  return decide(
    "release",
    `idle ${
      formatHours(elapsedHours)
    } past the ${opts.idleHours}h threshold, lease expired, no heartbeat`,
    lastIso,
    round1(elapsedHours),
  );
}

/** The exact `bd unclaim` argv. No `--force` path exists by construction. */
export function unclaimArgs(
  id: string,
  assignee: string,
  reason: string,
  actor: string,
): string[] {
  return [
    "unclaim",
    id,
    "--if-assignee",
    assignee,
    "--reason",
    reason,
    "--actor",
    actor,
  ];
}

/** Classify a batch with one clock, so every claim is judged at the same instant. */
export function classifyClaims(
  claims: Claim[],
  opts: ClassifyOptions,
): ClaimDecision[] {
  return claims.map((claim) => classifyClaim(claim, opts));
}

function classifyOptions(g: GlobalArgs, nowMs: number): ClassifyOptions {
  return {
    idleHours: g.idleHours,
    heartbeatWindowHours: g.heartbeatWindowHours,
    excludeLabels: g.excludeLabels,
    allowlist: g.allowlist,
    nowMs,
  };
}

function toBeadClaim(claim: Claim, decision: ClaimDecision): BeadClaim {
  return {
    id: claim.id,
    title: claim.title,
    status: claim.status,
    assignee: claim.assignee,
    startedAt: claim.startedAt,
    leaseExpiresAt: claim.leaseExpiresAt,
    stale: decision.decision === "release",
    decision: decision.decision,
    reason: decision.reason,
    idleHours: decision.idleHours,
    lastActivityAt: decision.lastActivityAt,
    labels: claim.labels,
    pinned: claim.pinned,
  };
}

export interface BdResultLike {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ReleaseDeps {
  opts: ClassifyOptions;
  dryRun: boolean;
  reason: string;
  actor: string;
  /** Re-read one claim immediately before releasing it; null means unreadable. */
  reread: (id: string) => Promise<Claim | null>;
  /** Run a `bd` argv (already includes `--if-assignee`; never `--force`). */
  run: (args: string[]) => Promise<BdResultLike>;
  logger?: Logger;
}

export interface ReleaseOutcome {
  released: string[];
  failed: FailedRelease[];
}

/**
 * Release the candidates, re-reading each one first.
 *
 * The re-read closes the audit-to-release gap: `--if-assignee` only catches a
 * different owner, not the same owner resuming and heartbeating in between. A
 * claim that no longer classifies as `release` is recorded as a failure with
 * the new reason, so it is accounted for and nothing live is touched.
 */
export async function releaseCandidates(
  candidates: ClaimDecision[],
  deps: ReleaseDeps,
): Promise<ReleaseOutcome> {
  const released: string[] = [];
  const failed: FailedRelease[] = [];
  const record = (failure: FailedRelease) => {
    failed.push(failure);
    deps.logger?.warn("Failed to release stale claim {id}: {error}", {
      id: failure.id,
      code: failure.code,
      error: failure.error,
    });
  };
  if (deps.dryRun) return { released, failed };

  for (const candidate of candidates) {
    let fresh: Claim | null;
    try {
      fresh = await deps.reread(candidate.id);
    } catch (error) {
      record({
        id: candidate.id,
        code: null,
        error: `could not re-read claim before release: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
      continue;
    }
    if (fresh === null) {
      record({
        id: candidate.id,
        code: null,
        error: "could not re-read claim before release (no row returned)",
      });
      continue;
    }

    const recheck = classifyClaim(fresh, deps.opts);
    if (recheck.decision !== "release") {
      record({
        id: candidate.id,
        code: null,
        error: `re-checked after the audit: ${recheck.reason}`,
      });
      continue;
    }
    if (fresh.assignee === null || fresh.assignee === "") {
      record({
        id: candidate.id,
        code: null,
        error: "no assignee to compare-and-swap against",
      });
      continue;
    }

    try {
      const result = await deps.run(
        unclaimArgs(fresh.id, fresh.assignee, deps.reason, deps.actor),
      );
      if (result.code === 0) {
        released.push(fresh.id);
      } else {
        record({
          id: fresh.id,
          code: result.code,
          error: (result.stderr || result.stdout || "bd unclaim failed").trim(),
        });
      }
    } catch (error) {
      record({
        id: fresh.id,
        code: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { released, failed };
}

export interface ReapReportForRender {
  checkedAt: string;
  projectDir: string;
  dryRun: boolean;
  idleHours: number;
  heartbeatWindowHours: number;
  claims: Array<{
    id: string;
    decision: Decision;
    idleHours: number | null;
    reason: string;
  }>;
  candidates: string[];
  released: string[];
  failed: Array<{ id: string; error: string; code?: number | null }>;
  held: Array<{ id: string; reason: string }>;
}

/** Build the markdown summary of one stale-claim pass. */
export function renderReapReport(report: ReapReportForRender): string {
  const lines: string[] = [];
  lines.push(`# Stale-claim guard - ${report.checkedAt}`);
  lines.push("");
  lines.push(
    report.dryRun
      ? "**DRY RUN - nothing was released.** Every decision is shown so an operator can confirm the guard."
      : "**LIVE RUN.** Only claims idle past the threshold with an expired lease and no recent heartbeat were released.",
  );
  lines.push("");
  lines.push(`- project: \`${report.projectDir}\``);
  lines.push(`- idle threshold: ${report.idleHours}h`);
  lines.push(`- heartbeat window: ${report.heartbeatWindowHours}h`);
  lines.push(`- candidates: ${report.candidates.length}`);
  lines.push(`- released: ${report.released.length}`);
  lines.push(`- failed: ${report.failed.length}`);
  lines.push(`- held: ${report.held.length}`);
  lines.push("");
  if (report.claims.length === 0) {
    lines.push("No in-progress claims. Quiet, healthy sweep.");
  } else {
    lines.push("| id | decision | idle | reason |");
    lines.push("| --- | --- | --- | --- |");
    for (const claim of report.claims) {
      const idle = claim.idleHours === null ? "-" : `${claim.idleHours}h`;
      lines.push(
        `| ${claim.id} | ${claim.decision} | ${idle} | ${claim.reason} |`,
      );
    }
  }
  if (report.failed.length > 0) {
    lines.push("");
    lines.push("## Release failures");
    lines.push("");
    lines.push("These remain in_progress; nothing was force-released.");
    for (const failure of report.failed) {
      lines.push(`- ${failure.id}: ${failure.error}`);
    }
  }
  return lines.join("\n");
}

/**
 * Parse `bd orphans --json` into a normalized list.
 *
 * bd 1.3.1 prints the literal `null` (valid JSON) when there are no orphans,
 * so a successful parse is not necessarily an array. Coerce non-array output
 * to an empty list instead of letting `.map` throw into the caller's catch.
 */
export function parseOrphans(
  raw: string,
): Array<{ id: string; title: string; status: string }> {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return (parsed as Array<Record<string, unknown>>).map((o) => ({
    id: String(o.issue_id ?? o.id ?? ""),
    title: String(o.title ?? ""),
    status: String(o.status ?? ""),
  }));
}

/**
 * Parse the `## branch...upstream [ahead N, behind M]` header line from
 * `git status --porcelain=v1 --branch`.
 */
export function parseStatusHeader(line: string): {
  currentBranch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  gone: boolean;
  detached: boolean;
} {
  const out = {
    currentBranch: null as string | null,
    upstream: null as string | null,
    ahead: 0,
    behind: 0,
    gone: false,
    detached: false,
  };
  if (!line.startsWith("## ")) return out;
  const rest = line.slice(3).trim();
  if (rest.startsWith("HEAD (no branch)")) {
    out.detached = true;
    return out;
  }
  // An unborn branch prints `## No commits yet on <branch>` (newer git) or
  // `## Initial commit on <branch>` (older git); the branch is not the first
  // token there.
  const unborn = /^(?:No commits yet on|Initial commit on) (.+)$/.exec(rest);
  if (unborn) {
    out.currentBranch = unborn[1].trim() || null;
    return out;
  }
  const [head, ...trackParts] = rest.split(" ");
  const track = trackParts.join(" ");
  const [branch, upstream] = head.split("...");
  out.currentBranch = branch || null;
  out.upstream = upstream || null;
  out.gone = track.includes("[gone]");
  const ahead = /ahead (\d+)/.exec(track);
  const behind = /behind (\d+)/.exec(track);
  if (ahead) out.ahead = Number(ahead[1]);
  if (behind) out.behind = Number(behind[1]);
  return out;
}

/** Count changed and untracked files from `git status --porcelain=v1`. */
export function countStatusFiles(
  porcelains: string[],
): { dirty: number; untracked: number } {
  let dirty = 0;
  let untracked = 0;
  for (const line of porcelains) {
    if (line.startsWith("??")) {
      untracked++;
    } else if (line.trim().length > 0) {
      dirty++;
    }
  }
  return { dirty, untracked };
}

/** One local branch from `git for-each-ref`. */
export type BranchInfo = {
  name: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  gone: boolean;
};

/** Parse tab-separated `git for-each-ref` output. */
export function parseForEachRef(output: string): BranchInfo[] {
  const branches: BranchInfo[] = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const [name, upstream = "", track = ""] = line.split("\t");
    const ahead = /ahead (\d+)/.exec(track);
    const behind = /behind (\d+)/.exec(track);
    branches.push({
      name,
      upstream: upstream || null,
      ahead: ahead ? Number(ahead[1]) : 0,
      behind: behind ? Number(behind[1]) : 0,
      gone: track.includes("[gone]"),
    });
  }
  return branches;
}

/** Merge state for one worktree parsed from porcelain. */
export type WorktreeInfo = z.infer<typeof WorktreeSchema>;

/** Parse `git worktree list --porcelain` blocks. */
export function parseWorktreeList(output: string): WorktreeInfo[] {
  const worktrees: WorktreeInfo[] = [];
  const blocks = output.split("\n\n").filter((b) => b.trim().length > 0);
  for (let i = 0; i < blocks.length; i++) {
    const entry: WorktreeInfo = {
      path: "",
      branch: null,
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
      pathExists: false,
      isMain: i === 0,
    };
    for (const line of blocks[i].trim().split("\n")) {
      if (line.startsWith("worktree ")) entry.path = line.slice(9);
      else if (line.startsWith("branch ")) {
        entry.branch = line.slice(7).replace(/^refs\/heads\//, "");
      } else if (line === "detached") entry.detached = true;
      else if (line === "bare") entry.bare = true;
      else if (line.startsWith("locked")) entry.locked = true;
      else if (line.startsWith("prunable")) entry.prunable = true;
    }
    if (entry.path) worktrees.push(entry);
  }
  return worktrees;
}

/** One stash from `git stash list`. */
export type StashInfo = { ref: string; date: string | null; subject: string };

/** Parse `git stash list --format='%gd|%ci|%s'`. */
export function parseStashList(output: string): StashInfo[] {
  const stashes: StashInfo[] = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const [ref = "", date = "", ...subject] = line.split("|");
    stashes.push({
      ref,
      date: date || null,
      subject: subject.join("|"),
    });
  }
  return stashes;
}

/** Convert a glob (`*`, `?`) to an anchored RegExp. */
export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

/** Test a name against a glob pattern. */
export function matchesGlob(name: string, pattern: string): boolean {
  return globToRegExp(pattern).test(name);
}

/** Directory name component of a POSIX-style absolute path. */
export function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

/** Parent directory of a POSIX-style absolute path. */
export function parentDir(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx > 0 ? trimmed.slice(0, idx) : "/";
}

/** Sibling glob: configured pattern, or `<repo>-*` beside the checkout. */
export function siblingPatternFor(dir: string, configured?: string): string {
  return configured?.trim() || `${baseName(dir)}-*`;
}

/** True when an ISO timestamp is older than `hours` relative to `nowMs`. */
export function isOlderThan(
  iso: string | null,
  nowMs: number,
  hours: number,
): boolean {
  if (!iso) return false;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return false;
  return nowMs - t > hours * 3600_000;
}

/** True when an ISO timestamp is in the past. */
export function isExpired(iso: string | null, nowMs: number): boolean {
  if (!iso) return false;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return false;
  return t < nowMs;
}

/** Extract the first `N.N.N` version token from a version string. */
export function versionToken(value: string | null): string | null {
  const m = value?.match(/\d+\.\d+\.\d+/);
  return m ? m[0] : null;
}

/** Parse `df -Pk <path>` output into available bytes. */
export function parseDfAvailableBytes(output: string): number | null {
  const lines = output.trim().split("\n");
  if (lines.length < 2) return null;
  const cols = lines[lines.length - 1].trim().split(/\s+/);
  // Filesystem 1024-blocks Used Available Capacity Mounted
  const available = Number(cols[3]);
  return Number.isFinite(available) ? available * 1024 : null;
}

// ---------- report rendering ------------------------------------------------

function prettyBytes(bytes: number | null): string {
  if (bytes === null) return "unknown";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/** Render the audit as the operator-facing markdown report. */
export function renderReport(audit: Audit): string {
  const lines: string[] = [];
  lines.push(`# Housekeeping — \`${audit.projectDir}\``);
  lines.push("");
  lines.push(
    `- Verdict: **${audit.verdict}** (${audit.errorCount} error, ${audit.warningCount} warning, ${audit.infoCount} info)`,
  );
  lines.push(`- Checked at: ${audit.checkedAt}`);
  lines.push("");

  const order = ["error", "warning", "info"] as const;
  for (const severity of order) {
    const group = audit.findings.filter((f) => f.severity === severity);
    if (group.length === 0) continue;
    lines.push(`## ${severity} (${group.length})`);
    lines.push("");
    for (const f of group) {
      const loc = f.target ? ` \`${f.target}\`` : "";
      lines.push(`- **${f.category}**${loc} — ${f.message}`);
      if (f.detail) lines.push(`  - ${f.detail}`);
    }
    lines.push("");
  }

  if (audit.findings.length === 0) {
    lines.push("Nothing to report. The checkout looks clean.");
    lines.push("");
  }

  lines.push("---");
  lines.push("");
  lines.push(
    "This audit reports only what is on a list. Before acting, answer: **What did I notice that isn't on any list?** Run `ls ..` too — flat sibling clones never appear in `git worktree list`. Do not delete anything ambiguous — file it as a tracker issue or hand it off instead.",
  );
  return lines.join("\n");
}

// ---------- checks ----------------------------------------------------------

async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function resolveProjectDir(projectDir: string): Promise<string> {
  try {
    return await Deno.realPath(projectDir);
  } catch {
    return projectDir;
  }
}

async function detectDefaultBranch(
  dir: string,
  override?: string,
  logger?: Logger,
): Promise<string> {
  if (override) return override;
  const head = await stdout(
    ["git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    dir,
    logger,
  );
  if (head) return head.trim().replace(/^origin\//, "");
  for (const candidate of ["main", "master", "trunk", "develop"]) {
    const ok = await run(
      ["git", "show-ref", "--verify", "--quiet", `refs/heads/${candidate}`],
      dir,
      logger,
    );
    if (ok && ok.code === 0) return candidate;
  }
  return "main";
}

async function checkGit(
  dir: string,
  defaultBranch: string,
  logger?: Logger,
): Promise<{ report: GitReport; findings: Finding[] }> {
  const findings: Finding[] = [];

  const status = await run(
    ["git", "status", "--porcelain=v1", "--branch"],
    dir,
    logger,
  );
  if (!status || status.code !== 0) {
    throw new Error(
      `not a git repository (or git unavailable): ${status?.stderr ?? dir}`,
    );
  }
  const statusLines = status.stdout.split("\n");
  const header = parseStatusHeader(statusLines[0] ?? "");
  const { dirty, untracked } = countStatusFiles(statusLines.slice(1));

  const refs = parseForEachRef(
    (await stdout(
      [
        "git",
        "for-each-ref",
        "--format=%(refname:short)\t%(upstream:short)\t%(upstream:track)",
        "refs/heads",
      ],
      dir,
      logger,
    )) ?? "",
  );

  const stashes = parseStashList(
    (await stdout(
      ["git", "stash", "list", "--format=%gd|%ci|%s"],
      dir,
      logger,
    )) ?? "",
  );

  const mergedRaw = await stdout(
    ["git", "branch", "--merged", defaultBranch, "--format=%(refname:short)"],
    dir,
    logger,
  );
  if (mergedRaw === null) {
    findings.push({
      category: "git",
      severity: "info",
      message: `Could not list branches merged into '${defaultBranch}'`,
      detail:
        "The mainline name may differ. Set the defaultBranch global arg to the real mainline to enable merged-branch detection.",
      target: defaultBranch,
    });
  }
  const merged = (mergedRaw ?? "")
    .split("\n")
    .map((s) => s.trim())
    .filter((b) => b && b !== defaultBranch && b !== header.currentBranch);

  const goneBranches = refs.filter((b) => b.gone).map((b) => b.name);
  const noUpstream = refs
    .filter((b) => !b.upstream && b.name !== defaultBranch)
    .map((b) => b.name);

  if (header.detached) {
    findings.push({
      category: "git",
      severity: "warning",
      message: "HEAD is detached",
      detail: "A detached HEAD can strand commits. Check out a branch.",
      target: null,
    });
  }
  if (dirty > 0 || untracked > 0) {
    findings.push({
      category: "git",
      severity: "warning",
      message:
        `${dirty} modified and ${untracked} untracked file(s) in the working tree`,
      detail:
        "Uncommitted work may be someone's live state. Report it; do not discard it.",
      target: null,
    });
  }
  if (header.gone) {
    findings.push({
      category: "git",
      severity: "warning",
      message:
        `Current branch '${header.currentBranch}' tracks a deleted upstream`,
      detail: null,
      target: header.currentBranch,
    });
  } else if (header.behind > 0) {
    findings.push({
      category: "git",
      severity: "info",
      message:
        `Current branch is ${header.behind} commit(s) behind ${header.upstream}`,
      detail: "A `git pull --rebase` may be due.",
      target: header.currentBranch,
    });
  }
  for (const branch of goneBranches) {
    findings.push({
      category: "git",
      severity: "info",
      message: `Branch '${branch}' tracks a deleted upstream`,
      detail:
        "Candidate for deletion after confirming it is merged or abandoned.",
      target: branch,
    });
  }
  if (stashes.length > 0) {
    findings.push({
      category: "git",
      severity: "info",
      message: `${stashes.length} stash entry(ies) present`,
      detail:
        "Stashes are shared across worktrees — confirm ownership before dropping.",
      target: null,
    });
  }
  if (merged.length > 0) {
    findings.push({
      category: "git",
      severity: "info",
      message:
        `${merged.length} local branch(es) already merged into ${defaultBranch}`,
      detail: merged.join(", "),
      target: null,
    });
  }

  const report: GitReport = {
    currentBranch: header.currentBranch,
    detached: header.detached,
    upstream: header.upstream,
    ahead: header.ahead,
    behind: header.behind,
    gone: header.gone,
    dirtyFiles: dirty,
    untrackedFiles: untracked,
    stashes: stashes.length,
    goneBranches,
    noUpstreamBranches: noUpstream,
    mergedBranches: merged,
  };
  return { report, findings };
}

async function checkSiblingClones(
  dir: string,
  defaultBranch: string,
  cfg: GlobalArgs,
  logger?: Logger,
): Promise<{ report: SiblingsReport; findings: Finding[] }> {
  const findings: Finding[] = [];
  if (!cfg.includeSiblingClones) {
    return {
      report: { enabled: false, root: null, pattern: null, entries: [] },
      findings,
    };
  }

  const root = parentDir(dir);
  const pattern = siblingPatternFor(dir, cfg.siblingPattern);
  const baseRef = `origin/${defaultBranch}`;
  const self = baseName(dir);
  const names: string[] = [];
  try {
    for await (const entry of Deno.readDir(root)) {
      if (!entry.isDirectory || entry.name === self) continue;
      if (matchesGlob(entry.name, pattern)) names.push(entry.name);
    }
  } catch {
    return {
      report: { enabled: true, root, pattern, entries: [] },
      findings,
    };
  }
  names.sort();

  const entries: SiblingClone[] = [];
  for (const name of names) {
    const path = `${root}/${name}`;
    const entry: SiblingClone = {
      path,
      name,
      isGitCheckout: false,
      linkedWorktree: false,
      branch: null,
      detached: false,
      dirty: false,
      dirtyFiles: 0,
      untrackedFiles: 0,
      aheadOfBase: null,
      baseRef: null,
      error: null,
    };

    if (!(await pathExists(`${path}/.git`))) {
      entry.error = "no .git entry";
      entries.push(entry);
      findings.push({
        category: "worktrees",
        severity: "info",
        message:
          `Sibling directory '${name}' matches '${pattern}' but is not a git checkout`,
        detail: "Reported for notice only; nothing was deleted.",
        target: path,
      });
      continue;
    }

    // `.git` is a directory in a flat clone, and a file in a linked worktree
    // (or submodule). The two need different removal advice.
    try {
      entry.linkedWorktree = (await Deno.stat(`${path}/.git`)).isFile;
    } catch {
      entry.linkedWorktree = false;
    }

    const status = await run(
      ["git", "status", "--porcelain=v1", "--branch"],
      path,
      logger,
    );
    if (!status || status.code !== 0) {
      entry.error = (status?.stderr || "git status failed").trim() ||
        "git status failed";
      entries.push(entry);
      findings.push({
        category: "worktrees",
        severity: "info",
        message: `Could not read sibling clone '${name}'`,
        detail: entry.error,
        target: path,
      });
      continue;
    }

    const statusLines = status.stdout.split("\n");
    const header = parseStatusHeader(statusLines[0] ?? "");
    const { dirty, untracked } = countStatusFiles(statusLines.slice(1));
    entry.isGitCheckout = true;
    entry.branch = header.currentBranch;
    entry.detached = header.detached;
    entry.dirty = dirty + untracked > 0;
    entry.dirtyFiles = dirty;
    entry.untrackedFiles = untracked;
    entry.baseRef = baseRef;

    const aheadOut = await stdout(
      ["git", "rev-list", "--count", `${baseRef}..HEAD`],
      path,
      logger,
    );
    if (aheadOut !== null) {
      const parsed = Number(aheadOut.trim());
      entry.aheadOfBase = Number.isFinite(parsed) ? parsed : null;
    }
    entries.push(entry);

    const branchLabel = header.detached
      ? "a detached HEAD"
      : `'${header.currentBranch}'`;
    let message = `Sibling clone '${name}' is on ${branchLabel}`;
    if (entry.aheadOfBase !== null) {
      message += `, ${entry.aheadOfBase} commit(s) ahead of ${baseRef}`;
    }
    if (entry.dirty) {
      message += `, ${dirty} modified and ${untracked} untracked file(s)`;
    }
    findings.push({
      category: "worktrees",
      severity: "info",
      message,
      detail: entry.linkedWorktree
        ? "Linked worktree beside the repo (`.git` is a file), not a flat clone. `git worktree list` should already show it; remove with `git worktree remove` so no stale administrative entry is left behind."
        : "Flat clone beside the repo, not a linked worktree. Inspect and remove by hand if stale; housekeeping never deletes siblings.",
      target: path,
    });
  }

  return {
    report: { enabled: true, root, pattern, entries },
    findings,
  };
}

async function checkWorktrees(
  dir: string,
  defaultBranch: string,
  cfg: GlobalArgs,
  logger?: Logger,
): Promise<{ report: WorktreesReport; findings: Finding[] }> {
  const findings: Finding[] = [];
  const raw = await stdout(
    ["git", "worktree", "list", "--porcelain"],
    dir,
    logger,
  );
  const worktrees = raw ? parseWorktreeList(raw) : [];
  for (const wt of worktrees) {
    wt.pathExists = await pathExists(wt.path);
  }

  const stale = worktrees.filter((w) => !w.pathExists && !w.isMain);
  const prunable = worktrees.filter((w) => w.prunable);
  const locked = worktrees.filter((w) => w.locked);
  const detached = worktrees.filter((w) => w.detached && !w.isMain);

  for (const wt of stale) {
    findings.push({
      category: "worktrees",
      severity: "warning",
      message: "Worktree path is missing on disk",
      detail: "`git worktree prune` removes the dangling entry.",
      target: wt.path,
    });
  }
  for (const wt of prunable) {
    findings.push({
      category: "worktrees",
      severity: "info",
      message: "Worktree is marked prunable by git",
      detail: "`git worktree prune` removes it.",
      target: wt.path,
    });
  }
  for (const wt of locked) {
    findings.push({
      category: "worktrees",
      severity: "info",
      message: "Worktree is locked",
      detail: "Locked worktrees are intentionally pinned; leave them alone.",
      target: wt.path,
    });
  }

  const siblings = await checkSiblingClones(dir, defaultBranch, cfg, logger);
  findings.push(...siblings.findings);

  return {
    report: {
      total: worktrees.length,
      stale,
      prunable,
      locked,
      detached,
      siblings: siblings.report,
    },
    findings,
  };
}

async function dirSizeBytes(
  path: string,
  logger?: Logger,
): Promise<number | null> {
  const du = await run(["du", "-sk", path], undefined, logger);
  if (du && du.code === 0) {
    const kb = Number(du.stdout.trim().split(/\s+/)[0]);
    if (Number.isFinite(kb)) return kb * 1024;
  }
  return null;
}

async function checkTemp(
  dir: string,
  nowMs: number,
  cfg: GlobalArgs,
  logger?: Logger,
): Promise<{ report: TempReport; findings: Finding[] }> {
  const findings: Finding[] = [];
  const entries: z.infer<typeof TempEntrySchema>[] = [];

  const roots = tempRootsFor(dir, cfg);
  for (const root of roots) {
    const names: string[] = [];
    try {
      for await (const entry of Deno.readDir(root)) names.push(entry.name);
    } catch {
      continue;
    }
    for (const name of names) {
      const matched = cfg.tempGlobs.some((g) => matchesGlob(name, g));
      if (!matched) continue;
      const full = `${root}/${name}`;
      let mtimeIso: string | null = null;
      try {
        const stat = await Deno.stat(full);
        mtimeIso = stat.mtime?.toISOString() ?? null;
      } catch {
        continue;
      }
      const ageHours = mtimeIso ? (nowMs - Date.parse(mtimeIso)) / 3600_000 : 0;
      const stale = isOlderThan(mtimeIso, nowMs, cfg.staleTempHours);
      entries.push({
        path: full,
        root,
        ageHours: Math.round(ageHours * 10) / 10,
        sizeBytes: await dirSizeBytes(full, logger),
        stale,
      });
    }
  }

  const staleEntries = entries.filter((e) => e.stale);
  if (staleEntries.length > 0) {
    const total = staleEntries.reduce((n, e) => n + (e.sizeBytes ?? 0), 0);
    findings.push({
      category: "temp",
      severity: "warning",
      message:
        `${staleEntries.length} stale temp item(s) matching the configured globs (${
          prettyBytes(total)
        })`,
      detail: "Run `cleanTemp` to preview removal; inspect each entry first.",
      target: null,
    });
  }

  const processes: string[] = [];
  for (const pattern of cfg.processPatterns) {
    const pgrep = await run(["pgrep", "-af", pattern], undefined, logger);
    if (pgrep && pgrep.code === 0) {
      for (const line of pgrep.stdout.split("\n")) {
        if (line.trim()) processes.push(line.trim());
      }
    }
  }
  if (processes.length > 0) {
    findings.push({
      category: "process",
      severity: "info",
      message: `${processes.length} process(es) match the configured patterns`,
      detail: processes.slice(0, 5).join("\n"),
      target: null,
    });
  }

  const df = await run(["df", "-Pk", dir], undefined, logger);
  const diskFreeBytes = df && df.code === 0
    ? parseDfAvailableBytes(df.stdout)
    : null;
  if (diskFreeBytes !== null && diskFreeBytes < 2 * 1024 ** 3) {
    findings.push({
      category: "disk",
      severity: "warning",
      message: `Only ${
        prettyBytes(diskFreeBytes)
      } free on the project filesystem`,
      detail: null,
      target: dir,
    });
  }

  return {
    report: {
      entries,
      matched: entries.length,
      stale: staleEntries.length,
      processes,
      diskFreeBytes,
      diskPath: dir,
    },
    findings,
  };
}

async function checkBeads(
  dir: string,
  nowMs: number,
  cfg: GlobalArgs,
  logger: Logger,
): Promise<{ report: BeadsReport; findings: Finding[] }> {
  const findings: Finding[] = [];
  const present = await pathExists(`${dir}/.beads`);
  const report: BeadsReport = {
    present,
    bdVersion: null,
    expectedVersion: null,
    versionMismatch: false,
    claims: [],
    staleClaims: [],
    candidates: [],
    held: [],
    staleIssues: 0,
    orphans: [],
    doctor: [],
  };
  if (!present) return { report, findings };

  const bdBin = cfg.bdBin;
  const versionOut = await bdStdout(
    bdBin,
    ["--version"],
    dir,
    cfg.bdTimeoutMs,
    logger,
  );
  if (versionOut === null) {
    findings.push({
      category: "beads",
      severity: "warning",
      message: `.beads/ is present but \`${bdBin} --version\` did not run`,
      detail:
        "The tracker binary is missing or not executable; every tracker check is skipped.",
      target: bdBin,
    });
    return { report, findings };
  }
  report.bdVersion = versionToken(versionOut);
  try {
    report.expectedVersion = versionToken(
      (await Deno.readTextFile(`${dir}/.beads/.local_version`)).trim(),
    );
  } catch {
    report.expectedVersion = null;
  }
  if (
    report.bdVersion && report.expectedVersion &&
    report.bdVersion !== report.expectedVersion
  ) {
    report.versionMismatch = true;
    findings.push({
      category: "beads",
      severity: "warning",
      message:
        `bd on PATH is ${report.bdVersion} but .beads/.local_version is ${report.expectedVersion}`,
      detail: "A stale binary can silently diverge from the tracker's schema.",
      target: bdBin,
    });
  }

  // Stuck claims: strict stale-claim guard (idle AND heartbeat AND lease AND
  // labels/pin AND allowlist all hold a claim). `--limit 0` disables bd's
  // default 50-row cap so no in-progress claim is silently invisible.
  const inProgress = await runBd(
    bdBin,
    ["list", "--status=in_progress", "--json", "--limit", "0"],
    dir,
    cfg.bdTimeoutMs,
    logger,
  );
  if (inProgress && inProgress.code === 0) {
    try {
      const claims = parseClaims(inProgress.stdout || "[]");
      const decisions = classifyClaims(claims, classifyOptions(cfg, nowMs));
      for (let i = 0; i < claims.length; i++) {
        const entry = toBeadClaim(claims[i], decisions[i]);
        report.claims.push(entry);
        if (entry.decision === "release") {
          report.staleClaims.push(entry);
          report.candidates.push(entry.id);
        } else if (entry.decision === "hold") {
          report.held.push({ id: entry.id, reason: entry.reason });
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("Could not parse `bd list --status=in_progress --json`", {
        error: message,
      });
      findings.push({
        category: "beads",
        severity: "warning",
        message: "Could not parse `bd list --status=in_progress --json`",
        detail: `Tracker claim checks are incomplete: ${message}`,
        target: bdBin,
      });
    }
  } else if (inProgress && inProgress.code !== 0) {
    const detail = (inProgress.stderr || inProgress.stdout || "no output")
      .trim();
    logger.warn("`bd list --status=in_progress --json` failed", {
      code: inProgress.code,
      error: detail,
    });
    findings.push({
      category: "beads",
      severity: "warning",
      message: "`bd list --status=in_progress --json` failed",
      detail: `exit ${inProgress.code}: ${detail}`,
      target: bdBin,
    });
  } else {
    logger.warn("`bd list --status=in_progress --json` did not run", {});
    findings.push({
      category: "beads",
      severity: "warning",
      message: "`bd list --status=in_progress --json` did not run",
      detail:
        "Tracker binary was unavailable or timed out; claim checks are incomplete.",
      target: bdBin,
    });
  }
  for (const claim of report.staleClaims) {
    findings.push({
      category: "beads",
      severity: "info",
      message: `Claim on ${claim.id} looks stale (${claim.title})`,
      detail:
        `${claim.reason}. \`unclaimStaleBeads\` can release it with --if-assignee.`,
      target: claim.id,
    });
  }

  const staleOut = await bdStdout(
    bdBin,
    ["stale", "--json"],
    dir,
    cfg.bdTimeoutMs,
    logger,
  );
  if (staleOut) {
    try {
      const parsed = JSON.parse(staleOut);
      report.staleIssues = Array.isArray(parsed) ? parsed.length : 0;
    } catch (error) {
      logger.warn("Could not parse `bd stale --json`", {
        error: error instanceof Error ? error.message : String(error),
      });
      report.staleIssues = 0;
    }
  }
  if (report.staleIssues > 0) {
    findings.push({
      category: "beads",
      severity: "info",
      message: `${report.staleIssues} stale tracker issue(s)`,
      detail: null,
      target: null,
    });
  }

  const orphansOut = await bdStdout(
    bdBin,
    ["orphans", "--json"],
    dir,
    cfg.bdTimeoutMs,
    logger,
  );
  if (orphansOut) {
    try {
      report.orphans = parseOrphans(orphansOut);
    } catch (error) {
      logger.warn("Could not parse `bd orphans --json`", {
        error: error instanceof Error ? error.message : String(error),
      });
      report.orphans = [];
    }
  }
  for (const orphan of report.orphans) {
    findings.push({
      category: "beads",
      severity: "info",
      message:
        `Orphaned issue ${orphan.id}: committed but still open (${orphan.title})`,
      detail: "Confirm the work landed, then close it.",
      target: orphan.id,
    });
  }

  // Supported embedded-mode doctor checks; tolerate unsupported ones.
  for (const check of ["artifacts", "pollution", "conventions"]) {
    const out = await bdStdout(
      bdBin,
      ["doctor", `--check=${check}`, "--json"],
      dir,
      cfg.bdTimeoutMs,
      logger,
    );
    if (!out) {
      logger.warn(`\`bd doctor --check=${check} --json\` did not run`, {
        check,
      });
      findings.push({
        category: "beads",
        severity: "warning",
        message: `bd doctor --check=${check} did not run`,
        detail: "Tracker diagnostics are incomplete; the check was skipped.",
        target: check,
      });
      continue;
    }
    try {
      const parsed = JSON.parse(out) as Record<string, unknown>;
      if (Array.isArray(parsed.checks)) {
        for (const c of parsed.checks as Array<Record<string, unknown>>) {
          const rawStatus = String(c.status ?? "info");
          const status = rawStatus.toLowerCase();
          report.doctor.push({
            check: String(c.name ?? check),
            status: rawStatus,
            message: String(c.message ?? ""),
          });
          if (status !== "ok") {
            const severity = status === "error"
              ? "error"
              : (status === "warning" || status === "warn")
              ? "warning"
              : "info";
            findings.push({
              category: "beads",
              severity,
              message: `bd doctor ${String(c.name ?? check)}: ${c.message}`,
              detail: c.fix ? `fix: ${c.fix}` : null,
              target: String(c.name ?? check),
            });
          }
        }
      }
      const count = Number(parsed.total_count ?? parsed.polluted_count ?? 0);
      if (count > 0) {
        findings.push({
          category: "beads",
          severity: "warning",
          message: `bd doctor ${check} reported ${count} issue(s)`,
          detail: null,
          target: check,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`Could not parse \`bd doctor --check=${check} --json\``, {
        error: message,
      });
      findings.push({
        category: "beads",
        severity: "warning",
        message: `Could not parse \`bd doctor --check=${check} --json\``,
        detail: `Tracker diagnostics are incomplete: ${message}`,
        target: check,
      });
    }
  }

  return { report, findings };
}

// ---------- configuration resolution ---------------------------------------

function tempRootsFor(dir: string, cfg: GlobalArgs): string[] {
  if (cfg.tempRoots.length > 0) return cfg.tempRoots;
  const tmp = Deno.env.get("TMPDIR") ?? "/tmp";
  const roots = [tmp, dir];
  return roots.filter((r, i) => roots.indexOf(r) === i);
}

// ---------- methods ---------------------------------------------------------

async function doCheck(ctx: ModelContext): Promise<{
  audit: Audit;
  git: GitReport;
  worktrees: WorktreesReport;
  temp: TempReport | null;
  beads: BeadsReport | null;
}> {
  const cfg = GlobalArgsSchema.parse(ctx.globalArgs);
  const dir = await resolveProjectDir(cfg.projectDir);
  const nowMs = Date.now();
  const defaultBranch = await detectDefaultBranch(
    dir,
    cfg.defaultBranch,
    ctx.logger,
  );

  ctx.logger.info("Housekeeping check starting in {dir}", {
    dir,
    beads: cfg.includeBeads,
    temp: cfg.includeTemp,
  });

  const findings: Finding[] = [];
  const git = await checkGit(dir, defaultBranch, ctx.logger);
  findings.push(...git.findings);

  const worktrees = await checkWorktrees(dir, defaultBranch, cfg, ctx.logger);
  findings.push(...worktrees.findings);

  let temp: TempReport | null = null;
  if (cfg.includeTemp) {
    const tempResult = await checkTemp(dir, nowMs, cfg, ctx.logger);
    temp = tempResult.report;
    findings.push(...tempResult.findings);
  }

  let beads: BeadsReport | null = null;
  if (cfg.includeBeads) {
    const beadsResult = await checkBeads(dir, nowMs, cfg, ctx.logger);
    beads = beadsResult.report;
    findings.push(...beadsResult.findings);
  }

  const errorCount = findings.filter((f) => f.severity === "error").length;
  const warningCount = findings.filter((f) => f.severity === "warning").length;
  const infoCount = findings.filter((f) => f.severity === "info").length;
  const audit: Audit = {
    projectDir: dir,
    checkedAt: new Date(nowMs).toISOString(),
    verdict: errorCount > 0 ? "error" : warningCount > 0 ? "issues" : "healthy",
    errorCount,
    warningCount,
    infoCount,
    findings,
  };
  return { audit, git: git.report, worktrees: worktrees.report, temp, beads };
}

async function check(
  _args: Record<string, never>,
  ctx: ModelContext,
): Promise<{ dataHandles: FileHandle[] }> {
  const result = await doCheck(ctx);
  ctx.logger.info(
    "Housekeeping check: {w} warning(s), {e} error(s)",
    { w: result.audit.warningCount, e: result.audit.errorCount },
  );

  const handles: FileHandle[] = [
    await ctx.writeResource("audit", "audit-current", result.audit),
    await ctx.writeResource("git", "git-current", result.git),
    await ctx.writeResource("worktrees", "worktrees-current", result.worktrees),
  ];
  if (result.temp) {
    handles.push(await ctx.writeResource("temp", "temp-current", result.temp));
  }
  if (result.beads) {
    handles.push(
      await ctx.writeResource("beads", "beads-current", result.beads),
    );
  }
  handles.push(
    await ctx.createFileWriter("report", "report-current").writeText(
      renderReport(result.audit),
    ),
  );
  return { dataHandles: handles };
}

async function pruneWorktrees(
  args: { dryRun?: boolean; verbose?: boolean },
  ctx: ModelContext,
): Promise<{ dataHandles: FileHandle[] }> {
  const logger = ctx.logger;
  const cfg = GlobalArgsSchema.parse(ctx.globalArgs);
  const dir = await resolveProjectDir(cfg.projectDir);
  const dryRun = args.dryRun ?? true;
  const verbose = args.verbose ?? false;

  ctx.logger.info("Pruning worktrees in {dir} (dryRun={dryRun})", {
    dir,
    dryRun,
  });

  const raw = await stdout(
    ["git", "worktree", "list", "--porcelain"],
    dir,
    logger,
  );
  const worktrees = raw ? parseWorktreeList(raw) : [];
  for (const wt of worktrees) wt.pathExists = await pathExists(wt.path);
  const candidates = worktrees.filter((w) => !w.pathExists && !w.isMain);

  let stdoutText = "";
  let stderrText = "";
  let code = 0;
  if (!dryRun) {
    const cmd = ["git", "worktree", "prune"];
    if (verbose) cmd.push("--verbose");
    const result = await run(cmd, dir, logger);
    stdoutText = result?.stdout ?? "";
    stderrText = result?.stderr ?? "";
    code = result?.code ?? 1;
  }

  const report = {
    projectDir: dir,
    dryRun,
    candidates: candidates.map((c) => c.path),
    pruned: dryRun ? [] : candidates.map((c) => c.path),
    stdout: stdoutText,
    stderr: stderrText,
    exitCode: code,
  };
  ctx.logger.info(
    dryRun ? "Would prune {n} worktree(s)" : "Pruned {n} worktree(s)",
    { n: candidates.length },
  );
  return {
    dataHandles: [
      await ctx.writeResource(
        "worktreePrune",
        "worktree-prune-current",
        report,
      ),
    ],
  };
}

const DEFAULT_UNCLAIM_REASON =
  "stale-claim-guard: claim idle past the threshold with an expired lease and no recent heartbeat; the owning session appears gone";

async function listClaimsStrict(
  cfg: GlobalArgs,
  dir: string,
  logger?: Logger,
): Promise<Claim[]> {
  const result = await runBd(
    cfg.bdBin,
    ["list", "--status=in_progress", "--json", "--limit", "0"],
    dir,
    cfg.bdTimeoutMs,
    logger,
  );
  if (result === null) {
    throw new Error(`${cfg.bdBin} is unavailable or timed out`);
  }
  if (result.code !== 0) {
    throw new Error(
      `bd list --status=in_progress failed (${result.code}): ${
        result.stderr || result.stdout || "no output"
      }`,
    );
  }
  try {
    return parseClaims(result.stdout || "[]");
  } catch (error) {
    throw new Error(
      `could not parse bd list --status=in_progress --json: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function rereadClaim(
  cfg: GlobalArgs,
  dir: string,
  id: string,
  logger?: Logger,
): Promise<Claim | null> {
  const result = await runBd(
    cfg.bdBin,
    ["show", id, "--json"],
    dir,
    cfg.bdTimeoutMs,
    logger,
  );
  if (result === null) {
    throw new Error(`${cfg.bdBin} is unavailable or timed out`);
  }
  if (result.code !== 0) {
    throw new Error(
      (result.stderr || result.stdout || `bd show ${id} failed`).trim(),
    );
  }
  try {
    // `bd show --json` returns an array even for one id.
    return parseClaims(result.stdout || "[]")[0] ?? null;
  } catch (error) {
    throw new Error(
      `could not parse bd show ${id} --json: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function unclaimStaleBeads(
  args: { dryRun?: boolean; force?: boolean; reason?: string },
  ctx: ModelContext,
): Promise<{ dataHandles: FileHandle[] }> {
  const logger = ctx.logger;
  const cfg = GlobalArgsSchema.parse(ctx.globalArgs);
  if (args.force === true) {
    throw new Error(
      "unclaimStaleBeads refuses force=true: releases use `bd unclaim --if-assignee` (atomic compare-and-swap), never --force",
    );
  }
  const dir = await resolveProjectDir(cfg.projectDir);
  const dryRun = args.dryRun ?? true;
  const reason = args.reason ?? DEFAULT_UNCLAIM_REASON;
  const nowMs = Date.now();

  ctx.logger.info("Releasing stale tracker claims in {dir} (dryRun={dryRun})", {
    dir,
    dryRun,
  });

  if (!(await pathExists(`${dir}/.beads`))) {
    ctx.logger.info(
      "Skipping stale-claim release: no .beads/ directory in {dir}",
      { dir },
    );
    const empty: BeadUnclaimReport = {
      checkedAt: new Date().toISOString(),
      projectDir: dir,
      dryRun,
      idleHours: cfg.idleHours,
      heartbeatWindowHours: cfg.heartbeatWindowHours,
      claims: [],
      candidates: [],
      released: [],
      failed: [],
      held: [],
    };
    return {
      dataHandles: [
        await ctx.writeResource("beadUnclaim", "bead-unclaim-current", empty),
        await ctx.writeResource("reapReport", "reap-report-current", {
          generatedAt: empty.checkedAt,
          markdown: renderReapReport(empty),
        }),
      ],
    };
  }

  const claims = await listClaimsStrict(cfg, dir, logger);
  const opts = classifyOptions(cfg, nowMs);
  const decisions = classifyClaims(claims, opts);
  const candidates = decisions.filter((d) => d.decision === "release");

  const { released, failed } = await releaseCandidates(candidates, {
    opts,
    dryRun,
    reason,
    actor: cfg.actor,
    reread: (id) => rereadClaim(cfg, dir, id, logger),
    run: async (argv) => {
      const result = await runBd(
        cfg.bdBin,
        argv,
        dir,
        cfg.bdTimeoutMs,
        logger,
      );
      if (result === null) {
        throw new Error(`${cfg.bdBin} is unavailable or timed out`);
      }
      return result;
    },
    logger,
  });

  const report: BeadUnclaimReport = {
    checkedAt: new Date().toISOString(),
    projectDir: dir,
    dryRun,
    idleHours: cfg.idleHours,
    heartbeatWindowHours: cfg.heartbeatWindowHours,
    claims: claims.map((claim, i) => toBeadClaim(claim, decisions[i])),
    candidates: candidates.map((d) => d.id),
    released,
    failed,
    held: decisions.filter((d) => d.decision === "hold").map((d) => ({
      id: d.id,
      reason: d.reason,
    })),
  };
  ctx.logger.info(
    dryRun
      ? "Would unclaim {c} stale bead(s) (released {r}, failed {f})"
      : "Unclaimed {r} of {c} stale bead(s), {f} failed",
    { r: released.length, c: candidates.length, f: failed.length },
  );
  return {
    dataHandles: [
      await ctx.writeResource("beadUnclaim", "bead-unclaim-current", report),
      await ctx.writeResource("reapReport", "reap-report-current", {
        generatedAt: report.checkedAt,
        markdown: renderReapReport(report),
      }),
    ],
  };
}

async function cleanTemp(
  args: { dryRun?: boolean; force?: boolean },
  ctx: ModelContext,
): Promise<{ dataHandles: FileHandle[] }> {
  const cfg = GlobalArgsSchema.parse(ctx.globalArgs);
  const dir = await resolveProjectDir(cfg.projectDir);
  const dryRun = args.dryRun ?? true;
  const force = args.force ?? false;

  ctx.logger.info("Cleaning temp debris in {dir} (dryRun={dryRun})", {
    dir,
    dryRun,
  });

  const tempReport = await checkTemp(dir, Date.now(), cfg, ctx.logger);
  const candidates = tempReport.report.entries.filter((e) => e.stale);

  const removed: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];
  if (!dryRun) {
    for (const entry of candidates) {
      try {
        if (force) {
          await Deno.remove(entry.path, { recursive: true });
        } else {
          await Deno.remove(entry.path);
        }
        removed.push(entry.path);
      } catch (error) {
        failed.push({
          path: entry.path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  const result = {
    projectDir: dir,
    dryRun,
    force,
    candidates: candidates.map((c) => c.path),
    removed,
    failed,
  };
  ctx.logger.info(
    dryRun ? "Would remove {n} temp item(s)" : "Removed {n} temp item(s)",
    { n: candidates.length },
  );
  return {
    dataHandles: [
      await ctx.writeResource("tempClean", "temp-clean-current", result),
    ],
  };
}

// ---------- definition ------------------------------------------------------

const CleanReportSchema = z.object({
  projectDir: z.string(),
  dryRun: z.boolean(),
  candidates: z.array(z.string()),
  force: z.boolean().optional(),
  released: z.array(z.string()).optional(),
  removed: z.array(z.string()).optional(),
  failed: z.array(z.record(z.string(), z.string())).optional(),
  pruned: z.array(z.string()).optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  exitCode: z.number().optional(),
});

export const model = {
  type: "@maphew/housekeeping",
  version: "2026.12.30.1",
  upgrades: [
    {
      toVersion: "2026.10.15.2",
      description:
        "Packaging fix: list the bundled workflow by basename so it extracts to extension/workflows/workflow-housekeeping.yaml and registers; no schema, method, or resource changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.15.3",
      description:
        "Quote the bundled workflow name so the scoped @maphew/housekeeping identifier parses as YAML; no schema, method, or resource changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.15.4",
      description:
        "Adversarial-review fixes: entry logging in every method; warn on bd JSON parse failure and on a missing bd binary; report when the default branch cannot be resolved for merged-branch detection; expand default-branch candidates to trunk/develop",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.21.1",
      description:
        "Treat `bd orphans --json` null output as an empty list instead of a parse warning; no schema, method, or resource changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.23.1",
      description:
        "Add an optional read-only scan of flat sibling clones (`<repo>-*` by default) to the worktrees check and its resource schema; report branch, dirty state, and commits ahead of origin/<base> as info findings. No cleanup behaviour change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.1",
      description:
        "Log subprocess spawn failures at debug, naming the command, cwd, and error, instead of returning null silently; the audit result is unchanged (null stays null). No schema, method, or resource changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.30.1",
      description:
        "Replace the lease-expiry-or-idle claim check with the strict stale-claim activity guard (idleHours, heartbeat window, expired lease, pinned and excluded-label holds, optional allowlist, bd show re-check before compare-and-swap release with bd unclaim --if-assignee --reason --actor and never --force); add bd fallback dirs and timeout; propagate bd doctor warning severity so warnings produce verdict issues; add the @maphew/housekeeping/landing model and report",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    audit: {
      description: "Combined read-only housekeeping audit",
      schema: AuditSchema,
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
    git: {
      description: "Git branch, worktree-of-origin, stash, and status findings",
      schema: GitReportSchema,
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
    worktrees: {
      description:
        "Worktree health: stale, prunable, locked, detached; plus sibling clone scan",
      schema: WorktreesReportSchema,
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
    temp: {
      description: "Temp debris, leftover processes, and disk pressure",
      schema: TempReportSchema,
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
    beads: {
      description:
        "Tracker hygiene: version drift, stale claims, doctor checks",
      schema: BeadsReportSchema,
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
    worktreePrune: {
      description: "Worktree prune candidate/result",
      schema: CleanReportSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    beadUnclaim: {
      description:
        "Stale-claim activity guard decisions and compare-and-swap release result",
      schema: BeadUnclaimReportSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    reapReport: {
      description: "Markdown summary of one stale-claim unclaim pass",
      schema: MarkdownReportSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    tempClean: {
      description: "Temp cleanup candidate/result",
      schema: CleanReportSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
  },
  files: {
    report: {
      description: "Markdown housekeeping report",
      contentType: "text/markdown",
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    check: {
      description:
        "Read-only fan-out: git, worktrees, temp/processes/disk, and tracker hygiene",
      arguments: z.object({}),
      execute: check,
    },
    pruneWorktrees: {
      description:
        "Remove worktrees whose path is missing on disk. Dry-run by default.",
      arguments: z.object({
        dryRun: z.boolean().default(true),
        verbose: z.boolean().default(false),
      }),
      execute: pruneWorktrees,
    },
    unclaimStaleBeads: {
      description:
        "Release claims the stale-claim activity guard decides are safe via bd unclaim --if-assignee (never --force). Dry-run by default.",
      arguments: z.object({
        dryRun: z.boolean().default(true),
        force: z.boolean().default(false).describe(
          "Deprecated: force=true is rejected; releases always use bd unclaim --if-assignee",
        ),
        reason: z.string().min(1).optional(),
      }),
      execute: unclaimStaleBeads,
    },
    cleanTemp: {
      description:
        "Remove matched temp debris older than staleTempHours. Dry-run by default.",
      arguments: z.object({
        dryRun: z.boolean().default(true),
        force: z.boolean().default(false).describe(
          "Remove directories recursively; without it only files are removed",
        ),
      }),
      execute: cleanTemp,
    },
  },
};
