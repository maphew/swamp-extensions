/** Read-only tracker versus local Git ancestry evidence for repo-health-check. */
import { z } from "npm:zod@4";

export const AuditOptionsSchema = z.object({
  repoDir: z.string().default("."),
  baseRef: z.string().default("").describe(
    "Explicit local ref; empty resolves origin/HEAD. Never fetches.",
  ),
  gitBin: z.string().default("git"),
  bdBin: z.string().default("bd"),
  timeoutMs: z.number().int().min(100).max(300_000).default(10_000),
});
type Options = z.input<typeof AuditOptionsSchema>;
const EntrySchema = z.object({
  issueId: z.string(),
  branch: z.string(),
  branchSha: z.string(),
  state: z.enum(["ancestor", "not-ancestor", "unknown"]),
  reason: z.string().nullable(),
});
export const AuditSchema = z.object({
  observedAt: z.string(),
  status: z.enum(["complete", "unknown", "skipped"]),
  baseRef: z.string().nullable(),
  baseSha: z.string().nullable(),
  trackerPath: z.string().nullable(),
  shallow: z.boolean().nullable(),
  remoteFreshness: z.literal("unverified: local refs only; no fetch performed"),
  issuesRead: z.number().int(),
  branchesRead: z.number().int(),
  findings: z.array(EntrySchema),
  unknown: z.array(z.string()),
});
export type Audit = z.infer<typeof AuditSchema>;
const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const id = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export type Probe = (
  command: string,
  args: string[],
  cwd: string,
  timeoutMs?: number,
  env?: Record<string, string>,
) => Promise<{ code: number; stdout: string; stderr: string }>;

class ProbeTimeout extends Error {
  constructor() {
    super("Probe timed out");
  }
}

const ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "LANG",
] as const;

export const defaultProbe: Probe = async (
  command,
  args,
  cwd,
  timeoutMs = 5000,
  env = {},
) => {
  const safeEnv: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) {
    const value = Deno.env.get(key);
    if (value !== undefined) safeEnv[key] = value;
  }
  // swamp-quality-ignore deno-command: the git and bd CLIs are the contract this audit inspects; args are fixed argument arrays (no shell).
  const child = new Deno.Command(command, {
    args,
    cwd,
    clearEnv: true,
    env: { ...safeEnv, LC_ALL: "C", ...env },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  // Cancel pipe reads too: a subprocess could have passed its pipes to a descendant.
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch (e) {
      // Deno throws TypeError when the child already exited but a pipe is still open.
      if (!(e instanceof TypeError || e instanceof Deno.errors.NotFound)) {
        controller.abort(e);
        return;
      }
    }
    controller.abort(new ProbeTimeout());
  }, timeoutMs);
  const read = (stream: ReadableStream<Uint8Array>) =>
    new Response(
      stream.pipeThrough(new TransformStream(), { signal: controller.signal }),
    ).text();
  const status = child.status;
  try {
    const [exit, stdout, stderr] = await Promise.all([
      status,
      read(child.stdout),
      read(child.stderr),
    ]);
    if (controller.signal.aborted) throw new ProbeTimeout();
    return { code: exit.code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    await status;
  }
};

/** Normalize an absolute path without importing a node:path dependency. */
function resolveLocalPath(path: string): string {
  const raw = path.startsWith("/") ? path : `/${path}`;
  const segments: string[] = [];
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return "/" + segments.join("/");
}

function dirnamePath(path: string): string {
  const normalized = resolveLocalPath(path);
  const index = normalized.lastIndexOf("/");
  if (index <= 0) return "/";
  return normalized.slice(0, index);
}

function joinPath(base: string, child: string): string {
  return base.endsWith("/") ? `${base}${child}` : `${base}/${child}`;
}

export async function auditTrackerGit(
  options: Options = {},
  probe: Probe = defaultProbe,
): Promise<Audit> {
  const g = AuditOptionsSchema.parse(options);
  const result: Audit = {
    observedAt: new Date().toISOString(),
    status: "unknown",
    baseRef: g.baseRef || null,
    baseSha: null,
    trackerPath: null,
    shallow: null,
    remoteFreshness: "unverified: local refs only; no fetch performed",
    issuesRead: 0,
    branchesRead: 0,
    findings: [],
    unknown: [],
  };
  // Only fixed diagnostics escape this boundary: subprocess output can contain secrets.
  const run = async (
    bin: string,
    args: string[],
    env: Record<string, string> = {},
  ) => {
    try {
      return await probe(bin, args, g.repoDir, g.timeoutMs, env);
    } catch {
      return { code: -1, stdout: "", stderr: "" };
    }
  };
  const git = (args: string[]) =>
    run(g.gitBin, args, {
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
    });
  const fail = (reason: string) => {
    result.unknown.push(reason);
    return result;
  };
  const root = await git(["rev-parse", "--show-toplevel"]);
  const common = await git([
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (root.code !== 0 || common.code !== 0) {
    return fail("git repository discovery failed");
  }
  // A linked worktree can have only tracked .beads config; prefer the shared tracker.
  const candidates = [
    ...new Set([
      joinPath(dirnamePath(common.stdout.trim()), ".beads"),
      joinPath(root.stdout.trim(), ".beads"),
    ]),
  ];
  for (const candidate of candidates) {
    try {
      if ((await Deno.stat(candidate)).isDirectory) {
        result.trackerPath = resolveLocalPath(candidate);
        break;
      }
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) {
        return fail("tracker directory inspection failed");
      }
    }
  }
  if (!result.trackerPath) {
    result.status = "skipped";
    return result;
  }
  const bd = (args: string[]) =>
    run(g.bdBin, [
      "--readonly",
      "--sandbox",
      "--dolt-auto-commit",
      "off",
      ...args,
    ], { BEADS_DIR: result.trackerPath! });
  const where = await bd(["where", "--json"]);
  try {
    if (
      where.code !== 0 ||
      resolveLocalPath(JSON.parse(where.stdout).path) !== result.trackerPath
    ) return fail("tracker resolution failed");
  } catch {
    return fail("tracker resolution failed");
  }
  if (!g.baseRef) {
    const ref = await git([
      "symbolic-ref",
      "--quiet",
      "refs/remotes/origin/HEAD",
    ]);
    if (
      ref.code !== 0 || !ref.stdout.trim().startsWith("refs/remotes/origin/")
    ) return fail("origin/HEAD unavailable; configure baseRef");
    result.baseRef = ref.stdout.trim();
  }
  const base = await git([
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${result.baseRef}^{commit}`,
  ]);
  if (base.stderr.trim()) {
    return fail("base resolution warned; configure a fully qualified ref");
  }
  if (base.code !== 0 || !sha.test(base.stdout.trim())) {
    return fail("base commit unavailable");
  }
  result.baseSha = base.stdout.trim();
  const shallow = await git(["rev-parse", "--is-shallow-repository"]);
  if (
    shallow.code !== 0 || !["true", "false"].includes(shallow.stdout.trim())
  ) return fail("shallow history inspection failed");
  result.shallow = shallow.stdout.trim() === "true";
  const branches = await git([
    "for-each-ref",
    "--format=%(refname)%09%(objectname)",
    "refs/heads/bd/",
  ]);
  if (branches.code !== 0) return fail("local branch enumeration failed");
  if (branches.stderr.trim()) {
    return fail("local branch enumeration warned; evidence incomplete");
  }
  const captured: { branch: string; issueId: string; branchSha: string }[] = [];
  for (const line of branches.stdout.trimEnd().split("\n").filter(Boolean)) {
    const [branch, branchSha, extra] = line.split("\t");
    const issueId = branch?.slice("refs/heads/bd/".length);
    if (
      !branch?.startsWith("refs/heads/bd/") ||
      !sha.test(branchSha ?? "") || extra !== undefined
    ) return fail("invalid local branch enumeration");
    // Valid Git refs outside the bead-id convention are unrelated local work.
    if (!id.test(issueId)) continue;
    captured.push({ branch, issueId, branchSha });
  }
  result.branchesRead = captured.length;
  // bd list/query default to 50. Installed CLI documents 0 as unlimited; the
  // explicit max-rows circuit breaker fails with exit 2 rather than truncating.
  const issues = await bd([
    "list",
    "--all",
    "--flat",
    "--limit",
    "0",
    "--max-rows",
    "100000",
    "--include-ephemeral",
    "--include-gates",
    "--include-infra",
    "--include-templates",
    "--json",
  ]);
  const statuses = new Map<string, string>();
  try {
    if (issues.code !== 0) {
      return fail("tracker enumeration failed or exceeded row bound");
    }
    const rows: unknown = JSON.parse(issues.stdout);
    if (!Array.isArray(rows)) return fail("invalid or partial tracker data");
    for (const row of rows) {
      if (!row || typeof row.id !== "string" || !id.test(row.id)) {
        return fail("invalid or partial tracker data");
      }
      const status = typeof row.status === "string" ? row.status.trim() : "";
      if (status === "" || statuses.has(row.id)) {
        return fail("invalid or partial tracker data");
      }
      statuses.set(row.id, status);
    }
  } catch {
    return fail("invalid or partial tracker data");
  }
  result.issuesRead = statuses.size;
  for (const branch of captured) {
    const status = statuses.get(branch.issueId);
    if (status && status !== "closed") continue;
    let state: "ancestor" | "not-ancestor" | "unknown" = "unknown";
    let reason: string | null = "matching tracker record absent";
    if (status === "closed") {
      const check = await git([
        "merge-base",
        "--is-ancestor",
        branch.branchSha,
        result.baseSha,
      ]);
      if (check.code === 0) {
        state = "ancestor";
        reason = null;
      } else if (check.code === 1 && !result.shallow) {
        state = "not-ancestor";
        reason = null;
      } else {reason = check.code === 1
          ? "shallow history cannot prove non-ancestry"
          : "ancestry command failed";}
    }
    result.findings.push({ ...branch, state, reason });
  }
  result.status = result.findings.some((f) => f.state === "unknown")
    ? "unknown"
    : "complete";
  return result;
}

export function renderAudit(a: Audit): string {
  return [
    "# Tracker / Git audit",
    "",
    `Status: ${a.status}. Observed: ${a.observedAt}.`,
    `Base: ${a.baseRef ?? "unresolved"} (${a.baseSha ?? "unresolved"}).`,
    a.remoteFreshness + ".",
    "",
    "Non-ancestry describes commit reachability only; squash/cherry-pick landings require human review.",
    ...a.unknown.map((u) => `- Unknown: ${u}`),
    ...a.findings.map((f) =>
      `- ${f.issueId}: ${f.state}; ${f.branchSha}${
        f.reason ? ` (${f.reason})` : ""
      }`
    ),
    "",
  ].join("\n");
}
