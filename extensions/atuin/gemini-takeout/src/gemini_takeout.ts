/**
 * Google Takeout (Gemini Apps & AI Mode) to Atuin threads ingestor.
 *
 * Wraps the standalone stdlib Python script `import_gemini_threads.py` (bundled
 * via `binaries:` and resolved with `context.extensionFile()`), exposing typed
 * Swamp methods, pre-flight checks, and structured run/state resources.
 *
 * Canonical standalone source:
 * https://github.com/maphew/mhwcode/tree/master/tools/atuin/gemini-takeout
 *
 * @module
 */

import { z } from "npm:zod@4";

/** Supported thread grouping modes passed to `--grouping`. */
export const GroupingSchema = z.enum(["auto", "day", "turn"]);

/** Supported My Activity source filters passed to `--sources`. */
export const SourcesSchema = z.enum(["all", "gemini-apps", "ai-mode"]);

/** Global configuration arguments for a `@maphew/atuin/gemini-takeout` instance. */
export const GlobalArgsSchema = z.object({
  watchDir: z.string().optional().describe(
    "Directory containing takeout-*.zip archives (defaults to ~/Takeout or ATUIN_GEMINI_WATCH_DIR)",
  ),
  stateDb: z.string().optional().describe(
    "Path to SQLite deduplication state database (defaults to OS data dir or ATUIN_GEMINI_STATE_DB)",
  ),
  logDir: z.string().optional().describe(
    "Directory for rotating ingest.log (defaults to <state-db-dir>/logs or ATUIN_GEMINI_LOG_DIR)",
  ),
  noLogFile: z.boolean().default(true).describe(
    "Disable writing rotating ingest.log on disk (Swamp captures structured logs and resource data)",
  ),
  harness: z.string().default("antigravity").describe(
    "Atuin --harness value used when pushing threads",
  ),
  grouping: GroupingSchema.default("auto").describe(
    "Thread grouping strategy: auto, day, or turn",
  ),
  sources: SourcesSchema.default("all").describe(
    "My Activity sources to ingest: all, gemini-apps, or ai-mode",
  ),
  atuinBin: z.string().default("atuin").describe(
    "Path or command name for the atuin CLI",
  ),
  pythonCommand: z.string().default("auto").describe(
    "Python launcher ('auto', 'python3', 'python', 'py', 'uv', or absolute path)",
  ),
  timeoutMs: z.number().int().positive().default(300_000).describe(
    "Subprocess execution timeout in milliseconds",
  ),
});

/** Inferred global arguments type. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Summary of a single thread batch returned by `import_gemini_threads.py --json`. */
export const ThreadBatchSchema = z.object({
  threadId: z.string(),
  harness: z.string(),
  entries: z.number().int().nonnegative(),
  messages: z.number().int().nonnegative(),
  title: z.string(),
  status: z.enum(["dry_run", "pushed", "marked_seen", "failed"]),
});

/** Resource schema for `dryRun`, `ingest`, and `markSeen` results. */
export const RunSummarySchema = z.object({
  mode: z.enum(["dry_run", "mark_seen", "ingest"]),
  ok: z.boolean(),
  target: z.string(),
  stateDb: z.string(),
  harness: z.string(),
  grouping: GroupingSchema,
  sources: SourcesSchema,
  archivesSeen: z.number().int().nonnegative(),
  archivesSkipped: z.number().int().nonnegative(),
  archivesProcessed: z.number().int().nonnegative(),
  archivesNoGemini: z.number().int().nonnegative(),
  archivesPartial: z.number().int().nonnegative(),
  archivesFailed: z.number().int().nonnegative(),
  archivesLimited: z.number().int().nonnegative(),
  entriesParsed: z.number().int().nonnegative(),
  entriesSkippedExisting: z.number().int().nonnegative(),
  entriesWouldPush: z.number().int().nonnegative(),
  entriesMarkedSeen: z.number().int().nonnegative(),
  entriesPushed: z.number().int().nonnegative(),
  entriesFailed: z.number().int().nonnegative(),
  threadsPushed: z.number().int().nonnegative(),
  threadsFailed: z.number().int().nonnegative(),
  nonGemini: z.number().int().nonnegative(),
  skippedNonPrompt: z.number().int().nonnegative(),
  malformed: z.number().int().nonnegative(),
  threads: z.array(ThreadBatchSchema),
  threadsTruncated: z.boolean(),
  errors: z.array(z.string()),
  ranAt: z.string(),
});

/** Inferred run summary resource type. */
export type RunSummary = z.infer<typeof RunSummarySchema>;

/** Resource schema for read-only `status` inspection results. */
export const StatusSchema = z.object({
  mode: z.literal("status"),
  ok: z.boolean(),
  watchDir: z.string(),
  watchDirExists: z.boolean(),
  archivesInWatchDir: z.number().int().nonnegative(),
  stateDb: z.string(),
  stateDbExists: z.boolean(),
  archivesComplete: z.number().int().nonnegative(),
  archivesPartial: z.number().int().nonnegative(),
  totalPushedFromArchives: z.number().int().nonnegative(),
  pushedEntries: z.number().int().nonnegative(),
  pushedSources: z.number().int().nonnegative(),
  trackedThreads: z.number().int().nonnegative(),
  lastProcessedAt: z.string().nullable(),
  errors: z.array(z.string()),
  checkedAt: z.string(),
});

/** Inferred status resource type. */
export type StatusSummary = z.infer<typeof StatusSchema>;

/** Arguments for the `status` method. */
export const StatusArgsSchema = z.object({
  watchDir: z.string().optional().describe(
    "Override watch directory for this status check",
  ),
  stateDb: z.string().optional().describe(
    "Override state.db path for this status check",
  ),
});

/** Arguments for the `dryRun` and `ingest` methods. */
export const IngestArgsSchema = z.object({
  file: z.string().optional().describe(
    "Ingest a single takeout-*.zip or MyActivity.json file instead of scanning watchDir",
  ),
  watchDir: z.string().optional().describe(
    "Override watch directory for this run",
  ),
  limit: z.number().int().positive().optional().describe(
    "Maximum number of unpushed entries to process in this run",
  ),
  force: z.boolean().optional().describe(
    "Re-inspect archives already marked complete in state.db",
  ),
  repush: z.boolean().optional().describe(
    "Ignore local pushed_entries dedup and rely on Atuin message ID dedup",
  ),
  sources: SourcesSchema.optional().describe(
    "Override My Activity sources filter for this run",
  ),
  grouping: GroupingSchema.optional().describe(
    "Override thread grouping mode for this run",
  ),
});

/** Arguments for the `markSeen` method. */
export const MarkSeenArgsSchema = z.object({
  file: z.string().optional().describe(
    "Backfill state.db from a single takeout-*.zip or MyActivity.json file",
  ),
  watchDir: z.string().optional().describe(
    "Override watch directory for this backfill",
  ),
  limit: z.number().int().positive().optional().describe(
    "Maximum number of unpushed entries to mark seen in this run",
  ),
  force: z.boolean().optional().describe(
    "Re-inspect archives already marked complete in state.db",
  ),
  sources: SourcesSchema.optional().describe(
    "Override My Activity sources filter for this backfill",
  ),
  grouping: GroupingSchema.optional().describe(
    "Override thread grouping mode for this backfill",
  ),
});

/** Raw subprocess invocation result returned by a `CommandRunner`. */
export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Injectable subprocess runner signature used for unit testing. */
export type CommandRunner = (
  cmd: string,
  args: string[],
  opts: { timeoutMs: number },
) => Promise<CommandResult>;

/** Resolved Python or `uv` launcher plus prefix arguments before the script path. */
export interface ResolvedLauncher {
  command: string;
  prefixArgs: string[];
  kind: "python" | "uv";
}

interface LoggerLike {
  debug?: (msg: string, props?: Record<string, unknown>) => void;
  info: (msg: string, props?: Record<string, unknown>) => void;
  warning?: (msg: string, props?: Record<string, unknown>) => void;
  error: (msg: string, props?: Record<string, unknown>) => void;
}

interface MethodContext {
  globalArgs: GlobalArgs;
  logger: LoggerLike;
  extensionFile: (relPath: string) => string;
  writeResource: (
    specName: string,
    instanceName: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

interface CheckContext {
  globalArgs: GlobalArgs;
  logger: LoggerLike;
}

const RawThreadBatchSchema = z.object({
  thread_id: z.string(),
  harness: z.string(),
  entries: z.number().int().nonnegative(),
  messages: z.number().int().nonnegative(),
  title: z.string(),
  status: z.enum(["dry_run", "pushed", "marked_seen", "failed"]),
});

const RawRunSummarySchema = z.object({
  mode: z.enum(["dry_run", "mark_seen", "ingest"]),
  ok: z.boolean(),
  target: z.string(),
  state_db: z.string(),
  harness: z.string(),
  grouping: GroupingSchema,
  sources: SourcesSchema,
  archives_seen: z.number().int().nonnegative(),
  archives_skipped: z.number().int().nonnegative(),
  archives_processed: z.number().int().nonnegative(),
  archives_no_gemini: z.number().int().nonnegative(),
  archives_partial: z.number().int().nonnegative(),
  archives_failed: z.number().int().nonnegative(),
  archives_limited: z.number().int().nonnegative(),
  entries_parsed: z.number().int().nonnegative(),
  entries_skipped_existing: z.number().int().nonnegative(),
  entries_would_push: z.number().int().nonnegative(),
  entries_marked_seen: z.number().int().nonnegative(),
  entries_pushed: z.number().int().nonnegative(),
  entries_failed: z.number().int().nonnegative(),
  threads_pushed: z.number().int().nonnegative(),
  threads_failed: z.number().int().nonnegative(),
  non_gemini: z.number().int().nonnegative(),
  skipped_non_prompt: z.number().int().nonnegative(),
  malformed: z.number().int().nonnegative(),
  threads: z.array(RawThreadBatchSchema),
  threads_truncated: z.boolean(),
  errors: z.array(z.string()),
});

const RawStatusSchema = z.object({
  mode: z.literal("status"),
  ok: z.boolean(),
  watch_dir: z.string(),
  watch_dir_exists: z.boolean(),
  archives_in_watch_dir: z.number().int().nonnegative(),
  state_db: z.string(),
  state_db_exists: z.boolean(),
  archives_complete: z.number().int().nonnegative(),
  archives_partial: z.number().int().nonnegative(),
  total_pushed_from_archives: z.number().int().nonnegative(),
  pushed_entries: z.number().int().nonnegative(),
  pushed_sources: z.number().int().nonnegative(),
  tracked_threads: z.number().int().nonnegative(),
  last_processed_at: z.string().nullable(),
  errors: z.array(z.string()),
});

const SCRIPT_NAME = "import_gemini_threads.py";
const MIN_PYTHON_MAJOR = 3;
const MIN_PYTHON_MINOR = 11;
const PROBE_TIMEOUT_MS = 15_000;
const decoder = new TextDecoder();

/** Default subprocess runner backed by `Deno.Command` with abort timeout. */
const defaultCommandRunner: CommandRunner = async (cmd, args, opts) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    // swamp-quality-ignore deno-command
    const command = new Deno.Command(cmd, {
      args,
      stdout: "piped",
      stderr: "piped",
      signal: controller.signal,
    });
    const out = await command.output();
    return {
      code: out.code,
      stdout: decoder.decode(out.stdout),
      stderr: decoder.decode(out.stderr),
    };
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(
        `Command timed out after ${opts.timeoutMs}ms: ${cmd} ${args.join(" ")}`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
};

let activeRunner: CommandRunner = defaultCommandRunner;

/** Replace the subprocess runner during tests; pass `null` to restore default. */
export function setCommandRunnerForTesting(runner: CommandRunner | null): void {
  activeRunner = runner ?? defaultCommandRunner;
}

function parsePythonVersion(output: string): [number, number] | null {
  if (/microsoft store/i.test(output)) {
    return null;
  }
  const match = output.match(/Python\s+(\d+)\.(\d+)/i);
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2])];
}

function isSupportedPythonVersion(version: [number, number] | null): boolean {
  if (!version) return false;
  const [major, minor] = version;
  return major > MIN_PYTHON_MAJOR ||
    (major === MIN_PYTHON_MAJOR && minor >= MIN_PYTHON_MINOR);
}

function launcherCandidates(
  pythonCommand: string,
  os: string,
): ResolvedLauncher[] {
  if (pythonCommand !== "auto") {
    const base = pythonCommand.replaceAll("\\", "/").split("/").pop() ?? "";
    const lower = base.toLowerCase();
    if (lower === "uv" || lower === "uv.exe") {
      return [{
        command: pythonCommand,
        prefixArgs: ["run", "--script"],
        kind: "uv",
      }];
    }
    if (lower === "py" || lower === "py.exe") {
      return [{ command: pythonCommand, prefixArgs: ["-3"], kind: "python" }];
    }
    return [{ command: pythonCommand, prefixArgs: [], kind: "python" }];
  }
  if (os === "windows") {
    return [
      { command: "python", prefixArgs: [], kind: "python" },
      { command: "py", prefixArgs: ["-3"], kind: "python" },
      { command: "python3", prefixArgs: [], kind: "python" },
      { command: "uv", prefixArgs: ["run", "--script"], kind: "uv" },
    ];
  }
  return [
    { command: "python3", prefixArgs: [], kind: "python" },
    { command: "python", prefixArgs: [], kind: "python" },
    { command: "uv", prefixArgs: ["run", "--script"], kind: "uv" },
  ];
}

/**
 * Resolve a Python 3.11+ interpreter or `uv` launcher for running the bundled
 * ingestor script.
 */
export async function resolvePythonCommand(
  pythonCommand: string,
  options?: { runner?: CommandRunner; os?: string },
): Promise<ResolvedLauncher> {
  const runner = options?.runner ?? activeRunner;
  const os = options?.os ?? Deno.build.os;
  const candidates = launcherCandidates(pythonCommand, os);
  const failures: string[] = [];

  for (const candidate of candidates) {
    const probeArgs = candidate.kind === "uv"
      ? ["--version"]
      : [...candidate.prefixArgs, "--version"];
    let result: CommandResult;
    try {
      result = await runner(candidate.command, probeArgs, {
        timeoutMs: PROBE_TIMEOUT_MS,
      });
    } catch (err) {
      failures.push(
        `${candidate.command}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      continue;
    }

    const combined = `${result.stdout}\n${result.stderr}`.trim();
    if (result.code !== 0) {
      failures.push(
        `${candidate.command}: exit ${result.code}${
          combined ? ` (${combined})` : ""
        }`,
      );
      continue;
    }

    if (candidate.kind === "uv") {
      return candidate;
    }

    if (/microsoft store/i.test(combined)) {
      failures.push(`${candidate.command}: Microsoft Store stub`);
      continue;
    }

    const version = parsePythonVersion(combined);
    if (!isSupportedPythonVersion(version)) {
      failures.push(
        `${candidate.command}: unsupported version (${
          combined || "unknown"
        }; need Python >= 3.11)`,
      );
      continue;
    }
    return candidate;
  }

  throw new Error(
    `Could not find Python >= 3.11 or uv (pythonCommand=${pythonCommand}). Tried: ${
      failures.join("; ")
    }`,
  );
}

/** Build argv for invoking `import_gemini_threads.py` in the requested mode. */
export function buildScriptArgs(
  scriptPath: string,
  mode: "status" | "dry_run" | "ingest" | "mark_seen",
  globalArgs: GlobalArgs,
  methodArgs: {
    file?: string;
    watchDir?: string;
    stateDb?: string;
    limit?: number;
    force?: boolean;
    repush?: boolean;
    sources?: "all" | "gemini-apps" | "ai-mode";
    grouping?: "auto" | "day" | "turn";
  },
): string[] {
  const args: string[] = [scriptPath, "--json"];

  if (mode === "status") {
    args.push("--status");
    const watchDir = methodArgs.watchDir ?? globalArgs.watchDir;
    const stateDb = methodArgs.stateDb ?? globalArgs.stateDb;
    if (watchDir) args.push("--watch-dir", watchDir);
    if (stateDb) args.push("--state-db", stateDb);
    return args;
  }

  if (methodArgs.file) {
    args.push("--file", methodArgs.file);
  } else {
    const watchDir = methodArgs.watchDir ?? globalArgs.watchDir;
    if (watchDir) args.push("--watch-dir", watchDir);
  }

  if (globalArgs.stateDb) args.push("--state-db", globalArgs.stateDb);
  if (globalArgs.logDir) args.push("--log-dir", globalArgs.logDir);
  if (globalArgs.noLogFile) args.push("--no-log-file");

  args.push("--harness", globalArgs.harness);
  args.push("--grouping", methodArgs.grouping ?? globalArgs.grouping);
  args.push("--sources", methodArgs.sources ?? globalArgs.sources);
  args.push("--atuin-bin", globalArgs.atuinBin);

  if (methodArgs.limit !== undefined) {
    args.push("--limit", String(methodArgs.limit));
  }
  if (methodArgs.force) args.push("--force");
  if (mode === "dry_run") {
    args.push("--dry-run");
    if (methodArgs.repush) args.push("--repush");
  } else if (mode === "mark_seen") {
    args.push("--mark-seen");
  } else if (methodArgs.repush) {
    args.push("--repush");
  }

  return args;
}

/** Parse and normalize JSON stdout from `--json` ingest/dry-run/mark-seen modes. */
export function parseRunSummary(stdout: string, ranAt: string): RunSummary {
  const parsedJson = JSON.parse(stdout);
  const raw = RawRunSummarySchema.parse(parsedJson);
  return {
    mode: raw.mode,
    ok: raw.ok,
    target: raw.target,
    stateDb: raw.state_db,
    harness: raw.harness,
    grouping: raw.grouping,
    sources: raw.sources,
    archivesSeen: raw.archives_seen,
    archivesSkipped: raw.archives_skipped,
    archivesProcessed: raw.archives_processed,
    archivesNoGemini: raw.archives_no_gemini,
    archivesPartial: raw.archives_partial,
    archivesFailed: raw.archives_failed,
    archivesLimited: raw.archives_limited,
    entriesParsed: raw.entries_parsed,
    entriesSkippedExisting: raw.entries_skipped_existing,
    entriesWouldPush: raw.entries_would_push,
    entriesMarkedSeen: raw.entries_marked_seen,
    entriesPushed: raw.entries_pushed,
    entriesFailed: raw.entries_failed,
    threadsPushed: raw.threads_pushed,
    threadsFailed: raw.threads_failed,
    nonGemini: raw.non_gemini,
    skippedNonPrompt: raw.skipped_non_prompt,
    malformed: raw.malformed,
    threads: raw.threads.map((item) => ({
      threadId: item.thread_id,
      harness: item.harness,
      entries: item.entries,
      messages: item.messages,
      title: item.title,
      status: item.status,
    })),
    threadsTruncated: raw.threads_truncated,
    errors: raw.errors,
    ranAt,
  };
}

/** Parse and normalize JSON stdout from `--status --json`. */
export function parseStatusSummary(
  stdout: string,
  checkedAt: string,
): StatusSummary {
  const parsedJson = JSON.parse(stdout);
  const raw = RawStatusSchema.parse(parsedJson);
  return {
    mode: raw.mode,
    ok: raw.ok,
    watchDir: raw.watch_dir,
    watchDirExists: raw.watch_dir_exists,
    archivesInWatchDir: raw.archives_in_watch_dir,
    stateDb: raw.state_db,
    stateDbExists: raw.state_db_exists,
    archivesComplete: raw.archives_complete,
    archivesPartial: raw.archives_partial,
    totalPushedFromArchives: raw.total_pushed_from_archives,
    pushedEntries: raw.pushed_entries,
    pushedSources: raw.pushed_sources,
    trackedThreads: raw.tracked_threads,
    lastProcessedAt: raw.last_processed_at,
    errors: raw.errors,
    checkedAt,
  };
}

function summarizeFailure(
  mode: string,
  result: CommandResult,
  parsedErrors: string[],
): string {
  const parts: string[] = [
    `gemini-takeout ${mode} failed (exit ${result.code})`,
  ];
  if (parsedErrors.length > 0) {
    parts.push(`errors: ${parsedErrors.join("; ")}`);
  }
  const stderr = result.stderr.trim();
  if (stderr) {
    parts.push(`stderr: ${stderr.slice(0, 600)}`);
  }
  return parts.join(" | ");
}

async function runMode(
  mode: "dry_run" | "ingest" | "mark_seen",
  instanceName: string,
  args: z.infer<typeof IngestArgsSchema>,
  context: MethodContext,
) {
  context.logger.info("Starting gemini-takeout {mode}", { mode });
  const launcher = await resolvePythonCommand(context.globalArgs.pythonCommand);
  const scriptPath = context.extensionFile(SCRIPT_NAME);
  const scriptArgs = buildScriptArgs(
    scriptPath,
    mode,
    context.globalArgs,
    args,
  );

  const result = await activeRunner(
    launcher.command,
    [...launcher.prefixArgs, ...scriptArgs],
    { timeoutMs: context.globalArgs.timeoutMs },
  );

  let summary: RunSummary;
  try {
    summary = parseRunSummary(result.stdout, new Date().toISOString());
  } catch (err) {
    throw new Error(
      `gemini-takeout ${mode} returned invalid JSON (exit ${result.code}): ${
        err instanceof Error ? err.message : String(err)
      }${
        result.stderr.trim()
          ? ` | stderr: ${result.stderr.trim().slice(0, 400)}`
          : ""
      }`,
    );
  }

  if (result.code !== 0 || !summary.ok) {
    throw new Error(summarizeFailure(mode, result, summary.errors));
  }

  const handle = await context.writeResource("run", instanceName, summary);
  context.logger.info(
    "Completed gemini-takeout {mode} (archivesSeen={archivesSeen}, pushed={entriesPushed}, wouldPush={entriesWouldPush}, markedSeen={entriesMarkedSeen})",
    {
      mode,
      archivesSeen: summary.archivesSeen,
      entriesPushed: summary.entriesPushed,
      entriesWouldPush: summary.entriesWouldPush,
      entriesMarkedSeen: summary.entriesMarkedSeen,
    },
  );
  return { dataHandles: [handle] };
}

/** Check whether the Atuin daemon reports healthy status. */
export async function checkAtuinDaemon(
  atuinBin: string,
  options?: { runner?: CommandRunner },
): Promise<{ pass: boolean; errors?: string[] }> {
  const runner = options?.runner ?? activeRunner;
  let result: CommandResult;
  try {
    result = await runner(atuinBin, ["daemon", "status"], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
  } catch (err) {
    return {
      pass: false,
      errors: [
        `Failed to run '${atuinBin} daemon status': ${
          err instanceof Error ? err.message : String(err)
        }`,
      ],
    };
  }

  const combined = `${result.stdout}\n${result.stderr}`.trim();
  if (result.code !== 0) {
    return {
      pass: false,
      errors: [
        `'${atuinBin} daemon status' exited ${result.code}: ${combined}`,
      ],
    };
  }
  if (/healthy:/i.test(combined) && /false/i.test(combined)) {
    return {
      pass: false,
      errors: [`Atuin daemon reports unhealthy: ${combined}`],
    };
  }
  return { pass: true };
}

/** Swamp model definition for `@maphew/atuin/gemini-takeout`. */
export const model = {
  type: "@maphew/atuin/gemini-takeout",
  version: "2026.12.22.1",
  globalArguments: GlobalArgsSchema,
  checks: {
    "python-runtime": {
      description:
        "Verify Python >= 3.11 or uv is available to execute import_gemini_threads.py",
      labels: ["dependency"],
      appliesTo: ["ingest", "markSeen"],
      execute: async (context: CheckContext) => {
        try {
          await resolvePythonCommand(context.globalArgs.pythonCommand);
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [err instanceof Error ? err.message : String(err)],
          };
        }
      },
    },
    "atuin-daemon": {
      description:
        "Verify atuin daemon status reports running and healthy before ingest",
      labels: ["live", "dependency"],
      appliesTo: ["ingest"],
      execute: async (context: CheckContext) => {
        return await checkAtuinDaemon(context.globalArgs.atuinBin);
      },
    },
  },
  resources: {
    run: {
      description:
        "Structured summary of a dryRun, ingest, or markSeen execution",
      schema: RunSummarySchema,
      lifetime: "30d" as const,
      garbageCollection: 20,
    },
    state: {
      description:
        "Read-only snapshot of watch directory and SQLite state.db counters",
      schema: StatusSchema,
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    status: {
      kind: "read" as const,
      description:
        "Inspect watch directory archive count and state.db counters without modifying state or calling atuin",
      arguments: StatusArgsSchema,
      execute: async (
        args: z.infer<typeof StatusArgsSchema>,
        context: MethodContext,
      ) => {
        context.logger.info("Starting gemini-takeout status check", {
          watchDir: args.watchDir ?? context.globalArgs.watchDir ?? "default",
        });
        const launcher = await resolvePythonCommand(
          context.globalArgs.pythonCommand,
        );
        const scriptPath = context.extensionFile(SCRIPT_NAME);
        const scriptArgs = buildScriptArgs(
          scriptPath,
          "status",
          context.globalArgs,
          args,
        );
        const result = await activeRunner(
          launcher.command,
          [...launcher.prefixArgs, ...scriptArgs],
          { timeoutMs: context.globalArgs.timeoutMs },
        );

        let status: StatusSummary;
        try {
          status = parseStatusSummary(result.stdout, new Date().toISOString());
        } catch (err) {
          throw new Error(
            `gemini-takeout status returned invalid JSON (exit ${result.code}): ${
              err instanceof Error ? err.message : String(err)
            }${
              result.stderr.trim()
                ? ` | stderr: ${result.stderr.trim().slice(0, 400)}`
                : ""
            }`,
          );
        }

        if (result.code !== 0 || !status.ok) {
          throw new Error(summarizeFailure("status", result, status.errors));
        }

        const handle = await context.writeResource(
          "state",
          "state-current",
          status,
        );
        context.logger.info(
          "Completed gemini-takeout status check (archives={archivesInWatchDir}, pushedEntries={pushedEntries})",
          {
            archivesInWatchDir: status.archivesInWatchDir,
            pushedEntries: status.pushedEntries,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    dryRun: {
      kind: "read" as const,
      description:
        "Parse and deduplicate Takeout archives without mutating state.db or calling atuin",
      arguments: IngestArgsSchema,
      execute: async (
        args: z.infer<typeof IngestArgsSchema>,
        context: MethodContext,
      ) => await runMode("dry_run", "run-dry-run", args, context),
    },
    ingest: {
      description:
        "Ingest new Gemini Apps and AI Mode turns into Atuin threads and update state.db",
      arguments: IngestArgsSchema,
      execute: async (
        args: z.infer<typeof IngestArgsSchema>,
        context: MethodContext,
      ) => await runMode("ingest", "run-ingest", args, context),
    },
    markSeen: {
      description: "Record entries as seen in state.db without calling atuin",
      arguments: MarkSeenArgsSchema,
      execute: async (
        args: z.infer<typeof MarkSeenArgsSchema>,
        context: MethodContext,
      ) => await runMode("mark_seen", "run-mark-seen", args, context),
    },
  },
};
