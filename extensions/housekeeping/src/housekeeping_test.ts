/**
 * Unit tests for the pure parsers and classifiers in
 * {@link ./housekeeping.ts}. The I/O methods are exercised by the smoke test
 * against a real checkout; these keep the string handling honest.
 *
 * @module
 */

import { assertEquals } from "jsr:@std/assert@1.0.19";
import {
  baseName,
  type Claim,
  classifyClaim,
  countStatusFiles,
  DEFAULT_TEMP_GLOBS,
  globToRegExp,
  isExpired,
  isOlderThan,
  matchesGlob,
  parentDir,
  parseClaims,
  parseDfAvailableBytes,
  parseForEachRef,
  parseOrphans,
  parseStashList,
  parseStamp,
  parseStatusHeader,
  parseWorktreeList,
  releaseCandidates,
  renderReapReport,
  renderReport,
  RFC3339_RE,
  siblingPatternFor,
  unclaimArgs,
  versionToken,
} from "./housekeeping.ts";

Deno.test("parseStatusHeader reads branch, upstream, ahead/behind", () => {
  const h = parseStatusHeader(
    "## main...origin/main [ahead 2, behind 3]",
  );
  assertEquals(h.currentBranch, "main");
  assertEquals(h.upstream, "origin/main");
  assertEquals(h.ahead, 2);
  assertEquals(h.behind, 3);
  assertEquals(h.gone, false);
});

Deno.test("parseStatusHeader detects gone upstream", () => {
  const h = parseStatusHeader("## work/mk1...origin/work/mk1 [gone]");
  assertEquals(h.gone, true);
  assertEquals(h.currentBranch, "work/mk1");
});

Deno.test("parseStatusHeader detects detached HEAD", () => {
  const h = parseStatusHeader("## HEAD (no branch)");
  assertEquals(h.detached, true);
  assertEquals(h.currentBranch, null);
});

Deno.test("parseStatusHeader ignores non-header lines", () => {
  assertEquals(parseStatusHeader(" M file.txt").detached, false);
});

Deno.test("parseStatusHeader reads the branch of an unborn HEAD", () => {
  assertEquals(
    parseStatusHeader("## No commits yet on trunk").currentBranch,
    "trunk",
  );
  assertEquals(
    parseStatusHeader("## Initial commit on main").currentBranch,
    "main",
  );
});

Deno.test("countStatusFiles separates modified from untracked", () => {
  assertEquals(
    countStatusFiles([" M a.ts", "?? b.ts", "?? c/", "R  old -> new"]),
    { dirty: 2, untracked: 2 },
  );
});

Deno.test("parseForEachRef reads gone and tracking states", () => {
  const out = [
    "main\torigin/main\t",
    "wip/a\t\t",
    "wip/b\torigin/wip/b\t[gone]",
    "wip/c\torigin/wip/c\t[ahead 1, behind 2]",
  ].join("\n");
  const branches = parseForEachRef(out);
  assertEquals(branches.length, 4);
  assertEquals(branches[0].upstream, "origin/main");
  assertEquals(branches[1].upstream, null);
  assertEquals(branches[2].gone, true);
  assertEquals(branches[3].ahead, 1);
  assertEquals(branches[3].behind, 2);
});

Deno.test("parseWorktreeList parses blocks and flags", () => {
  const out = [
    "worktree /repo",
    "HEAD abc",
    "branch refs/heads/main",
    "",
    "worktree /repo/.worktrees/wt",
    "HEAD def",
    "branch refs/heads/wip",
    "",
    "worktree /tmp/gone",
    "HEAD 123",
    "detached",
    "prunable gitdir file points to non-existent location",
    "",
  ].join("\n");
  const wts = parseWorktreeList(out);
  assertEquals(wts.length, 3);
  assertEquals(wts[0].isMain, true);
  assertEquals(wts[1].branch, "wip");
  assertEquals(wts[2].detached, true);
  assertEquals(wts[2].prunable, true);
});

Deno.test("parseStashList splits ref, date, and subject", () => {
  const out = [
    "stash@{0}|2026-07-24 10:00:00 -0700|WIP on main: keep me",
    "stash@{1}|2026-07-23 09:00:00 -0700|On wip: a|b",
  ].join("\n");
  const stashes = parseStashList(out);
  assertEquals(stashes.length, 2);
  assertEquals(stashes[0].ref, "stash@{0}");
  assertEquals(stashes[1].subject, "On wip: a|b");
});

Deno.test("DEFAULT_TEMP_GLOBS reports leaked pr-sweep worktrees", () => {
  assertEquals(DEFAULT_TEMP_GLOBS.includes("swamp-pr-sweep-*"), true);
  assertEquals(
    DEFAULT_TEMP_GLOBS.some((g) =>
      matchesGlob("swamp-pr-sweep-review-abc123", g)
    ),
    true,
  );
});

Deno.test("globToRegExp anchors and escapes", () => {
  assertEquals(globToRegExp("beads-bd-tests-*").test("beads-bd-tests-x"), true);
  assertEquals(globToRegExp("*.tmp").test("x.tmp"), true);
  assertEquals(globToRegExp("*.tmp").test("x.tmp.bak"), false);
  assertEquals(globToRegExp("a.b").test("axb"), false);
});

Deno.test("matchesGlob handles question marks", () => {
  assertEquals(matchesGlob("tmp1", "tmp?"), true);
  assertEquals(matchesGlob("tmp12", "tmp?"), false);
});

Deno.test("siblingPatternFor defaults to '<repo>-*' and honors an override", () => {
  assertEquals(siblingPatternFor("/home/me/myswamp"), "myswamp-*");
  assertEquals(
    siblingPatternFor("/home/me/myswamp/", "checkout-*"),
    "checkout-*",
  );
});

Deno.test("baseName and parentDir split POSIX paths", () => {
  assertEquals(baseName("/home/me/myswamp/"), "myswamp");
  assertEquals(parentDir("/home/me/myswamp/"), "/home/me");
  assertEquals(parentDir("/myswamp"), "/");
});

Deno.test("isOlderThan respects the threshold", () => {
  const now = Date.parse("2026-07-24T12:00:00Z");
  assertEquals(isOlderThan("2026-07-24T00:00:00Z", now, 24), false);
  assertEquals(isOlderThan("2026-07-22T00:00:00Z", now, 24), true);
  assertEquals(isOlderThan(null, now, 24), false);
  assertEquals(isOlderThan("not-a-date", now, 24), false);
});

Deno.test("isExpired checks the past", () => {
  const now = Date.parse("2026-07-24T12:00:00Z");
  assertEquals(isExpired("2026-07-24T11:59:00Z", now), true);
  assertEquals(isExpired("2026-07-24T12:01:00Z", now), false);
  assertEquals(isExpired(null, now), false);
});

Deno.test("versionToken extracts the first semver", () => {
  assertEquals(versionToken("bd version 1.3.1 (Homebrew)"), "1.3.1");
  assertEquals(versionToken("1.2.2"), "1.2.2");
  assertEquals(versionToken("none"), null);
});

Deno.test("parseDfAvailableBytes reads the available column", () => {
  const out = [
    "Filesystem     1024-blocks     Used Available Capacity Mounted on",
    "/dev/sda1        419430400 10000000 377681152      3% /",
  ].join("\n");
  assertEquals(parseDfAvailableBytes(out), 377681152 * 1024);
  assertEquals(parseDfAvailableBytes("header only\n"), null);
});

Deno.test("renderReport groups findings and closes with the open question", () => {
  const md = renderReport({
    projectDir: "/repo",
    checkedAt: "2026-07-24T12:00:00Z",
    verdict: "issues",
    errorCount: 0,
    warningCount: 1,
    infoCount: 0,
    findings: [
      {
        category: "git",
        severity: "warning",
        message: "dirty tree",
        detail: null,
        target: null,
      },
    ],
  });
  assertEquals(md.includes("## warning (1)"), true);
  assertEquals(md.includes("`/repo`"), true);
  assertEquals(md.includes("isn't on any list"), true);
});

Deno.test("renderReport says clean when there are no findings", () => {
  const md = renderReport({
    projectDir: ".",
    checkedAt: "2026-07-24T12:00:00Z",
    verdict: "healthy",
    errorCount: 0,
    warningCount: 0,
    infoCount: 0,
    findings: [],
  });
  assertEquals(md.includes("Nothing to report"), true);
});

Deno.test("parseOrphans coerces bd's null no-orphans output to empty", () => {
  assertEquals(parseOrphans("null"), []);
});

Deno.test("parseOrphans normalizes issue_id and title", () => {
  assertEquals(
    parseOrphans(
      JSON.stringify([
        { issue_id: "myswamp-1", title: "done work", status: "open" },
      ]),
    ),
    [{ id: "myswamp-1", title: "done work", status: "open" }],
  );
});

// ---------- stale-claim guard (ported from stale_claim_guard_test.ts) -------

const NOW = Date.parse("2026-11-23T12:00:00Z");
const H = 3_600_000;

function claim(overrides: Partial<Claim> = {}): Claim {
  return {
    id: "myswamp-abc1",
    title: "an abandoned claim",
    status: "in_progress",
    assignee: "kilo-bd-myswamp-abc1",
    startedAt: new Date(NOW - 100 * H).toISOString(),
    updatedAt: new Date(NOW - 100 * H).toISOString(),
    heartbeatAt: new Date(NOW - 100 * H).toISOString(),
    leaseExpiresAt: new Date(NOW - 99 * H).toISOString(),
    pinned: false,
    labels: [],
    ...overrides,
  };
}

const OPTS = {
  idleHours: 48,
  heartbeatWindowHours: 1,
  excludeLabels: ["needs-human", "pinned"],
  allowlist: [] as string[],
  nowMs: NOW,
};

Deno.test("parseClaims keeps the fields the guard needs and tolerates misses", () => {
  const claims = parseClaims(JSON.stringify([
    {
      id: "a",
      title: "A",
      status: "in_progress",
      assignee: "pi-1",
      started_at: "2026-11-01T00:00:00Z",
      updated_at: null,
      heartbeat_at: "2026-11-02T00:00:00Z",
      lease_expires_at: "2026-11-01T01:00:00Z",
      labels: ["x", "y"],
    },
    { id: "b", title: "B", status: "in_progress", pinned: true },
  ]));
  assertEquals(claims[0].assignee, "pi-1");
  assertEquals(claims[0].labels, ["x", "y"]);
  assertEquals(claims[0].updatedAt, null);
  assertEquals(claims[1].assignee, null);
  assertEquals(claims[1].labels, []);
  assertEquals(claims[0].pinned, false);
  assertEquals(claims[1].pinned, true);
});

Deno.test("an idle claim with an expired lease, no heartbeat and no label is releasable", () => {
  const decision = classifyClaim(claim(), OPTS);
  assertEquals(decision.decision, "release");
  assertEquals(decision.idleHours, 100);
});

Deno.test("a recent heartbeat vetoes release even when everything else is stale", () => {
  const decision = classifyClaim(
    claim({ heartbeatAt: new Date(NOW - 10 * 60_000).toISOString() }),
    OPTS,
  );
  assertEquals(decision.decision, "hold");
  assertEquals(decision.reason.includes("heartbeat"), true);
});

Deno.test("activity inside the idle window is held, even with an expired lease", () => {
  const decision = classifyClaim(
    claim({
      updatedAt: new Date(NOW - 47 * H).toISOString(),
      heartbeatAt: new Date(NOW - 50 * H).toISOString(),
    }),
    OPTS,
  );
  assertEquals(decision.decision, "hold");
  assertEquals(decision.reason.includes("active"), true);
});

Deno.test("a claim with no recorded lease is held unless explicitly allowlisted", () => {
  const held = classifyClaim(claim({ leaseExpiresAt: null }), OPTS);
  assertEquals(held.decision, "hold");
  assertEquals(held.reason.includes("no lease recorded"), true);

  const released = classifyClaim(claim({ leaseExpiresAt: null }), {
    ...OPTS,
    allowlist: ["myswamp-abc1"],
  });
  assertEquals(released.decision, "release");
});

Deno.test("a live lease is held even when idle past the threshold", () => {
  const decision = classifyClaim(
    claim({ leaseExpiresAt: new Date(NOW + 2 * H).toISOString() }),
    OPTS,
  );
  assertEquals(decision.decision, "hold");
  assertEquals(decision.reason.includes("lease still live"), true);
});

Deno.test("excluded labels and allowlist both veto release", () => {
  const labelled = classifyClaim(claim({ labels: ["needs-human"] }), OPTS);
  assertEquals(labelled.decision, "hold");
  assertEquals(labelled.reason.includes("needs-human"), true);

  const notListed = classifyClaim(claim(), {
    ...OPTS,
    allowlist: ["other-id"],
  });
  assertEquals(notListed.decision, "hold");
  assertEquals(notListed.reason.includes("allowlist"), true);

  const listed = classifyClaim(claim(), {
    ...OPTS,
    allowlist: ["myswamp-abc1"],
  });
  assertEquals(listed.decision, "release");
});

Deno.test("a claim without an assignee is never released (CAS needs it)", () => {
  const decision = classifyClaim(claim({ assignee: null }), OPTS);
  assertEquals(decision.decision, "hold");
});

Deno.test("non in_progress rows are skipped", () => {
  const decision = classifyClaim(claim({ status: "open" }), OPTS);
  assertEquals(decision.decision, "skip");
});

Deno.test("a claim with no timestamps is held rather than guessed dead", () => {
  const decision = classifyClaim(
    claim({ startedAt: null, updatedAt: null, heartbeatAt: null }),
    OPTS,
  );
  assertEquals(decision.decision, "hold");
});

Deno.test("unclaim argv is compare-and-swap and never force", () => {
  const args = unclaimArgs(
    "myswamp-abc1",
    "kilo-bd-myswamp-abc1",
    "idle",
    "stale-claim-guard",
  );
  assertEquals(args, [
    "unclaim",
    "myswamp-abc1",
    "--if-assignee",
    "kilo-bd-myswamp-abc1",
    "--reason",
    "idle",
    "--actor",
    "stale-claim-guard",
  ]);
  assertEquals(args.includes("--force"), false);
});

Deno.test("renderReapReport names failures and states the dry-run posture", () => {
  const markdown = renderReapReport({
    checkedAt: "2026-11-23T12:00:00.000Z",
    projectDir: ".",
    dryRun: false,
    idleHours: 48,
    heartbeatWindowHours: 1,
    claims: [{
      id: "myswamp-abc1",
      decision: "release",
      reason: "idle",
      idleHours: 100,
    }],
    candidates: ["myswamp-abc1"],
    released: [],
    failed: [{ id: "myswamp-abc1", code: 13, error: "held by another actor" }],
    held: [],
  });
  assertEquals(markdown.includes("**LIVE RUN.**"), true);
  assertEquals(markdown.includes("myswamp-abc1: held by another actor"), true);
});

Deno.test("a boolean-pinned claim is never released, even if allowlisted", () => {
  const decision = classifyClaim(claim({ pinned: true }), {
    ...OPTS,
    allowlist: ["myswamp-abc1"],
  });
  assertEquals(decision.decision, "hold");
  assertEquals(decision.reason.includes("pinned"), true);
});

Deno.test("the allowlist does not override a live lease or a recent heartbeat", () => {
  const opts = { ...OPTS, allowlist: ["myswamp-abc1"] };
  const liveLease = classifyClaim(
    claim({ leaseExpiresAt: new Date(NOW + H).toISOString() }),
    opts,
  );
  assertEquals(liveLease.decision, "hold");

  const liveHeartbeat = classifyClaim(
    claim({ heartbeatAt: new Date(NOW - 60_000).toISOString() }),
    opts,
  );
  assertEquals(liveHeartbeat.decision, "hold");
});

function candidate(): ReturnType<typeof classifyClaim> {
  return classifyClaim(claim(), OPTS);
}

const DEPS = {
  opts: OPTS,
  dryRun: false,
  reason: "idle",
  actor: "stale-claim-guard",
};

Deno.test("releaseCandidates releases on success and records CAS failures", async () => {
  const seen: string[][] = [];
  const codes = [0, 1];
  const result = await releaseCandidates([candidate(), candidate()], {
    ...DEPS,
    reread: () => Promise.resolve(claim()),
    run: (args) => {
      seen.push(args);
      const code = codes.shift() ?? 89;
      return Promise.resolve({
        code,
        stdout: code === 0 ? "ok" : "",
        stderr: code === 0 ? "" : "assignee mismatch: held by someone-else",
      });
    },
  });
  assertEquals(result.released, ["myswamp-abc1"]);
  assertEquals(result.failed.length, 1);
  assertEquals(result.failed[0].code, 1);
  assertEquals(result.failed[0].error.includes("assignee mismatch"), true);
  assertEquals(seen.every((args) => !args.includes("--force")), true);
  assertEquals(seen.every((args) => args.includes("--if-assignee")), true);
});

Deno.test("releaseCandidates re-checks each claim and holds a resumed one", async () => {
  let ran = false;
  const result = await releaseCandidates([candidate()], {
    ...DEPS,
    reread: () =>
      Promise.resolve(
        claim({ heartbeatAt: new Date(NOW - 60_000).toISOString() }),
      ),
    run: () => {
      ran = true;
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
  });
  assertEquals(ran, false);
  assertEquals(result.released, []);
  assertEquals(result.failed[0].error.includes("re-checked"), true);
});

Deno.test("releaseCandidates does nothing on a dry run", async () => {
  let rereads = 0;
  const result = await releaseCandidates([candidate()], {
    ...DEPS,
    dryRun: true,
    reread: () => {
      rereads++;
      return Promise.resolve(claim());
    },
    run: () => {
      throw new Error("must not run on a dry run");
    },
  });
  assertEquals(result, { released: [], failed: [] });
  assertEquals(rereads, 0);
});

Deno.test("releaseCandidates records an unreadable re-read as a failure", async () => {
  const result = await releaseCandidates([candidate()], {
    ...DEPS,
    reread: () => Promise.resolve(null),
    run: () => {
      throw new Error("must not run without a fresh read");
    },
  });
  assertEquals(result.released, []);
  assertEquals(result.failed[0].error.includes("could not re-read"), true);
});

Deno.test("excludeLabels matches case-insensitively by substring and ignores blanks", () => {
  for (
    const label of [
      "Needs-Human",
      "needs-human-review",
      "PINNED",
      "temp-pinned-work",
    ]
  ) {
    const decision = classifyClaim(claim({ labels: [label] }), {
      ...OPTS,
      allowlist: ["myswamp-abc1"],
    });
    assertEquals(decision.decision, "hold", label);
    assertEquals(decision.reason.includes(label), true, label);
  }
  const blankExcluded = classifyClaim(claim({ labels: ["bug"] }), {
    ...OPTS,
    excludeLabels: ["", "   ", "needs-human"],
  });
  assertEquals(blankExcluded.decision, "release");
});

Deno.test("unparseable non-null timestamps fail closed even when allowlisted", () => {
  const opts = { ...OPTS, allowlist: ["myswamp-abc1"] };
  const badHeartbeat = classifyClaim(
    claim({ heartbeatAt: "not-a-date" }),
    opts,
  );
  assertEquals(badHeartbeat.decision, "hold");
  assertEquals(badHeartbeat.reason.includes("heartbeat_at"), true);

  const badUpdated = classifyClaim(claim({ updatedAt: "garbage" }), opts);
  assertEquals(badUpdated.decision, "hold");
  assertEquals(badUpdated.reason.includes("activity timestamp"), true);

  const badStarted = classifyClaim(claim({ startedAt: "garbage" }), opts);
  assertEquals(badStarted.decision, "hold");
  assertEquals(badStarted.reason.includes("activity timestamp"), true);

  const badLease = classifyClaim(claim({ leaseExpiresAt: "bad-lease" }), opts);
  assertEquals(badLease.decision, "hold");
  assertEquals(badLease.reason.includes("lease_expires_at"), true);

  // Deceptive Date.parse inputs (Go zero time, truncated, naive, rollover) fail closed.
  for (
    const deceptive of [
      "0001-01-01T00:00:00Z",
      "2026",
      "2026-01-01",
      "2026-02-31T00:00:00Z",
      "2026-01-01T00:00:00",
      "   ",
    ]
  ) {
    const d = classifyClaim(claim({ leaseExpiresAt: deceptive }), opts);
    assertEquals(d.decision, "hold", deceptive);
    assertEquals(d.reason.includes("lease_expires_at"), true, deceptive);
  }

  // Valid Go RFC3339Nano with non-UTC offset still parses and releases when stale.
  const validNano = classifyClaim(
    claim({
      startedAt: "2026-11-18T00:00:00.123456789-07:00",
      updatedAt: "2026-11-18T00:00:00.123456789-07:00",
      heartbeatAt: "2026-11-18T00:00:00.123456789-07:00",
      leaseExpiresAt: "2026-11-19T00:00:00.123456789-07:00",
    }),
    OPTS,
  );
  assertEquals(validNano.decision, "release");

  // parseClaims preserves whitespace-only/non-string timestamps and raw assignee CAS value.
  const parsed = parseClaims(JSON.stringify([
    {
      id: "myswamp-ws",
      title: "Whitespace lease",
      status: "in_progress",
      assignee: " alice ",
      started_at: new Date(NOW - 100 * H).toISOString(),
      updated_at: new Date(NOW - 100 * H).toISOString(),
      heartbeat_at: new Date(NOW - 100 * H).toISOString(),
      lease_expires_at: "   ",
      labels: [],
    },
    {
      id: "myswamp-num",
      title: "Numeric heartbeat",
      status: "in_progress",
      assignee: "bob",
      started_at: new Date(NOW - 100 * H).toISOString(),
      updated_at: new Date(NOW - 100 * H).toISOString(),
      heartbeat_at: 1700000000,
      lease_expires_at: new Date(NOW - 99 * H).toISOString(),
      labels: [],
    },
  ]));
  assertEquals(parsed[0].assignee, " alice ");
  assertEquals(
    classifyClaim(parsed[0], { ...OPTS, allowlist: ["myswamp-ws"] }).decision,
    "hold",
  );
  assertEquals(classifyClaim(parsed[1], OPTS).decision, "hold");
});

Deno.test("RFC3339_RE requires an explicit offset and parseStamp validates the calendar", () => {
  assertEquals(RFC3339_RE.test("2026-11-23T12:00:00Z"), true);
  assertEquals(RFC3339_RE.test("2026-11-23T12:00:00.123456789-07:00"), true);
  assertEquals(RFC3339_RE.test("2026-11-23"), false);
  assertEquals(RFC3339_RE.test("2026-11-23T12:00:00"), false);
  assertEquals(RFC3339_RE.test("   "), false);
  assertEquals(parseStamp("2026-02-31T00:00:00Z"), null);
  assertEquals(parseStamp("2026-13-01T00:00:00Z"), null);
  assertEquals(parseStamp("0001-01-01T00:00:00Z"), null);
  assertEquals(
    parseStamp("2026-11-23T12:00:00Z"),
    Date.parse("2026-11-23T12:00:00Z"),
  );
});
