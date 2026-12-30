# @maphew/swamp-tide

Troll the swamp club activity logs to find when people (and their
agents) are participating. A 7x24 participation heatmap over the
club feed, run history, registry activity, and leaderboard
snapshots, with peak-slot detection, charts, and a prime-time
oracle.

## Methods

- **collect** - harvest the club activity feed into a normalized
  event stream
- **heatmap** - bucket events into a 7x24 grid and render the tide
  report
- **collectRunHistory** - turn this repo's versioned data writes
  into one event per method or workflow run
- **collectRegistry** - turn recent registry publishes and updates
  into activity events
- **collectLeaderboard** - snapshot the public leaderboard boards
- **collectActivity** - merge feed, run-history, and registry
  events, plus a leaderboard snapshot, into one activity stream
- **primeTime** - answer whether now is a good time to post, with
  confidence, actor split, and the next strong windows

## Usage

Create the model and run it through the companion workflow:

```bash
# Create the model instance
swamp model create @maphew/swamp-tide tide

# Run collect + heatmap via the bundled scheduled workflow
swamp workflow run @maphew/swamp-tide

# Or run the methods directly
swamp model method run tide collect
swamp model method run tide heatmap \
  --input 'events=<json array>'
swamp model method run tide collectRunHistory \
  --input 'sinceDays=30'
swamp model method run tide collectRegistry
swamp model method run tide collectLeaderboard
swamp model method run tide collectActivity
swamp model method run tide primeTime
```

The bundled `@maphew/swamp-tide` workflow only runs `collect` and
`heatmap` on its hourly schedule. The full activity pipeline
(`collectRunHistory`, `collectRegistry`, `collectLeaderboard`,
`collectActivity`, and `primeTime`) runs through a companion oracle
workflow (for example `workflow-swamp-tide-oracle.yaml`).

Read the results with CEL:

```bash
# Participation heatmap with peak slots
swamp data query 'name == "heatmap-current"' --select content

# Normalized feed events
swamp data query 'name == "events-current"' --select content

# Merged multi-source activity stream
swamp data query 'name == "events-all-current"' --select content

# Prime-time oracle
swamp data query 'name == "prime-current"' --select content
```

## Configuration

Global arguments (per model instance):

- `feedUrl` - activity feed RSS (default `https://swamp-club.com/feed.xml`)
- `timezone` - IANA timezone for the buckets (default `UTC`)
- `source` - label recorded on collected events (default `feed`)

The `timezone` argument is used for heatmap buckets and prime-time
slots. It must be a valid IANA timezone name; an invalid value throws
an error that names the `timezone` argument. Unparseable event
timestamps are skipped by the heatmap and calendar helpers rather than
aborting the run. The `primeTime` method falls back from
`events-all-current` to `events-current` when the merged stream is
missing or empty, and logs a warning.

## Output

Resources:

- `events-current` - normalized feed events (id, ts, source, kind,
  actor, actorKind, url, title, detail)
- `events-all-current` - merged feed, run-history, and registry
  events from `collectActivity`
- `sources-current` - per-source diagnostics from `collectActivity`
  (name, url, ok, count, error)
- `source-events-run-current` - normalized run-history events
- `source-events-registry-current` - normalized registry events
- `leaderboard-current` - point-in-time leaderboard board snapshot
- `heatmap-current` - 168-cell grid, top-3 peaks, and the
  hour/weekday/month/daily chart profiles
- `prime-current` - prime-time oracle verdict, score, confidence,
  actor split, sources, current slot, next best slot, upcoming
  windows, and leaderboard pulse

Files:

- `report-current` - markdown tide report with an ASCII density
  grid and inline SVG charts styled after the club device Activity
  and Trajectory pages
- `report-prime-current` - markdown prime-time report

## Outage behavior

`collectActivity` collects each enabled source independently and
records every source status in `sources-current`. A failed source
logs a warning and the remaining sources still merge into
`events-all-current`.

When every enabled source fails, or when every enabled event source
(`feed`, `run`, `registry`) fails and no events are collected, the
method still writes `sources-current` for diagnostics, leaves any
previous `events-all-current` untouched, and throws an error
describing the outage.

When `merged.length === 0` and either an enabled event source failed
or no event source was enabled (for example only `leaderboard` was
enabled, or every source was disabled), `collectActivity` also leaves
`events-all-current` untouched and logs a warning instead of
overwriting it with an empty stream.

## Viewer

The extension bundles `tide-view`, which renders the latest tide
report as a self-contained HTML page (inline SVG charts
included) and opens it in your browser:

```bash
node ~/.swamp/pulled-extensions/@maphew/swamp-tide/files/tide-view.mjs
```

For convenience, you can create an alias:

```bash
alias tide-view='node ~/.swamp/pulled-extensions/@maphew/swamp-tide/files/tide-view.mjs'
```

Or add the extension's files directory to your PATH:

```bash
export PATH="$PATH:$HOME/.swamp/pulled-extensions/@maphew/swamp-tide/files"
```

## Preview

Once you have generated tide data by running the swamp-tide workflow, you can preview the output by running:

```bash
tide-view
```

This will generate a self-contained HTML file and open it in your
default browser, showing the latest tide report with SVG charts.

The page follows the system light/dark setting by default. The
toggle in the corner cycles system -> light -> dark and remembers
the choice.

## License

MIT. See [LICENSE](./LICENSE).
