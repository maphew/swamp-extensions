import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  actorFor,
  branchLanded,
  branchNameFor,
  buildAgentInvocation,
  buildTaskPrompt,
  coerceWorkdirMap,
  matchWorkdir,
  model,
  normalizeBdIssue,
  normalizePath,
  renderManifestReport,
  renderSweepReport,
  runnerInstruction,
  sandboxNameFor,
  sandboxPathFor,
  sandboxVerdict,
  sanitizeInstanceName,
  skipReason,
} from "./agent_task.ts";

Deno.test("normalizeBdIssue reads bd snake_case fields", () => {
  const issue = normalizeBdIssue({
    id: "myswamp-abc",
    title: "Do the thing",
    description: "Details",
    priority: 1,
    issue_type: "bug",
    dependency_count: 2,
    labels: ["security", "waiting-on-user"],
  });
  assertEquals(issue, {
    id: "myswamp-abc",
    title: "Do the thing",
    description: "Details",
    priority: 1,
    issueType: "bug",
    dependencyCount: 2,
    labels: ["security", "waiting-on-user"],
  });
});

Deno.test("normalizeBdIssue falls back to camelCase fields", () => {
  const issue = normalizeBdIssue({
    id: "x",
    issueType: "feature",
    dependencyCount: 3,
  });
  assertEquals(issue.issueType, "feature");
  assertEquals(issue.dependencyCount, 3);
});

Deno.test("normalizeBdIssue defaults missing fields", () => {
  const issue = normalizeBdIssue({ id: "x" });
  assertEquals(issue.priority, 2);
  assertEquals(issue.issueType, "task");
  assertEquals(issue.dependencyCount, 0);
  assertEquals(issue.description, "");
  assertEquals(issue.labels, []);
});

Deno.test("skipReason drops a human-blocked label", () => {
  const issue = normalizeBdIssue({ id: "x", labels: ["waiting-on-user"] });
  assertEquals(skipReason(issue), "label:waiting-on-user");
});

Deno.test("skipReason drops a spike", () => {
  const issue = normalizeBdIssue({ id: "x", issue_type: "spike" });
  assertEquals(skipReason(issue), "type:spike");
});

Deno.test("skipReason drops an epic: a container is not a dispatch unit", () => {
  // bd ready returns epics (verified on bd 1.3.1), so this default is what
  // keeps one from being handed to an agent as if it were implementation.
  const issue = normalizeBdIssue({
    id: "x",
    issue_type: "epic",
    labels: [],
  });
  assertEquals(skipReason(issue), "type:epic");
});

Deno.test("skipReason drops a convoy for the same reason", () => {
  const issue = normalizeBdIssue({ id: "x", issue_type: "convoy" });
  assertEquals(skipReason(issue), "type:convoy");
});

Deno.test("skipReason still admits a plain feature", () => {
  const issue = normalizeBdIssue({ id: "x", issue_type: "feature" });
  assertEquals(skipReason(issue), null);
});

Deno.test("skipReason drops an issue with open dependencies", () => {
  const issue = normalizeBdIssue({ id: "x", dependency_count: 1 });
  assertEquals(skipReason(issue), "blocked-by-dependencies");
});

Deno.test("skipReason returns null for an actionable task", () => {
  const issue = normalizeBdIssue({ id: "x", issue_type: "task" });
  assertEquals(skipReason(issue), null);
});

Deno.test("matchWorkdir chooses the longest matching prefix", () => {
  const map = {
    myswamp: "/repo/a",
    "myswamp-pih": "/repo/b",
  };
  assertEquals(matchWorkdir("myswamp-pih-1", map), "/repo/b");
  assertEquals(matchWorkdir("myswamp-xyz", map), "/repo/a");
});

Deno.test("matchWorkdir returns null when nothing matches", () => {
  assertEquals(matchWorkdir("other-1", { myswamp: "/repo/a" }), null);
});

Deno.test("branchNameFor flattens slashes and scopes to bd/", () => {
  assertEquals(branchNameFor("myswamp-xcy"), "bd/myswamp-xcy");
  assertEquals(branchNameFor("a/b"), "bd/a-b");
});

Deno.test("actorFor flattens the branch into the actor", () => {
  assertEquals(actorFor("kilo", "bd/myswamp-xcy"), "kilo-bd-myswamp-xcy");
});

Deno.test("sanitizeInstanceName keeps safe characters and strips edges", () => {
  assertEquals(sanitizeInstanceName("bd/myswamp-xcy"), "bd-myswamp-xcy");
  assertEquals(sanitizeInstanceName("---"), "unknown");
  assertEquals(sanitizeInstanceName(""), "unknown");
});

Deno.test("sandboxNameFor is repo plus flattened issue id", () => {
  assertEquals(
    sandboxNameFor("/home/user/repo", "myswamp-xcy"),
    "repo-myswamp-xcy",
  );
  assertEquals(sandboxNameFor("/repo/", "a/b"), "repo-a-b");
  assertEquals(sandboxNameFor("/repo", ""), "repo-task");
});

Deno.test("sandboxPathFor joins an absolute root", () => {
  assertEquals(
    sandboxPathFor("/srv/.worktrees", "/home/user/repo", "myswamp-xcy"),
    "/srv/.worktrees/repo-myswamp-xcy",
  );
});

Deno.test("sandboxPathFor resolves a relative root against the source", () => {
  assertEquals(
    sandboxPathFor("../.worktrees", "/home/user/repo/", "myswamp-xcy"),
    "/home/user/.worktrees/repo-myswamp-xcy",
  );
});

Deno.test("normalizePath collapses dot segments", () => {
  assertEquals(normalizePath("/repo/."), "/repo");
  assertEquals(normalizePath("/repo/./sub/.."), "/repo");
  assertEquals(normalizePath("."), ".");
  assertEquals(normalizePath("a/./b"), "a/b");
  assertEquals(normalizePath("/"), "/");
});

Deno.test("sandboxNameFor survives a bare dot workdir", () => {
  assertEquals(sandboxNameFor(".", "myswamp-jrzh"), "repo-myswamp-jrzh");
  assertEquals(sandboxNameFor("/repo/.", "myswamp-jrzh"), "repo-myswamp-jrzh");
});

Deno.test("sandboxPathFor never emits /./ or trailing dot segments", () => {
  assertEquals(
    sandboxPathFor("/srv/.worktrees", "/home/user/repo/.", "myswamp-xcy"),
    "/srv/.worktrees/repo-myswamp-xcy",
  );
  assertEquals(
    sandboxPathFor("../.worktrees", "/home/user/repo/.", "myswamp-xcy"),
    "/home/user/.worktrees/repo-myswamp-xcy",
  );
});

Deno.test("sandboxVerdict never removes a dirty worktree", () => {
  assertEquals(
    sandboxVerdict({ dirty: true, merged: true, prState: "MERGED" }),
    {
      removable: false,
      reason: "uncommitted changes",
    },
  );
});

Deno.test("sandboxVerdict removes merged and closed-PR worktrees", () => {
  assertEquals(sandboxVerdict({ dirty: false, merged: true, prState: null }), {
    removable: true,
    reason: null,
  });
  assertEquals(
    sandboxVerdict({ dirty: false, merged: false, prState: "closed" }),
    { removable: true, reason: null },
  );
});

Deno.test("sandboxVerdict keeps an unmerged, unclosed worktree", () => {
  assertEquals(
    sandboxVerdict({ dirty: false, merged: false, prState: "OPEN" }),
    {
      removable: false,
      reason: "PR is open",
    },
  );
  assertEquals(sandboxVerdict({ dirty: false, merged: false, prState: null }), {
    removable: false,
    reason: "branch not merged",
  });
});

Deno.test("coerceWorkdirMap passes an object through", () => {
  assertEquals(coerceWorkdirMap({ a: "/x" }), { a: "/x" });
});

Deno.test("coerceWorkdirMap parses a JSON string", () => {
  assertEquals(coerceWorkdirMap('{"a":"/x"}'), { a: "/x" });
});

Deno.test("coerceWorkdirMap rejects an array", () => {
  assertThrows(() => coerceWorkdirMap(["a"]));
});

Deno.test("coerceWorkdirMap rejects malformed JSON", () => {
  assertThrows(() => coerceWorkdirMap("{not json"));
});

Deno.test("buildAgentInvocation gives claude the full prompt positionally", () => {
  const inv = buildAgentInvocation("claude", {
    prompt: "task",
    systemPrompt: "sys",
    workingDir: "/repo",
  });
  assertEquals(inv.binary, "claude");
  assertEquals(inv.args, [
    "-p",
    "--dangerously-skip-permissions",
    "sys\n\ntask",
  ]);
});

Deno.test("buildAgentInvocation gives claude --model when a model is set", () => {
  const inv = buildAgentInvocation("claude", {
    prompt: "task",
    systemPrompt: "sys",
    workingDir: "/repo",
    model: "zai-coding-plan/glm-5.3",
  });
  assertEquals(inv.args, [
    "-p",
    "--dangerously-skip-permissions",
    "--model",
    "zai-coding-plan/glm-5.3",
    "sys\n\ntask",
  ]);
});

Deno.test("buildAgentInvocation gives codex the prompt positionally", () => {
  const inv = buildAgentInvocation("codex", {
    prompt: "task",
    systemPrompt: "sys",
    workingDir: "/repo",
  });
  assertEquals(inv.args, [
    "exec",
    "--dangerously-bypass-approvals-and-sandbox",
    "sys\n\ntask",
  ]);
});

Deno.test("buildAgentInvocation gives codex -m when a model is set", () => {
  const inv = buildAgentInvocation("codex", {
    prompt: "task",
    systemPrompt: "sys",
    workingDir: "/repo",
    model: "gpt-5.4",
  });
  assertEquals(inv.args, [
    "exec",
    "--dangerously-bypass-approvals-and-sandbox",
    "-m",
    "gpt-5.4",
    "sys\n\ntask",
  ]);
});

Deno.test("buildAgentInvocation splits opencode into task and system prompt", () => {
  const inv = buildAgentInvocation("opencode", {
    prompt: "task",
    systemPrompt: "sys",
    workingDir: "/repo",
  });
  assertEquals(inv.args, ["task", "--system-prompt=sys"]);
});

Deno.test("buildAgentInvocation gives opencode -m before the prompt", () => {
  const inv = buildAgentInvocation("opencode", {
    prompt: "task",
    systemPrompt: "sys",
    workingDir: "/repo",
    model: "zai-coding-plan/glm-5.3",
  });
  assertEquals(inv.args, [
    "-m",
    "zai-coding-plan/glm-5.3",
    "task",
    "--system-prompt=sys",
  ]);
});

Deno.test("buildAgentInvocation runs pi headlessly with its own system prompt", () => {
  const inv = buildAgentInvocation("pi", {
    prompt: "task",
    systemPrompt: "sys",
    workingDir: "/repo",
  });
  assertEquals(inv.binary, "pi");
  assertEquals(inv.args, [
    "--print",
    "--mode",
    "text",
    "--system-prompt",
    "sys",
    "--approve",
    "--",
    "task",
  ]);
});

Deno.test("buildAgentInvocation gives pi --model when a model is set", () => {
  const inv = buildAgentInvocation("pi", {
    prompt: "task",
    systemPrompt: "sys",
    workingDir: "/repo",
    model: "kilo/kilo-auto/efficient",
  });
  assertEquals(inv.args, [
    "--print",
    "--mode",
    "text",
    "--model",
    "kilo/kilo-auto/efficient",
    "--system-prompt",
    "sys",
    "--approve",
    "--",
    "task",
  ]);
});

Deno.test("buildAgentInvocation sends kilo the dir and full prompt", () => {
  const inv = buildAgentInvocation("kilo", {
    prompt: "task",
    systemPrompt: "sys",
    workingDir: "/repo",
  });
  assertEquals(inv.args, [
    "run",
    "--auto",
    "--dir",
    "/repo",
    "--",
    "sys\n\ntask",
  ]);
});

Deno.test("buildAgentInvocation puts kilo's -m before the prompt separator", () => {
  const inv = buildAgentInvocation("kilo", {
    prompt: "task",
    systemPrompt: "sys",
    workingDir: "/repo",
    model: "kilo/kilo-auto/efficient",
  });
  assertEquals(inv.args, [
    "run",
    "--auto",
    "--dir",
    "/repo",
    "-m",
    "kilo/kilo-auto/efficient",
    "--",
    "sys\n\ntask",
  ]);
});

Deno.test("models default to empty on run, dispatch, sweep, and filterQueue", () => {
  assertEquals(
    model.methods.run.arguments.parse({ prompt: "x", workdir: "/repo" }).model,
    "",
  );
  assertEquals(
    model.methods.dispatch.arguments.parse({
      workdir: "/repo",
      branch: "bd/x",
      task: "go",
    }).model,
    "",
  );
  assertEquals(model.methods.sweep.arguments.parse({}).model, "");
  assertEquals(
    model.methods.filterQueue.arguments.parse({ workdirMap: {} }).model,
    "",
  );
});

Deno.test("a candidate's model survives the manifest round-trip", () => {
  const parsed = model.resources.manifest.schema.parse({
    generatedAt: "2026-10-23T00:00:00Z",
    base: "main",
    agent: "kilo",
    candidates: [{
      id: "myswamp-xcy",
      title: "T",
      priority: 1,
      issueType: "task",
      workdir: "/repo",
      branch: "bd/myswamp-xcy",
      base: "main",
      agent: "kilo",
      model: "zai-coding-plan/glm-5.3",
      task: "go",
    }],
    dropped: [],
    unmapped: [],
    truncated: false,
  });
  assertEquals(parsed.candidates[0].model, "zai-coding-plan/glm-5.3");
});

Deno.test("buildTaskPrompt names the issue and the base branch", () => {
  const prompt = buildTaskPrompt(
    { id: "myswamp-1", title: "T", description: "D" },
    "/repo",
    "main",
  );
  if (
    !prompt.includes("myswamp-1") || !prompt.includes("/repo's main branch")
  ) {
    throw new Error(`unexpected prompt: ${prompt}`);
  }
});

Deno.test("dispatch prompts land on the base and keep the issue open until then", () => {
  const prompt = buildTaskPrompt(
    { id: "myswamp-1", title: "T", description: "D" },
    "/repo",
    "main",
  );
  const instruction = runnerInstruction({
    workdir: "/repo",
    branch: "bd/myswamp-1",
    base: "main",
  });
  for (const text of [prompt, instruction]) {
    assertStringIncludes(text, "in_progress until the change is on");
  }
  assertStringIncludes(prompt, "git push origin <branch>:main");
  assertStringIncludes(instruction, "git push origin bd/myswamp-1:main");
  assertStringIncludes(instruction, "only");
  assertStringIncludes(instruction, "when the task explicitly asks for one");
});

Deno.test("runnerInstruction names the branch and forbids the control repo", () => {
  const instruction = runnerInstruction({
    workdir: "/repo",
    branch: "bd/x",
    base: "main",
  });
  if (!instruction.includes("bd/x") || !instruction.includes("control-plane")) {
    throw new Error(`unexpected instruction: ${instruction}`);
  }
});

Deno.test("renderManifestReport lists candidates and dropped reasons", () => {
  const report = renderManifestReport({
    generatedAt: "2026-10-15T00:00:00Z",
    base: "main",
    agent: "kilo",
    candidates: [{
      id: "myswamp-1",
      title: "T",
      priority: 1,
      issueType: "task",
      workdir: "/repo",
      branch: "bd/myswamp-1",
      base: "main",
      agent: "kilo",
      model: "",
      task: "go",
    }],
    dropped: [{ id: "myswamp-2", reason: "label:blocked" }],
    unmapped: ["myswamp-3"],
    truncated: false,
  });
  if (!report.includes("myswamp-1") || !report.includes("label:blocked")) {
    throw new Error(`unexpected report: ${report}`);
  }
  if (!report.includes("myswamp-3")) {
    throw new Error("unmapped issue missing from report");
  }
});

Deno.test("renderSweepReport renders the result table", () => {
  const report = renderSweepReport({
    sweptAt: "2026-10-15T00:00:00Z",
    candidateCount: 1,
    succeeded: 1,
    failed: 0,
    results: [{
      id: "myswamp-1",
      branch: "bd/myswamp-1",
      workdir: "/repo",
      success: true,
      exitCode: 0,
    }],
  });
  if (!report.includes("| myswamp-1 |") || !report.includes("ok")) {
    throw new Error(`unexpected report: ${report}`);
  }
});

async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const out = await new Deno.Command("git", {
    args,
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const text = new TextDecoder();
  if (!out.success) {
    throw new Error(
      `git ${args.join(" ")} failed: ${text.decode(out.stderr)}`,
    );
  }
  return text.decode(out.stdout).trim();
}

Deno.test("branchLanded requires the branch to be contained in origin/<base>", async () => {
  const root = await Deno.makeTempDir();
  try {
    await gitIn(root, "init", "--bare", "--initial-branch=main", "origin.git");
    const repo = `${root}/repo`;
    await gitIn(root, "init", "--initial-branch=main", "repo");
    await gitIn(repo, "config", "user.email", "test@example.com");
    await gitIn(repo, "config", "user.name", "Test");
    await gitIn(repo, "remote", "add", "origin", `${root}/origin.git`);
    await Deno.writeTextFile(`${repo}/f.txt`, "one");
    await gitIn(repo, "add", "f.txt");
    await gitIn(repo, "commit", "-m", "init");
    await gitIn(repo, "push", "-u", "origin", "main");

    const ctx = { gitCommand: "git" };

    await gitIn(repo, "checkout", "-b", "bd/x");
    await Deno.writeTextFile(`${repo}/f.txt`, "two");
    await gitIn(repo, "commit", "-am", "work");

    assertEquals(
      await branchLanded({ workdir: repo, branch: "bd/x", base: "main" }, ctx),
      false,
      "an unpushed branch has not landed",
    );

    await gitIn(repo, "push", "origin", "bd/x:main");
    assertEquals(
      await branchLanded({ workdir: repo, branch: "bd/x", base: "main" }, ctx),
      true,
      "a branch pushed onto the base has landed",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// ---------- method-level tests with an injected command runner -------------

import type { CommandRunner } from "./agent_task.ts";

type FakeResult = { code?: number; stdout?: string; stderr?: string };

function fakeRunner(
  handlers: Array<
    [string | RegExp, FakeResult | ((cmd: string) => FakeResult)]
  >,
) {
  const calls: string[] = [];
  const runner: CommandRunner = (binary, args) => {
    const cmd = `${binary} ${args.join(" ")}`;
    calls.push(cmd);
    for (const [pattern, result] of handlers) {
      const hit = typeof pattern === "string"
        ? cmd.startsWith(pattern)
        : pattern.test(cmd);
      if (!hit) continue;
      const r = typeof result === "function" ? result(cmd) : result;
      const code = r.code ?? 0;
      return Promise.resolve({
        code,
        success: code === 0,
        stdout: r.stdout ?? "",
        stderr: r.stderr ?? "",
      });
    }
    return Promise.reject(new Error(`unexpected command: ${cmd}`));
  };
  return { runner, calls };
}

function fakeCtx(runner: CommandRunner, extra: Record<string, unknown> = {}) {
  const written: Array<
    { spec: string; instance: string; data: Record<string, unknown> }
  > = [];
  const files: Array<{ spec: string; instance: string; text: string }> = [];
  const ctx = {
    writeResource: (
      spec: string,
      instance: string,
      data: Record<string, unknown>,
    ) => {
      written.push({ spec, instance, data });
      return Promise.resolve({ name: `${spec}-${instance}` });
    },
    createFileWriter: (spec: string, instance: string) => ({
      writeText: (text: string) => {
        files.push({ spec, instance, text });
        return Promise.resolve({ name: `file-${instance}` });
      },
    }),
    signal: new AbortController().signal,
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    commandRunner: runner,
    ...extra,
  };
  return { ctx, written, files };
}

const gitHappy: Array<[string | RegExp, FakeResult]> = [
  ["git rev-parse --is-inside-work-tree", { stdout: "true\n" }],
  ["git remote get-url origin", { stdout: "https://example.com/repo.git\n" }],
  ["git status --porcelain", { stdout: "" }],
  ["git show-ref --verify --quiet", { code: 1 }],
  ["git ls-remote --exit-code", { code: 2 }],
  ["git fetch origin", {}],
  ["git fetch --quiet origin", {}],
  [/^git checkout (?!-b)/, {}],
  ["git reset --hard", {}],
  ["git checkout -b", {}],
  ["git merge-base --is-ancestor", {}],
];

function dispatchArgs(overrides: Record<string, unknown> = {}) {
  return {
    workdir: "/home/user/repo",
    branch: "bd/x-1",
    task: "do the thing",
    agent: "kilo" as const,
    mainBranch: "main",
    ...overrides,
  };
}

Deno.test("dispatch refuses a dirty checkout without touching branches", async () => {
  const { runner, calls } = fakeRunner([
    ["git rev-parse --is-inside-work-tree", { stdout: "true\n" }],
    ["git remote get-url origin", { stdout: "https://example.com/repo.git\n" }],
    ["git status --porcelain", { stdout: " M src/file.ts\n" }],
  ]);
  const { ctx, written } = fakeCtx(runner);
  const err = (await assertRejects(() =>
    // deno-lint-ignore no-explicit-any
    (model.methods.dispatch as any).execute(dispatchArgs(), ctx)
  )) as Error;
  assertStringIncludes(err.message, "uncommitted changes");
  assertEquals(written[0].data.success, false);
  assert(!calls.some((c) => c.startsWith("kilo ")), "agent must not run");
  assert(
    !calls.some((c) => c.startsWith("git checkout")),
    "no checkout on refusal",
  );
});

Deno.test("dispatch refuses when the branch already exists locally", async () => {
  const { runner, calls } = fakeRunner([
    ["git rev-parse --is-inside-work-tree", { stdout: "true\n" }],
    ["git remote get-url origin", { stdout: "https://example.com/repo.git\n" }],
    ["git status --porcelain", { stdout: "" }],
    ["git show-ref --verify --quiet", { code: 0 }],
  ]);
  const { ctx, written } = fakeCtx(runner);
  const err = (await assertRejects(() =>
    // deno-lint-ignore no-explicit-any
    (model.methods.dispatch as any).execute(dispatchArgs(), ctx)
  )) as Error;
  assertStringIncludes(err.message, "already exists");
  assertEquals(written[0].data.success, false);
  assert(!calls.some((c) => c.startsWith("kilo ")), "agent must not run");
});

Deno.test("dispatch refuses when the branch already exists on origin", async () => {
  const { runner, calls } = fakeRunner([
    ["git rev-parse --is-inside-work-tree", { stdout: "true\n" }],
    ["git remote get-url origin", { stdout: "https://example.com/repo.git\n" }],
    ["git status --porcelain", { stdout: "" }],
    ["git show-ref --verify --quiet", { code: 1 }],
    ["git ls-remote --exit-code", {
      code: 0,
      stdout: "abc123\trefs/heads/bd/x-1\n",
    }],
  ]);
  const { ctx, written } = fakeCtx(runner);
  const err = (await assertRejects(() =>
    // deno-lint-ignore no-explicit-any
    (model.methods.dispatch as any).execute(dispatchArgs(), ctx)
  )) as Error;
  assertStringIncludes(err.message, "already exists on origin");
  assertEquals(written[0].data.success, false);
  assert(!calls.some((c) => c.startsWith("kilo ")), "agent must not run");
});

Deno.test("dispatch refuses an existing sandbox path", async () => {
  const root = await Deno.makeTempDir();
  try {
    const source = `${root}/src-repo`;
    const sandboxRoot = `${root}/sandboxes`;
    await Deno.mkdir(source);
    await Deno.mkdir(sandboxRoot);
    // sandboxNameFor("/…/src-repo", "myswamp-x1") === "src-repo-myswamp-x1"
    await Deno.mkdir(`${sandboxRoot}/src-repo-myswamp-x1`);
    const { runner, calls } = fakeRunner([
      ["git rev-parse --is-inside-work-tree", { stdout: "true\n" }],
      ["git show-ref --verify --quiet", { code: 1 }],
      ["git ls-remote --exit-code", { code: 2 }],
    ]);
    const { ctx, written } = fakeCtx(runner);
    const err = (await assertRejects(() =>
      // deno-lint-ignore no-explicit-any
      (model.methods.dispatch as any).execute(
        dispatchArgs({ workdir: source, issueId: "myswamp-x1", sandboxRoot }),
        ctx,
      )
    )) as Error;
    assertStringIncludes(err.message, "Sandbox path already exists");
    assertEquals(written[0].data.success, false);
    assert(
      !calls.some((c) => c.startsWith("git worktree add")),
      "no worktree is created when the sandbox path exists",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("dispatch happy path runs the agent and verifies the branch landed", async () => {
  const { runner, calls } = fakeRunner([
    ...gitHappy,
    ["kilo ", { stdout: "agent did the work\n" }],
  ]);
  const { ctx, written } = fakeCtx(runner);
  // deno-lint-ignore no-explicit-any
  const out = await (model.methods.dispatch as any).execute(
    dispatchArgs({ issueId: "x-1" }),
    ctx,
  );
  const record = written[0].data as Record<string, unknown>;
  assertEquals(record.success, true);
  assertEquals(record.stdout, "agent did the work\n");
  assertEquals(out.dataHandles.length, 1);
  assert(
    calls.some((c) => c === "git checkout -b bd/x-1"),
    "creates the branch",
  );
  assert(
    calls.some((c) => c.startsWith("kilo ")),
    "runs the agent",
  );
});

Deno.test("dispatch fails when the agent exits 0 but nothing landed", async () => {
  const { runner } = fakeRunner([
    ...gitHappy.filter(([p]) => p !== "git merge-base --is-ancestor"),
    ["git merge-base --is-ancestor", { code: 1 }],
    ["kilo ", { stdout: "nothing done\n" }],
  ]);
  const { ctx, written } = fakeCtx(runner);
  await assertRejects(() =>
    // deno-lint-ignore no-explicit-any
    (model.methods.dispatch as any).execute(
      dispatchArgs({ issueId: "x-1" }),
      ctx,
    )
  );
  const record = written[0].data as Record<string, unknown>;
  assertEquals(record.success, false);
  assertStringIncludes(
    String(record.stderr),
    "not contained in origin/main",
  );
});

Deno.test("filterQueue keeps actionable issues and reports dropped ones", async () => {
  const ready = [
    { id: "bd-aaa", issue_type: "task", title: "Keep me" },
    {
      id: "bd-blocked",
      issue_type: "task",
      title: "Blocked",
      labels: ["blocked"],
    },
    { id: "bd-taken", issue_type: "task", title: "Branch exists" },
    { id: "other-1", issue_type: "task", title: "No mapping" },
  ];
  const { runner, calls } = fakeRunner([
    ["bd ready", { stdout: JSON.stringify(ready) }],
    ["git show-ref --verify --quiet refs/heads/bd/bd-aaa", { code: 1 }],
    ["git ls-remote --exit-code --heads origin bd/bd-aaa", { code: 2 }],
    ["git show-ref --verify --quiet refs/heads/bd/bd-taken", { code: 0 }],
  ]);
  const { ctx, written, files } = fakeCtx(runner);
  // deno-lint-ignore no-explicit-any
  await (model.methods.filterQueue as any).execute(
    { workdirMap: { bd: "/home/user/repo" } },
    ctx,
  );
  const manifest = written.find((w) => w.spec === "manifest")?.data as {
    candidates: Array<{ id: string }>;
    dropped: Array<{ id: string; reason: string }>;
    unmapped: string[];
  };
  assertEquals(manifest.candidates.map((c) => c.id), ["bd-aaa"]);
  assertEquals(
    manifest.dropped.map((d) => d.id).sort(),
    ["bd-blocked", "bd-taken"],
  );
  assertEquals(manifest.unmapped, ["other-1"]);
  assert(files.some((f) => f.spec === "report"));
  const bdCall = calls.find((c) => c.startsWith("bd ready"));
  assert(bdCall, "bd ready was invoked");
  assert(
    bdCall.includes("--exclude-type spike,epic,convoy"),
    `bd ready excludes container types server-side, got: ${bdCall}`,
  );
});

Deno.test("sweep reports per-candidate success and failure", async () => {
  const candidates = [
    {
      id: "bd-one",
      title: "one",
      priority: 2,
      issueType: "task",
      workdir: "/home/user/repo",
      branch: "bd/bd-one",
      base: "main",
      agent: "kilo",
      model: "",
      task: "task-one",
    },
    {
      id: "bd-two",
      title: "two",
      priority: 2,
      issueType: "task",
      workdir: "/home/user/repo",
      branch: "bd/bd-two",
      base: "main",
      agent: "kilo",
      model: "",
      task: "task-two",
    },
  ];
  const { runner } = fakeRunner([
    ...gitHappy,
    [/task-one/, { stdout: "one ok\n" }],
    [/task-two/, { code: 3, stderr: "boom\n" }],
  ]);
  const { ctx, written } = fakeCtx(runner);
  // deno-lint-ignore no-explicit-any
  await (model.methods.sweep as any).execute({ candidates }, ctx);
  const summary = written.find((w) => w.spec === "sweep")?.data as {
    candidateCount: number;
    succeeded: number;
    failed: number;
    results: Array<{ id: string; success: boolean }>;
  };
  assertEquals(summary.candidateCount, 2);
  assertEquals(summary.succeeded, 1);
  assertEquals(summary.failed, 1);
  assertEquals(
    summary.results.map((r) => [r.id, r.success]),
    [["bd-one", true], ["bd-two", false]],
  );
});

function sandboxGitRoutes(
  opts: { dirty?: boolean },
): Array<[string | RegExp, FakeResult]> {
  return [
    ["git rev-parse --is-inside-work-tree", { stdout: "true\n" }],
    ["git rev-parse --abbrev-ref HEAD", { stdout: "bd/s-1\n" }],
    ["git rev-parse --path-format=absolute --git-common-dir", {
      stdout: "/src/repo/.git\n",
    }],
    ["git status --porcelain", { stdout: opts.dirty ? " M f.ts\n" : "" }],
    ["git rev-list --count", { stdout: "0\n" }],
    ["git merge-base --is-ancestor", { code: 0 }],
    ["gh pr view", { stdout: "MERGED\n" }],
  ];
}

Deno.test("sandboxes lists worktrees with verdicts without changing anything", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${root}/repo-s-1`);
    const { runner, calls } = fakeRunner(sandboxGitRoutes({}));
    const { ctx, written } = fakeCtx(runner);
    // deno-lint-ignore no-explicit-any
    await (model.methods.sandboxes as any).execute(
      { sandboxRoot: root, base: "main" },
      ctx,
    );
    const listing = written.find((w) => w.spec === "sandboxes")?.data as {
      sandboxes: Array<{ path: string; removable: boolean; branch: string }>;
    };
    assertEquals(listing.sandboxes.length, 1);
    assertEquals(listing.sandboxes[0].removable, true);
    assert(!calls.some((c) => c.includes("worktree remove")));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("pruneSandboxes dry-run reports but removes nothing", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${root}/repo-s-1`);
    const { runner, calls } = fakeRunner(sandboxGitRoutes({}));
    const { ctx, written } = fakeCtx(runner);
    // deno-lint-ignore no-explicit-any
    await (model.methods.pruneSandboxes as any).execute(
      { sandboxRoot: root, base: "main" },
      ctx,
    );
    const outcome = written.find((w) => w.spec === "prune")?.data as {
      dryRun: boolean;
      removed: string[];
      kept: Array<{ path: string; reason: string }>;
    };
    assertEquals(outcome.dryRun, true);
    assertEquals(outcome.removed, [`${root}/repo-s-1`]);
    assertEquals(outcome.kept.length, 0);
    assert(!calls.some((c) => c.includes("worktree remove")));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("pruneSandboxes removes clean merged sandboxes and keeps dirty ones", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${root}/repo-clean`);
    await Deno.mkdir(`${root}/repo-dirty`);
    const calls: string[] = [];
    const runner: CommandRunner = (binary, args, opts) => {
      const cmd = `${binary} ${args.join(" ")}`;
      calls.push(`${opts?.cwd ?? ""} :: ${cmd}`);
      const dirty = opts?.cwd?.includes("repo-dirty") ?? false;
      const table: Array<[string | RegExp, FakeResult]> = [
        ["git rev-parse --is-inside-work-tree", { stdout: "true\n" }],
        ["git rev-parse --abbrev-ref HEAD", { stdout: "bd/s-1\n" }],
        ["git rev-parse --path-format=absolute --git-common-dir", {
          stdout: "/src/repo/.git\n",
        }],
        ["git status --porcelain", { stdout: dirty ? " M f.ts\n" : "" }],
        ["git rev-list --count", { stdout: "0\n" }],
        ["git merge-base --is-ancestor", { code: 0 }],
        ["gh pr view", { stdout: "MERGED\n" }],
        ["git worktree remove", {}],
        ["git worktree prune", {}],
      ];
      for (const [pattern, result] of table) {
        const hit = typeof pattern === "string"
          ? cmd.startsWith(pattern)
          : pattern.test(cmd);
        if (hit) {
          const r = result;
          const code = r.code ?? 0;
          return Promise.resolve({
            code,
            success: code === 0,
            stdout: r.stdout ?? "",
            stderr: r.stderr ?? "",
          });
        }
      }
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    };
    const { ctx, written } = fakeCtx(runner);
    // deno-lint-ignore no-explicit-any
    await (model.methods.pruneSandboxes as any).execute(
      { sandboxRoot: root, base: "main", dryRun: false },
      ctx,
    );
    const outcome = written.find((w) => w.spec === "prune")?.data as {
      dryRun: boolean;
      removed: string[];
      kept: Array<{ path: string; reason: string }>;
    };
    assertEquals(outcome.dryRun, false);
    assertEquals(outcome.removed, [`${root}/repo-clean`]);
    assertEquals(outcome.kept, [
      { path: `${root}/repo-dirty`, reason: "uncommitted changes" },
    ]);
    assert(
      calls.some((c) =>
        c.includes("worktree remove") && c.includes("repo-clean")
      ),
      "removes the clean sandbox",
    );
    assert(
      !calls.some((c) =>
        c.includes("worktree remove") && c.includes("repo-dirty")
      ),
      "keeps the dirty sandbox",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("timeoutSeconds defaults to 0 (disabled) on run, dispatch and sweep", () => {
  assertEquals(
    model.methods.run.arguments.parse({ prompt: "x", workdir: "/repo" })
      .timeoutSeconds,
    0,
  );
  assertEquals(
    model.methods.dispatch.arguments.parse({
      workdir: "/repo",
      branch: "bd/x",
      task: "go",
    }).timeoutSeconds,
    0,
  );
  assertEquals(model.methods.sweep.arguments.parse({}).timeoutSeconds, 0);
});

Deno.test("run kills a hung agent at the wall-clock ceiling", async () => {
  let sawTimeoutMs: number | undefined;
  const hangingRunner: CommandRunner = (_binary, _args, opts) => {
    sawTimeoutMs = opts.timeoutMs;
    return new Promise(() => {});
  };
  const { ctx, written } = fakeCtx(hangingRunner);
  // deno-lint-ignore no-explicit-any
  await (model.methods.run as any).execute(
    { prompt: "loop forever", workdir: "/repo", timeoutSeconds: 1 },
    ctx,
  );
  assertEquals(sawTimeoutMs, 1000);
  const data = written[0].data as { timedOut: boolean; success: boolean; exitCode: number };
  assertEquals(data.timedOut, true);
  assertEquals(data.success, false);
  assertEquals(data.exitCode, 124);
});

Deno.test("dispatch records timedOut when the agent hits the ceiling", async () => {
  const runner: CommandRunner = (binary, args, opts) => {
    const cmd = `${binary} ${args.join(" ")}`;
    const gitHappyMap: Array<[RegExp, { stdout?: string; code?: number }]> = [
      [/^git rev-parse --is-inside-work-tree/, { stdout: "true\n" }],
      [/^git remote get-url origin/, { stdout: "https://example.com/repo.git\n" }],
      [/^git status --porcelain/, { stdout: "" }],
      [/^git show-ref --verify --quiet/, { code: 1 }],
      [/^git ls-remote --exit-code/, { code: 2 }],
      [/^git fetch/, {}],
      [/^git checkout(?! -b)/, {}],
      [/^git reset --hard/, {}],
      [/^git checkout -b/, {}],
      [/^git merge-base --is-ancestor/, {}],
    ];
    for (const [pattern, result] of gitHappyMap) {
      if (pattern.test(cmd)) {
        const code = result.code ?? 0;
        return Promise.resolve({
          code,
          success: code === 0,
          stdout: result.stdout ?? "",
          stderr: "",
        });
      }
    }
    void opts;
    return new Promise(() => {});
  };
  const { ctx, written } = fakeCtx(runner);
  const err = await assertRejects(() =>
    // deno-lint-ignore no-explicit-any
    (model.methods.dispatch as any).execute(
      dispatchArgs({ timeoutSeconds: 1 }),
      ctx,
    )
  ) as Error;
  assertStringIncludes(err.message, "timed out");
  const data = written[0].data as { timedOut: boolean; success: boolean };
  assertEquals(data.timedOut, true);
  assertEquals(data.success, false);
});
