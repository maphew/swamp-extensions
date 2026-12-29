import { assertEquals } from "jsr:@std/assert@1.0.19";
import {
  actorForReviewRun,
  AGENT_TASK_INSTANCE,
  AGENT_TASK_TYPE,
  agentRunFromRecord,
  assertUsableCheckout,
  buildReviewPrompt,
  BUNDLED_SWEEPER_PROMPT,
  checkToolAvailable,
  combineVerifyResult,
  derivePrState,
  mergeVerdicts,
  mintReviewWorktree,
  model,
  parseRemoteRepo,
  parseReportForVerdicts,
  preflightTools,
  readAgentRunRecord,
  resolveRemoteForRepo,
  resolveSweeperPromptPath,
  reviewRunFailed,
  reviewSyncTargets,
  RUN_ACTOR_PREFIX,
  runAgent,
  TOPPED_UP_DETAIL,
  updateStrategyInstruction,
  verdictFileInstruction,
} from "./pr_sweep.ts";

Deno.test("derivePrState reads an open PR as not merged", () => {
  assertEquals(
    derivePrState({
      state: "OPEN",
      mergedAt: null,
      mergeStateStatus: "BLOCKED",
    }),
    { state: "OPEN", merged: false, mergeStateStatus: "BLOCKED" },
  );
});

Deno.test("derivePrState reads a merged PR as merged", () => {
  assertEquals(
    derivePrState({
      state: "MERGED",
      mergedAt: "2026-10-02T23:46:57Z",
      mergeStateStatus: "UNKNOWN",
    }),
    { state: "MERGED", merged: true, mergeStateStatus: "UNKNOWN" },
  );
});

Deno.test("derivePrState trusts state MERGED when mergedAt is absent", () => {
  assertEquals(derivePrState({ state: "MERGED" }).merged, true);
});

Deno.test("derivePrState flags merged on a non-null mergedAt alone", () => {
  assertEquals(
    derivePrState({ state: "OPEN", mergedAt: "2026-10-02T23:46:57Z" }).merged,
    true,
  );
});

Deno.test("derivePrState falls back to unknown for absent fields", () => {
  assertEquals(derivePrState({}), {
    state: "unknown",
    merged: false,
    mergeStateStatus: "unknown",
  });
});

Deno.test("parseReportForVerdicts reads the 'PR #n: verdict' format", () => {
  const verdicts = parseReportForVerdicts([
    "PR #7040: merged",
    "PR #7041: conflict — main moved on",
    "PR #7042: skipped",
  ].join("\n"));

  assertEquals(verdicts.size, 3);
  assertEquals(verdicts.get(7040)?.verdict, "merged");
  assertEquals(verdicts.get(7041)?.verdict, "conflict");
  assertEquals(verdicts.get(7041)?.reason, "— main moved on");
  assertEquals(verdicts.get(7042)?.verdict, "skipped");
  assertEquals(verdicts.get(7042)?.reason, undefined);
});

Deno.test("parseReportForVerdicts reads bolded em-dash PR lines", () => {
  const verdicts = parseReportForVerdicts([
    "**PR #7040** — merged",
    "**PR #7041**: merged",
  ].join("\n"));

  assertEquals(verdicts.size, 2);
  assertEquals(verdicts.get(7040)?.verdict, "merged");
  assertEquals(verdicts.get(7041)?.verdict, "merged");
});

Deno.test("parseReportForVerdicts reads an undecorated hyphen PR line", () => {
  const verdicts = parseReportForVerdicts("PR #7040 - merged");
  assertEquals(verdicts.get(7040)?.verdict, "merged");
});

Deno.test("parseReportForVerdicts ignores a dash line that is not a verdict", () => {
  const verdicts = parseReportForVerdicts("PR #7040 — Fix the rate limiter");
  assertEquals(verdicts.size, 0);
});

Deno.test("nonterminal colon narration cannot authorize partial sync", () => {
  const batch = [{
    number: 42,
    title: "Fix rate limiting",
    headRefName: "fix-rate-limiting",
    baseRefName: "main",
  }];
  const verdicts = parseReportForVerdicts("PR #42: reviewing changes");
  assertEquals(verdicts.size, 0);
  assertEquals(
    reviewSyncTargets(batch, verdicts, { exitCode: 1 }),
    [],
  );
});

Deno.test("parseReportForVerdicts lowercases the verdict", () => {
  const verdicts = parseReportForVerdicts("PR #7040: Merged");
  assertEquals(verdicts.get(7040)?.verdict, "merged");
});

Deno.test("parseReportForVerdicts ignores lines without a PR reference", () => {
  const verdicts = parseReportForVerdicts([
    "Swept 3 PRs.",
    "Summary: 1 merged, 2 skipped",
    "- #7040 merged",
  ].join("\n"));

  assertEquals(verdicts.size, 0);
});

Deno.test("parseReportForVerdicts lets a later line win for the same PR", () => {
  const verdicts = parseReportForVerdicts([
    "PR #7040: conflict",
    "PR #7040: merged after rebase",
  ].join("\n"));

  assertEquals(verdicts.get(7040)?.verdict, "merged");
  assertEquals(verdicts.get(7040)?.reason, "after rebase");
});

// Regression: agents routinely end verdicts and notes with sentence
// punctuation ("merged.", "merged: main moved on"). Without stripping it,
// "merged." does not equal "merged" and every verdict lands as unknown —
// the exact symptom this model was written to fix.
Deno.test("parseReportForVerdicts strips trailing sentence punctuation", () => {
  const report = [
    "**PR #7040 — merged.**",
    "**PR #7040 — merged: main moved on**",
    "**PR #7040 — skipped (no upstream activity).**",
    "PR #7040: merged.",
  ].join("\n");
  const verdicts = parseReportForVerdicts(report);

  // Later lines win; the last one is "PR #7040: merged." with no note.
  assertEquals(verdicts.size, 1);
  assertEquals(verdicts.get(7040)?.verdict, "merged");
  assertEquals(verdicts.get(7040)?.reason, undefined);

  // Each form parses on its own.
  const oneAtATime = [
    "**PR #7040 — merged.**",
    "**PR #7040 — merged: main moved on**",
    "**PR #7040 — skipped (no upstream activity).**",
    "PR #7040: merged.",
  ].map((line) => parseReportForVerdicts(line));
  assertEquals(oneAtATime[0].get(7040)?.verdict, "merged");
  assertEquals(oneAtATime[1].get(7040)?.verdict, "merged");
  assertEquals(oneAtATime[1].get(7040)?.reason, "main moved on");
  assertEquals(oneAtATime[2].get(7040)?.verdict, "skipped");
  assertEquals(oneAtATime[2].get(7040)?.reason, "(no upstream activity)");
  assertEquals(oneAtATime[3].get(7040)?.verdict, "merged");
});

Deno.test("verdictFileInstruction names the path and the append contract", () => {
  const instruction = verdictFileInstruction("/tmp/foo/verdicts.txt");
  assertEquals(instruction.includes("/tmp/foo/verdicts.txt"), true);
  assertEquals(instruction.includes(">>"), true);
  assertEquals(instruction.includes("PR #<number>: <action>"), true);
});

Deno.test("mergeVerdicts prefers the durable file over stdout", () => {
  // The file is written per PR during the run; stdout is a truncated fallback.
  const fromStdout = parseReportForVerdicts("PR #7040: merged");
  const fromFile = parseReportForVerdicts("PR #7040: skipped — draft");
  const merged = mergeVerdicts(fromStdout, fromFile);
  assertEquals(merged.get(7040)?.verdict, "skipped");
  assertEquals(merged.get(7040)?.reason, "— draft");
});

Deno.test("mergeVerdicts keeps stdout verdicts the file missed", () => {
  // An agent that ignored the file contract still yields verdicts from stdout.
  const fromStdout = parseReportForVerdicts(
    ["PR #7040: merged", "PR #7041: skipped"].join("\n"),
  );
  const fromFile = parseReportForVerdicts("PR #7040: merged");
  const merged = mergeVerdicts(fromStdout, fromFile);
  assertEquals(merged.size, 2);
  assertEquals(merged.get(7040)?.verdict, "merged");
  assertEquals(merged.get(7041)?.verdict, "skipped");
});

Deno.test("parseRemoteRepo reads https URLs", () => {
  assertEquals(
    parseRemoteRepo("https://github.com/Kilo-Org/kilocode.git"),
    "Kilo-Org/kilocode",
  );
  assertEquals(
    parseRemoteRepo("https://github.com/maphew/kilo-cloud"),
    "maphew/kilo-cloud",
  );
});

Deno.test("parseRemoteRepo reads scp-style SSH URLs", () => {
  assertEquals(
    parseRemoteRepo("git@github.com:Kilo-Org/cloud.git"),
    "Kilo-Org/cloud",
  );
  assertEquals(
    parseRemoteRepo("git@github.com:maphew/kilocode.git"),
    "maphew/kilocode",
  );
});

Deno.test("parseRemoteRepo reads ssh:// URLs", () => {
  assertEquals(
    parseRemoteRepo("ssh://git@github.com/maphew/kilo-cloud.git"),
    "maphew/kilo-cloud",
  );
});

Deno.test("parseRemoteRepo returns null for local paths", () => {
  assertEquals(parseRemoteRepo("../kilo-cloud"), null);
  assertEquals(parseRemoteRepo("/work/repo"), null);
  assertEquals(parseRemoteRepo("file:///srv/git/one-level"), null);
});

Deno.test("resolveRemoteForRepo prefers the conventional base/fork names", () => {
  const remotes = [
    { name: "origin", url: "https://github.com/maphew/kilo-cloud.git" },
    { name: "upstream", url: "https://github.com/Kilo-Org/cloud.git" },
  ];
  assertEquals(
    resolveRemoteForRepo(remotes, "Kilo-Org/cloud", ["upstream"]),
    "upstream",
  );
  assertEquals(
    resolveRemoteForRepo(remotes, "maphew/kilo-cloud", ["origin", "fork"]),
    "origin",
  );
});

Deno.test("resolveRemoteForRepo matches by URL when names are unconventional", () => {
  const remotes = [
    { name: "fork", url: "git@github.com:maphew/kilo-cloud.git" },
    { name: "base", url: "git@github.com:Kilo-Org/cloud.git" },
  ];
  assertEquals(
    resolveRemoteForRepo(remotes, "Kilo-Org/cloud", ["upstream"]),
    "base",
  );
  assertEquals(
    resolveRemoteForRepo(remotes, "maphew/kilo-cloud", ["origin", "fork"]),
    "fork",
  );
});

Deno.test("resolveRemoteForRepo never falls back to the wrong repo", () => {
  const remotes = [
    { name: "origin", url: "https://github.com/maphew/kilo-cloud.git" },
  ];
  assertEquals(
    resolveRemoteForRepo(remotes, "Kilo-Org/cloud", ["upstream"]),
    null,
  );
});

Deno.test("combineVerifyResult keeps the prior outcome when still current", () => {
  const prior = { status: "updated" as const };
  assertEquals(combineVerifyResult(prior, { status: "up-to-date" }), prior);
});

Deno.test("combineVerifyResult records drift when the base moved mid-sweep", () => {
  assertEquals(
    combineVerifyResult({ status: "up-to-date" }, { status: "updated" }),
    { status: "updated", detail: TOPPED_UP_DETAIL },
  );
});

Deno.test("combineVerifyResult passes fresh failures through as-is", () => {
  const fresh = { status: "conflict" as const, detail: "boom" };
  assertEquals(
    combineVerifyResult({ status: "up-to-date" }, fresh),
    fresh,
  );
});

Deno.test("sweep defaults to merge and resync", () => {
  const parsed = model.methods.sweep.arguments.parse({
    upstreamRepo: "a/b",
    forkRepo: "c/d",
    workdir: "/x",
  });
  assertEquals(parsed.updateStrategy, "merge");
  assertEquals(parsed.resyncBehind, true);
});

Deno.test("updateStrategyInstruction states the merge and rebase contracts", () => {
  const merge = updateStrategyInstruction("merge");
  const rebase = updateStrategyInstruction("rebase");
  assertEquals(merge.includes("never force-push"), true);
  assertEquals(merge.includes("do not rebase"), true);
  assertEquals(rebase.includes("--force-with-lease"), true);
  assertEquals(rebase.includes("never bare --force"), true);
});

Deno.test("buildReviewPrompt names the batch, strategy and verdict file", () => {
  const prompt = buildReviewPrompt(
    {
      upstreamRepo: "Kilo-Org/kilocode",
      forkRepo: "maphew/kilocode",
      mainBranch: "main",
    },
    [{ number: 7040, title: "Fix rate limiting" }],
    { updateStrategy: "merge", verdictPath: "/tmp/v.txt" },
  );
  assertEquals(prompt.includes("Kilo-Org/kilocode"), true);
  assertEquals(prompt.includes("maphew/kilocode"), true);
  assertEquals(prompt.includes("PR #7040: Fix rate limiting"), true);
  assertEquals(prompt.includes("do not rebase"), true);
  assertEquals(prompt.includes("/tmp/v.txt"), true);
});

Deno.test("buildReviewPrompt scopes the batch so one agent reports per PR", () => {
  const prompt = buildReviewPrompt(
    { upstreamRepo: "a/b", forkRepo: "c/b", mainBranch: "main" },
    [{ number: 1, title: "x" }, { number: 2, title: "y" }],
    { updateStrategy: "merge", verdictPath: "/tmp/v.txt" },
  );
  assertEquals(prompt.includes("exactly these 2 pull request(s)"), true);
  assertEquals(prompt.includes("#1, #2"), true);
  assertEquals(prompt.includes("one verdict line per PR in the batch"), true);
});

Deno.test("resolveSweeperPromptPath prefers an explicit override", () => {
  assertEquals(
    resolveSweeperPromptPath(
      { sweeperPrompt: "/custom.md", swampRepoDir: "/swamp" },
      { bundled: "/bundled.md", exists: () => true },
    ),
    "/custom.md",
  );
});

Deno.test("resolveSweeperPromptPath falls back to the bundled prompt", () => {
  // No override, and the legacy repo-local path is absent -> bundled.
  assertEquals(
    resolveSweeperPromptPath(
      { swampRepoDir: "/swamp" },
      { bundled: "/bundled.md", exists: () => false },
    ),
    "/bundled.md",
  );
  assertEquals(
    resolveSweeperPromptPath(
      {},
      { bundled: "/bundled.md", exists: () => true },
    ),
    "/bundled.md",
  );
});

Deno.test("resolveSweeperPromptPath honors a legacy repo-local prompt", () => {
  assertEquals(
    resolveSweeperPromptPath(
      { swampRepoDir: "/swamp" },
      {
        bundled: "/bundled.md",
        exists: (p) => p === "/swamp/.kilo/agents/pr-sweeper.md",
      },
    ),
    "/swamp/.kilo/agents/pr-sweeper.md",
  );
});

Deno.test("the bundled sweeper prompt ships with the extension", async () => {
  // Guards against an additionalFiles entry that is never actually bundled.
  const prompt = await Deno.readTextFile(
    new URL(`../${BUNDLED_SWEEPER_PROMPT}`, import.meta.url),
  );
  assertEquals(prompt.includes("PR Sweeper"), true);
  assertEquals(prompt.includes("PR #<number>"), true);
});

// ---------- composable steps: pure seams ----------------------------------

import {
  normalizeRun,
  planReviewBatches,
  prInstanceName,
  resyncBehindPrs,
  sanitizeRefSegment,
  sweepBaseRef,
  sweepForkRef,
  tallyPrs,
  withQueueRepoPair,
} from "./pr_sweep.ts";

Deno.test("planReviewBatches keeps the whole list as one batch when batchSize is 0", () => {
  assertEquals(
    planReviewBatches([{ number: 1 }, { number: 2 }, { number: 3 }], 0),
    [[1, 2, 3]],
  );
});

Deno.test("planReviewBatches splits into batches of at most n, in order", () => {
  const prs = [1, 2, 3, 4, 5].map((number) => ({ number }));
  assertEquals(planReviewBatches(prs, 2), [[1, 2], [3, 4], [5]]);
});

Deno.test("planReviewBatches returns no batches for an empty list", () => {
  assertEquals(planReviewBatches([], 3), []);
});

Deno.test("withQueueRepoPair fills an omitted repo pair from the queue", () => {
  const queue = {
    upstreamRepo: "Kilo-Org/kilocode",
    forkRepo: "maphew/kilocode",
    listedAt: "2026-10-18T00:00:00.000Z",
    prs: [],
    truncated: false,
  };
  assertEquals(
    withQueueRepoPair({ batchSize: 0 }, queue),
    {
      batchSize: 0,
      upstreamRepo: "Kilo-Org/kilocode",
      forkRepo: "maphew/kilocode",
    },
  );
});

Deno.test("withQueueRepoPair leaves explicit arguments alone", () => {
  const queue = {
    upstreamRepo: "Kilo-Org/kilocode",
    forkRepo: "maphew/kilocode",
    listedAt: "2026-10-18T00:00:00.000Z",
    prs: [],
    truncated: false,
  };
  const args = { upstreamRepo: "other/up", forkRepo: "me/up" };
  assertEquals(withQueueRepoPair(args, queue), args);
});

Deno.test("withQueueRepoPair keeps a partial explicit pair for normalizeRun to reject", () => {
  const queue = {
    upstreamRepo: "Kilo-Org/kilocode",
    forkRepo: "maphew/kilocode",
    listedAt: "2026-10-18T00:00:00.000Z",
    prs: [],
    truncated: false,
  };
  assertEquals(
    withQueueRepoPair({ upstreamRepo: "other/up" }, queue),
    { upstreamRepo: "other/up", forkRepo: "maphew/kilocode" },
  );
});

Deno.test("normalizeRun applies step defaults", () => {
  const { repo, settings } = normalizeRun({
    upstreamRepo: "Kilo-Org/kilocode",
    forkRepo: "maphew/kilocode",
  });
  assertEquals(repo, {
    upstreamRepo: "Kilo-Org/kilocode",
    forkRepo: "maphew/kilocode",
  });
  assertEquals(settings, {
    agent: "kilo",
    model: "",
    mainBranch: "main",
    swampRepoDir: undefined,
    sweeperPrompt: undefined,
    updateStrategy: "merge",
  });
});

Deno.test("normalizeRun carries a model through the step settings", () => {
  const { settings } = normalizeRun({
    upstreamRepo: "Kilo-Org/kilocode",
    forkRepo: "maphew/kilocode",
    model: "zai-coding-plan/glm-5.3",
  });
  assertEquals(settings.model, "zai-coding-plan/glm-5.3");
});

Deno.test("normalizeRun refuses a step with no repo pair", () => {
  let message = "";
  try {
    normalizeRun({});
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  assertEquals(message.includes("upstreamRepo and forkRepo"), true);
});

Deno.test("prInstanceName is stable per upstream repo and PR number", () => {
  assertEquals(
    prInstanceName("Kilo-Org/kilocode", 7040),
    "Kilo-Org-kilocode-7040",
  );
});

Deno.test("tallyPrs counts pending separately from skipped and failed", () => {
  const tally = tallyPrs([
    { number: 1, title: "a", verdict: "merged" },
    { number: 2, title: "b", verdict: "merged", merged: true },
    { number: 3, title: "c", verdict: "skipped" },
    { number: 4, title: "d", verdict: "conflict" },
    { number: 5, title: "e", verdict: "pending" },
    { number: 6, title: "f", verdict: "reviewed" },
  ]);
  assertEquals(tally, {
    mergedCount: 2,
    skippedCount: 1,
    failedCount: 1,
    // `reviewed` is a real verdict, not a pending one: the PR was handled.
    pendingCount: 1,
  });
});

Deno.test("tallyPrs counts an unknown verdict as pending", () => {
  assertEquals(
    tallyPrs([{ number: 1, title: "a", verdict: "unknown" }]).pendingCount,
    1,
  );
});

Deno.test("review routes its agent through @maphew/agent-task's run primitive", () => {
  assertEquals(AGENT_TASK_TYPE, "@maphew/agent-task");
  assertEquals(AGENT_TASK_INSTANCE, "agent-task-queue");
  assertEquals(RUN_ACTOR_PREFIX, "pr-sweep-");
});

Deno.test("review run actors retain the full UUID for collision resistance", () => {
  const first = actorForReviewRun("01234567-89ab-cdef-0123-456789abcdef");
  const second = actorForReviewRun("01234567-fedc-ba98-7654-fedcba987654");
  assertEquals(first === second, false);
  assertEquals(first, "pr-sweep-01234567-89ab-cdef-0123-456789abcdef");
});

Deno.test("missing agent run records do not discard durable verdicts", () => {
  const verdictFileText = "PR #7040: merged";
  assertEquals(agentRunFromRecord(undefined, verdictFileText), {
    stdout: "",
    stderr: "",
    exitCode: 1,
    runnerError: "agent-task run record was unavailable",
    verdictFileText,
  });
});

Deno.test("runner errors fail reviews and prevent branch sync", () => {
  const batch = [
    { number: 1, title: "one", headRefName: "one", baseRefName: "main" },
    { number: 2, title: "two", headRefName: "two", baseRefName: "main" },
  ];
  const verdicts = new Map([[1, { verdict: "reviewed" }]]);
  assertEquals(reviewRunFailed({ exitCode: 0, runnerError: "" }), true);
  assertEquals(
    reviewSyncTargets(batch, verdicts, {
      exitCode: 0,
      runnerError: "dependency unavailable",
    }),
    [],
  );
  assertEquals(
    reviewSyncTargets(batch, verdicts, { exitCode: 1 }),
    [batch[0]],
  );
});

Deno.test("agent run lookup queries only the actor's record", async () => {
  let predicate = "";
  const record = await readAgentRunRecord({
    queryData: async (query) => {
      predicate = query;
      return [{ name: "run-pr-sweep-actor", attributes: { exitCode: 0 } }];
    },
  }, "pr-sweep-actor");
  assertEquals(
    predicate,
    'modelName == "agent-task-queue" && specName == "run" && name == "run-pr-sweep-actor"',
  );
  assertEquals(record?.attributes?.exitCode, 0);
});

Deno.test("runAgent preserves verdicts when the runner reports failure", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pr-sweep-runner-test-" });
  const systemPromptPath = `${tempDir}/system-prompt.md`;
  await Deno.writeTextFile(systemPromptPath, "system prompt");
  let verdictPath = "";
  let agentWorkdir = "";
  let disposed = false;
  const run = await runAgent(
    {
      runModel: async (options) => {
        agentWorkdir = String(options.arguments?.workdir ?? "");
        const prompt = String(options.arguments?.prompt ?? "");
        verdictPath = prompt.match(
          /append exactly one line to `([^`]+)`/i,
        )?.[1] ?? "";
        if (verdictPath) {
          await Deno.writeTextFile(verdictPath, "PR #7040: merged");
        }
        return { ok: false, error: { message: "" } };
      },
      queryData: async () => [],
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    },
    {
      upstreamRepo: "owner/repo",
      forkRepo: "fork/repo",
      workdir: `${tempDir}/repo`,
      agent: "kilo",
      model: "",
      mainBranch: "main",
      updateStrategy: "merge",
    },
    [{ number: 7040, title: "Fix" }],
    systemPromptPath,
    () =>
      Promise.resolve({
        path: `${tempDir}/review-worktree`,
        dispose: () => {
          disposed = true;
          return Promise.resolve();
        },
      }),
  );

  try {
    assertEquals(agentWorkdir, `${tempDir}/review-worktree`);
    assertEquals(disposed, true);
    assertEquals(verdictPath.length > 0, true);
    assertEquals(run.exitCode, 1);
    assertEquals(
      run.runnerError,
      "runModel returned failure without an error message",
    );
    assertEquals(run.stderr.includes("runModel returned failure"), true);
    assertEquals(run.verdictFileText, "PR #7040: merged");
    assertEquals(
      parseReportForVerdicts(run.verdictFileText).get(7040)?.verdict,
      "merged",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("mintReviewWorktree isolates a review from the operator checkout", async () => {
  const root = await Deno.makeTempDir({ prefix: "pr-sweep-mint-test-" });
  const checkout = `${root}/checkout`;
  const git = (args: string[], cwd: string) =>
    new Deno.Command("git", {
      args,
      cwd,
      stdout: "piped",
      stderr: "piped",
    }).output();
  try {
    await Deno.mkdir(checkout);
    await git(["init", "-q"], checkout);
    await git(["config", "user.email", "test@example.com"], checkout);
    await git(["config", "user.name", "Test"], checkout);
    await git(["config", "commit.gpgsign", "false"], checkout);
    await Deno.writeTextFile(`${checkout}/README.md`, "hello\n");
    await git(["add", "README.md"], checkout);
    await git(["commit", "-q", "-m", "init"], checkout);

    const review = await mintReviewWorktree(checkout);
    try {
      assertEquals(review.path.includes("swamp-pr-sweep-review-"), true);
      const marker = `${review.path}/agent-wrote-this.txt`;
      await Deno.writeTextFile(marker, "work\n");
      assertEquals(
        await Deno.readTextFile(`${checkout}/agent-wrote-this.txt`)
          .then(() => true)
          .catch(() => false),
        false,
      );
      const listed = new TextDecoder().decode(
        (await git(["worktree", "list", "--porcelain"], checkout)).stdout,
      );
      assertEquals(listed.includes(review.path), true);
    } finally {
      await review.dispose();
      await review.dispose();
    }
    assertEquals(
      await Deno.stat(review.path).then(() => true).catch(() => false),
      false,
    );
    const after = new TextDecoder().decode(
      (await git(["worktree", "list", "--porcelain"], checkout)).stdout,
    );
    assertEquals(after.includes(review.path), false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("mintReviewWorktree fails named when the checkout is not a git tree", async () => {
  const checkout = await Deno.makeTempDir({ prefix: "pr-sweep-nogit-" });
  try {
    let message = "";
    try {
      await mintReviewWorktree(checkout);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    assertEquals(
      message.includes("could not create an isolated worktree"),
      true,
    );
  } finally {
    await Deno.remove(checkout, { recursive: true });
  }
});

Deno.test("runAgent disposes the review worktree when the runner throws", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pr-sweep-runner-throw-" });
  const systemPromptPath = `${tempDir}/system-prompt.md`;
  await Deno.writeTextFile(systemPromptPath, "system prompt");
  let disposed = false;
  try {
    let runnerError = "";
    try {
      await runAgent(
        {
          runModel: () => {
            throw new Error("runner exploded");
          },
          queryData: () => Promise.resolve([]),
          logger: { info: () => {}, warn: () => {}, error: () => {} },
        },
        {
          upstreamRepo: "owner/repo",
          forkRepo: "fork/repo",
          workdir: `${tempDir}/repo`,
          agent: "kilo",
          model: "",
          mainBranch: "main",
          updateStrategy: "merge",
        },
        [{ number: 7040, title: "Fix" }],
        systemPromptPath,
        () =>
          Promise.resolve({
            path: `${tempDir}/review-worktree`,
            dispose: () => {
              disposed = true;
              return Promise.resolve();
            },
          }),
      );
    } catch (error) {
      runnerError = error instanceof Error ? error.message : String(error);
    }
    assertEquals(runnerError, "");
    assertEquals(disposed, true);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("the behavior exposes the composable steps and the sweep convenience", () => {
  assertEquals(
    Object.keys(model.methods).sort(),
    ["list", "review", "summary", "sweep", "sync", "verdicts"],
  );
});

Deno.test("review defaults its batch and sync settings", () => {
  const parsed = model.methods.review.arguments.parse({
    upstreamRepo: "Kilo-Org/kilocode",
    forkRepo: "maphew/kilocode",
  });
  assertEquals(parsed.numbers, []);
  assertEquals(parsed.resyncBehind, true);
  assertEquals(parsed.updateStrategy, "merge");
  assertEquals(parsed.model, "");
});

Deno.test("list reports its batch grouping input default", () => {
  assertEquals(model.methods.list.arguments.parse({}).batchSize, 0);
});

Deno.test("assertUsableCheckout rejects a directory outside git", async () => {
  const workdir = await Deno.makeTempDir({ prefix: "pr-sweep-not-git-" });
  try {
    let message = "";
    try {
      await assertUsableCheckout(workdir, {
        signal: new AbortController().signal,
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    assertEquals(message.includes("not a git work tree"), true);
  } finally {
    await Deno.remove(workdir, { recursive: true });
  }
});

Deno.test("assertUsableCheckout accepts a git work tree", async () => {
  const workdir = await Deno.makeTempDir({ prefix: "pr-sweep-git-" });
  try {
    const init = await new Deno.Command("git", {
      args: ["init", workdir],
      stdout: "null",
      stderr: "null",
    }).output();
    assertEquals(init.code, 0);
    await assertUsableCheckout(workdir, {
      signal: new AbortController().signal,
    });
  } finally {
    await Deno.remove(workdir, { recursive: true });
  }
});

Deno.test("checkToolAvailable passes when the probe finds the tool", async () => {
  const probed: string[] = [];
  await checkToolAvailable("gh", async (tool) => {
    probed.push(tool);
    return 0;
  });
  assertEquals(probed, ["gh"]);
});

Deno.test("checkToolAvailable treats a non-zero --version exit as present", async () => {
  await checkToolAvailable("kilo", async () => 2);
});

Deno.test("checkToolAvailable fails fast naming the missing tool", async () => {
  let message = "";
  try {
    await checkToolAvailable("opencode", async () => null);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  assertEquals(message.includes("'opencode'"), true);
  assertEquals(message.includes("not found on PATH"), true);
});

Deno.test("preflightTools probes git and gh, and the agent only when asked", async () => {
  const seen: string[][] = [];
  let logged = 0;
  const ctx = {
    logger: {
      info: () => {
        logged += 1;
      },
    },
  };
  await preflightTools({}, ctx, async (tool) => {
    seen.push([tool]);
    return 0;
  });
  assertEquals(seen.flat(), ["git", "gh"]);

  seen.length = 0;
  const tools = await preflightTools(
    { needsAgent: true, agent: "codex" },
    ctx,
    async (tool) => {
      seen.push([tool]);
      return 0;
    },
  );
  assertEquals(seen.flat(), ["git", "gh", "codex"]);
  assertEquals(tools, ["git", "gh", "codex"]);
  assertEquals(logged, 2);
});

Deno.test("sanitizeRefSegment, sweepBaseRef, and sweepForkRef avoid collisions and invalid git refs", () => {
  assertEquals(sanitizeRefSegment("feat/sub"), "feat-sub");
  assertEquals(sanitizeRefSegment("a..b.lock"), "a-b");
  assertEquals(sanitizeRefSegment("...--..."), "ref");
  assertEquals(sanitizeRefSegment("owner/repo.git"), "owner-repo.git");

  const base1 = sweepBaseRef("run-1", 1, "main");
  const base2 = sweepBaseRef("run-2", 1, "main");
  const base3 = sweepBaseRef("run-1", 2, "main");
  assertEquals(base1 !== base2, true);
  assertEquals(base1 !== base3, true);
  assertEquals(base1.startsWith("refs/swamp-sweep/base/"), true);

  // Same branch name across different forks, PR numbers, or runs must differ.
  const forkA = sweepForkRef("run-1", "alice/repo", 10, "fix");
  const forkB = sweepForkRef("run-1", "bob/repo", 10, "fix");
  const forkPr = sweepForkRef("run-1", "alice/repo", 11, "fix");
  const forkRun = sweepForkRef("run-2", "alice/repo", 10, "fix");
  assertEquals(new Set([forkA, forkB, forkPr, forkRun]).size, 4);

  // Slash vs flat branch name cannot create git file-vs-directory ref conflict.
  const flat = sweepForkRef("run-1", "alice/repo", 10, "feat");
  const nested = sweepForkRef("run-1", "alice/repo", 10, "feat/sub");
  assertEquals(flat !== nested, true);
  assertEquals(nested.endsWith("/feat-sub"), true);
});

Deno.test("resyncBehindPrs isolates FETCH_HEAD and tmpRef under concurrent sweeps (merge and rebase)", async () => {
  const git = async (cwd: string, args: string[]) => {
    const out = await new Deno.Command("git", {
      args,
      cwd,
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stdout = new TextDecoder().decode(out.stdout).trim();
    const stderr = new TextDecoder().decode(out.stderr).trim();
    if (out.code !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed (${cwd}): ${stderr || stdout}`,
      );
    }
    return stdout;
  };

  const prevGitSshCommand = Deno.env.get("GIT_SSH_COMMAND");
  const sshShimDir = await Deno.makeTempDir({ prefix: "pr-sweep-ssh-shim-" });
  const sshShim = `${sshShimDir}/git-local-ssh.sh`;
  await Deno.writeTextFile(
    sshShim,
    `#!/usr/bin/env bash
set -euo pipefail
exec bash -c "\${@: -1}"
`,
  );
  await Deno.chmod(sshShim, 0o755);
  Deno.env.set("GIT_SSH_COMMAND", sshShim);

  try {
    for (const strategy of ["merge", "rebase"] as const) {
      const root = await Deno.makeTempDir({
        prefix: `pr-sweep-race-${strategy}-`,
      });
      try {
        const upstreamBare = `${root}/org/repo.git`;
        const forkABare = `${root}/alice/repo.git`;
        const forkBBare = `${root}/bob/repo.git`;
        const seed = `${root}/seed`;
        const workdir = `${root}/workdir`;
        const upstreamUrl = `ssh://git@localhost${upstreamBare}`;
        const forkAUrl = `ssh://git@localhost${forkABare}`;
        const forkBUrl = `ssh://git@localhost${forkBBare}`;

        await Deno.mkdir(`${root}/org`, { recursive: true });
        await Deno.mkdir(`${root}/alice`, { recursive: true });
        await Deno.mkdir(`${root}/bob`, { recursive: true });
        await git(root, ["init", "--bare", "-b", "main", upstreamBare]);
        await git(root, ["init", "--bare", "-b", "main", forkABare]);
        await git(root, ["init", "--bare", "-b", "main", forkBBare]);

        await git(root, ["clone", upstreamBare, seed]);
        await git(seed, ["config", "user.email", "test@example.com"]);
        await git(seed, ["config", "user.name", "Test"]);
        await git(seed, ["config", "commit.gpgsign", "false"]);
        await Deno.writeTextFile(`${seed}/base.txt`, "u1\n");
        await git(seed, ["add", "base.txt"]);
        await git(seed, ["commit", "-m", "U1"]);
        await git(seed, ["push", "origin", "main"]);

        // Create branch `fix` on forkA with a.txt.
        await git(seed, ["checkout", "-b", "fix"]);
        await Deno.writeTextFile(`${seed}/a.txt`, "from-alice\n");
        await git(seed, ["add", "a.txt"]);
        await git(seed, ["commit", "-m", "FA"]);
        await git(seed, ["push", forkABare, "fix:refs/heads/fix"]);

        // Create same-named branch `fix` on forkB with b.txt.
        await git(seed, ["checkout", "-B", "fix", "main"]);
        await Deno.writeTextFile(`${seed}/b.txt`, "from-bob\n");
        await git(seed, ["add", "b.txt"]);
        await git(seed, ["commit", "-m", "FB"]);
        await git(seed, ["push", forkBBare, "fix:refs/heads/fix"]);

        // Advance upstream main from U1 to U2.
        await git(seed, ["checkout", "main"]);
        await Deno.writeTextFile(`${seed}/base.txt`, "u2\n");
        await git(seed, ["add", "base.txt"]);
        await git(seed, ["commit", "-m", "U2"]);
        await git(seed, ["push", "origin", "main"]);
        const u2Sha = await git(upstreamBare, ["rev-parse", "refs/heads/main"]);

        // One shared local checkout resolving real owner/repo ssh:// URLs locally.
        await git(root, ["clone", upstreamBare, workdir]);
        await git(workdir, ["config", "user.email", "test@example.com"]);
        await git(workdir, ["config", "user.name", "Test"]);
        await git(workdir, ["config", "commit.gpgsign", "false"]);
        await git(workdir, ["remote", "set-url", "origin", upstreamUrl]);
        await git(workdir, ["remote", "add", "upstream", upstreamUrl]);
        await git(workdir, ["remote", "add", "forkA", forkAUrl]);
        await git(workdir, ["remote", "add", "forkB", forkBUrl]);

        const sentinel =
          "0123456789abcdef0123456789abcdef01234567\t\trefs/heads/sentinel\n";
        await Deno.writeTextFile(`${workdir}/.git/FETCH_HEAD`, sentinel);

        const ctx = {
          globalArgs: {},
          definition: { id: "test", name: "pr-sweep", version: "1" },
          signal: new AbortController().signal,
          extensionFile: () => "",
          writeResource: () => Promise.resolve({ name: "noop" }),
          createFileWriter: () => ({
            writeText: () =>
              Promise.resolve({ name: "noop", path: "/dev/null" }),
          }),
          logger: { info: () => {}, warn: () => {}, error: () => {} },
        };

        const [resA, resB] = await Promise.all([
          resyncBehindPrs(
            {
              upstreamRepo: "org/repo",
              forkRepo: "alice/repo",
              workdir,
              agent: "kilo",
              mainBranch: "main",
              updateStrategy: strategy,
            },
            [{ number: 1, headRefName: "fix", baseRefName: "main" }],
            new Map(),
            ctx,
          ),
          resyncBehindPrs(
            {
              upstreamRepo: "org/repo",
              forkRepo: "bob/repo",
              workdir,
              agent: "kilo",
              mainBranch: "main",
              updateStrategy: strategy,
            },
            [{ number: 2, headRefName: "fix", baseRefName: "main" }],
            new Map(),
            ctx,
          ),
        ]);

        assertEquals(
          resA.get(1)?.status,
          "updated",
          JSON.stringify(resA.get(1)),
        );
        assertEquals(
          resB.get(2)?.status,
          "updated",
          JSON.stringify(resB.get(2)),
        );

        // Both forks descend from U2 and retain only their own commit's file.
        const forkASha = await git(forkABare, ["rev-parse", "refs/heads/fix"]);
        const forkBSha = await git(forkBBare, ["rev-parse", "refs/heads/fix"]);
        await git(forkABare, ["merge-base", "--is-ancestor", u2Sha, forkASha]);
        await git(forkBBare, ["merge-base", "--is-ancestor", u2Sha, forkBSha]);
        const filesA =
          (await git(forkABare, ["ls-tree", "--name-only", forkASha])).split(
            "\n",
          ).sort();
        const filesB =
          (await git(forkBBare, ["ls-tree", "--name-only", forkBSha])).split(
            "\n",
          ).sort();
        assertEquals(filesA, ["a.txt", "base.txt"]);
        assertEquals(filesB, ["b.txt", "base.txt"]);

        // Shared FETCH_HEAD sentinel must remain untouched.
        assertEquals(
          await Deno.readTextFile(`${workdir}/.git/FETCH_HEAD`),
          sentinel,
        );

        // Zero leaked refs/swamp-sweep/* refs or throwaway worktrees.
        assertEquals(
          await git(workdir, ["for-each-ref", "refs/swamp-sweep/"]),
          "",
        );
        const worktrees = await git(workdir, [
          "worktree",
          "list",
          "--porcelain",
        ]);
        assertEquals(
          worktrees.split("\n").filter((l) => l.startsWith("worktree ")).length,
          1,
        );
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    }
  } finally {
    if (prevGitSshCommand === undefined) Deno.env.delete("GIT_SSH_COMMAND");
    else Deno.env.set("GIT_SSH_COMMAND", prevGitSshCommand);
    await Deno.remove(sshShimDir, { recursive: true });
  }
});
