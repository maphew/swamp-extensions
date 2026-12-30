import {
  collectLanding,
  EMBEDDED_SQL_DETAIL,
  model,
} from "./landing.ts";
import { LandingArgs, LandingSnapshot } from "./landing_schema.ts";
import type { Snapshot } from "./landing_schema.ts";
import {
  landingEnvironment,
  landingProbe,
  type Probe,
} from "./landing_probe.ts";
import { renderLanding, report } from "./landing_report.ts";

function assert(value: unknown, message = "assertion failed"): asserts value {
  if (!value) throw Error(message);
}
const fixturePath = Deno.cwd();
const actor = "fixture-actor";
const sha = "a".repeat(40);
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const fail = { code: 1, stdout: "", stderr: "private failure detail" };
const hasDolt = await landingProbe("dolt", ["version"], Deno.cwd())
  .then((result) => result.code === 0)
  .catch(() => false);
const input = {
  actor,
  repositories: [{
    path: fixturePath,
    beadsDir: "/fixture/.beads",
    doltRemoteRef: "origin/main",
  }],
};
const clean: Probe = async (bin, args) => {
  if (bin === "git") {
    if (args.includes("--show-toplevel")) return ok(fixturePath + "\n");
    if (args.includes("--is-shallow-repository")) return ok("false\n");
    if (args.includes("--porcelain=v1")) return ok();
    if (args.includes("for-each-ref")) {
      return ok(
        args.includes("refs/heads") && args.includes("refs/remotes")
          ? `${sha}\n${sha}\n`
          : `${sha}\n`,
      );
    }
    if (args.includes("--symbolic-full-name")) {
      return ok("refs/remotes/origin/main\n");
    }
    if (args.includes("--count")) return ok("0\n");
    return ok(sha + "\n");
  }
  assert(
    args.includes("--readonly") && args.includes("--sandbox") &&
      args.includes("off"),
    "read-only flags required",
  );
  if (args.includes("where")) {
    return ok(JSON.stringify({ path: "/fixture/.beads" }));
  }
  if (args.includes("list")) {
    assert(
      args.includes("0") && args.includes(actor) &&
        [
          "--include-ephemeral",
          "--include-gates",
          "--include-infra",
          "--include-templates",
        ].every((flag) => args.includes(flag)),
      "unlimited exact actor query required",
    );
    return ok("[]");
  }
  return ok('[{"count":0}]');
};

Deno.test("model and report exports carry literal names for cataloguing", () => {
  assert(model.type === "@maphew/housekeeping/landing");
  assert(model.version === "2026.12.30.1");
  assert(model.reports[0] === "@maphew/housekeeping/landing");
  assert(report.name === "@maphew/housekeeping/landing");
  assert(report.scope === "model");
});

Deno.test("explicit scope required and complete zero local evidence is local_clear", async () => {
  assert(!LandingArgs.safeParse({ actor: "", repositories: [] }).success);
  assert(
    !LandingArgs.safeParse({ actor, repositories: [{ path: "." }] }).success,
  );
  assert(
    !LandingArgs.safeParse({
      ...input,
      repositories: [{ path: fixturePath, doltRemoteRef: "x');CALL bad()" }],
    }).success,
  );
  const s: Snapshot = await collectLanding(input, clean);
  LandingSnapshot.parse(s);
  const r = s.repositories[0];
  assert(r.gitTree.state === "clear" && r.doltTree.state === "clear");
  assert(r.gitCommits.state === "clear" && r.doltCommits.state === "clear");
  assert(r.verdict === "local_clear" && r.activeBeads.count === 0);
  assert(renderLanding(s).includes("Remote fetch skipped"));
});

Deno.test("all command failures, throws, malformed output and absent tracker stay unknown", async () => {
  for (
    const probe of [async () => fail, async () => {
      throw Error("spawn/timeout");
    }] as Probe[]
  ) {
    const r = (await collectLanding(input, probe)).repositories[0];
    assert(r.verdict === "unknown");
    assert(
      [r.gitTree, r.gitCommits, r.doltTree, r.doltCommits, r.activeBeads].every(
        (c) => c.state === "unknown",
      ),
    );
    assert(!JSON.stringify(r).includes("private"));
  }
  const malformed: Probe = async (bin, args, ...rest) =>
    bin === "bd" && !args.includes("where")
      ? ok("{}")
      : await clean(bin, args, ...rest);
  const r = (await collectLanding(input, malformed)).repositories[0];
  assert(r.activeBeads.state === "unknown" && r.doltTree.state === "unknown");
  const absent = (await collectLanding(
    { actor, repositories: [{ path: fixturePath }] },
    clean,
  )).repositories[0];
  assert(
    absent.activeBeads.state === "unknown" &&
      absent.doltTree.state === "unknown",
  );
});

Deno.test("actor mismatch rejected, own active beads and Dolt working set demand attention", async () => {
  const probe: Probe = async (bin, args, ...rest) => {
    if (bin === "bd" && args.includes("list")) {
      return ok(
        JSON.stringify([{
          id: "fixture-1",
          assignee: actor,
          status: "in_progress",
        }]),
      );
    }
    if (bin === "bd" && args.includes("sql")) return ok('[{"count":1}]');
    return await clean(bin, args, ...rest);
  };
  const r = (await collectLanding(input, probe)).repositories[0];
  assert(r.activeBeads.state === "attention" && r.beadIds[0] === "fixture-1");
  assert(
    r.doltTree.state === "attention" && r.doltCommits.state === "attention",
  );
  const mismatch: Probe = async (bin, args, ...rest) =>
    bin === "bd" && args.includes("list")
      ? ok('[{"id":"other","assignee":"someone-else","status":"in_progress"}]')
      : await clean(bin, args, ...rest);
  assert(
    (await collectLanding(input, mismatch)).repositories[0].activeBeads
      .state === "unknown",
  );
});

Deno.test("detected HEAD/status races invalidate Git observations", async () => {
  let statuses = 0;
  const race: Probe = async (bin, args, ...rest) => {
    if (bin === "git" && args.includes("--porcelain=v1")) {
      return ok(++statuses === 1 ? "" : "?? raced\n");
    }
    return await clean(bin, args, ...rest);
  };
  const r = (await collectLanding(input, race)).repositories[0];
  assert(r.gitTree.state === "unknown" && r.gitCommits.state === "unknown");
});

Deno.test("shallow history, failed Dolt ancestry and wrong tracker stay unknown", async () => {
  const limited: Probe = async (bin, args, ...rest) => {
    if (bin === "git" && args.includes("--is-shallow-repository")) {
      return ok("true\n");
    }
    if (bin === "bd" && args.some((a) => a.includes("DOLT_LOG"))) return fail;
    return await clean(bin, args, ...rest);
  };
  const r = (await collectLanding(input, limited)).repositories[0];
  assert(r.gitCommits.state === "unknown" && r.doltCommits.state === "unknown");
  const wrong: Probe = async (bin, args, ...rest) => {
    if (bin === "bd") {
      assert(args.includes("where"), "wrong tracker must never be queried");
      return ok('{"path":"/other/.beads"}');
    }
    return await clean(bin, args, ...rest);
  };
  assert(
    (await collectLanding(input, wrong)).repositories[0].activeBeads.state ===
      "unknown",
  );
});

Deno.test("real timed-out probe is reaped and produces unknown observations", async () => {
  const timeout: Probe = async () =>
    await landingProbe(
      Deno.execPath(),
      ["eval", "setInterval(() => {}, 1000)"],
      Deno.cwd(),
      100,
    );
  const r = (await collectLanding(
    { actor, repositories: [{ path: fixturePath }] },
    timeout,
  )).repositories[0];
  assert(r.gitTree.state === "unknown" && r.gitCommits.state === "unknown");
});

Deno.test("report uses pinned current handle and rejects missing/corrupt/failed data", async () => {
  const s = await collectLanding(input, clean);
  const context = {
    modelType: "@maphew/housekeeping/landing",
    modelId: "fixture",
    dataHandles: [{ name: "landing-current", version: 7 }],
    dataRepository: {
      getContent: async (
        _t: string,
        _i: string,
        _n: string,
        version: number,
      ) => {
        assert(version === 7);
        return new TextEncoder().encode(JSON.stringify(s));
      },
    },
  };
  assert((await report.execute(context)).json.status === "observed");
  assert(
    (await report.execute({ ...context, dataHandles: [] })).json.status ===
      "unknown",
  );
  assert(
    (await report.execute({ ...context, executionStatus: "failed" })).json
      .status === "unknown",
  );
  assert(
    (await report.execute({
      ...context,
      dataRepository: {
        getContent: async () => new TextEncoder().encode("{}"),
      },
    })).json.status === "unknown",
  );
  assert(
    (await report.execute({
      ...context,
      dataRepository: {
        getContent: async () => {
          throw Error("read failure");
        },
      },
    })).json.status === "unknown",
  );
});

Deno.test("embedded metadata leaves Dolt tree and commits unknown with explicit detail", async () => {
  const beadsDir = await Deno.makeTempDir({ prefix: "landing-embedded-" });
  try {
    await Deno.writeTextFile(
      `${beadsDir}/metadata.json`,
      JSON.stringify({ dolt_mode: "embedded" }),
    );
    let sqlCalled = false;
    const probe: Probe = async (bin, args, ...rest) => {
      if (bin === "bd" && args.includes("sql")) {
        sqlCalled = true;
        return fail;
      }
      if (bin === "bd" && args.includes("where")) {
        return ok(JSON.stringify({ path: beadsDir }));
      }
      if (bin === "bd" && args.includes("list")) return ok("[]");
      return await clean(bin, args, ...rest);
    };
    const embeddedInput = {
      actor,
      repositories: [{
        path: fixturePath,
        beadsDir,
        doltRemoteRef: "origin/main",
      }],
    };
    const row = (await collectLanding(embeddedInput, probe)).repositories[0];
    assert(
      row.doltTree.state === "unknown" && row.doltCommits.state === "unknown",
    );
    assert(row.doltTree.count === null && row.doltCommits.count === null);
    assert(row.doltTree.detail === EMBEDDED_SQL_DETAIL);
    assert(row.doltCommits.detail === EMBEDDED_SQL_DETAIL);
    assert(EMBEDDED_SQL_DETAIL.includes("embedded"));
    assert(EMBEDDED_SQL_DETAIL.includes("bd sql"));
    assert(!sqlCalled, "embedded metadata must skip bd sql");
    assert(row.verdict === "unknown");
  } finally {
    await Deno.remove(beadsDir, { recursive: true });
  }
});

Deno.test("bd sql reporting embedded mode unsupported returns unknown with clearer detail", async () => {
  const probe: Probe = async (bin, args, ...rest) => {
    if (bin === "bd" && args.includes("sql")) {
      return {
        code: 1,
        stdout: "",
        stderr: "bd sql is not yet supported in embedded mode",
      };
    }
    return await clean(bin, args, ...rest);
  };
  const row = (await collectLanding(input, probe)).repositories[0];
  assert(
    row.doltTree.state === "unknown" && row.doltCommits.state === "unknown",
  );
  assert(row.doltTree.count === null && row.doltCommits.count === null);
  assert(row.doltTree.detail === EMBEDDED_SQL_DETAIL);
  assert(row.doltCommits.detail === EMBEDDED_SQL_DETAIL);
  assert(row.verdict === "unknown");
});

Deno.test("real disposable Git fixture: no remote, clean upstream, dirty and ahead controls", async () => {
  const dir = await Deno.makeTempDir({ prefix: "landing-git-" });
  const cmd = async (args: string[], cwd = dir) => {
    const r = await landingProbe("git", args, cwd);
    assert(r.code === 0, r.stderr);
    return r.stdout.trim();
  };
  try {
    await Deno.mkdir(`${dir}/repo`);
    await Deno.mkdir(`${dir}/remote`);
    await cmd(["init", "--bare", "--initial-branch=main", `${dir}/remote`]);
    const path = `${dir}/repo`;
    await cmd(["init", "--initial-branch=main"], path);
    await cmd([
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    ], path);
    const collect = () => collectLanding({ actor, repositories: [{ path }] });
    assert((await collect()).repositories[0].gitCommits.state === "unknown");
    await cmd(["remote", "add", "origin", `${dir}/remote`], path);
    await cmd(["push", "-u", "origin", "main"], path); // fixture setup only
    assert((await collect()).repositories[0].gitTree.state === "clear");
    assert((await collect()).repositories[0].gitCommits.count === 0);
    await Deno.writeTextFile(`${path}/untracked`, "dirty\n");
    assert(
      (await collect()).repositories[0].gitTree.state === "attention",
      "dirty fixture must be red",
    );
    await Deno.remove(`${path}/untracked`);
    await cmd([
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "ahead",
    ], path);
    const r = (await collect()).repositories[0];
    assert(
      r.gitCommits.state === "attention" && r.gitCommits.count === 1,
      "ahead fixture must be red",
    );
    assert(r.verdict === "attention");
    await cmd(["branch", "unpushed"], path);
    await cmd(["reset", "--hard", "origin/main"], path);
    assert(
      (await collect()).repositories[0].gitCommits.count === 1,
      "other branch must remain visible",
    );
    await cmd(["checkout", "--detach"], path);
    assert((await collect()).repositories[0].gitCommits.count === 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name: "real Dolt local remote-tracking fixture: clean, ahead, dirty; no production DB",
  ignore: !hasDolt,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "landing-dolt-" });
    const cmd = async (args: string[]) => {
      const r = await landingProbe("dolt", args, dir);
      assert(r.code === 0, r.stderr);
      return r.stdout;
    };
    try {
      await cmd([
        "init",
        "--name",
        "Fixture",
        "--email",
        "fixture@example.invalid",
      ]);
      await cmd(["remote", "add", "origin", `file://${dir}/remote`]);
      await cmd(["push", "origin", "main"]); // disposable local fixture only
      // Adapter isolates bd framing from real Dolt engine SQL/ancestry behavior.
      const probe: Probe = async (bin, args, ...rest) => {
        if (bin !== "bd" || !args.includes("sql")) {
          return await clean(bin, args, ...rest);
        }
        const sql = args[args.indexOf("sql") + 1];
        const result = await landingProbe("dolt", [
          "sql",
          "--disable-auto-gc",
          "-r",
          "json",
          "-q",
          sql,
        ], dir);
        return result.code
          ? result
          : ok(JSON.stringify(JSON.parse(result.stdout).rows));
      };
      let r = (await collectLanding(input, probe)).repositories[0];
      assert(r.doltTree.count === 0 && r.doltCommits.count === 0);
      assert(
        r.doltCommits.state === "clear",
        "local equality proves only the local check",
      );
      await cmd(["sql", "-q", "CREATE TABLE fixture (id INT PRIMARY KEY)"]);
      r = (await collectLanding(input, probe)).repositories[0];
      assert(r.doltTree.state === "attention");
      await cmd(["add", "."]);
      await cmd([
        "-C",
        dir,
        "commit",
        "-m",
        "ahead",
        "--author",
        "Fixture <fixture@example.invalid>",
      ]);
      r = (await collectLanding(input, probe)).repositories[0];
      assert(
        r.doltTree.count === 0 && r.doltCommits.count === 1 &&
          r.doltCommits.state === "attention",
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("actual Git ignores inherited routing while preserving executable/auth settings", async () => {
  const dir = await Deno.makeTempDir({ prefix: "landing-routing-" });
  const saved = Deno.env.toObject();
  const routing: Record<string, string> = {
    GIT_DIR: `${dir}/b/.git`,
    GIT_WORK_TREE: `${dir}/b`,
    GIT_COMMON_DIR: `${dir}/b/.git`,
    GIT_INDEX_FILE: `${dir}/b/.git/index`,
    GIT_OBJECT_DIRECTORY: `${dir}/b/.git/objects`,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: `${dir}/b/.git/objects`,
    GIT_NAMESPACE: "foreign",
    GIT_CEILING_DIRECTORIES: dir,
    GIT_CONFIG: `${dir}/config`,
    GIT_CONFIG_SYSTEM: `${dir}/config`,
    GIT_CONFIG_GLOBAL: `${dir}/config`,
    GIT_CONFIG_PARAMETERS: `'core.worktree'='${dir}/b'`,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.worktree",
    GIT_CONFIG_VALUE_0: `${dir}/b`,
  };
  const restore = () => {
    for (const key of Object.keys(routing)) {
      if (saved[key] === undefined) Deno.env.delete(key);
      else Deno.env.set(key, saved[key]);
    }
  };
  try {
    for (const name of ["a", "b"]) {
      await Deno.mkdir(`${dir}/${name}`);
      assert(
        (await landingProbe(
          "git",
          ["init", "--initial-branch=main"],
          `${dir}/${name}`,
        )).code === 0,
      );
      assert(
        (await landingProbe("git", [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "--allow-empty",
          "-m",
          "fixture",
        ], `${dir}/${name}`)).code === 0,
      );
    }
    await Deno.writeTextFile(`${dir}/a/dirty`, "dirty");
    await Deno.writeTextFile(`${dir}/config`, `[core]\nworktree = ${dir}/b\n`);
    const collect = () =>
      collectLanding({ actor, repositories: [{ path: `${dir}/a` }] });
    assert((await collect()).repositories[0].gitTree.state === "attention");
    // Each variable alone, then the combined hook/config-routing environment.
    for (
      const entries of [
        ...Object.entries(routing).map((entry) => [entry]),
        Object.entries(routing),
      ]
    ) {
      for (const [key, value] of entries) Deno.env.set(key, value);
      assert(
        (await collect()).repositories[0].gitTree.state === "attention",
        `routing escaped scope: ${entries.map(([key]) => key).join(",")}`,
      );
      restore();
    }
    const env = landingEnvironment("git", {});
    for (
      const key of [
        "PATH",
        "HOME",
        "SSH_AUTH_SOCK",
        "GIT_EXEC_PATH",
        "GIT_SSH_COMMAND",
        "GIT_ASKPASS",
      ]
    ) {
      assert(env[key] === saved[key], `${key} must be preserved`);
    }
    for (const key of ["GIT_EXEC_PATH", "GIT_SSH_COMMAND", "GIT_ASKPASS"]) {
      try {
        Deno.env.set(key, "fixture-preserved-setting");
        assert(
          landingEnvironment("git", {})[key] === "fixture-preserved-setting",
        );
      } finally {
        if (saved[key] === undefined) Deno.env.delete(key);
        else Deno.env.set(key, saved[key]);
      }
    }
    // Persistent repository config is not erased. Identity defense catches its
    // worktree redirection even though env sanitization alone cannot do so.
    assert(
      (await landingProbe(
        "git",
        ["config", "core.worktree", `${dir}/b`],
        `${dir}/a`,
      )).code === 0,
    );
    const mismatch = (await collect()).repositories[0];
    assert(
      mismatch.gitTree.state === "unknown" &&
        mismatch.gitCommits.state === "unknown",
      "identity mismatch must fail unknown",
    );
  } finally {
    restore();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("observed identity failure or race invalidates otherwise clear Git evidence", async () => {
  for (const mode of ["failure", "mismatch", "race"]) {
    let identities = 0;
    const probe: Probe = async (bin, args, ...rest) => {
      if (bin === "git" && args.includes("--show-toplevel")) {
        identities++;
        return mode === "failure" ? fail : ok(
          mode === "mismatch" || (mode === "race" && identities > 1)
            ? "/\n"
            : fixturePath + "\n",
        );
      }
      return await clean(bin, args, ...rest);
    };
    const r = (await collectLanding(input, probe)).repositories[0];
    assert(
      r.gitTree.state === "unknown" && r.gitCommits.state === "unknown",
      mode,
    );
  }
});

Deno.test("probe preserves exit/output and reaps direct child on timeout/cancellation", async () => {
  const dir = await Deno.makeTempDir({ prefix: "landing-process-" });
  try {
    const result = await landingProbe(Deno.execPath(), [
      "eval",
      "console.log('output'); console.error('diagnostic'); Deno.exit(7)",
    ], dir);
    assert(
      result.code === 7 && result.stdout.trim() === "output" &&
        result.stderr.trim() === "diagnostic",
    );
    for (const mode of ["timeout", "cancel"]) {
      const pidfile = `${dir}/${mode}.pid`;
      const controller = new AbortController();
      const timer = mode === "cancel"
        ? setTimeout(() => controller.abort(), 400)
        : undefined;
      const start = performance.now();
      let rejected = false;
      try {
        await landingProbe(
          Deno.execPath(),
          [
            "eval",
            `Deno.writeTextFileSync(${
              JSON.stringify(pidfile)
            }, String(Deno.pid)); setInterval(() => {}, 1000)`,
          ],
          dir,
          mode === "cancel" ? 5000 : 400,
          {},
          controller.signal,
        );
      } catch {
        rejected = true;
      } finally {
        clearTimeout(timer);
      }
      assert(rejected && performance.now() - start < 3000, mode);
      const pid = Number(await Deno.readTextFile(pidfile));
      try {
        Deno.kill(pid, 0);
        throw Error(`${mode}: direct child still exists`);
      } catch (error) {
        assert(error instanceof Deno.errors.NotFound);
      }
    }
    const cancelled = new AbortController();
    cancelled.abort();
    let rejected = false;
    try {
      await landingProbe(
        Deno.execPath(),
        ["eval", "Deno.writeTextFileSync('must-not-exist', '')"],
        dir,
        400,
        {},
        cancelled.signal,
      );
    } catch {
      rejected = true;
    }
    assert(rejected);
    try {
      await Deno.stat(`${dir}/must-not-exist`);
      throw Error("pre-cancelled spawn");
    } catch (error) {
      assert(error instanceof Deno.errors.NotFound);
    }
    let missing = false;
    try {
      await landingProbe(`${dir}/missing`, [], dir);
    } catch {
      missing = true;
    }
    assert(missing, "spawn failure must reject");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("model.methods.collect.execute logs entry and completion and writes landing-current", async () => {
  const logs: Array<
    { level: string; msg: string; props?: Record<string, unknown> }
  > = [];
  const logFor =
    (level: string) => (msg: string, props?: Record<string, unknown>) => {
      logs.push({ level, msg, props });
    };
  const written: Array<{ key: string; name: string; data: unknown }> = [];
  const result = await model.methods.collect.execute({}, {
    globalArgs: { actor, repositories: [{ path: fixturePath }] },
    writeResource: (key, name, data) => {
      written.push({ key, name, data });
      return Promise.resolve({ name });
    },
    logger: { info: logFor("info"), debug: logFor("debug") },
  });
  assert(result.dataHandles.length === 1);
  assert(written.length === 1);
  assert(written[0].key === "snapshot");
  assert(written[0].name === "landing-current");
  const infos = logs.filter((l) => l.level === "info");
  assert(infos.length === 2);
  assert(infos[0].msg.includes("Collecting landing observations"));
  assert(infos[0].props?.actor === actor);
  assert(infos[0].props?.repositories === 1);
  assert(infos[1].msg.includes("Landing collection finished"));
  assert(Array.isArray(infos[1].props?.verdicts));
});

Deno.test("collectLanding logs probe throws at debug and still completes", async () => {
  const logs: Array<
    { level: string; msg: string; props?: Record<string, unknown> }
  > = [];
  const logFor =
    (level: string) => (msg: string, props?: Record<string, unknown>) => {
      logs.push({ level, msg, props });
    };
  const probe: Probe = async () => {
    throw Error("spawn failed");
  };
  const s = await collectLanding(
    { actor, repositories: [{ path: fixturePath }] },
    probe,
    { info: logFor("info"), debug: logFor("debug") },
  );
  assert(s.repositories[0].verdict === "unknown");
  assert(logs.filter((l) => l.level === "info").length === 2);
  const debug = logs.find((l) =>
    l.level === "debug" && l.msg.includes("Landing probe failed")
  );
  assert(debug, "expected a debug log for the throwing probe");
  assert(debug.props?.error === "spawn failed");
});

Deno.test("each missing local check prevents local_clear; positive evidence wins over unknown", async () => {
  for (
    const target of ["status", "--count", "list", "dolt_status", "DOLT_LOG"]
  ) {
    const probe: Probe = async (bin, args, ...rest) =>
      args.some((a) => a.includes(target))
        ? fail
        : await clean(bin, args, ...rest);
    assert(
      (await collectLanding(input, probe)).repositories[0].verdict ===
        "unknown",
      target,
    );
  }
  const mixed: Probe = async (bin, args, ...rest) => {
    if (args.includes("--count")) return fail;
    if (args.includes("list")) {
      return ok(
        JSON.stringify([{
          id: "active",
          assignee: actor,
          status: "in_progress",
        }]),
      );
    }
    return await clean(bin, args, ...rest);
  };
  assert(
    (await collectLanding(input, mixed)).repositories[0].verdict ===
      "attention",
  );
});
