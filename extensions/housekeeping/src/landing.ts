/** Read-only, explicitly scoped landing observations. No discovery or synchronization. */
import { z } from "npm:zod@4";
import { LandingArgs, LandingSnapshot } from "./landing_schema.ts";
import type { Check, Snapshot } from "./landing_schema.ts";
import { landingProbe } from "./landing_probe.ts";
import type { Probe } from "./landing_probe.ts";

export const EMBEDDED_SQL_DETAIL =
  "Embedded Beads (dolt_mode=embedded) does not support `bd sql`, so Dolt working-set and commit evidence is unavailable";

export type LandingLogger = {
  info: (msg: string, props?: Record<string, unknown>) => void;
  warn?: (msg: string, props?: Record<string, unknown>) => void;
  debug?: (msg: string, props?: Record<string, unknown>) => void;
};

const unknown = (detail: string): Check => ({
  state: "unknown",
  detail,
  count: null,
});

const counted = (count: number, detail: string): Check => ({
  state: count ? "attention" : "clear",
  count,
  detail,
});

async function readDoltMode(beadsDir: string): Promise<string | null> {
  try {
    const raw = await Deno.readTextFile(`${beadsDir}/metadata.json`);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const mode = parsed.dolt_mode;
    return typeof mode === "string" ? mode.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

function isEmbeddedSqlFailure(result: {
  stdout: string;
  stderr: string;
}): boolean {
  const text = `${result.stderr}\n${result.stdout}`.toLowerCase();
  if (text.includes("embedded mode")) return true;
  return text.includes("embedded") &&
    (text.includes("not yet supported") || text.includes("not supported"));
}

/** Collect with fixed read-only commands; injectable probe permits isolated controls. */
export async function collectLanding(
  input: z.input<typeof LandingArgs>,
  probe: Probe = landingProbe,
  logger?: LandingLogger,
): Promise<Snapshot> {
  const g = LandingArgs.parse(input);
  logger?.info("Collecting landing observations for {n} repository(ies)", {
    repositories: g.repositories.length,
    actor: g.actor,
    timeoutMs: g.timeoutMs,
  });
  const snapshot: Snapshot = {
    startedAt: new Date().toISOString(),
    finishedAt: "",
    actor: g.actor,
    repositories: [],
  };
  for (const repo of g.repositories) {
    const run = async (
      bin: string,
      args: string[],
      env: Record<string, string> = {},
    ) => {
      try {
        return await probe(bin, args, repo.path, g.timeoutMs, env);
      } catch (error) {
        logger?.debug?.("Landing probe failed: {bin}", {
          bin,
          args,
          repo: repo.path,
          error: error instanceof Error ? error.message : String(error),
        });
        return { code: -1, stdout: "", stderr: "" };
      }
    };
    const git = (args: string[]) =>
      run("git", args, {
        GIT_OPTIONAL_LOCKS: "0",
        GIT_NO_LAZY_FETCH: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
      });
    const row: Snapshot["repositories"][number] = {
      path: repo.path,
      gitTree: unknown("Git status unavailable"),
      gitCommits: unknown("No verified remote upstream"),
      doltTree: unknown("No explicit tracker directory"),
      doltCommits: unknown("No explicit Dolt remote-tracking ref"),
      activeBeads: unknown("No explicit tracker directory"),
      beadIds: [],
      consistency: "sequential observations; not an atomic snapshot",
      verdict: "unknown",
    };
    const identityArgs = ["rev-parse", "--show-toplevel"];
    const identity = await git(identityArgs);
    const head = await git(["rev-parse", "--verify", "HEAD"]);
    const statusArgs = [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ];
    const status = await git(statusArgs);
    if (status.code === 0) {
      row.gitTree = counted(
        status.stdout ? status.stdout.trimEnd().split("\n").length : 0,
        "Tracked, untracked and submodule changes at observation time",
      );
    }
    const refsArgs = [
      "for-each-ref",
      "--format=%(objectname)",
      "refs/heads",
      "refs/remotes",
    ];
    const refs = await git(refsArgs);
    const heads = await git([
      "for-each-ref",
      "--format=%(objectname)",
      "refs/heads",
    ]);
    const remotes = await git([
      "for-each-ref",
      "--format=%(objectname)",
      "refs/remotes",
    ]);
    const shallow = await git(["rev-parse", "--is-shallow-repository"]);
    const tips = (text: string) => text.trim().split("\n").filter(Boolean);
    const localTips = tips(heads.stdout);
    const remoteTips = tips(remotes.stdout);
    if (
      head.code === 0 && heads.code === 0 && remotes.code === 0 &&
      refs.code === 0 &&
      refs.stdout === heads.stdout + remotes.stdout &&
      remoteTips.length > 0 && shallow.code === 0 &&
      shallow.stdout.trim() === "false" &&
      [head.stdout.trim(), ...localTips, ...remoteTips].every((tip) =>
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tip)
      )
    ) {
      const ahead = await git([
        "rev-list",
        "--count",
        head.stdout.trim(),
        ...localTips,
        "--not",
        ...remoteTips,
      ]);
      if (ahead.code === 0 && /^\d+\s*$/.test(ahead.stdout)) {
        const count = Number(ahead.stdout.trim());
        row.gitCommits = counted(
          count,
          "Commits reachable from HEAD/local branches but no local remote-tracking ref; remote fetch skipped",
        );
      }
    }
    if (repo.beadsDir) {
      const bd = (args: string[]) =>
        run("bd", [
          "--readonly",
          "--sandbox",
          "--dolt-auto-commit",
          "off",
          ...args,
        ], { BEADS_DIR: repo.beadsDir!, BEADS_ACTOR: g.actor });
      // Verify bd actually selected the explicitly requested tracker before any query.
      const where = await bd(["where", "--json"]);
      let selected = false;
      try {
        selected = where.code === 0 &&
          JSON.parse(where.stdout).path === repo.beadsDir;
      } catch { /* unknown */ }
      if (selected) {
        const issues = await bd([
          "list",
          "--status",
          "in_progress",
          "--assignee",
          g.actor,
          "--limit",
          "0",
          "--include-ephemeral",
          "--include-gates",
          "--include-infra",
          "--include-templates",
          "--json",
        ]);
        try {
          if (issues.code !== 0) throw Error();
          const parsed = z.array(
            z.object({
              id: z.string().min(1),
              assignee: z.string(),
              status: z.literal("in_progress"),
            }),
          ).parse(JSON.parse(issues.stdout));
          if (parsed.some((i) => i.assignee !== g.actor)) throw Error();
          row.beadIds = parsed.map((i) => i.id);
          row.activeBeads = counted(
            parsed.length,
            "Exact actor-owned in_progress beads; no lease/session inference",
          );
        } catch {
          row.activeBeads = unknown(
            "Actor-owned beads query failed or returned unsupported data",
          );
        }
        const doltMode = await readDoltMode(repo.beadsDir);
        const embeddedAtStart = doltMode === "embedded";
        if (embeddedAtStart) {
          row.doltTree = unknown(EMBEDDED_SQL_DETAIL);
          row.doltCommits = unknown(EMBEDDED_SQL_DETAIL);
        }
        const countSql = async (
          sql: string,
        ): Promise<{ count: number | null; embedded: boolean }> => {
          const result = await bd(["sql", sql, "--json"]);
          if (result.code !== 0) {
            return {
              count: null,
              embedded: isEmbeddedSqlFailure(result),
            };
          }
          try {
            const rows = z.array(
              z.object({ count: z.number().int().nonnegative() }),
            ).length(1).parse(JSON.parse(result.stdout));
            return { count: rows[0].count, embedded: false };
          } catch {
            return { count: null, embedded: false };
          }
        };
        if (!embeddedAtStart) {
          const dirty = await countSql(
            "SELECT COUNT(*) AS count FROM dolt_status",
          );
          if (dirty.embedded) {
            row.doltTree = unknown(EMBEDDED_SQL_DETAIL);
            row.doltCommits = unknown(EMBEDDED_SQL_DETAIL);
          } else {
            row.doltTree = dirty.count === null
              ? unknown("Dolt working-set query unavailable or unsupported")
              : counted(
                dirty.count,
                "Changed tables in Dolt working set (including staged tables)",
              );
            if (repo.doltRemoteRef) {
              const ahead = await countSql(
                `SELECT COUNT(*) AS count FROM DOLT_LOG('HEAD', '^${repo.doltRemoteRef}')`,
              );
              if (ahead.embedded) {
                row.doltTree = unknown(EMBEDDED_SQL_DETAIL);
                row.doltCommits = unknown(EMBEDDED_SQL_DETAIL);
              } else {
                row.doltCommits = ahead.count === null
                  ? unknown(
                    "Dolt remote ref/log query unavailable or unsupported",
                  )
                  : counted(
                    ahead.count,
                    "Commits ahead of explicit local Dolt remote-tracking ref; remote fetch skipped",
                  );
              }
            }
          }
        }
      } else {
        row.activeBeads = unknown("Explicit tracker selection failed");
        row.doltTree = unknown("Explicit tracker selection failed");
      }
    }
    const endIdentity = await git(identityArgs);
    let scoped = false;
    try {
      const expected = await Deno.realPath(repo.path);
      scoped = identity.code === 0 && endIdentity.code === 0 &&
        identity.stdout === endIdentity.stdout &&
        await Deno.realPath(identity.stdout.trimEnd()) === expected;
    } catch { /* absent, inaccessible, or unverified identity stays unknown */ }
    const endRefs = await git(refsArgs);
    const endHead = await git(["rev-parse", "--verify", "HEAD"]);
    const endStatus = await git(statusArgs);
    if (
      !scoped || status.code !== 0 || endStatus.code !== 0 ||
      status.stdout !== endStatus.stdout
    ) {
      row.gitTree = unknown(
        "Git scope/snapshot changed or could not be verified during collection",
      );
    }
    if (
      refs.code !== 0 || endRefs.code !== 0 || refs.stdout !== endRefs.stdout ||
      row.gitTree.state === "unknown" || head.code !== 0 ||
      endHead.code !== 0 || head.stdout !== endHead.stdout
    ) {
      row.gitCommits = unknown(
        "Git snapshot changed or could not be verified during collection",
      );
    }
    const checks = [
      row.gitTree,
      row.gitCommits,
      row.doltTree,
      row.doltCommits,
      row.activeBeads,
    ];
    row.verdict = checks.some((c) => c.state === "attention")
      ? "attention"
      : checks.every((c) => c.state === "clear")
      ? "local_clear"
      : "unknown";
    snapshot.repositories.push(row);
  }
  snapshot.finishedAt = new Date().toISOString();
  logger?.info("Landing collection finished: {verdicts}", {
    actor: g.actor,
    repositories: snapshot.repositories.length,
    verdicts: snapshot.repositories.map((r) => ({
      path: r.path,
      verdict: r.verdict,
    })),
  });
  return snapshot;
}

export const model = {
  type: "@maphew/housekeeping/landing",
  version: "2026.12.30.1",
  upgrades: [
    {
      toVersion: "2026.12.30.1",
      description:
        "Initial read-only landing observer model with its @maphew/housekeeping/landing report; no upgrade data transformation",
      upgradeAttributes: (attrs: Record<string, unknown>) => attrs,
    },
  ],
  globalArguments: LandingArgs,
  reports: ["@maphew/housekeeping/landing"],
  resources: {
    snapshot: {
      description: "Read-only landing observations",
      schema: LandingSnapshot,
      lifetime: "7d" as const,
      garbageCollection: 5,
    },
  },
  methods: {
    collect: {
      description:
        "Observe explicit repositories and actor without fetching, pushing or modifying observed datastores",
      arguments: z.object({}),
      execute: async (
        _args: unknown,
        ctx: {
          globalArgs: unknown;
          writeResource: (
            key: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
          logger?: LandingLogger;
        },
      ) => {
        const snapshot = await collectLanding(
          LandingArgs.parse(ctx.globalArgs),
          landingProbe,
          ctx.logger,
        );
        return {
          dataHandles: [
            await ctx.writeResource("snapshot", "landing-current", snapshot),
          ],
        };
      },
    },
  },
};
