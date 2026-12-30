# @maphew/housekeeping

Generic, portable **housekeeping sweep** for [swamp](https://github.com/swamp-club/swamp).

Say "run housekeeping" in any checkout and get one structured audit of the
cruft that accumulates around a working copy: dirty trees, diverged or deleted
branches, forgotten stashes, stale worktrees, temp debris, leftover processes,
disk pressure, and stuck tracker claims — then act on the findings with
judgment. The posture is **notice and report; delete only the obviously dead**.

The type is project-agnostic. `projectDir` defaults to `.`, so the same model
works in any git repository. Beads (`.beads/`) and swamp (`.swamp/`) awareness
is layered on only when those directories exist.

## Why this exists

A recurring manual routine — "run daily report and housekeeping" — was being
re-derived by an agent from `AGENTS.md` in each repo, with the exact steps
drifting per project. This model captures the *generic* half of that routine as
one typed, diffable, schedulable artifact. What is left for the agent is the
part that needs judgment: interpreting the findings and answering *"what did I
notice that isn't on any list?"*.

## Install

```bash
swamp extension pull @maphew/housekeeping
swamp model create @maphew/housekeeping housekeeping
```

The bundled `@maphew/housekeeping` workflow requires an instance named
`housekeeping`; create it in each project you want to sweep. Only
`projectDir` needs setting when you want to audit a path other than `.`.

## Usage

```bash
# Read-only audit — writes audit/git/worktrees/temp/beads resources + report
swamp model method run housekeeping check

# Or through the bundled workflow
swamp workflow run housekeeping
```

Read the report:

```bash
swamp data query 'modelName == "housekeeping" && name == "report-current"' \
  --select content --single
swamp data query 'modelName == "housekeeping" && name == "audit-current"' \
  --select content --json
```

### Cleanup methods — dry-run by default

Every mutation defaults to `dryRun=true`. Inspect the candidate list, then
re-run with `dryRun=false`.

```bash
# Remove worktree entries whose path no longer exists on disk
swamp model method run housekeeping pruneWorktrees --input dryRun=false

# Release tracker claims the stale-claim guard decides are safe
swamp model method run housekeeping unclaimStaleBeads
swamp model method run housekeeping unclaimStaleBeads --input dryRun=false

# Delete matched temp debris older than staleTempHours
swamp model method run housekeeping cleanTemp
swamp model method run housekeeping cleanTemp --input dryRun=false --input force=true
```

`unclaimStaleBeads` never forces: releases use `bd unclaim <id> --if-assignee
<assignee> --reason <reason> --actor <actor>`, bd's atomic compare-and-swap.
Passing `force=true` is rejected with an explicit error. Each candidate is
re-read with `bd show <id> --json` and re-classified immediately before
release, so a claim resumed or taken by another actor is left alone and
recorded as a per-id failure. Alongside the first resource
(`bead-unclaim-current`), the method writes a markdown summary as
`reap-report-current`.

## What it checks

| Category    | Checks                                                                 |
| ----------- | ---------------------------------------------------------------------- |
| `git`       | detached HEAD, dirty/untracked tree, branch behind/deleted upstream, gone branches, stashes, local branches already merged into the mainline |
| `worktrees` | path missing on disk (stale), git-marked prunable, locked, detached; flat sibling clones beside the repo (`<repo>-*` by default), read-only |
| `temp`      | configured globs under `$TMPDIR` + project root, age + size, stale marker |
| `process`   | leftover processes matching `processPatterns` (default `dolt sql-server`) |
| `disk`      | free space below 2 GiB on the project filesystem                       |
| `beads`     | `bd` version vs `.beads/.local_version`, stale-claim activity guard decisions (`bd list --status=in_progress --json --limit 0`), `bd stale`, `bd orphans`, `bd doctor --check=artifacts\|pollution\|conventions` (doctor warnings count toward the verdict) |

The sibling-clone scan is read-only and notice-only. `git worktree list` cannot
see clones made with `git clone <url> <dir>`, so the worktrees check also lists
directories beside the repo that match `siblingPattern` (default `<repo>-*`) and
reports their branch, dirty state, and commits ahead of `origin/<base>` as
info-level findings. Entries whose `.git` is a file are linked worktrees (or
submodules), not flat clones, and the finding says so — remove those with `git
worktree remove`, which also clears the administrative entry. The scan never
deletes or prunes anything; removal stays a human call.

## Configuration

Global arguments (per model instance):

| Argument          | Default                              | Purpose                                             |
| ----------------- | ------------------------------------ | --------------------------------------------------- |
| `projectDir`      | `.`                                  | Repository root to audit                            |
| `defaultBranch`   | auto (`origin/HEAD`, then `main`)    | Mainline used for merged-branch detection           |
| `bdBin`           | `bd`                                 | Beads binary name or path                           |
| `staleClaimDays`  | `7`                                  | Legacy idle-age argument kept for compatibility; the guard uses `idleHours` |
| `idleHours`       | `48` (minimum 24)                    | Hours of no activity before a claim is releasable   |
| `heartbeatWindowHours` | `1`                             | A `bd heartbeat` newer than this holds the claim    |
| `excludeLabels`   | `["needs-human", "pinned"]`          | Case-insensitive substrings; matching labels hold a claim |
| `allowlist`       | `[]`                                 | When non-empty, only these issue ids are eligible   |
| `actor`           | `stale-claim-guard`                  | Actor stamped on each `bd unclaim`                  |
| `bdTimeoutMs`     | `60000`                              | Per-`bd` command timeout in milliseconds            |
| `staleTempHours`  | `24`                                 | Age after which matched temp debris is stale        |
| `tempGlobs`       | `beads-bd-tests-*`, `swamp-pr-sweep-*`, `*.tmp`, `*.swp`, `*.orig`, `*.rej` | One-level globs matched under the temp roots |
| `tempRoots`       | `[]` → `$TMPDIR` + `projectDir`      | Directories scanned for temp debris                 |
| `processPatterns` | `["dolt sql-server"]`                | `pgrep -af` patterns; empty disables                |
| `includeBeads`    | `true`                               | Tracker checks when `.beads/` is present            |
| `includeTemp`     | `true`                               | Temp / process / disk checks                        |
| `includeSiblingClones` | `true`                          | Scan directories beside the repo for flat clones    |
| `siblingPattern`  | unset → `<repo>-*`                   | Glob for sibling clone directories                  |

## Landing evidence

The same extension ships a read-only landing observer,
`@maphew/housekeeping/landing`, with a matching report. It observes explicit
repositories and an explicit actor, never fetches remotes, and never mutates
the observed datastores.

```bash
swamp behavior create @maphew/housekeeping/landing landing \
  --global-arg actor=your-actor \
  --global-arg 'repositories=[{"path":"/path/to/repo","beadsDir":"/path/to/repo/.beads","doltRemoteRef":"origin/main"}]'
swamp model method run landing collect
```

Each check reports `clear`, `attention`, or `unknown` with evidence and
limits. When the tracker metadata declares `dolt_mode: embedded`, or `bd sql`
reports that embedded mode is unsupported, `doltTree` and `doltCommits`
remain `unknown` with an explicit embedded-mode detail; they are never
inferred as `clear` or `0`.

Collection arguments:
- `actor` (required): the explicit actor whose in-progress beads are observed.
- `repositories` (required): explicit repositories with absolute `path`, plus
  optional `beadsDir` and `doltRemoteRef`.
- `timeoutMs` (optional, default `10000`, max `60000`): per-command probe
  timeout in milliseconds.

The `collect` method writes its snapshot to the `landing-current` data name.
Read the matching report with:

```bash
swamp report get @maphew/housekeeping/landing --model landing --json
```

The report renders every repository's checks as a Markdown table and lists
actor-owned beads after the table. If the execution has no valid pinned
`landing-current` snapshot, the report returns `unknown` rather than inferring
success from older data.

## Relationship to specialist extensions

This is the **aggregator**. It reports the generic surface and does not try to
replace deeper, domain-specific tools — compose them in a workflow instead:

| Need                                             | Extension                          |
| ------------------------------------------------ | ---------------------------------- |
| Deep worktree diagnosis + prune                  | `@mgreten/git-worktree-doctor`     |
| Swamp-repo portability (hardcoded paths, pulled-extension integrity, `.gitignore`) | `@maphew/repo-doctor`              |
| Docker disk reclamation                          | `@sntxrr/docker-reclaim`           |
| "What is eating my disk?"                        | `@svendowideit/disk-auditor`       |

Wire them into the same workflow where installed:

```yaml
# a project's local workflow
jobs:
  - name: housekeeping
    steps:
      - name: sweep
        task: { type: model_method, modelIdOrName: housekeeping, methodName: check }
      - name: repo
        task: { type: model_method, modelIdOrName: repo-doctor, methodName: scan }
        dependsOn: [{ step: sweep, condition: { type: succeeded } }]
      - name: worktrees
        task: { type: model_method, modelIdOrName: worktree-doctor, methodName: diagnose }
        dependsOn: [{ step: sweep, condition: { type: always } }]
```

## Scheduling it

The bundled workflow has no trigger so installing the extension never starts
background work. To run the read-only audit nightly, add a trigger to a copy of
the workflow in the project, or run the model method from an existing scheduler.
The audit performs no writes outside swamp's own data store and the generated
report.

## For agents

When a user says "run housekeeping", run the workflow (or `check` method), read
`report-current`, act only on unambiguous findings, and answer the closing
question in the report before finishing:

> **What did I notice that isn't on any list?**

Anything ambiguous goes into a tracker issue or a handoff — never the trash.

## Development

```bash
~/.swamp/deno/deno check extensions/housekeeping/src/*.ts
~/.swamp/deno/deno test --allow-read --allow-write --allow-run --allow-env \
  --allow-net extensions/housekeeping/src/
swamp extension fmt extensions/housekeeping/manifest.yaml --json
```
