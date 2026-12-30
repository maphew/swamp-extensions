/**
 * Method- and IO-level tests for {@link ./housekeeping.ts}: the `check`
 * fan-out, the three gated mutation methods, and their failure paths.
 *
 * These drive the real model methods against throwaway git repositories
 * (`git` must be on PATH) and a fake `bd` shell script passed via `bdBin`, so
 * no tracker or network is touched. The stub context records every resource
 * write, report file, and log line so each test can assert on behaviour
 * rather than on incidental output.
 *
 * Run with the same permissions as CI:
 *   deno test --allow-read --allow-write --allow-run --allow-env --allow-net \
 *     extensions/housekeeping/src/
 *
 * @module
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { model, run } from "./housekeeping.ts";

// ---------- harness ---------------------------------------------------------

type Recorded = {
  resources: Array<{ spec: string; instance: string; data: unknown }>;
  files: Array<{ instance: string; text: string }>;
  logs: Array<{ level: string; msg: string; props?: Record<string, unknown> }>;
};

function makeCtx(globalArgs: Record<string, unknown>) {
  const rec: Recorded = { resources: [], files: [], logs: [] };
  const logFor =
    (level: string) => (msg: string, props?: Record<string, unknown>) => {
      rec.logs.push({ level, msg, props });
    };
  const ctx = {
    globalArgs,
    writeResource: (spec: string, instance: string, data: unknown) => {
      rec.resources.push({ spec, instance, data });
      return Promise.resolve({ name: instance });
    },
    createFileWriter: (_spec: string, instance: string) => ({
      writeText: (text: string) => {
        rec.files.push({ instance, text });
        return Promise.resolve({ name: instance });
      },
    }),
    logger: {
      info: logFor("info"),
      warn: logFor("warn"),
      debug: logFor("debug"),
    },
  };
  return { ctx, rec };
}

type Execute = (
  args: unknown,
  ctx: unknown,
) => Promise<{ dataHandles: Array<{ name: string }> }>;

function method(name: keyof typeof model.methods): Execute {
  return model.methods[name].execute as unknown as Execute;
}

function dataOf(rec: Recorded, instance: string): Record<string, unknown> {
  const found = rec.resources.find((r) => r.instance === instance);
  assert(found, `expected resource ${instance} to be written`);
  return found.data as Record<string, unknown>;
}

const decoder = new TextDecoder();

async function git(cwd: string, ...args: string[]): Promise<string> {
  const out = await new Deno.Command("git", {
    args: [
      "-c",
      "user.name=housekeeping-test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (out.code !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${decoder.decode(out.stderr)}`,
    );
  }
  return decoder.decode(out.stdout);
}

async function withTmp(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "hk-io-" });
  try {
    await fn(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

/** A repo with one commit on `main`, at `<root>/repo`. */
async function makeRepo(root: string): Promise<string> {
  const repo = `${root}/repo`;
  await Deno.mkdir(repo);
  await git(repo, "init", "-q", "-b", "main");
  await Deno.writeTextFile(`${repo}/README.md`, "fixture\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "init");
  return repo;
}

/**
 * A fake `bd` that answers the handful of subcommands housekeeping calls.
 * Every invocation is appended to `<root>/bd.log` so tests can assert on
 * exactly which mutations were attempted.
 */
async function fakeBd(
  root: string,
  opts: {
    inProgress?: string;
    doctorJson?: string;
    listExitCode?: number;
    listStderr?: string;
    doctorExitCode?: number;
    doctorStderr?: string;
    unclaimExitCode?: number;
    unclaimStderr?: string;
  } = {},
): Promise<{ bin: string; log: string }> {
  const bin = `${root}/bd`;
  const log = `${root}/bd.log`;
  const inProgress = opts.inProgress ?? "[]";
  const doctorJson = opts.doctorJson ?? "{}";
  const unclaimExit = opts.unclaimExitCode ?? 0;
  const unclaimStderr = opts.unclaimStderr ?? "";
  const listExit = opts.listExitCode ?? 0;
  const listStderr = opts.listStderr ?? "";
  const doctorExit = opts.doctorExitCode ?? 0;
  const doctorStderr = opts.doctorStderr ?? "";
  const script = `#!/bin/sh
echo "$@" >> '${log}'
case "$1" in
  --version) echo "bd version 1.3.1" ;;
  list)
    if [ ${listExit} -ne 0 ]; then
      echo '${listStderr}' >&2
      exit ${listExit}
    fi
    printf '%s' '${inProgress}' ;;
  show) printf '%s' '${inProgress}' ;;
  stale) echo "[]" ;;
  orphans) echo "null" ;;
  doctor)
    if [ ${doctorExit} -ne 0 ]; then
      echo '${doctorStderr}' >&2
      exit ${doctorExit}
    fi
    printf '%s' '${doctorJson}' ;;
  unclaim)
    if [ ${unclaimExit} -ne 0 ]; then
      echo '${unclaimStderr}' >&2
      exit ${unclaimExit}
    fi
    echo "unclaimed $2" ;;
esac
exit 0
`;
  await Deno.writeTextFile(bin, script);
  await Deno.chmod(bin, 0o755);
  return { bin, log };
}

/** Mark the repo as a beads workspace whose binary version matches. */
async function markBeads(repo: string): Promise<void> {
  await Deno.mkdir(`${repo}/.beads`);
  await Deno.writeTextFile(`${repo}/.beads/.local_version`, "1.3.1\n");
}

const LONG_AGO = "2020-01-01T00:00:00Z";
const expiredClaim = JSON.stringify([{
  id: "myswamp-stale",
  title: "abandoned work",
  status: "in_progress",
  assignee: "pi-dead",
  started_at: LONG_AGO,
  updated_at: LONG_AGO,
  lease_expires_at: LONG_AGO,
}]);

// ---------- check -----------------------------------------------------------

Deno.test("check writes audit, git, worktrees and report, logging entry first", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    const { ctx, rec } = makeCtx({
      projectDir: repo,
      includeTemp: false,
      includeBeads: false,
    });

    const result = await method("check")({}, ctx);

    assertEquals(
      rec.resources.map((r) => r.instance).sort(),
      ["audit-current", "git-current", "worktrees-current"],
    );
    assertEquals(rec.files.map((f) => f.instance), ["report-current"]);
    assertStringIncludes(rec.files[0].text, "Housekeeping");
    assertEquals(result.dataHandles.length, 4);

    assertEquals(rec.logs[0].level, "info");
    assertStringIncludes(rec.logs[0].msg, "Housekeeping check starting");
    assert(rec.logs.some((l) => l.msg.startsWith("Housekeeping check:")));

    assertEquals(dataOf(rec, "audit-current").verdict, "healthy");
  });
});

Deno.test("check rejects a directory that is not a git repository", async () => {
  await withTmp(async (root) => {
    const plain = `${root}/plain`;
    await Deno.mkdir(plain);
    const { ctx } = makeCtx({
      projectDir: plain,
      includeTemp: false,
      includeBeads: false,
    });

    await assertRejects(
      () => method("check")({}, ctx),
      Error,
      "not a git repository",
    );
  });
});

Deno.test("check reports a missing bd binary as a warning and still writes beads-current", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await markBeads(repo);
    const { ctx, rec } = makeCtx({
      projectDir: repo,
      includeTemp: false,
      bdBin: `${root}/no-such-bd`,
    });

    await method("check")({}, ctx);

    const audit = dataOf(rec, "audit-current") as {
      findings: Array<{ severity: string; message: string }>;
    };
    const missing = audit.findings.find((f) =>
      f.message.includes("did not run")
    );
    assert(missing, "expected a did-not-run finding");
    assertEquals(missing.severity, "warning");
    assert(rec.resources.some((r) => r.instance === "beads-current"));
  });
});

Deno.test("check tolerates malformed bd JSON: warns, keeps going, no claims", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await markBeads(repo);
    const { bin } = await fakeBd(root, { inProgress: "not json{" });
    const { ctx, rec } = makeCtx({
      projectDir: repo,
      includeTemp: false,
      bdBin: bin,
    });

    await method("check")({}, ctx);

    const warn = rec.logs.find((l) =>
      l.level === "warn" && l.msg.includes("bd list --status=in_progress")
    );
    assert(warn, "expected a parse warning for the malformed bd list output");
    const beads = dataOf(rec, "beads-current") as { claims: unknown[] };
    assertEquals(beads.claims, []);
  });
});

Deno.test("check surfaces an expired claim as a stale finding", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await markBeads(repo);
    const { bin } = await fakeBd(root, { inProgress: expiredClaim });
    const { ctx, rec } = makeCtx({
      projectDir: repo,
      includeTemp: false,
      bdBin: bin,
    });

    await method("check")({}, ctx);

    const beads = dataOf(rec, "beads-current") as {
      staleClaims: Array<{ id: string }>;
    };
    assertEquals(beads.staleClaims.map((c) => c.id), ["myswamp-stale"]);
  });
});

Deno.test("check scans matching sibling clones for branch, dirt, and commits ahead", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    const sibling = `${root}/repo-abc`;
    await git(root, "clone", "-q", repo, sibling);
    await Deno.writeTextFile(`${sibling}/ahead.txt`, "ahead\n");
    await git(sibling, "add", "-A");
    await git(sibling, "commit", "-q", "-m", "ahead");
    await Deno.writeTextFile(`${sibling}/untracked.txt`, "dirty\n");

    const { ctx, rec } = makeCtx({
      projectDir: repo,
      includeTemp: false,
      includeBeads: false,
    });
    await method("check")({}, ctx);

    const worktrees = dataOf(rec, "worktrees-current") as {
      total: number;
      siblings: {
        enabled: boolean;
        root: string;
        pattern: string;
        entries: Array<Record<string, unknown>>;
      };
    };
    assertEquals(worktrees.total, 1);
    assertEquals(worktrees.siblings.enabled, true);
    assertEquals(worktrees.siblings.pattern, "repo-*");
    const entry = worktrees.siblings.entries.find((e) => e.name === "repo-abc");
    assert(entry, "expected the sibling clone to be reported");
    assertEquals(entry.isGitCheckout, true);
    assertEquals(entry.branch, "main");
    assertEquals(entry.dirty, true);
    assertEquals(entry.dirtyFiles, 0);
    assertEquals(entry.untrackedFiles, 1);
    assertEquals(entry.aheadOfBase, 1);
    assertEquals(entry.baseRef, "origin/main");

    const audit = dataOf(rec, "audit-current") as {
      findings: Array<{ category: string; severity: string; message: string }>;
    };
    const finding = audit.findings.find((f) =>
      f.message.includes("Sibling clone 'repo-abc'")
    );
    assert(finding, "expected a sibling-clone finding");
    assertEquals(finding.category, "worktrees");
    assertEquals(finding.severity, "info");
    assertStringIncludes(finding.message, "on 'main'");
    assertStringIncludes(finding.message, "1 commit(s) ahead of origin/main");
    assertStringIncludes(finding.message, "1 untracked file(s)");
  });
});

Deno.test("sibling scan labels a linked worktree beside the repo, not a flat clone", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    const linked = `${root}/repo-linked`;
    await git(repo, "worktree", "add", "-q", "-b", "wt/linked", linked);

    const { ctx, rec } = makeCtx({
      projectDir: repo,
      includeTemp: false,
      includeBeads: false,
    });
    await method("check")({}, ctx);

    const worktrees = dataOf(rec, "worktrees-current") as {
      siblings: { entries: Array<Record<string, unknown>> };
    };
    const entry = worktrees.siblings.entries.find((e) =>
      e.name === "repo-linked"
    );
    assert(entry, "expected the linked worktree to be reported");
    assertEquals(entry.isGitCheckout, true);
    assertEquals(entry.linkedWorktree, true);
    assertEquals(entry.branch, "wt/linked");

    const audit = dataOf(rec, "audit-current") as {
      findings: Array<{ message: string; detail: string }>;
    };
    const finding = audit.findings.find((f) =>
      f.message.includes("Sibling clone 'repo-linked'")
    );
    assert(finding, "expected a sibling finding for the linked worktree");
    assertStringIncludes(finding.detail, "git worktree remove");
  });
});

Deno.test("sibling scan reports a non-git matching directory without failing", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await Deno.mkdir(`${root}/repo-notes`);
    await Deno.writeTextFile(`${root}/repo-notes/notes.txt`, "not a clone\n");

    const { ctx, rec } = makeCtx({
      projectDir: repo,
      includeTemp: false,
      includeBeads: false,
    });
    await method("check")({}, ctx);

    const worktrees = dataOf(rec, "worktrees-current") as {
      siblings: { entries: Array<Record<string, unknown>> };
    };
    const entry = worktrees.siblings.entries.find((e) =>
      e.name === "repo-notes"
    );
    assert(entry, "expected the matching directory to be reported");
    assertEquals(entry.isGitCheckout, false);
    assertEquals(entry.error, "no .git entry");

    const audit = dataOf(rec, "audit-current") as {
      findings: Array<{ severity: string; message: string }>;
    };
    const finding = audit.findings.find((f) =>
      f.message.includes("is not a git checkout")
    );
    assert(finding, "expected an info finding for the non-git directory");
    assertEquals(finding.severity, "info");
  });
});

Deno.test("sibling scan is an empty result when nothing matches", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await Deno.mkdir(`${root}/unrelated`);

    const { ctx, rec } = makeCtx({
      projectDir: repo,
      includeTemp: false,
      includeBeads: false,
    });
    await method("check")({}, ctx);

    const worktrees = dataOf(rec, "worktrees-current") as {
      siblings: { enabled: boolean; pattern: string; entries: unknown[] };
    };
    assertEquals(worktrees.siblings.enabled, true);
    assertEquals(worktrees.siblings.pattern, "repo-*");
    assertEquals(worktrees.siblings.entries, []);
  });
});

Deno.test("sibling scan can be disabled", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await git(root, "clone", "-q", repo, `${root}/repo-abc`);

    const { ctx, rec } = makeCtx({
      projectDir: repo,
      includeTemp: false,
      includeBeads: false,
      includeSiblingClones: false,
    });
    await method("check")({}, ctx);

    const worktrees = dataOf(rec, "worktrees-current") as {
      siblings: { enabled: boolean; entries: unknown[] };
    };
    assertEquals(worktrees.siblings.enabled, false);
    assertEquals(worktrees.siblings.entries, []);
    const audit = dataOf(rec, "audit-current") as {
      findings: Array<{ message: string }>;
    };
    assert(
      !audit.findings.some((f) => f.message.includes("Sibling clone")),
      "disabled scan must not emit sibling findings",
    );
  });
});

// ---------- pruneWorktrees --------------------------------------------------

Deno.test("pruneWorktrees dry-run lists a missing worktree without pruning it", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    const wt = `${root}/wt-gone`;
    await git(repo, "worktree", "add", "-q", "-b", "wt-gone", wt);
    await Deno.remove(wt, { recursive: true });

    const { ctx, rec } = makeCtx({ projectDir: repo });
    await method("pruneWorktrees")({}, ctx);

    const data = dataOf(rec, "worktree-prune-current") as {
      dryRun: boolean;
      candidates: string[];
      pruned: string[];
    };
    assertEquals(data.dryRun, true);
    assertEquals(data.candidates.length, 1);
    assertEquals(data.pruned, []);
    // Dry-run must not touch git's worktree registry.
    assertStringIncludes(
      await git(repo, "worktree", "list", "--porcelain"),
      wt,
    );
    assertStringIncludes(rec.logs[0].msg, "Pruning worktrees");
  });
});

Deno.test("pruneWorktrees with dryRun=false removes the stale registration", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    const wt = `${root}/wt-gone`;
    await git(repo, "worktree", "add", "-q", "-b", "wt-gone", wt);
    await Deno.remove(wt, { recursive: true });

    const { ctx, rec } = makeCtx({ projectDir: repo });
    await method("pruneWorktrees")({ dryRun: false }, ctx);

    const data = dataOf(rec, "worktree-prune-current") as {
      pruned: string[];
      exitCode: number;
    };
    assertEquals(data.pruned.length, 1);
    assertEquals(data.exitCode, 0);
    assert(
      !(await git(repo, "worktree", "list", "--porcelain")).includes(wt),
      "worktree should no longer be registered after prune",
    );
  });
});

// ---------- unclaimStaleBeads ----------------------------------------------

Deno.test("unclaimStaleBeads dry-run reports candidates and never calls bd unclaim", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await markBeads(repo);
    const { bin, log } = await fakeBd(root, { inProgress: expiredClaim });
    const { ctx, rec } = makeCtx({ projectDir: repo, bdBin: bin });

    await method("unclaimStaleBeads")({}, ctx);

    const data = dataOf(rec, "bead-unclaim-current") as {
      checkedAt: string;
      projectDir: string;
      dryRun: boolean;
      idleHours: number;
      heartbeatWindowHours: number;
      claims: Array<Record<string, unknown>>;
      candidates: string[];
      released: string[];
      failed: unknown[];
      held: Array<{ id: string; reason: string }>;
    };
    assertEquals(data.dryRun, true);
    assertEquals(typeof data.checkedAt, "string");
    assertEquals(data.projectDir, repo);
    assertEquals(data.idleHours, 48);
    assertEquals(data.heartbeatWindowHours, 1);
    assertEquals(data.claims.length, 1);
    assertEquals(data.claims[0].id, "myswamp-stale");
    assertEquals(data.claims[0].decision, "release");
    assertEquals(data.candidates, ["myswamp-stale"]);
    assertEquals(data.released, []);
    assertEquals(data.failed, []);
    assertEquals(data.held, []);
    const report = dataOf(rec, "reap-report-current") as {
      generatedAt: string;
      markdown: string;
    };
    assertStringIncludes(report.markdown, "**DRY RUN");
    const calls = await Deno.readTextFile(log);
    assert(!calls.includes("unclaim"), "dry-run must not invoke bd unclaim");
  });
});

Deno.test("unclaimStaleBeads releases each candidate with CAS flags and the given reason", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await markBeads(repo);
    const { bin, log } = await fakeBd(root, { inProgress: expiredClaim });
    const { ctx, rec } = makeCtx({ projectDir: repo, bdBin: bin });

    await method("unclaimStaleBeads")(
      { dryRun: false, reason: "test sweep" },
      ctx,
    );

    const data = dataOf(rec, "bead-unclaim-current") as {
      released: string[];
      failed: unknown[];
    };
    assertEquals(data.released, ["myswamp-stale"]);
    assertEquals(data.failed, []);
    const calls = await Deno.readTextFile(log);
    assertStringIncludes(
      calls,
      "show myswamp-stale --json",
    );
    assertStringIncludes(
      calls,
      "unclaim myswamp-stale --if-assignee pi-dead --reason test sweep --actor stale-claim-guard",
    );
    assert(!calls.includes("--force"), "--force must never be passed");
    const report = dataOf(rec, "reap-report-current") as { markdown: string };
    assertStringIncludes(report.markdown, "**LIVE RUN.**");
  });
});

Deno.test("unclaimStaleBeads rejects force=true before calling bd", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await markBeads(repo);
    const { bin, log } = await fakeBd(root, { inProgress: expiredClaim });
    const { ctx } = makeCtx({ projectDir: repo, bdBin: bin });

    await assertRejects(
      () => method("unclaimStaleBeads")({ dryRun: false, force: true }, ctx),
      Error,
      "refuses force=true",
    );
    const calls = await Deno.readTextFile(log).catch(() => "");
    assert(!calls.includes("unclaim"), "force=true must not invoke bd unclaim");
  });
});

Deno.test("unclaimStaleBeads collects bd failures per item instead of throwing", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await markBeads(repo);
    const { bin } = await fakeBd(root, {
      inProgress: expiredClaim,
      unclaimExitCode: 1,
      unclaimStderr: "issue already claimed by someone-else",
    });
    const { ctx, rec } = makeCtx({ projectDir: repo, bdBin: bin });

    await method("unclaimStaleBeads")({ dryRun: false }, ctx);

    const data = dataOf(rec, "bead-unclaim-current") as {
      released: string[];
      failed: Array<{ id: string; code: number | null; error: string }>;
    };
    assertEquals(data.released, []);
    assertEquals(data.failed.map((f) => f.id), ["myswamp-stale"]);
    assertEquals(data.failed[0].code, 1);
    assertStringIncludes(data.failed[0].error, "already claimed");
    const warn = rec.logs.find((l) =>
      l.level === "warn" && l.props?.id === "myswamp-stale"
    );
    assert(warn, "expected a warn log for the failed release id");
    const summary = rec.logs.find((l) =>
      l.msg.includes("stale bead(s)") && l.msg.includes("failed")
    );
    assert(summary, "expected a summary log naming actual counts");
    assertEquals(summary.props?.r, 0);
    assertEquals(summary.props?.c, 1);
    assertEquals(summary.props?.f, 1);
  });
});

Deno.test("unclaimStaleBeads throws when bd list fails or bd is missing", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await markBeads(repo);
    const failing = await fakeBd(root, {
      listExitCode: 2,
      listStderr: "tracker unavailable",
    });
    const bad = makeCtx({ projectDir: repo, bdBin: failing.bin });
    await assertRejects(
      () => method("unclaimStaleBeads")({}, bad.ctx),
      Error,
      "bd list --status=in_progress failed (2)",
    );
    const missing = makeCtx({
      projectDir: repo,
      bdBin: `${root}/no-such-bd`,
    });
    await assertRejects(
      () => method("unclaimStaleBeads")({}, missing.ctx),
      Error,
      "unavailable or timed out",
    );
  });
});

Deno.test("unclaimStaleBeads preflights .beads/ and skips bd when absent", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    const { bin, log } = await fakeBd(root, { inProgress: expiredClaim });
    const { ctx, rec } = makeCtx({ projectDir: repo, bdBin: bin });

    await method("unclaimStaleBeads")({}, ctx);

    const data = dataOf(rec, "bead-unclaim-current") as {
      claims: unknown[];
      candidates: unknown[];
      released: unknown[];
      failed: unknown[];
      held: unknown[];
    };
    assertEquals(data.claims, []);
    assertEquals(data.candidates, []);
    assertEquals(data.released, []);
    assertEquals(data.failed, []);
    assertEquals(data.held, []);
    assert(
      rec.logs.some((l) => l.msg.includes("no .beads/ directory")),
      "expected a clear preflight log message",
    );
    await assertRejects(() => Deno.readTextFile(log), Deno.errors.NotFound);
  });
});

Deno.test("check maps bd doctor warn status to a warning and verdict issues", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await markBeads(repo);
    const { bin } = await fakeBd(root, {
      doctorJson: JSON.stringify({
        checks: [{
          name: "conventions",
          status: "warn",
          message: "minor convention drift",
        }],
      }),
    });
    const { ctx, rec } = makeCtx({
      projectDir: repo,
      includeTemp: false,
      bdBin: bin,
    });

    await method("check")({}, ctx);

    const audit = dataOf(rec, "audit-current") as {
      verdict: string;
      warningCount: number;
      findings: Array<{ severity: string; message: string }>;
    };
    assertEquals(audit.verdict, "issues");
    assert(audit.warningCount >= 1, "doctor warn must reach warningCount");
    assert(
      audit.findings.some((f) =>
        f.severity === "warning" && f.message.includes("minor convention drift")
      ),
    );
  });
});

Deno.test("check maps bd doctor error status to an error finding and verdict error", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await markBeads(repo);
    const { bin } = await fakeBd(root, {
      doctorJson: JSON.stringify({
        checks: [{
          name: "pollution",
          status: "error",
          message: "polluted journal",
        }],
      }),
    });
    const { ctx, rec } = makeCtx({
      projectDir: repo,
      includeTemp: false,
      bdBin: bin,
    });

    await method("check")({}, ctx);

    const audit = dataOf(rec, "audit-current") as {
      verdict: string;
      errorCount: number;
      findings: Array<{ severity: string; message: string }>;
    };
    assertEquals(audit.verdict, "error");
    assert(audit.errorCount >= 1, "doctor error must reach errorCount");
    assert(
      audit.findings.some((f) =>
        f.severity === "error" && f.message.includes("polluted journal")
      ),
    );
  });
});

Deno.test("check passes --limit 0 to bd list", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await markBeads(repo);
    const { bin, log } = await fakeBd(root, { inProgress: "[]" });
    const { ctx } = makeCtx({
      projectDir: repo,
      includeTemp: false,
      bdBin: bin,
    });

    await method("check")({}, ctx);

    const calls = await Deno.readTextFile(log);
    assertStringIncludes(
      calls,
      "list --status=in_progress --json --limit 0",
    );
  });
});

Deno.test("check emits a warning finding when bd list fails or returns malformed JSON", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await markBeads(repo);
    const malformed = await fakeBd(root, { inProgress: "not json{" });
    const bad1 = makeCtx({
      projectDir: repo,
      includeTemp: false,
      bdBin: malformed.bin,
    });
    await method("check")({}, bad1.ctx);
    const audit1 = dataOf(bad1.rec, "audit-current") as {
      verdict: string;
      findings: Array<{ severity: string; message: string }>;
    };
    assertEquals(audit1.verdict, "issues");
    assert(
      audit1.findings.some((f) =>
        f.severity === "warning" &&
        f.message.includes("Could not parse `bd list")
      ),
    );

    const failing = await fakeBd(root, {
      listExitCode: 1,
      listStderr: "list failed",
    });
    const bad2 = makeCtx({
      projectDir: repo,
      includeTemp: false,
      bdBin: failing.bin,
    });
    await method("check")({}, bad2.ctx);
    const audit2 = dataOf(bad2.rec, "audit-current") as {
      verdict: string;
      findings: Array<{ severity: string; message: string }>;
    };
    assertEquals(audit2.verdict, "issues");
    assert(
      audit2.findings.some((f) =>
        f.severity === "warning" &&
        f.message.includes("`bd list --status=in_progress --json` failed")
      ),
    );
  });
});

Deno.test("check emits a warning finding when bd doctor fails", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await markBeads(repo);
    const { bin } = await fakeBd(root, {
      doctorExitCode: 1,
      doctorStderr: "doctor exploded",
    });
    const { ctx, rec } = makeCtx({
      projectDir: repo,
      includeTemp: false,
      bdBin: bin,
    });

    await method("check")({}, ctx);

    const audit = dataOf(rec, "audit-current") as {
      verdict: string;
      findings: Array<{ severity: string; message: string }>;
    };
    assertEquals(audit.verdict, "issues");
    assert(
      audit.findings.some((f) =>
        f.severity === "warning" && f.message.includes("bd doctor")
      ),
    );
  });
});

Deno.test("check maps bd doctor warning status to a warning and verdict issues (myswamp-wke0)", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    await markBeads(repo);
    const { bin } = await fakeBd(root, {
      doctorJson: JSON.stringify({
        checks: [{
          name: "artifacts",
          status: "warning",
          message: "missing recommended sections",
        }],
      }),
    });
    const { ctx, rec } = makeCtx({
      projectDir: repo,
      includeTemp: false,
      bdBin: bin,
    });

    await method("check")({}, ctx);

    const audit = dataOf(rec, "audit-current") as {
      verdict: string;
      warningCount: number;
      findings: Array<{ severity: string; message: string }>;
    };
    assertEquals(audit.verdict, "issues");
    assert(audit.warningCount >= 1, "doctor warning must reach warningCount");
    const beads = dataOf(rec, "beads-current") as {
      doctor: Array<{ status: string }>;
    };
    assert(beads.doctor.some((d) => d.status === "warning"));
    assert(
      audit.findings.some((f) =>
        f.severity === "warning" &&
        f.message.includes("missing recommended sections")
      ),
    );
  });
});

// ---------- cleanTemp -------------------------------------------------------

async function backdate(path: string, days: number): Promise<void> {
  const when = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  await Deno.utime(path, when, when);
}

Deno.test("cleanTemp dry-run lists old debris and leaves it on disk", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    const tmp = `${root}/tmp`;
    await Deno.mkdir(tmp);
    const old = `${tmp}/scratch.tmp`;
    await Deno.writeTextFile(old, "debris");
    await backdate(old, 3);

    const { ctx, rec } = makeCtx({ projectDir: repo, tempRoots: [tmp] });
    await method("cleanTemp")({}, ctx);

    const data = dataOf(rec, "temp-clean-current") as {
      dryRun: boolean;
      candidates: string[];
      removed: string[];
    };
    assertEquals(data.dryRun, true);
    assertEquals(data.candidates, [old]);
    assertEquals(data.removed, []);
    await Deno.stat(old); // still exists
  });
});

Deno.test("cleanTemp removes an old file, and reports a non-empty dir as failed without force", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    const tmp = `${root}/tmp`;
    await Deno.mkdir(tmp);

    const oldFile = `${tmp}/scratch.tmp`;
    await Deno.writeTextFile(oldFile, "debris");
    await backdate(oldFile, 3);

    const oldDir = `${tmp}/nested.tmp`;
    await Deno.mkdir(oldDir);
    await Deno.writeTextFile(`${oldDir}/inside.txt`, "keep me for now");
    await backdate(oldDir, 3);

    const { ctx, rec } = makeCtx({ projectDir: repo, tempRoots: [tmp] });
    await method("cleanTemp")({ dryRun: false }, ctx);

    const data = dataOf(rec, "temp-clean-current") as {
      removed: string[];
      failed: Array<{ path: string; error: string }>;
    };
    assertEquals(data.removed, [oldFile]);
    assertEquals(data.failed.map((f) => f.path), [oldDir]);
    assert(data.failed[0].error.length > 0, "failure must carry a reason");
    await assertRejects(() => Deno.stat(oldFile), Deno.errors.NotFound);
    await Deno.stat(oldDir); // survived: no force
  });
});

Deno.test("cleanTemp with force removes the non-empty directory too", async () => {
  await withTmp(async (root) => {
    const repo = await makeRepo(root);
    const tmp = `${root}/tmp`;
    await Deno.mkdir(tmp);
    const oldDir = `${tmp}/nested.tmp`;
    await Deno.mkdir(oldDir);
    await Deno.writeTextFile(`${oldDir}/inside.txt`, "x");
    await backdate(oldDir, 3);

    const { ctx, rec } = makeCtx({ projectDir: repo, tempRoots: [tmp] });
    await method("cleanTemp")({ dryRun: false, force: true }, ctx);

    const data = dataOf(rec, "temp-clean-current") as {
      removed: string[];
      failed: unknown[];
    };
    assertEquals(data.removed, [oldDir]);
    assertEquals(data.failed, []);
    await assertRejects(() => Deno.stat(oldDir), Deno.errors.NotFound);
  });
});

Deno.test("run logs a spawn failure and still returns null", async () => {
  const logs: Array<
    { level: string; msg: string; props?: Record<string, unknown> }
  > = [];
  const logger = {
    info: () => {},
    warn: () => {},
    debug: (msg: string, props?: Record<string, unknown>) => {
      logs.push({ level: "debug", msg, props });
    },
  };

  const result = await run(
    ["swamp-no-such-binary-9d3f", "--version"],
    undefined,
    logger,
  );

  assertEquals(result, null);
  assertEquals(logs.length, 1);
  assertEquals(logs[0].level, "debug");
  assertStringIncludes(logs[0].msg, "Command failed to spawn");
  assertEquals(logs[0].props?.cmd, "swamp-no-such-binary-9d3f --version");
  assert(
    typeof logs[0].props?.error === "string" &&
      (logs[0].props.error as string).length > 0,
    "the spawn error message is recorded",
  );
});
