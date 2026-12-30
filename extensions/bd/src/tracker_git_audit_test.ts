import {
  AuditSchema,
  auditTrackerGit,
  defaultProbe,
  type Probe,
  renderAudit,
} from "./tracker_git_audit.ts";
import { model as bdModel } from "./bd_project.ts";

function equal(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}
async function fixture(
  test: (
    f: {
      root: string;
      bin: string;
      temp: string;
      git: (...args: string[]) => Promise<string>;
      rows: (rows: unknown) => Promise<void>;
    },
  ) => Promise<void>,
) {
  const temp = await Deno.makeTempDir({ prefix: "tracker-git-audit-" });
  const root = `${temp}/source`;
  await Deno.mkdir(root);
  await Deno.mkdir(`${temp}/bin`);
  const bin = `${temp}/bin/bd`;
  await Deno.writeTextFile(
    bin,
    `#!/usr/bin/env python3
import os, sys, json
from pathlib import Path
args = sys.argv[1:]
assert args[:4] == ['--readonly', '--sandbox', '--dolt-auto-commit', 'off']
if args[4:] == ['where', '--json']:
    print(json.dumps({'path': os.environ['BEADS_DIR']}))
else:
    assert args[4:] == ['list', '--all', '--flat', '--limit', '0', '--max-rows', '100000', '--include-ephemeral', '--include-gates', '--include-infra', '--include-templates', '--json']
    print((Path(__file__).parent.parent / 'response.json').read_text())
`,
  );
  await Deno.chmod(bin, 0o755);
  const git = async (...args: string[]) => {
    const p = await defaultProbe("git", args, root);
    if (p.code !== 0) throw new Error(`git ${args[0]} failed`);
    return p.stdout.trim();
  };
  const rows = (rows: unknown) =>
    Deno.writeTextFile(`${temp}/response.json`, JSON.stringify(rows));
  try {
    await git("init", "--initial-branch=master");
    await git("config", "user.email", "fixture@example.invalid");
    await git("config", "user.name", "Fixture");
    await Deno.writeTextFile(`${root}/tracked`, "initial\n");
    await git("add", "tracked");
    await git("commit", "-m", "initial");
    await git("update-ref", "refs/remotes/origin/master", "HEAD");
    await git(
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/master",
    );
    await Deno.mkdir(`${root}/.beads`);
    await rows([]);
    await test({ root, temp, bin, git, rows });
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
}

Deno.test("closed unmerged and merged branches, open ignored; default master; source stays unchanged", async () => {
  await fixture(async ({ root, bin, git, rows }) => {
    await git("branch", "bd/test-merged");
    await git("checkout", "-b", "bd/test-closed");
    await Deno.writeTextFile(`${root}/tracked`, "branch change\n");
    await git("commit", "-am", "unlanded");
    await git("branch", "bd/test-open");
    await Deno.writeTextFile(`${root}/tracked`, "dirty source\n");
    await Deno.writeTextFile(`${root}/untracked`, "leave me\n");
    await rows([{ id: "test-closed", status: "closed" }, {
      id: "test-merged",
      status: "closed",
    }, { id: "test-open", status: "open" }]);
    const before = [
      await git("status", "--porcelain=v1", "--untracked-files=all"),
      await git("show-ref"),
      await Deno.readTextFile(`${root}/tracked`),
    ];
    const a = AuditSchema.parse(
      await auditTrackerGit({ repoDir: root, bdBin: bin }),
    );
    equal(a.status, "complete");
    equal(a.baseRef, "refs/remotes/origin/master");
    equal(a.findings.map((f) => [f.issueId, f.state]), [[
      "test-closed",
      "not-ancestor",
    ], ["test-merged", "ancestor"]]);
    equal([
      await git("status", "--porcelain=v1", "--untracked-files=all"),
      await git("show-ref"),
      await Deno.readTextFile(`${root}/tracked`),
    ], before);
    equal(await Deno.readTextFile(`${root}/untracked`), "leave me\n");
    equal(renderAudit(a).includes("no fetch performed"), true);
    equal(
      (await auditTrackerGit({ repoDir: root, bdBin: bin, baseRef: "master" }))
        .baseSha,
      a.baseSha,
    );
  });
});

Deno.test("all tracker statuses are accepted; only closed triggers ancestry", async () => {
  await fixture(async ({ root, bin, git, rows }) => {
    await git("branch", "bd/test-pinned");
    await git("branch", "bd/test-hooked");
    await git("branch", "bd/test-custom");
    await rows([
      { id: "test-pinned", status: "pinned" },
      { id: "test-hooked", status: "hooked" },
      { id: "test-custom", status: "waiting-for-review" },
    ]);
    const a = await auditTrackerGit({ repoDir: root, bdBin: bin });
    equal(a.status, "complete");
    equal(a.issuesRead, 3);
    equal(a.findings, []);
  });
});

Deno.test("inherited GIT_DIR and GIT_WORK_TREE cannot redirect the audit", async () => {
  await fixture(async ({ root, temp, bin, git, rows }) => {
    await git("checkout", "-b", "bd/test-a");
    await Deno.writeTextFile(`${root}/tracked`, "audit branch change\n");
    await git("commit", "-am", "unlanded");
    await rows([{ id: "test-a", status: "closed" }]);
    const baseSha = await git("rev-parse", "master");

    const other = `${temp}/other`;
    await Deno.mkdir(other);
    const gitB = async (...args: string[]) => {
      const p = await defaultProbe("git", args, other);
      if (p.code !== 0) throw new Error(`git ${args[0]} failed`);
      return p.stdout.trim();
    };
    await gitB("init", "--initial-branch=master");
    await gitB("config", "user.email", "fixture@example.invalid");
    await gitB("config", "user.name", "Fixture");
    await Deno.writeTextFile(`${other}/tracked`, "other repo\n");
    await gitB("add", "tracked");
    await gitB("commit", "-m", "other");
    await gitB("update-ref", "refs/remotes/origin/master", "HEAD");
    await gitB(
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/master",
    );

    const savedGitDir = Deno.env.get("GIT_DIR");
    const savedWorkTree = Deno.env.get("GIT_WORK_TREE");
    Deno.env.set("GIT_DIR", `${other}/.git`);
    Deno.env.set("GIT_WORK_TREE", other);
    try {
      const a = await auditTrackerGit({ repoDir: root, bdBin: bin });
      equal(a.status, "complete");
      equal(a.baseSha, baseSha);
      equal(a.findings.map((f) => [f.issueId, f.state]), [[
        "test-a",
        "not-ancestor",
      ]]);
    } finally {
      if (savedGitDir === undefined) Deno.env.delete("GIT_DIR");
      else Deno.env.set("GIT_DIR", savedGitDir);
      if (savedWorkTree === undefined) Deno.env.delete("GIT_WORK_TREE");
      else Deno.env.set("GIT_WORK_TREE", savedWorkTree);
    }
  });
});

Deno.test("@maphew/bd gitAudit method writes typed audit and report handles", async () => {
  await fixture(async ({ root, bin, git, rows }) => {
    await git("branch", "bd/test-closed");
    await rows([{ id: "test-closed", status: "closed" }]);
    const calls: string[] = [];
    await bdModel.methods.gitAudit.execute({}, {
      globalArgs: { bdCommand: bin, bdDir: root },
      writeResource: (spec: string, name: string, value: unknown) => {
        equal(spec, "gitAudit");
        equal(name, "git-audit-current");
        equal(AuditSchema.parse(value).status, "complete");
        calls.push(spec + "/" + name);
        return Promise.resolve({ name });
      },
      createFileWriter: (spec: string, name: string) => ({
        writeText: (text: string) => {
          equal(spec, "gitAuditReport");
          equal(name, "git-audit-report-current");
          equal(text.includes("Status: complete"), true);
          calls.push(spec + "/" + name);
          return Promise.resolve({ name });
        },
      }),
      logger: {
        info: () => {},
        error: () => {},
      },
    } as never);
    equal(calls, [
      "gitAudit/git-audit-current",
      "gitAuditReport/git-audit-report-current",
    ]);
  });
});

Deno.test("missing base, missing origin HEAD, command error and absent tracker remain distinct", async () => {
  await fixture(async ({ root, bin, git }) => {
    equal(
      (await auditTrackerGit({ repoDir: root, bdBin: bin, baseRef: "missing" }))
        .status,
      "unknown",
    );
    await git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    equal(
      (await auditTrackerGit({ repoDir: root, bdBin: bin })).status,
      "unknown",
    );
    equal(
      (await auditTrackerGit({
        repoDir: root,
        bdBin: "/no/such/bd",
        baseRef: "master",
      })).status,
      "unknown",
    );
    equal(
      (await auditTrackerGit({ repoDir: root, gitBin: "/no/such/git" })).status,
      "unknown",
    );
    await Deno.remove(`${root}/.beads`, { recursive: true });
    const a = await auditTrackerGit({ repoDir: root, bdBin: "/no/such/bd" });
    equal(a.status, "skipped");
    equal(a.baseSha, null);
  });
});

Deno.test("zero-exit Git warnings cannot certify complete branch or base evidence", async () => {
  await fixture(async ({ root, bin, git, rows }) => {
    await git("branch", "bd/test-closed");
    await rows([{ id: "test-closed", status: "closed" }]);
    await git("tag", "master");
    const ambiguous = await auditTrackerGit({
      repoDir: root,
      bdBin: bin,
      baseRef: "master",
    });
    equal(ambiguous.status, "unknown");
    equal(
      (await auditTrackerGit({
        repoDir: root,
        bdBin: bin,
        baseRef: "refs/heads/master",
      })).status,
      "complete",
    );
    await Deno.writeTextFile(
      `${root}/.git/refs/heads/bd/broken`,
      "not-an-object\n",
    );
    const incomplete = await auditTrackerGit({ repoDir: root, bdBin: bin });
    equal(incomplete.status, "unknown");
    equal(incomplete.unknown.some((reason) => reason.includes("branch")), true);
    equal(JSON.stringify(incomplete).includes("not-an-object"), false);
  });
});

Deno.test("unrelated nested bd refs do not suppress valid closed-bead findings", async () => {
  await fixture(async ({ root, bin, git, rows }) => {
    await git("branch", "bd/scratch/notes");
    await git("branch", "bd/test-child.1");
    await rows([{ id: "test-child.1", status: "closed" }]);
    const audit = await auditTrackerGit({ repoDir: root, bdBin: bin });
    equal(audit.status, "complete");
    equal(audit.findings.map((finding) => finding.issueId), ["test-child.1"]);
  });
});

Deno.test("invalid, partial, duplicate, missing tracker records never prove healthy or non-ancestry", async () => {
  await fixture(async ({ root, bin, temp, git, rows }) => {
    await git("branch", "bd/test-1");
    for (
      const bad of [{ issues: [] }, [{ id: "test-1" }], [{
        id: "test-1",
        status: "closed",
      }, { id: "test-1", status: "open" }], [
        { id: "test-1", status: "closed" },
        {},
      ]]
    ) {
      await rows(bad);
      const a = await auditTrackerGit({ repoDir: root, bdBin: bin });
      equal(a.status, "unknown");
      equal(a.findings, []);
    }
    await Deno.writeTextFile(
      `${temp}/response.json`,
      "secret-token invalid JSON",
    );
    const invalid = await auditTrackerGit({ repoDir: root, bdBin: bin });
    equal(invalid.status, "unknown");
    equal(JSON.stringify(invalid).includes("secret-token"), false);
    await rows([]);
    const missing = await auditTrackerGit({ repoDir: root, bdBin: bin });
    equal(missing.status, "unknown");
    equal(missing.findings[0].state, "unknown");
  });
});

Deno.test("unlimited tracker enumeration covers more than 50 records", async () => {
  await fixture(async ({ root, bin, git, rows }) => {
    await git("branch", "bd/test-60");
    await rows(
      Array.from(
        { length: 61 },
        (_, i) => ({ id: `test-${i}`, status: "closed" }),
      ),
    );
    const a = await auditTrackerGit({ repoDir: root, bdBin: bin });
    equal(a.issuesRead, 61);
    equal(a.findings[0].state, "ancestor");
  });
});

Deno.test("operational ancestry errors and shallow negatives are unknown; immutable SHAs passed", async () => {
  await fixture(async ({ root, bin, git, rows }) => {
    await git("branch", "bd/test-1");
    await rows([{ id: "test-1", status: "closed" }]);
    for (
      const [exit, shallow, state] of [
        [0, false, "ancestor"],
        [1, false, "not-ancestor"],
        [128, false, "unknown"],
        [1, true, "unknown"],
      ] as const
    ) {
      const probe: Probe = (command, args, cwd, timeout, env) => {
        if (args[0] === "merge-base") {
          equal(args.slice(2).every((s) => /^[0-9a-f]{40}$/.test(s)), true);
          return Promise.resolve({
            code: exit,
            stdout: "secret",
            stderr: "secret",
          });
        }
        if (args[1] === "--is-shallow-repository") {
          return Promise.resolve({
            code: 0,
            stdout: String(shallow),
            stderr: "",
          });
        }
        return defaultProbe(command, args, cwd, timeout, env);
      };
      const a = await auditTrackerGit({ repoDir: root, bdBin: bin }, probe);
      equal(a.findings[0].state, state);
      equal(JSON.stringify(a).includes("secret"), false);
    }
  });
});

Deno.test("linked worktree resolves shared tracker rather than config-only local directory", async () => {
  await fixture(async ({ root, temp, bin, git, rows }) => {
    const worktree = `${temp}/linked`;
    await git("branch", "bd/test-1");
    await git("worktree", "add", "--detach", worktree, "HEAD");
    await Deno.mkdir(`${worktree}/.beads`);
    await rows([{ id: "test-1", status: "closed" }]);
    const a = await auditTrackerGit({ repoDir: worktree, bdBin: bin });
    equal(a.trackerPath, `${root}/.beads`);
    equal(a.findings[0].state, "ancestor");
    await git("worktree", "remove", "--force", worktree);
  });
});

Deno.test("failed enumeration and timeout suppress raw errors", async () => {
  await fixture(async ({ root, bin }) => {
    for (const failure of ["exit", "throw"] as const) {
      const probe: Probe = (command, args, cwd, timeout, env) => {
        if (args.includes("list")) {
          if (failure === "throw") throw new Error("secret timeout");
          return Promise.resolve({
            code: 2,
            stdout: "[]",
            stderr: "secret failure",
          });
        }
        return defaultProbe(command, args, cwd, timeout, env);
      };
      const a = await auditTrackerGit({ repoDir: root, bdBin: bin }, probe);
      equal(a.status, "unknown");
      equal(JSON.stringify(a).includes("secret"), false);
    }
  });
});

Deno.test("real subprocess timeout stays unknown without emitting output", async () => {
  await fixture(async ({ root, bin }) => {
    await Deno.writeTextFile(
      bin,
      '#!/usr/bin/env python3\nimport time\nprint("secret", flush=True)\ntime.sleep(5)\n',
    );
    const a = await auditTrackerGit({
      repoDir: root,
      bdBin: bin,
      timeoutMs: 100,
    });
    equal(a.status, "unknown");
    equal(a.unknown, ["tracker resolution failed"]);
    equal(JSON.stringify(a).includes("secret"), false);
  });
});

Deno.test("failed branch discovery and mismatched tracker resolution stay unknown", async () => {
  await fixture(async ({ root, bin }) => {
    for (const stage of ["branches", "where"] as const) {
      const probe: Probe = (command, args, cwd, timeout, env) => {
        if (stage === "branches" && args[0] === "for-each-ref") {
          return Promise.resolve({ code: 128, stdout: "", stderr: "secret" });
        }
        if (stage === "where" && args.includes("where")) {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ path: "/other/tracker" }),
            stderr: "",
          });
        }
        return defaultProbe(command, args, cwd, timeout, env);
      };
      const a = await auditTrackerGit({ repoDir: root, bdBin: bin }, probe);
      equal(a.status, "unknown");
      equal(a.findings, []);
    }
  });
});
