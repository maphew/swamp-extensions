# @maphew/atuin/gemini-takeout

Ingest Google Takeout **My Activity -> Gemini Apps** and **My Activity -> AI
Mode** archives into [Atuin](https://atuin.sh/) threads.

This extension bundles the standalone Python 3.11+ standard-library ingestor
`import_gemini_threads.py` (no third-party Python packages required) via
`binaries:` and wraps it with typed Swamp methods, pre-flight checks, and
structured `run` and `state` resources.

The canonical standalone script, tests, documentation, and optional Windows
Task Scheduler helpers live in
[maphew/mhwcode](https://github.com/maphew/mhwcode/tree/master/tools/atuin/gemini-takeout).

## Requirements

- Python 3.11+ (or `uv`) available on `PATH`
- `atuin` CLI on `PATH` with a running daemon (`atuin daemon status`) for
  `ingest` (`status`, `dryRun`, and `markSeen` never contact Atuin)

## Install and Create Instance

```bash
swamp extension pull @maphew/atuin/gemini-takeout

swamp behavior create @maphew/atuin/gemini-takeout gemini-takeout \
  --global-arg watchDir=/path/to/Takeout \
  --global-arg stateDb=/path/to/state.db
```

## Methods

| Method | Kind | Purpose | Resource written |
| --- | --- | --- | --- |
| `status` | read | Inspect watch directory archive count and `state.db` counters | `state` / `state-current` |
| `dryRun` | read | Parse and deduplicate archives without mutating `state.db` or calling Atuin | `run` / `run-dry-run` |
| `ingest` | write | Push new turns to `atuin threads push` and record state | `run` / `run-ingest` |
| `markSeen` | write | Backfill `pushed_entries` and `pushed_sources` without calling Atuin | `run` / `run-mark-seen` |

```bash
# Check watch dir and deduplication DB
swamp behavior run gemini-takeout status --json

# Preview a single archive without touching Atuin
swamp behavior run gemini-takeout dryRun --input file=/path/to/takeout-20261222T000000Z-001.zip --json

# Push new entries (or cap with --input limit=1)
swamp behavior run gemini-takeout ingest --json

# Run ingest followed by status via the bundled workflow
swamp workflow run @maphew/atuin/gemini-takeout
```

Query stored results with CEL:

```bash
swamp data query 'behavior("gemini-takeout") && name == "state-current"' --select content
swamp data query 'behavior("gemini-takeout") && name == "run-ingest"' --select content
```

## Standalone Usage

You can also invoke the bundled script directly or from `maphew/mhwcode`:

```bash
uv run --script import_gemini_threads.py --status --json
uv run --script import_gemini_threads.py --file /path/to/takeout.zip --dry-run --json
```

## Google Takeout Setup and Harness Notes

- In [Google Takeout](https://takeout.google.com/), export **My Activity ->
  Gemini Apps** and **My Activity -> AI Mode** with **Activity records** set to
  **JSON**. Standalone **Gemini** exports only Gems/Skills/Actions metadata.
- Because `atuin 18.27.0` does not yet define a dedicated `gemini` harness,
  pushes default to `--harness antigravity` with deterministic session prefixes
  (`gemini-app-*` and `gemini-ai-mode-*`) so downstream tools can distinguish
  them from native Antigravity coding sessions.
- Pre-flight checks: `python-runtime` runs before `ingest` and `markSeen`;
  `atuin-daemon` runs before `ingest`.

## License

MIT. See [LICENSE](./LICENSE).
