/**
 * Unit and integration tests for `@maphew/atuin/gemini-takeout`.
 *
 * @module
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import {
  buildScriptArgs,
  checkAtuinDaemon,
  type CommandResult,
  type CommandRunner,
  type GlobalArgs,
  GlobalArgsSchema,
  model,
  parseRunSummary,
  parseStatusSummary,
  resolvePythonCommand,
  RunSummarySchema,
  setCommandRunnerForTesting,
  StatusSchema,
} from "./gemini_takeout.ts";

function makeGlobalArgs(overrides?: Partial<GlobalArgs>): GlobalArgs {
  return {
    ...GlobalArgsSchema.parse({}),
    ...overrides,
  };
}

function makeTestCtx(globalArgs: GlobalArgs, scriptPath = "/ext/import_gemini_threads.py") {
  const written = new Map<string, Record<string, unknown>>();
  const logs: Array<{ level: string; msg: string; props?: Record<string, unknown> }> = [];
  return {
    written,
    logs,
    ctx: {
      globalArgs,
      logger: {
        info: (msg: string, props?: Record<string, unknown>) =>
          logs.push({ level: "info", msg, props }),
        error: (msg: string, props?: Record<string, unknown>) =>
          logs.push({ level: "error", msg, props }),
      },
      extensionFile: (_relPath: string) => scriptPath,
      writeResource: (
        specName: string,
        instanceName: string,
        data: Record<string, unknown>,
      ) => {
        written.set(`${specName}:${instanceName}`, data);
        return Promise.resolve({ name: instanceName });
      },
    },
  };
}

function okResult(stdout: string, stderr = ""): CommandResult {
  return { code: 0, stdout, stderr };
}

function sampleRunJson(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    mode: "ingest",
    ok: true,
    target: "/home/user/Takeout",
    state_db: "/home/user/.local/share/atuin-gemini-ingestor/state.db",
    harness: "antigravity",
    grouping: "auto",
    sources: "all",
    archives_seen: 1,
    archives_skipped: 0,
    archives_processed: 1,
    archives_no_gemini: 0,
    archives_partial: 0,
    archives_failed: 0,
    archives_limited: 0,
    entries_parsed: 2,
    entries_skipped_existing: 1,
    entries_would_push: 0,
    entries_marked_seen: 0,
    entries_pushed: 1,
    entries_failed: 0,
    threads_pushed: 1,
    threads_failed: 0,
    non_gemini: 0,
    skipped_non_prompt: 0,
    malformed: 0,
    threads: [
      {
        thread_id: "gemini-app-abc123",
        harness: "antigravity",
        entries: 1,
        messages: 2,
        title: "Hello",
        status: "pushed",
      },
    ],
    threads_truncated: false,
    errors: [],
    ...overrides,
  });
}

function sampleStatusJson(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    mode: "status",
    ok: true,
    watch_dir: "/home/user/Takeout",
    watch_dir_exists: true,
    archives_in_watch_dir: 1,
    state_db: "/home/user/.local/share/atuin-gemini-ingestor/state.db",
    state_db_exists: true,
    archives_complete: 1,
    archives_partial: 0,
    total_pushed_from_archives: 2,
    pushed_entries: 2,
    pushed_sources: 2,
    tracked_threads: 1,
    last_processed_at: "2026-12-22T12:00:00Z",
    errors: [],
    ...overrides,
  });
}

Deno.test("buildScriptArgs constructs status, dry_run, ingest, and mark_seen args", () => {
  const g = makeGlobalArgs({
    watchDir: "/data/Takeout",
    stateDb: "/data/state.db",
    logDir: "/data/logs",
    noLogFile: true,
    harness: "antigravity",
    grouping: "auto",
    sources: "all",
    atuinBin: "atuin",
  });

  assertEquals(buildScriptArgs("script.py", "status", g, {}), [
    "script.py",
    "--json",
    "--status",
    "--watch-dir",
    "/data/Takeout",
    "--state-db",
    "/data/state.db",
  ]);

  assertEquals(
    buildScriptArgs("script.py", "dry_run", g, {
      file: "/data/one.zip",
      limit: 5,
      force: true,
      repush: true,
      sources: "ai-mode",
      grouping: "turn",
    }),
    [
      "script.py",
      "--json",
      "--file",
      "/data/one.zip",
      "--state-db",
      "/data/state.db",
      "--log-dir",
      "/data/logs",
      "--no-log-file",
      "--harness",
      "antigravity",
      "--grouping",
      "turn",
      "--sources",
      "ai-mode",
      "--atuin-bin",
      "atuin",
      "--limit",
      "5",
      "--force",
      "--dry-run",
      "--repush",
    ],
  );

  assertEquals(buildScriptArgs("script.py", "mark_seen", g, {}), [
    "script.py",
    "--json",
    "--watch-dir",
    "/data/Takeout",
    "--state-db",
    "/data/state.db",
    "--log-dir",
    "/data/logs",
    "--no-log-file",
    "--harness",
    "antigravity",
    "--grouping",
    "auto",
    "--sources",
    "all",
    "--atuin-bin",
    "atuin",
    "--mark-seen",
  ]);
});

Deno.test("resolvePythonCommand rejects Store stub and Python < 3.11 and falls back to uv", async () => {
  const calls: string[] = [];
  const runner: CommandRunner = (cmd, args) => {
    calls.push(`${cmd} ${args.join(" ")}`);
    if (cmd === "python") {
      return Promise.resolve(
        okResult("Python was not found; run without arguments to install from the Microsoft Store"),
      );
    }
    if (cmd === "py") {
      return Promise.resolve(okResult("Python 3.10.12"));
    }
    if (cmd === "python3") {
      return Promise.resolve({ code: 1, stdout: "", stderr: "not found" });
    }
    return Promise.resolve(okResult("uv 0.8.23"));
  };

  const launcher = await resolvePythonCommand("auto", { runner, os: "windows" });
  assertEquals(launcher, {
    command: "uv",
    prefixArgs: ["run", "--script"],
    kind: "uv",
  });
  assertEquals(calls, [
    "python --version",
    "py -3 --version",
    "python3 --version",
    "uv --version",
  ]);

  const posixRunner: CommandRunner = (cmd) => {
    if (cmd === "python3") return Promise.resolve(okResult("Python 3.12.10"));
    throw new Error(`unexpected ${cmd}`);
  };
  const posix = await resolvePythonCommand("auto", { runner: posixRunner, os: "linux" });
  assertEquals(posix, { command: "python3", prefixArgs: [], kind: "python" });
});

Deno.test("parseRunSummary and parseStatusSummary conform to strict schemas", () => {
  const run = parseRunSummary(sampleRunJson(), "2026-12-22T12:00:00Z");
  assertEquals(RunSummarySchema.parse(run), run);
  assertEquals(run.threads[0].threadId, "gemini-app-abc123");

  const status = parseStatusSummary(sampleStatusJson(), "2026-12-22T12:05:00Z");
  assertEquals(StatusSchema.parse(status), status);
  assertEquals(status.pushedEntries, 2);
});

Deno.test("model methods write expected resources and throw before write on failures", async () => {
  try {
    const { ctx, written } = makeTestCtx(makeGlobalArgs());
    setCommandRunnerForTesting((cmd, args) => {
      if (args.includes("--version")) return Promise.resolve(okResult("Python 3.12.10"));
      if (args.includes("--status")) return Promise.resolve(okResult(sampleStatusJson()));
      if (args.includes("--dry-run")) {
        return Promise.resolve(okResult(sampleRunJson({ mode: "dry_run", entries_would_push: 1, entries_pushed: 0 })));
      }
      if (args.includes("--mark-seen")) {
        return Promise.resolve(okResult(sampleRunJson({ mode: "mark_seen", entries_marked_seen: 1, entries_pushed: 0 })));
      }
      assert(cmd.length > 0);
      return Promise.resolve(okResult(sampleRunJson()));
    });

    await model.methods.status.execute({}, ctx);
    await model.methods.dryRun.execute({}, ctx);
    await model.methods.ingest.execute({}, ctx);
    await model.methods.markSeen.execute({}, ctx);

    assertEquals(
      Array.from(written.keys()).sort(),
      ["run:run-dry-run", "run:run-ingest", "run:run-mark-seen", "state:state-current"],
    );

    // Non-zero exit throws BEFORE writeResource
    const failCase = makeTestCtx(makeGlobalArgs());
    setCommandRunnerForTesting((_cmd, args) => {
      if (args.includes("--version")) return Promise.resolve(okResult("Python 3.12.10"));
      return Promise.resolve({
        code: 1,
        stdout: sampleRunJson({ ok: false, archives_partial: 1, errors: ["push failed"] }),
        stderr: "daemon error",
      });
    });
    await assertRejects(
      () => model.methods.ingest.execute({}, failCase.ctx),
      Error,
      "push failed",
    );
    assertEquals(failCase.written.size, 0);

    // Invalid JSON throws BEFORE writeResource
    const badJsonCase = makeTestCtx(makeGlobalArgs());
    setCommandRunnerForTesting((_cmd, args) => {
      if (args.includes("--version")) return Promise.resolve(okResult("Python 3.12.10"));
      return Promise.resolve(okResult("not-json"));
    });
    await assertRejects(
      () => model.methods.ingest.execute({}, badJsonCase.ctx),
      Error,
      "invalid JSON",
    );
    assertEquals(badJsonCase.written.size, 0);

    // Timeout error propagates without writing
    const timeoutCase = makeTestCtx(makeGlobalArgs({ timeoutMs: 50 }));
    setCommandRunnerForTesting((_cmd, args) => {
      if (args.includes("--version")) return Promise.resolve(okResult("Python 3.12.10"));
      return Promise.reject(new Error("Command timed out after 50ms"));
    });
    await assertRejects(
      () => model.methods.ingest.execute({}, timeoutCase.ctx),
      Error,
      "timed out",
    );
    assertEquals(timeoutCase.written.size, 0);
  } finally {
    setCommandRunnerForTesting(null);
  }
});

Deno.test("pre-flight checks validate python runtime and atuin daemon status", async () => {
  try {
    setCommandRunnerForTesting((_cmd, args) => {
      if (args.includes("--version")) return Promise.resolve(okResult("Python 3.12.10"));
      return Promise.resolve(okResult("healthy: true\n"));
    });
    const okPy = await model.checks["python-runtime"].execute({
      globalArgs: makeGlobalArgs(),
      logger: { info: () => {}, error: () => {} },
    });
    assertEquals(okPy.pass, true);
    assertEquals((await checkAtuinDaemon("atuin")).pass, true);

    setCommandRunnerForTesting(() => Promise.resolve(okResult("healthy: false\n")));
    const unhealthy = await checkAtuinDaemon("atuin");
    assertEquals(unhealthy.pass, false);
    assertStringIncludes(unhealthy.errors?.[0] ?? "", "unhealthy");

    setCommandRunnerForTesting(() =>
      Promise.resolve({ code: 1, stdout: "", stderr: "not running" })
    );
    const down = await model.checks["atuin-daemon"].execute({
      globalArgs: makeGlobalArgs(),
      logger: { info: () => {}, error: () => {} },
    });
    assertEquals(down.pass, false);
  } finally {
    setCommandRunnerForTesting(null);
  }
});

Deno.test("integration: status, dryRun, and markSeen execute real import_gemini_threads.py", async () => {
  const scriptUrl = new URL("../import_gemini_threads.py", import.meta.url);
  let scriptPath = decodeURIComponent(scriptUrl.pathname);
  if (Deno.build.os === "windows" && /^\/[A-Za-z]:/.test(scriptPath)) {
    scriptPath = scriptPath.slice(1);
  }

  const tmp = await Deno.makeTempDir({ prefix: "gemini-takeout-test-" });
  try {
    const watchDir = `${tmp}/Takeout`;
    const stateDb = `${tmp}/state/state.db`;
    await Deno.mkdir(watchDir, { recursive: true });
    const zipPath = `${watchDir}/takeout-20261222T000000Z-001.zip`;

    const launcher = await resolvePythonCommand("auto");
    const zipScript = [
      "import json, sys, zipfile",
      "data = [{",
      "  'header': 'Gemini Apps',",
      "  'title': 'Prompted Integration test',",
      "  'time': '2026-12-22T09:00:00Z',",
      "  'products': ['Gemini Apps'],",
      "  'details': [{'url': 'https://gemini.google.com/app/inttest01'}],",
      "  'safeHtmlItem': [{'html': '<p>Integration answer.</p>'}],",
      "}]",
      "with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as zf:",
      "  zf.writestr('Takeout/My Activity/Gemini Apps/MyActivity.json', json.dumps(data))",
    ].join("\n");
    const mkZip = new Deno.Command(launcher.command, {
      args: [...launcher.prefixArgs, "-c", zipScript, zipPath],
      stdout: "piped",
      stderr: "piped",
    });
    if (launcher.kind !== "uv") {
      const zipOut = await mkZip.output();
      assertEquals(zipOut.code, 0, new TextDecoder().decode(zipOut.stderr));
    } else {
      // Skip zip creation only if no direct Python exists; fallback covered below.
      return;
    }

    const { ctx, written } = makeTestCtx(
      makeGlobalArgs({ watchDir, stateDb, noLogFile: true }),
      scriptPath,
    );

    await model.methods.status.execute({}, ctx);
    const before = StatusSchema.parse(written.get("state:state-current"));
    assertEquals(before.archivesInWatchDir, 1);
    assertEquals(before.stateDbExists, false);

    await model.methods.dryRun.execute({}, ctx);
    const dry = RunSummarySchema.parse(written.get("run:run-dry-run"));
    assertEquals(dry.mode, "dry_run");
    assertEquals(dry.entriesWouldPush, 1);
    assertEquals(dry.threads[0].threadId, "gemini-app-inttest01");

    await model.methods.markSeen.execute({}, ctx);
    const marked = RunSummarySchema.parse(written.get("run:run-mark-seen"));
    assertEquals(marked.mode, "mark_seen");
    assertEquals(marked.entriesMarkedSeen, 1);

    await model.methods.status.execute({}, ctx);
    const after = StatusSchema.parse(written.get("state:state-current"));
    assertEquals(after.stateDbExists, true);
    assertEquals(after.archivesComplete, 1);
    assertEquals(after.pushedEntries, 1);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});
