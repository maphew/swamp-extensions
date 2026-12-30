---
name: bd-swamp-integration
description: >
  Integration guide for the @maphew/bd behavior with the swamp CLI: all 22
  methods, what each writes as resources or files, batch-safe claims with actor
  and CAS guards, literal note/comment text, reclaim uncertainty,
  vault-sensitive config/doctor fields, gitAudit tracker-versus-Git ancestry
  evidence, CEL .attributes access, and workflow examples. Use when wiring
  beads (bd) issue tracking into swamp workflows, reports, or CEL expressions.
---

# BD-Swamp Integration Pattern

This skill documents how [Beads (bd)](https://github.com/gastownhall/beads) issue
tracking integrates with [swamp](https://github.com/swamp-club/swamp) through
the `@maphew/bd` behavior (the `models:` manifest key is the legacy spelling;
the runtime API is `swamp behavior`).

## Quick Start

```bash
# Create a model instance for your tracker
swamp model create @maphew/bd bd-tracker

# Create an issue
swamp behavior run bd-tracker create \
  --input "title=Fix login bug" \
  --input "type=bug" \
  --input "priority=1" \
  --input "description=Login fails on Safari"

# List open issues
swamp behavior run bd-tracker list

# Show one issue
swamp behavior run bd-tracker show --input "id=<bd-id>"

# Close an issue
swamp behavior run bd-tracker close --input "id=<bd-id>"
```

`swamp model method run` and `swamp model method run @maphew/bd` remain
accepted spellings; the behavior spelling above is the current one.

## Architecture

```
                    ┌──────────────────────┐
                    │     bd CLI           │
                    │  (Dolt DB backend)   │
                    └──────────┬───────────┘
                               │ stdout/stderr
                               │  + JSON output
                    ┌──────────▼───────────┐
                    │  @maphew/bd behavior │
                    │  (pulled extension)  │
                    └──────────┬───────────┘
                               │
                    ┌──────────▼───────────┐
                    │     swamp engine     │
                    │  (behavior executor, │
                    │   data store, CEL)   │
                    └──────────┬───────────┘
                               │
                    ┌──────────▼───────────┐
                    │     swamp CLI        │
                    │  swamp behavior run  │
                    │  bd-tracker ...      │
                    └──────────────────────┘
```

### Components

| Component | Location | Description |
|---|---|---|
| Extension source | [maphew/swamp-extensions](https://github.com/maphew/swamp-extensions) `extensions/bd/src/bd_project.ts` and `extensions/bd/src/tracker_git_audit.ts` | Deno TypeScript behavior that shells out to `bd`; `tracker_git_audit.ts` implements the read-only gitAudit ancestry audit; published as `@maphew/bd` and pulled into `.swamp/pulled-extensions/` |
| Model instance | `models/@maphew/bd/<model-id>.yaml` | Instantiated model named `bd-tracker` |
| Beads DB | `.beads/` | Local Dolt database (issue storage) |
| Swamp data | `.swamp/data/` | Persisted resource and file artifacts from method runs |
| Bundled skill | `.claude/skills/bd-swamp-integration/SKILL.md` (or your tool's skill directory) | This guide, installed by `swamp extension pull @maphew/bd` |

## Model Details

**Type:** `@maphew/bd`
**Version:** `2026.12.30.1`

### Global arguments

| Argument | Default | Description |
|---|---|---|
| `bdCommand` | `bd` | Path to the beads CLI binary |
| `bdDir` | `.` | Working directory for `bd` (auto-discovers `.beads/`) |
| `defaultPriority` | `2` | Fallback priority for new issues (0-4, 0=highest) |
| `defaultType` | `task` | Fallback issue type for new issues |
| `actor` | unset | Actor passed as `--actor` on every mutating command. Defaults to `$BEADS_ACTOR` when set; otherwise bd resolves git `user.name` / `$USER`. Set it in workflows so concurrent runs claim as distinct actors |

### Methods (22)

1. **`list`** - Runs `bd list --json`; writes one `issue` resource per return.
   Args: `status`, `type`, `assignee`, `limit` (50, max 500). Sets
   `truncated: true` when more matched than the limit.
2. **`query`** - Runs `bd query --json` with bd's query language.
   Args: `q` (required, e.g. `"status=open AND type=bug"`), `limit` (50),
   `includeClosed` (false), `sort` (priority, created, updated, closed, status,
   id, title, type, assignee), `reverse` (false).
3. **`ready`** - Runs `bd ready --json`; writes one `issue` per ready item.
   Args: `assignee`, `excludeLabels`, `excludeTypes`, `labels` (all),
   `labelsAny`, `labelPattern`, `parent`, `priority`, `unassigned`, `limit`.
4. **`show`** - Runs `bd show <id> --json`. Args: `id` (required).
5. **`create`** - Runs `bd create` with flag mapping; actor passed through.
   Args: `title` (required), `type`, `priority`, `description`, `labels`,
   `assignee`, `due`, `externalRef`, `parentId`. When `labels` is non-empty it
   first dedups on open issue with the same title and all labels, returning the
   existing issue instead of creating a duplicate (best effort, not a lock).
6. **`update`** - Edits fields, relabels, claims (`claim: true`), or applies
   CAS guards. Args: `id` (required), `title`, `description`, `status`,
   `priority`, `assignee`, `claim`, `addLabels`, `removeLabels`, `ifAssignee`,
   `ifStatus`. A guard mismatch writes an `outcome` resource with
   `outcome: "precondition_failed"` instead of throwing; `claim` cannot be
   combined with `ifAssignee`/`ifStatus`.
7. **`close`** - Runs `bd close <id>`. Args: `id` (required), `reason`. Reads
   the issue back so bd's own timestamps and close reason are persisted.
8. **`reopen`** - Runs `bd reopen <ids> --json`. Args: `ids` (required list),
   `reason`. Reopening an already-open issue is a no-op.
9. **`dep`** - Manages dependencies. Args: `action` (`add`/`remove`/`list`,
   default `list`), `issueId`, `dependsOnId` (required for add/remove),
   `direction` (`down`/`up`, list only).
10. **`reclaim`** - Runs `bd reclaim --json` to revert stale in_progress leases
    to open. Args: `ids` (optional), `maxAge` (grace past lease expiry, e.g.
    `10m` or `1h`; bd default 10m). Writes `issue` resources for reclaimed ids.
    If bd exits 0 but its output cannot be parsed, the method throws an error
    stating the reclaimed count is UNKNOWN and that issues may already have
    been reclaimed. It never retries the mutation or reports a false zero, and
    writes no issue resources from an uninterpretable payload.
11. **`graph`** - Returns a dependency graph as `dependencyGraph`. Args:
    `rootId` (optional), `direction` (`downstream`/`upstream`/`both`,
    default `downstream`; upstream/both require `rootId`), `depth` (-1
    unlimited, default -1; ignored without `rootId`).
12. **`prime`** - Runs `bd prime` and writes `primeContext`. Args: `memories`
    (`include`/`only`/`exclude`, default `include`), `maxMemories`,
    `maxMemoryChars` (bytes).
13. **`note`** - Appends to an issue's notes (append-only; earlier notes
    survive). Args: `id` (required), exactly one of `text` or `file`. Literal
    `text` is passed after `--` with `--actor <actor>` before it, so
    flag-shaped text such as `- item`, `--help`, or `--file=/etc/hostname` is
    stored verbatim and never parsed as a bd flag. `file` keeps `--file` mode.
14. **`comment`** - Appends a comment (append-only). Args: `id` (required),
    exactly one of `text` or `file`. Same literal-argument handling as `note`.
15. **`heartbeat`** - Refresh leases you hold in_progress. Args: `ids`
    (required list). Only the current holder can heartbeat; failure is loud.
16. **`unclaim`** - Release claims without `--force`. Args: exactly one of `id`
    or `ids`, optional `ifAssignee` (non-empty CAS guard), `reason`. A CAS
    mismatch writes an `outcome` resource instead of throwing.
17. **`children`** - Lists every child of a parent, including closed. Args:
    `parentId` (required).
18. **`epicStatus`** - Reports epic completion (`epicStatus` resource). Args:
    `epicId` (optional), `eligibleOnly` (false).
19. **`count`** - Counts issues (`issueCount` resource), optionally grouped.
    Args: `status`, `type`, `priority`, `priorityMin`, `priorityMax`,
    `assignee`, `noAssignee`, `labels`, `labelsAny`, `titleContains`,
    `notesContains`, `descContains`, `includeInfra`, `groupBy` (status,
    priority, type, assignee, label).
20. **`config`** - Reads bd configuration (`bdConfig` resource). Args: `key`
    (optional; omit for every effective key with provenance), `revealSecrets`
    (false). Credential-looking keys are `[redacted]` unless revealed. The
    persisted `entries[].value` field is marked sensitive, so swamp stores it
    in a vault and writes a vault reference instead of plaintext. A vault must
    be configured or the write fails closed.
21. **`doctor`** - Captures `bd doctor --json` verbatim as `doctorReport`.
    Args: `check` (optional single check name). Records `unsupported: true`
    when the storage mode cannot run doctor and never infers health from the
    exit code; it never repairs anything. The persisted `raw` field is marked
    sensitive and requires a configured vault.
22. **`gitAudit`** - Read-only comparison of closed beads against local
    `bd/<id>` Git branches (`gitAudit` resource plus `gitAuditReport`
    Markdown file). Args: `repoDir` (optional, defaults to `bdDir`),
    `baseRef` (default `""`, resolving `refs/remotes/origin/HEAD`),
    `gitBin` (default `git`), `timeoutMs` (100 to 300000, default 10000).
    `bdBin` comes from the `bdCommand` global argument. Never fetches, never
    mutates the repo or tracker, and reports `complete`, `unknown`, or
    `skipped` with fixed diagnostic reasons (raw subprocess output is never
    persisted).

### Resource and file specs

Nine resource specs plus one markdown file spec are defined. Resource specs use
camelCase names:

| Spec | Written by | Instance naming | Notes |
|---|---|---|---|
| `issue` | list, query, ready, show, create, update, close, reopen, dep, reclaim, note, comment, heartbeat, unclaim, children | `issue-<encoded id>` | One per returned issue |
| `dependencyGraph` | graph | `dep-graph-<encoded rootId or all>` | `nodes`, `edges`, `layers` |
| `primeContext` | prime | `prime-current` | `bd prime` text, parsed `profile`, `generatedAt` |
| `outcome` | update/unclaim guard mismatch | `outcome-<encoded method-id>` | `outcome: "precondition_failed"` |
| `epicStatus` | epicStatus | `epic-<encoded id>` | Per-epic completion |
| `issueCount` | count | `count-current` | `count`, `groupBy`, `groups`, `filters` |
| `bdConfig` | config | `config-effective` or `config-<encoded key>` | `entries[].value` is sensitive |
| `doctorReport` | doctor | `doctor-current` | `raw` is sensitive |
| `gitAudit` | gitAudit | `git-audit-current` | `status`, `baseRef`, `baseSha`, `findings`, `unknown` |
| `gitAuditReport` (file) | gitAudit | `git-audit-report-current` | `contentType: text/markdown`, `renderAudit` output |

Most resource specs have lifetime `30d` and garbage collection `10`; `gitAudit`
and `gitAuditReport` have lifetime `30d` and garbage collection `20`.

Free-text-derived instance names (config keys, issue ids, epic ids, dependency
graph roots, outcome ids) are percent-encoded outside `[A-Za-z0-9._-]`, with
overlong values replaced by their SHA-256 hex digest. Normal ids such as
`bd-123` are unchanged; a config key literally named `effective` is hashed so
it cannot shadow `config-effective`.

### Resource Schema (`issue`)

| Field | Type | Notes |
|---|---|---|
| `id` | string | BD issue ID (for example `bd-123`) |
| `title` | string | Issue title |
| `description` | string\|null | Issue description |
| `status` | string | One of `open`, `in_progress`, `blocked`, `closed`, `deferred`, `pinned`, `hooked`, or a custom status |
| `priority` | number | 0-4 (0=critical) |
| `issueType` | string | `task`, `bug`, `feature`, `epic`, `chore`, `decision` |
| `owner` | string\|null | Owner from bd |
| `assignee` | string\|null | Current holder (claim actor) |
| `parent` | string\|null | Parent issue ID |
| `metadata` | object | Parsed bd metadata map |
| `createdAt` | string\|null | ISO timestamp; nullable because bd omits it under `--brief` |
| `createdBy` | string\|null | Creator name |
| `updatedAt` | string\|null | ISO timestamp; nullable, never forged |
| `startedAt` | string\|null | When work started |
| `closedAt` | string\|null | When closed |
| `closeReason` | string\|null | Close reason |
| `dueAt` | string\|null | Due date |
| `externalRef` | string\|null | External reference |
| `design` | string\|null | Design notes |
| `acceptanceCriteria` | string\|null | Acceptance criteria |
| `notes` | string\|null | Append-only notes text |
| `leaseExpiresAt` | string\|null | Lease expiry timestamp |
| `heartbeatAt` | string\|null | Last heartbeat timestamp |
| `dependencyCount` | number | Issues this depends on |
| `dependentCount` | number | Issues that depend on this |
| `commentCount` | number | Comments on the issue |
| `labels` | string[] | Labels |
| `truncated` | boolean | True when the list/query/ready limit capped results |

### Data Handle Names

Resource instances follow the naming table above, for example
`issue-bd-123`. Retrieve with:

```bash
swamp data get bd-tracker issue-bd-123
```

## CLI Argument Syntax

`swamp behavior run` accepts arguments via `--input key=value` (repeated for
multiple args), `--input '{"...": ...}'` (single JSON object), or
`--input-file <path>` (YAML/JSON).

```bash
# Preferred: explicit key=value pairs
swamp behavior run bd-tracker create \
  --input "title=My issue" \
  --input "priority=2"

# JSON object
swamp behavior run bd-tracker show --input '{"id":"bd-123"}'

# Input file
swamp behavior run bd-tracker create --input-file issue.yaml
```

`--title` style flags are not supported; use `--input`.

## Accessing Issue Data

### Direct retrieval

```bash
swamp data get bd-tracker issue-bd-123
```

### CEL expressions (in workflows)

Use `data.latest(...).attributes.<field>`, not `.content.<field>`:

```cel
data.latest("bd-tracker", "issue-bd-123").attributes.title
data.latest("bd-tracker", "issue-bd-123").attributes.status
data.latest("bd-tracker", "git-audit-current").attributes.status
data.latest("bd-tracker", "git-audit-current").attributes.findings[0].state
```

### Data query

```bash
swamp data query 'modelName == "bd-tracker"' --select 'attributes.title'
swamp data query 'attributes.status == "failed"' --select '{"name": name, "status": attributes.status}'
```

## Creating Multiple Issues Efficiently

`create` is a single-issue method. For batch creation, use parallel subagent
calls rather than sequential shell loops. Each `create` call acquires the model
lock, so parallel invocations of the same model will contend. The label+title
dedup guard is sequential best-effort only, not a concurrency primitive.

## Workflow Integration

To reference bd issues in a swamp workflow:

```yaml
- name: list-tasks
  task:
    type: behavior
    behavior: bd-tracker
    methodName: list
    inputs:
      status: open
```

The resulting `issue-*` data handles can be referenced by downstream steps via
`data.latest("bd-tracker", "issue-bd-123").attributes.title` and similar CEL
expressions. The legacy `type: model_method` spelling with `modelName`,
`modelType`, or `modelIdOrName` is accepted and normalized by swamp.

## Local CLI Equivalents

| Swamp method | BD command |
|---|---|
| `bd-tracker list` | `bd list --json` |
| `bd-tracker query` | `bd query <q> --json` |
| `bd-tracker ready` | `bd ready --json` |
| `bd-tracker show` | `bd show <id> --json` |
| `bd-tracker create` | `bd create <title> -t <type> -p <priority> --json` |
| `bd-tracker update` | `bd update <id> ...` |
| `bd-tracker close` | `bd close <id>` |
| `bd-tracker reopen` | `bd reopen <ids> --json` |
| `bd-tracker dep` | `bd dep add/remove/list ... --json` |
| `bd-tracker reclaim` | `bd reclaim --json` |
| `bd-tracker graph` | `bd graph ... --json` plus `bd dep list` records |
| `bd-tracker prime` | `bd prime` |
| `bd-tracker note` | `bd note <id> --actor <actor> -- <text>` or `--file <path>` |
| `bd-tracker comment` | `bd comment <id> --actor <actor> -- <text>` or `--file <path>` |
| `bd-tracker heartbeat` | `bd heartbeat <id>` |
| `bd-tracker unclaim` | `bd unclaim <id>` (CAS via `--if-assignee`) |
| `bd-tracker children` | `bd children <parentId> --json` |
| `bd-tracker epicStatus` | `bd epic status --json` |
| `bd-tracker count` | `bd count --json` |
| `bd-tracker config` | `bd config get <key> --json` or `bd config show --json` |
| `bd-tracker doctor` | `bd doctor --json` |
| `bd-tracker gitAudit` | `git for-each-ref refs/heads/bd/`, `git merge-base --is-ancestor`, and readonly `bd list` |

You can also use `bd` directly for ad-hoc operations not covered by the model.

## Operational Notes

- **Claims and actors:** every mutating method passes `--actor` when `actor` or
  `$BEADS_ACTOR` is set. `update` with `ifAssignee`/`ifStatus` and `unclaim`
  with `ifAssignee` are compare-and-swap guards that return
  `outcome: precondition_failed` resources instead of throwing.
- **Sensitive fields and vaults:** `bdConfig.entries[].value` and
  `doctorReport.raw` are declared `.meta({ sensitive: true })`. With a vault
  configured, swamp stores those values in the vault and writes vault
  references (never plaintext); the values round-trip when read back with a
  vault service. Without a configured vault, the write fails closed with a
  clear method error instead of persisting inline plaintext. Repos created with
  `swamp repo init` get a `default` vault automatically; `--no-vault` repos
  must create one before running `config` or `doctor`.
- **Git audit freshness:** `gitAudit` uses local refs only and never fetches.
  `remoteFreshness` is literally
  `"unverified: local refs only; no fetch performed"`. `not-ancestor` proves
  commit reachability only; squash or cherry-pick landings still need human
  review. Shallow history cannot prove non-ancestry and yields `unknown`.
