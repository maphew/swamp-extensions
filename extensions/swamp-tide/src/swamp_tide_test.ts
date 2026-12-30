import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  barChartSvg,
  bucketParts,
  buildHeatmap,
  buildProfiles,
  calendarDay,
  computePrimeTime,
  feedItemToEvent,
  hourStartFor,
  leaderboardFromApi,
  lineChartSvg,
  mergeEvents,
  model,
  nextOccurrenceAfter,
  parseFeedItems,
  registryEntriesToEvents,
  renderHeatmapMarkdown,
  renderPrimeTimeMarkdown,
  runRecordsToEvents,
} from "./swamp_tide.ts";
import type { Event, ModelContext } from "./swamp_tide.ts";

const RSS_SINGLE = `<?xml version="1.0"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Swamp Club Feed</title>
    <item>
      <title>Hi &amp; bye</title>
      <link>https://swamp-club.com/feed/p/1</link>
      <guid isPermaLink="true">https://swamp-club.com/feed/p/1</guid>
      <dc:creator>alice</dc:creator>
      <pubDate>Tue, 06 Oct 2026 14:45:14 GMT</pubDate>
      <description><![CDATA[<p>raw <b>html</b> here</p>]]></description>
    </item>
  </channel>
</rss>`;

const RSS_MULTI = `<?xml version="1.0"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <item>
      <title>one</title>
      <link>https://swamp-club.com/feed/p/1</link>
      <dc:creator>alice</dc:creator>
      <pubDate>Tue, 06 Oct 2026 14:00:00 GMT</pubDate>
    </item>
    <item>
      <title>two</title>
      <link>https://swamp-club.com/feed/p/2</link>
      <dc:creator>bob</dc:creator>
      <pubDate>Tue, 06 Oct 2026 14:30:00 GMT</pubDate>
    </item>
    <item>
      <title>three</title>
      <link>https://swamp-club.com/feed/p/3</link>
      <dc:creator>alice</dc:creator>
      <pubDate>Wed, 07 Oct 2026 09:15:00 GMT</pubDate>
    </item>
  </channel>
</rss>`;

const RSS_BAD_DATE = `<?xml version="1.0"?>
<rss version="2.0">
  <channel>
    <item>
      <title>good</title>
      <link>https://swamp-club.com/feed/p/1</link>
      <pubDate>Wed, 07 Oct 2026 09:15:00 GMT</pubDate>
    </item>
    <item>
      <title>bad</title>
      <link>https://swamp-club.com/feed/p/2</link>
      <pubDate>not a date</pubDate>
    </item>
  </channel>
</rss>`;

const RSS_EMPTY = `<?xml version="1.0"?><rss version="2.0"><channel></channel></rss>`;

function event(overrides: Partial<Event> = {}): Event {
  return {
    id: "feed:1",
    ts: "2026-10-28T14:00:00.000Z",
    source: "feed",
    kind: "feed_post",
    actor: "maphew",
    actorKind: "human",
    url: null,
    title: "a post",
    detail: null,
    ...overrides,
  };
}

type MockContextResult = {
  ctx: ModelContext;
  resources: Array<{ spec: string; instance: string; data: unknown }>;
  files: Array<{ spec: string; instance: string; text: string }>;
  logs: Array<{
    method: "info" | "warn";
    message: string;
    props?: Record<string, unknown>;
  }>;
};

function mockContext(
  options: {
    globalArgs?: Record<string, unknown>;
    queryData?: ModelContext["queryData"];
    readModelData?: ModelContext["readModelData"];
  } = {},
): MockContextResult {
  const resources: MockContextResult["resources"] = [];
  const files: MockContextResult["files"] = [];
  const logs: MockContextResult["logs"] = [];
  const ctx: ModelContext = {
    globalArgs: options.globalArgs ?? {
      feedUrl: "https://swamp-club.com/feed.xml",
      timezone: "UTC",
      source: "feed",
    },
    definition: { name: "tide" },
    queryData: options.queryData,
    readModelData: options.readModelData,
    writeResource: (spec, instance, data) => {
      resources.push({ spec, instance, data });
      return Promise.resolve({ name: `${spec}:${instance}` });
    },
    createFileWriter: (spec, instance) => ({
      writeText: (text) => {
        files.push({ spec, instance, text });
        return Promise.resolve({ name: `${spec}:${instance}` });
      },
    }),
    logger: {
      info: (message, props) => logs.push({ method: "info", message, props }),
      warn: (message, props) => logs.push({ method: "warn", message, props }),
    },
  };
  return { ctx, resources, files, logs };
}

function makeFetch(
  handler: (url: string) => Promise<Response>,
): typeof fetch {
  return ((input: string | URL | Request) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    return handler(url);
  }) as unknown as typeof fetch;
}

async function withFetch<T>(
  stub: typeof fetch,
  fn: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

async function captureError(
  fn: () => Promise<unknown>,
): Promise<Error> {
  try {
    await fn();
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error("expected function to throw");
}

// ---------- pure helper tests ----------------------------------------------

Deno.test("parseFeedItems extracts a single item", () => {
  const items = parseFeedItems(RSS_SINGLE);
  assertEquals(items.length, 1);
  assertEquals(items[0].title, "Hi & bye");
  assertEquals(items[0]["dc:creator"], "alice");
  assertEquals(items[0].pubDate, "Tue, 06 Oct 2026 14:45:14 GMT");
});

Deno.test("parseFeedItems extracts every item", () => {
  assertEquals(parseFeedItems(RSS_MULTI).length, 3);
});

Deno.test("parseFeedItems returns [] for non-RSS input", () => {
  assertEquals(parseFeedItems("<html></html>"), []);
  assertEquals(parseFeedItems("not xml at all"), []);
});

Deno.test("feedItemToEvent maps rss fields and strips html", () => {
  const event = feedItemToEvent(parseFeedItems(RSS_SINGLE)[0], "feed");
  assertEquals(event, {
    id: "https://swamp-club.com/feed/p/1",
    ts: "2026-10-06T14:45:14.000Z",
    source: "feed",
    kind: "feed_post",
    actor: "alice",
    actorKind: "human",
    url: "https://swamp-club.com/feed/p/1",
    title: "Hi & bye",
    detail: "raw html here",
  });
});

Deno.test("feedItemToEvent falls back to link when guid is absent", () => {
  const item = parseFeedItems(RSS_MULTI)[0];
  const event = feedItemToEvent(item, "feed");
  assertEquals(event?.id, "https://swamp-club.com/feed/p/1");
});

Deno.test("feedItemToEvent drops items without parseable dates", () => {
  assertEquals(
    feedItemToEvent({ title: "x", pubDate: "nonsense" }, "feed"),
    null,
  );
  assertEquals(feedItemToEvent({}, "feed"), null);
});

Deno.test("bucketParts buckets a UTC timestamp into day and hour", () => {
  // 2026-10-06 is a Tuesday
  assertEquals(bucketParts("2026-10-06T14:45:14Z", "UTC"), {
    day: 2,
    hour: 14,
  });
});

Deno.test("bucketParts converts to the configured timezone", () => {
  // 14:45Z is 07:45 in America/Los_Angeles (PDT, UTC-7) in October
  assertEquals(
    bucketParts("2026-10-06T14:45:14Z", "America/Los_Angeles"),
    { day: 2, hour: 7 },
  );
});

Deno.test("bucketParts uses the requested IANA timezone", () => {
  assertEquals(bucketParts("2026-10-28T14:00:00.000Z", "UTC"), {
    day: 3,
    hour: 14,
  });
  assertEquals(bucketParts("2026-10-28T14:00:00.000Z", "America/Vancouver"), {
    day: 3,
    hour: 7,
  });
});

Deno.test("bucketParts and calendarDay guard unbucketable timestamps", () => {
  assertEquals(bucketParts("not-a-timestamp", "UTC"), { day: -1, hour: -1 });
  assertEquals(calendarDay("not-a-timestamp", "UTC"), "");
});

Deno.test("buildHeatmap fills all 168 cells and finds the peak", () => {
  const events: Event[] = [
    {
      id: "1",
      ts: "2026-10-06T14:00:00Z",
      source: "feed",
      kind: "feed_post",
      actor: "alice",
      actorKind: "human",
      url: null,
      title: "one",
      detail: null,
    },
    {
      id: "2",
      ts: "2026-10-06T14:30:00Z",
      source: "feed",
      kind: "feed_post",
      actor: "bob",
      actorKind: "human",
      url: null,
      title: "two",
      detail: null,
    },
    {
      id: "3",
      ts: "2026-10-07T09:15:00Z",
      source: "feed",
      kind: "feed_post",
      actor: "alice",
      actorKind: "human",
      url: null,
      title: "three",
      detail: null,
    },
  ];
  const report = buildHeatmap(events, "UTC");
  assertEquals(report.cells.length, 168);
  assertEquals(report.totalEvents, 3);
  assertEquals(report.uniqueActors, 2);
  assertEquals(report.from, "2026-10-06T14:00:00Z");
  assertEquals(report.to, "2026-10-07T09:15:00Z");

  const tue14 = report.cells.find((c) => c.day === 2 && c.hour === 14);
  assertEquals(tue14?.count, 2);
  assertEquals(tue14?.actors.sort(), ["alice", "bob"]);
  assertEquals(tue14?.sourceCounts, { feed: 2 });

  const wed9 = report.cells.find((c) => c.day === 3 && c.hour === 9);
  assertEquals(wed9?.count, 1);

  assertEquals(report.peaks[0].count, 2);
  assertEquals(report.peaks[0].day, 2);
  assertEquals(report.peaks[0].hour, 14);
  assertEquals(report.peaks.length, 3);
});

Deno.test("buildHeatmap reports an empty grid for no events", () => {
  const report = buildHeatmap([], "UTC");
  assertEquals(report.totalEvents, 0);
  assertEquals(report.cells.length, 168);
  assertEquals(report.cells.every((c) => c.count === 0), true);
  assertEquals(report.from, null);
  assertEquals(report.peaks[0].count, 0);
});

Deno.test("calendarDay formats the local calendar day", () => {
  assertEquals(calendarDay("2026-10-06T14:00:00Z", "UTC"), "2026-10-06");
});

Deno.test("buildProfiles aggregates hourly, weekday, month and daily", () => {
  const events: Event[] = [
    {
      id: "1",
      ts: "2026-10-06T14:00:00Z",
      source: "feed",
      kind: "feed_post",
      actor: "alice",
      actorKind: "human",
      url: null,
      title: "one",
      detail: null,
    },
    {
      id: "2",
      ts: "2026-10-06T14:30:00Z",
      source: "feed",
      kind: "feed_post",
      actor: "bob",
      actorKind: "human",
      url: null,
      title: "two",
      detail: null,
    },
    {
      id: "3",
      ts: "2026-10-07T09:15:00Z",
      source: "feed",
      kind: "feed_post",
      actor: "alice",
      actorKind: "human",
      url: null,
      title: "three",
      detail: null,
    },
  ];
  const profiles = buildProfiles(events, "UTC");
  assertEquals(profiles.hourly[14], 2);
  assertEquals(profiles.hourly[9], 1);
  assertEquals(profiles.hourly.length, 24);
  assertEquals(profiles.weekday[2], 2); // Tuesday
  assertEquals(profiles.weekday[3], 1); // Wednesday
  assertEquals(profiles.month[5], 2); // Oct 6
  assertEquals(profiles.month[6], 1); // Oct 7
  assertEquals(profiles.month.length, 31);
  assertEquals(profiles.daily, [
    { day: "2026-10-06", count: 2 },
    { day: "2026-10-07", count: 1 },
  ]);
});

Deno.test("buildProfiles returns zeroed profiles for no events", () => {
  const profiles = buildProfiles([], "UTC");
  assertEquals(profiles.hourly.every((v) => v === 0), true);
  assertEquals(profiles.weekday.every((v) => v === 0), true);
  assertEquals(profiles.month.every((v) => v === 0), true);
  assertEquals(profiles.daily, []);
});

Deno.test("barChartSvg renders one bar per value with a dark peak bar", () => {
  const svg = barChartSvg("Test chart", [0, 3, 1], ["a", "b", "c"]);
  assertEquals(svg.includes("<svg"), true);
  assertEquals(svg.includes("Test chart"), true);
  assertEquals((svg.match(/<rect /g) ?? []).length, 3);
  assertEquals(svg.includes('fill="#0e7a4d"'), true);
});

Deno.test("lineChartSvg renders area and line series", () => {
  const svg = lineChartSvg("Trend", [1, 3, 2], ["a", "b", "c"]);
  assertEquals(svg.includes("<polygon"), true);
  assertEquals(svg.includes("<polyline"), true);
  assertEquals(svg.includes("Trend"), true);
});

Deno.test("renderHeatmapMarkdown renders grid, peak line and legend", () => {
  const events: Event[] = [
    {
      id: "1",
      ts: "2026-10-06T14:00:00Z",
      source: "feed",
      kind: "feed_post",
      actor: "alice",
      actorKind: "human",
      url: null,
      title: "one",
      detail: null,
    },
  ];
  const markdown = renderHeatmapMarkdown(buildHeatmap(events, "UTC"));
  assertEquals(markdown.includes("# Swamp Tide"), true);
  assertEquals(
    markdown.includes("The swamp bites hardest **Tue 14:00**"),
    true,
  );
  assertEquals(markdown.includes("Legend: · quiet, @ peak density"), true);
  assertEquals(markdown.includes("## Activity — hour of day"), true);
  assertEquals(markdown.includes("## Activity — day of week"), true);
  assertEquals(markdown.includes("## Activity — day of month"), true);
  assertEquals(markdown.includes("## Trajectory — events per day"), true);
  assertEquals(markdown.includes("## Peak slots"), true);
  // Header row and all seven day rows are present
  assertEquals(markdown.includes("     00 01 02"), true);
  assertEquals(markdown.split("\n").filter((l) => /^Sun /.test(l)).length, 1);
  assertEquals(markdown.split("\n").filter((l) => /^Sat /.test(l)).length, 1);
});

Deno.test("mergeEvents dedupes by id and keeps the newest timestamp", () => {
  const older = event({ id: "same", ts: "2026-10-27T10:00:00.000Z" });
  const newer = event({ id: "same", ts: "2026-10-28T10:00:00.000Z" });
  const other = event({ id: "other", ts: "2026-10-26T10:00:00.000Z" });
  const merged = mergeEvents([older, other], [newer]);
  assertEquals(merged.map((item) => item.id), ["same", "other"]);
  assertEquals(merged[0].ts, newer.ts);
});

Deno.test("runRecordsToEvents collapses outputs from one run into one event", () => {
  const records = [
    {
      createdAt: "2026-10-28T14:00:00.100Z",
      modelId: "model-1",
      modelName: "automation-census",
      modelType: "@maphew/automation-census",
      workflowName: "automation-census",
      workflowRunId: "run-1",
      ownerRef: "model-1",
      name: "census-current",
    },
    {
      createdAt: "2026-10-28T14:00:07.900Z",
      modelId: "model-1",
      modelName: "automation-census",
      modelType: "@maphew/automation-census",
      workflowName: "automation-census",
      workflowRunId: "run-1",
      ownerRef: "step-2",
      name: "report-current",
    },
    {
      createdAt: "2026-10-28T14:01:00.000Z",
      modelId: "model-2",
      modelName: "other",
      modelType: "@maphew/other",
      workflowName: "other-workflow",
      workflowRunId: "run-2",
      ownerRef: "model-2",
      name: "output",
    },
  ];
  const events = runRecordsToEvents(records, {
    since: "2026-10-01T00:00:00.000Z",
  });
  assertEquals(events.length, 2);
  assertEquals(events[0].source, "run");
  assertEquals(events[0].actor, "other");
  assertEquals(events[0].actorKind, "agent");
  assertEquals(events[0].kind, "workflow_run");
  assertEquals(events[1].actor, "automation-census");
});

Deno.test("runRecordsToEvents honours since and limit", () => {
  const records = [
    {
      createdAt: "2026-09-01T00:00:00.000Z",
      modelId: "old",
      modelName: "old",
    },
    {
      createdAt: "2026-10-20T00:00:00.000Z",
      modelId: "new-1",
      modelName: "new-1",
    },
    {
      createdAt: "2026-10-21T00:00:00.000Z",
      modelId: "new-2",
      modelName: "new-2",
    },
  ];
  const events = runRecordsToEvents(records, {
    since: "2026-10-01T00:00:00.000Z",
    limit: 1,
  });
  assertEquals(events.length, 1);
  assertEquals(events[0].ts, "2026-10-21T00:00:00.000Z");
});

Deno.test("runRecordsToEvents skips tide and its oracle workflow", () => {
  const records = [
    {
      createdAt: "2026-10-28T14:00:00.000Z",
      modelId: "tide",
      modelName: "tide",
      modelType: "@maphew/swamp-tide",
    },
    {
      createdAt: "2026-10-28T14:01:00.000Z",
      modelId: "oracle",
      modelName: "swamp-tide-oracle",
      modelType: "workflow",
      workflowName: "swamp-tide-oracle",
    },
    {
      createdAt: "2026-10-28T14:02:00.000Z",
      modelId: "other",
      modelName: "other",
      modelType: "@maphew/other",
    },
  ];
  const events = runRecordsToEvents(records, {
    since: "2026-10-01T00:00:00.000Z",
  });
  assertEquals(events.map((item) => item.actor), ["other"]);
});

Deno.test("runRecordsToEvents skips the oracle model type", () => {
  const events = runRecordsToEvents([
    {
      createdAt: "2026-10-28T14:00:00.000Z",
      modelId: "oracle",
      modelName: "oracle-model",
      modelType: "@maphew/swamp-tide-oracle",
    },
    {
      createdAt: "2026-10-28T14:01:00.000Z",
      modelId: "other",
      modelName: "other",
      modelType: "@maphew/other",
    },
  ], { since: "2026-10-01T00:00:00.000Z" });
  assertEquals(events.map((item) => item.actor), ["other"]);
});

Deno.test("runRecordsToEvents skips tide workflow-summary records by modelName", () => {
  const selfNames = [
    "tide",
    "swamp-tide",
    "@maphew/swamp-tide",
    "swamp-tide-oracle",
    "@maphew/swamp-tide-oracle",
  ];
  const records = [
    ...selfNames.map((modelName, index) => ({
      createdAt: `2026-10-28T14:0${index}:00.000Z`,
      modelId: `self-${index}`,
      modelName,
      modelType: "workflow",
      workflowName: "",
      workflowRunId: `workflow-run-${index}`,
    })),
    {
      createdAt: "2026-10-28T14:10:00.000Z",
      modelId: "other",
      modelName: "other-model",
      modelType: "@maphew/other",
    },
  ];
  const events = runRecordsToEvents(records, {
    since: "2026-10-01T00:00:00.000Z",
  });
  assertEquals(events.map((item) => item.actor), ["other-model"]);
});

Deno.test("runRecordsToEvents marks manual runs unknown rather than agent", () => {
  const events = runRecordsToEvents([
    {
      createdAt: "2026-10-28T14:00:00.000Z",
      modelId: "manual",
      modelName: "manual",
      modelType: "@maphew/manual",
    },
  ], { since: "2026-10-01T00:00:00.000Z" });
  assertEquals(events[0].actorKind, "unknown");
  assertEquals(events[0].kind, "method_run");
});

Deno.test("registryEntriesToEvents emits publish and update events", () => {
  const events = registryEntriesToEvents([
    {
      name: "@maphew/swamp-tide",
      latestVersion: "2026.10.15.4",
      createdAt: "2026-10-08T05:43:44.209Z",
      updatedAt: "2026-10-21T21:14:57.881Z",
      author: { username: "maphew" },
    },
  ], "https://swamp-club.com");
  assertEquals(events.length, 2);
  assertEquals(events.map((item) => item.kind).sort(), [
    "registry_publish",
    "registry_update",
  ]);
  assertEquals(events[0].actor, "maphew");
});

Deno.test("leaderboardFromApi normalizes rows and keeps the board total", () => {
  const board = leaderboardFromApi("today", {
    board: "today",
    total: 198,
    rows: [
      {
        rank: 1,
        username: "👻 ghost",
        score: 9,
        tier: { tierName: "Swamp Baby" },
      },
      { rank: 2, username: "maphew", streak: 41 },
    ],
  });
  assertEquals(board.board, "today");
  assertEquals(board.total, 198);
  assertEquals(board.rows.length, 2);
  assertEquals(board.rows[1].score, null);
  assertEquals(board.rows[1].streak, 41);
});

Deno.test("computePrimeTime scores the current slot and recommends posting", () => {
  const report = computePrimeTime([
    event(),
    event({ id: "feed:2", ts: "2026-10-21T14:00:00.000Z" }),
  ], {
    now: "2026-10-28T14:15:00.000Z",
    timezone: "UTC",
    horizonHours: 24,
  });
  assertEquals(report.totalEvents, 2);
  assertEquals(report.current.dayName, "Wed");
  assertEquals(report.current.hour, 14);
  assertEquals(report.current.startsAt, "2026-10-28T14:00:00.000Z");
  assertEquals(report.score, 100);
  assertEquals(report.verdict, "post now");
  assertEquals(report.confidence, "low");
  assertEquals(report.sources.feed, 2);
});

Deno.test("computePrimeTime reports a silent swamp with no events", () => {
  const report = computePrimeTime([], {
    now: "2026-10-28T14:15:00.000Z",
    timezone: "UTC",
  });
  assertEquals(report.totalEvents, 0);
  assertEquals(report.score, 0);
  assertEquals(report.verdict, "the swamp is quiet");
  assertEquals(report.confidence, "low");
  assertStringIncludes(report.summary, "No activity events yet");
});

Deno.test("renderPrimeTimeMarkdown includes verdict, sources and windows", () => {
  const report = computePrimeTime([event()], {
    now: "2026-10-28T14:15:00.000Z",
    timezone: "UTC",
  });
  const markdown = renderPrimeTimeMarkdown(report);
  assertStringIncludes(markdown, "# Swamp Tide — Prime Time");
  assertStringIncludes(markdown, "post now");
  assertStringIncludes(markdown, "| feed | 1 |");
  assertStringIncludes(markdown, "## Top candidate windows");
});

// ---------- rq21 regression tests ------------------------------------------

Deno.test("computePrimeTime horizonHours=168 never returns past startsAt", () => {
  const now = "2026-10-28T14:15:00.000Z";
  const events = [
    event({ ts: "2026-10-28T14:00:00.000Z" }),
    event({ id: "feed:2", ts: "2026-10-28T15:00:00.000Z" }),
  ];
  const report = computePrimeTime(events, {
    now,
    timezone: "UTC",
    horizonHours: 168,
  });
  assertEquals(report.current.startsAt, "2026-10-28T14:00:00.000Z");
  assertEquals(new Date(report.nextBest.startsAt).getTime() > new Date(now).getTime(), true);
  assertEquals(report.upcoming.length > 0, true);
  for (const slot of report.upcoming) {
    assertEquals(
      new Date(slot.startsAt).getTime() > new Date(now).getTime(),
      true,
      `${slot.dayName} ${slot.hour}:00 startsAt ${slot.startsAt} should be after ${now}`,
    );
  }
});

Deno.test("hourStartFor resolves both passes of a DST fall-back hour", () => {
  const first = hourStartFor(
    new Date("2026-11-01T05:15:00.000Z"),
    "America/New_York",
  );
  assertEquals(first.toISOString(), "2026-11-01T05:00:00.000Z");
  const second = hourStartFor(
    new Date("2026-11-01T06:15:00.000Z"),
    "America/New_York",
  );
  assertEquals(second.toISOString(), "2026-11-01T06:00:00.000Z");
});

Deno.test("nextOccurrenceAfter is strictly forward and handles DST fall-back", () => {
  const now = new Date("2026-11-01T05:30:00.000Z");
  // 06:00Z is the second 01:00 local hour (EST) and is strictly after now.
  assertEquals(
    nextOccurrenceAfter(now, 0, 1, "America/New_York").toISOString(),
    "2026-11-01T06:00:00.000Z",
  );
  // 07:00Z is 02:00 local; the old scanner could return the wrong hour.
  assertEquals(
    nextOccurrenceAfter(now, 0, 2, "America/New_York").toISOString(),
    "2026-11-01T07:00:00.000Z",
  );
  // In the second pass of 01:xx, the next 01:00 is next week.
  assertEquals(
    nextOccurrenceAfter(
      new Date("2026-11-01T06:30:00.000Z"),
      0,
      1,
      "America/New_York",
    ).toISOString(),
    "2026-11-08T06:00:00.000Z",
  );
});

Deno.test("computePrimeTime computes positive spanDays for ascending events", () => {
  const events: Event[] = [];
  const base = Date.UTC(2026, 9, 1, 14);
  for (let i = 0; i < 100; i++) {
    events.push(event({
      id: `run:${i}`,
      ts: new Date(base + i * 4 * 3_600_000).toISOString(),
      source: "run",
      kind: "workflow_run",
      actorKind: "agent",
    }));
  }
  const report = computePrimeTime(events, {
    now: new Date(base + 100 * 4 * 3_600_000).toISOString(),
    timezone: "UTC",
    horizonHours: 24,
  });
  assertEquals(report.totalEvents, 100);
  assertEquals(report.confidence, "high");
});

Deno.test("computePrimeTime excludes the current hour from nextBest and upcoming", () => {
  const now = "2026-10-28T14:15:00.000Z"; // Wed 14:00 UTC
  const events = [
    event({ id: "a", ts: "2026-10-28T14:00:00.000Z" }),
    event({ id: "b", ts: "2026-10-21T14:00:00.000Z" }),
    event({ id: "c", ts: "2026-10-28T15:00:00.000Z" }),
  ];
  const report = computePrimeTime(events, {
    now,
    timezone: "UTC",
    horizonHours: 48,
  });
  assertEquals(report.current.day, 3);
  assertEquals(report.current.hour, 14);
  assertEquals(report.nextBest.day === 3 && report.nextBest.hour === 14, false);
  assertEquals(
    report.upcoming.some((slot) => slot.day === 3 && slot.hour === 14),
    false,
  );
  assertEquals(report.upcoming.length > 0, true);
});

Deno.test("computePrimeTime names invalid timezone and now arguments", () => {
  assertThrows(
    () => computePrimeTime([], { now: "2026-10-28T14:15:00Z", timezone: "Bad/Zone" }),
    Error,
    "timezone",
  );
  assertThrows(
    () => computePrimeTime([], { now: "not-a-date", timezone: "UTC" }),
    Error,
    "now",
  );
});

// ---------- method / IO path tests -----------------------------------------

Deno.test("collect stores feed events and logs entry", async () => {
  const { ctx, resources, logs } = mockContext();
  const stub = makeFetch(() =>
    Promise.resolve(new Response(RSS_MULTI, { status: 200 }))
  );
  await withFetch(stub, async () => {
    const result = await model.methods.collect.execute({}, ctx);
    assertEquals(result.dataHandles.length, 1);
  });
  assertEquals(resources.length, 1);
  assertEquals(resources[0].spec, "events");
  assertEquals(resources[0].instance, "events-current");
  assertEquals((resources[0].data as { count: number }).count, 3);
  assertEquals(
    logs.some((log) => log.method === "info" && log.message.startsWith("collect:")),
    true,
  );
});

Deno.test("collect throws with status and URL on non-OK HTTP", async () => {
  const { ctx } = mockContext();
  const stub = makeFetch(() =>
    Promise.resolve(
      new Response("nope", {
        status: 503,
        statusText: "Service Unavailable",
      }),
    )
  );
  await withFetch(stub, async () => {
    await assertRejects(
      () => model.methods.collect.execute({}, ctx),
      Error,
      "https://swamp-club.com/feed.xml",
    );
  });
});

Deno.test("collect wraps transport failures with URL and cause", async () => {
  const { ctx } = mockContext();
  const stub = makeFetch(() => Promise.reject(new TypeError("network timeout")));
  await withFetch(stub, async () => {
    const error = await captureError(() => model.methods.collect.execute({}, ctx));
    assertStringIncludes(error.message, "https://swamp-club.com/feed.xml");
    assertStringIncludes(error.message, "network timeout");
  });
});

Deno.test("collect warns about dropped items with unparseable pubDate", async () => {
  const { ctx, resources, logs } = mockContext();
  const stub = makeFetch(() =>
    Promise.resolve(new Response(RSS_BAD_DATE, { status: 200 }))
  );
  await withFetch(stub, async () => {
    await model.methods.collect.execute({}, ctx);
  });
  assertEquals((resources[0].data as { count: number }).count, 1);
  assertEquals(
    logs.some((log) =>
      log.method === "warn" && log.message.includes("unparseable pubDate")
    ),
    true,
  );
});

Deno.test("collect warns when the feed returns zero items", async () => {
  const { ctx, logs } = mockContext();
  const stub = makeFetch(() =>
    Promise.resolve(new Response(RSS_EMPTY, { status: 200 }))
  );
  await withFetch(stub, async () => {
    await model.methods.collect.execute({}, ctx);
  });
  assertEquals(
    logs.some((log) =>
      log.method === "warn" && log.message.includes("no items")
    ),
    true,
  );
});

Deno.test("heatmap writes resource and report file", async () => {
  const { ctx, resources, files, logs } = mockContext();
  const result = await model.methods.heatmap.execute({
    events: [event()],
  }, ctx);
  assertEquals(result.dataHandles.length, 2);
  assertEquals(resources[0].spec, "heatmap");
  assertEquals(resources[0].instance, "heatmap-current");
  assertEquals(files[0].spec, "report");
  assertEquals(files[0].instance, "report-current");
  assertStringIncludes(files[0].text, "# Swamp Tide");
  assertEquals(
    logs.some((log) => log.method === "info" && log.message.startsWith("heatmap:")),
    true,
  );
});

Deno.test("heatmap rejects an invalid timezone and names timezone", async () => {
  const { ctx } = mockContext({
    globalArgs: { timezone: "Not/A_Timezone" },
  });
  const error = await captureError(() =>
    model.methods.heatmap.execute({ events: [] }, ctx)
  );
  assertStringIncludes(error.message, "timezone");
  assertStringIncludes(error.message, "Not/A_Timezone");
});

Deno.test("collectRunHistory excludes tide in the CEL predicate", async () => {
  const predicates: string[] = [];
  const now = new Date().toISOString();
  const { ctx, resources } = mockContext({
    queryData: (predicate) => {
      predicates.push(predicate);
      return Promise.resolve([
        {
          createdAt: now,
          modelId: "m1",
          modelName: "automation-census",
          modelType: "@maphew/automation-census",
          workflowName: "automation-census",
          workflowRunId: "run-1",
        },
        {
          createdAt: now,
          modelId: "tide",
          modelName: "tide",
          modelType: "@maphew/swamp-tide",
        },
      ]);
    },
  });
  const result = await model.methods.collectRunHistory.execute({
    excludeSelf: true,
  }, ctx);
  assertEquals(predicates.length, 1);
  assertStringIncludes(
    predicates[0],
    '&& modelType != "@maphew/swamp-tide" && modelType != "@maphew/swamp-tide-oracle"',
  );
  for (
    const name of [
      "tide",
      "swamp-tide",
      "@maphew/swamp-tide",
      "swamp-tide-oracle",
      "@maphew/swamp-tide-oracle",
    ]
  ) {
    assertStringIncludes(predicates[0], `&& modelName != "${name}"`);
  }
  assertEquals(resources[0].instance, "source-events-run-current");
  assertEquals((resources[0].data as { count: number }).count, 1);
  assertEquals(result.dataHandles.length, 1);
});

Deno.test("collectRunHistory omits the self-exclusion predicate when excludeSelf is false", async () => {
  const predicates: string[] = [];
  const { ctx } = mockContext({
    queryData: (predicate) => {
      predicates.push(predicate);
      return Promise.resolve([]);
    },
  });
  await model.methods.collectRunHistory.execute({ excludeSelf: false }, ctx);
  assertEquals(predicates.length, 1);
  assertEquals(predicates[0].includes("modelType !="), false);
});

Deno.test("collectRegistry names the URL when the request fails", async () => {
  const { ctx } = mockContext();
  const stub = makeFetch((url) => {
    assertStringIncludes(url, "/api/v1/extensions/search");
    return Promise.reject(new TypeError("connection refused"));
  });
  await withFetch(stub, async () => {
    const error = await captureError(() =>
      model.methods.collectRegistry.execute({}, ctx)
    );
    assertStringIncludes(error.message, "/api/v1/extensions/search");
    assertStringIncludes(error.message, "connection refused");
  });
});

Deno.test("collectRegistry wraps invalid JSON with URL and cause", async () => {
  const { ctx } = mockContext();
  const stub = makeFetch(() =>
    Promise.resolve(
      new Response("not json", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
  );
  await withFetch(stub, async () => {
    const error = await captureError(() =>
      model.methods.collectRegistry.execute({}, ctx)
    );
    assertStringIncludes(error.message, "/api/v1/extensions/search");
    assertStringIncludes(error.message, "Invalid JSON");
  });
});

Deno.test("collectActivity succeeds with a partial outage and warns", async () => {
  const { ctx, resources, logs } = mockContext({
    readModelData: (modelName, specName) => {
      if (modelName === "tide" && specName === "events") {
        return Promise.resolve([{
          name: "events-current",
          version: 1,
          attributes: { events: [event()] },
        }]);
      }
      return Promise.resolve([]);
    },
  });
  const stub = makeFetch(() => Promise.reject(new TypeError("registry down")));
  await withFetch(stub, async () => {
    const result = await model.methods.collectActivity.execute({
      includeFeed: true,
      includeRunHistory: false,
      includeRegistry: true,
      includeLeaderboard: false,
    }, ctx);
    assertEquals(result.dataHandles.length > 0, true);
  });
  const sources = resources.find((r) => r.instance === "sources-current");
  assertEquals(sources !== undefined, true);
  const statuses = (sources!.data as {
    sources: Array<{ name: string; ok: boolean }>;
  }).sources;
  assertEquals(statuses.find((s) => s.name === "feed")?.ok, true);
  assertEquals(statuses.find((s) => s.name === "registry")?.ok, false);
  const all = resources.find((r) => r.instance === "events-all-current");
  assertEquals((all!.data as { count: number }).count, 1);
  assertEquals(
    logs.some((log) =>
      log.method === "warn" && String(log.props?.source) === "registry"
    ),
    true,
  );
});

Deno.test("collectActivity total outage writes sources-current, throws, and preserves events-all-current", async () => {
  const { ctx, resources, logs } = mockContext({
    readModelData: () => Promise.reject(new Error("datastore unavailable")),
  });
  const stub = makeFetch(() => Promise.reject(new TypeError("network down")));
  await withFetch(stub, async () => {
    const error = await captureError(() =>
      model.methods.collectActivity.execute({
        includeFeed: true,
        includeRunHistory: false,
        includeRegistry: true,
        includeLeaderboard: false,
      }, ctx)
    );
    assertStringIncludes(error.message, "outage");
  });
  assertEquals(resources.some((r) => r.instance === "sources-current"), true);
  assertEquals(
    resources.some((r) => r.instance === "events-all-current"),
    false,
  );
  assertEquals(logs.some((log) => log.method === "warn"), true);
});

Deno.test("collectActivity throws when every enabled source fails", async () => {
  const { ctx, resources } = mockContext();
  const stub = makeFetch(() => Promise.reject(new TypeError("leaderboard down")));
  await withFetch(stub, async () => {
    const error = await captureError(() =>
      model.methods.collectActivity.execute({
        includeFeed: false,
        includeRunHistory: false,
        includeRegistry: false,
        includeLeaderboard: true,
      }, ctx)
    );
    assertStringIncludes(error.message, "all enabled sources failed");
  });
  assertEquals(resources.some((r) => r.instance === "sources-current"), true);
  assertEquals(
    resources.some((r) => r.instance === "events-all-current"),
    false,
  );
});

Deno.test("collectActivity skips events-all-current when feed is empty and event sources fail", async () => {
  const { ctx, resources, logs } = mockContext({
    readModelData: (modelName, specName) => {
      if (modelName === "tide" && specName === "events") {
        return Promise.resolve([{
          name: "events-current",
          version: 1,
          attributes: { events: [] },
        }]);
      }
      return Promise.resolve([]);
    },
  });
  const stub = makeFetch(() => Promise.reject(new TypeError("registry down")));
  await withFetch(stub, async () => {
    const result = await model.methods.collectActivity.execute({
      includeFeed: true,
      includeRunHistory: true,
      includeRegistry: true,
      includeLeaderboard: false,
    }, ctx);
    assertEquals(result.dataHandles.length > 0, true);
  });
  const sources = resources.find((r) => r.instance === "sources-current");
  const statuses = (sources!.data as {
    sources: Array<{ name: string; ok: boolean }>;
  }).sources;
  assertEquals(statuses.find((s) => s.name === "feed")?.ok, true);
  assertEquals(statuses.find((s) => s.name === "run")?.ok, false);
  assertEquals(statuses.find((s) => s.name === "registry")?.ok, false);
  assertEquals(
    resources.some((r) => r.instance === "events-all-current"),
    false,
  );
  assertEquals(
    logs.some((log) =>
      log.method === "warn" &&
      log.message.includes("skipping events-all-current")
    ),
    true,
  );
});

Deno.test("collectActivity skips events-all-current when only leaderboard is enabled", async () => {
  const { ctx, resources, logs } = mockContext();
  const stub = makeFetch((url) => {
    assertStringIncludes(url, "/api/v1/leaderboard/page");
    return Promise.resolve(
      new Response(JSON.stringify({
        board: "alltime",
        total: 1,
        rows: [{ rank: 1, username: "alice", score: 5 }],
      }), { status: 200 }),
    );
  });
  await withFetch(stub, async () => {
    const result = await model.methods.collectActivity.execute({
      includeFeed: false,
      includeRunHistory: false,
      includeRegistry: false,
      includeLeaderboard: true,
    }, ctx);
    assertEquals(result.dataHandles.length > 0, true);
  });
  assertEquals(
    resources.some((r) => r.instance === "leaderboard-current"),
    true,
  );
  assertEquals(
    resources.some((r) => r.instance === "events-all-current"),
    false,
  );
  assertEquals(
    logs.some((log) =>
      log.method === "warn" &&
      log.message.includes("skipping events-all-current")
    ),
    true,
  );
});

Deno.test("collectActivity skips events-all-current when all sources are disabled", async () => {
  const { ctx, resources, logs } = mockContext();
  const result = await model.methods.collectActivity.execute({
    includeFeed: false,
    includeRunHistory: false,
    includeRegistry: false,
    includeLeaderboard: false,
  }, ctx);
  assertEquals(result.dataHandles.length > 0, true);
  assertEquals(resources.some((r) => r.instance === "sources-current"), true);
  assertEquals(
    resources.some((r) => r.instance === "events-all-current"),
    false,
  );
  assertEquals(
    logs.some((log) =>
      log.method === "warn" &&
      log.message.includes("skipping events-all-current")
    ),
    true,
  );
});

Deno.test("rendered markdown escapes html and table pipes", () => {
  const report = computePrimeTime([], {
    now: "2026-10-28T14:15:00.000Z",
    timezone: "UTC",
    leaderboard: {
      collectedAt: "2026-10-28T14:15:00.000Z",
      boards: [{
        board: "today",
        total: 1,
        asOf: null,
        rows: [{
          rank: 1,
          username: "<script>alert(1)</script>",
          score: 5,
          streak: null,
          tier: "<img onerror=alert(1)>|bad",
          board: "today",
        }],
      }],
    },
  });
  const markdown = renderPrimeTimeMarkdown(report);
  assertEquals(markdown.includes("<script>"), false);
  assertEquals(markdown.includes("<img"), false);
  assertStringIncludes(markdown, "&lt;script&gt;alert(1)&lt;/script&gt;");
  assertStringIncludes(markdown, "&lt;img onerror=alert(1)&gt;&#124;bad");

  const heatmap = renderHeatmapMarkdown(
    buildHeatmap([event({ actor: "a|b<img onerror=x>" })], "UTC"),
  );
  assertEquals(heatmap.includes("<img"), false);
  assertStringIncludes(heatmap, "a&#124;b&lt;img onerror=x&gt;");
});

Deno.test("collectLeaderboard snapshots every requested board", async () => {
  const { ctx, resources, logs } = mockContext();
  const stub = makeFetch((url) => {
    const board = new URL(url).searchParams.get("board") ?? "";
    return Promise.resolve(
      new Response(JSON.stringify({
        board,
        total: 1,
        rows: [{ rank: 1, username: `user-${board}`, score: 10 }],
      }), { status: 200 }),
    );
  });
  await withFetch(stub, async () => {
    await model.methods.collectLeaderboard.execute({
      boards: ["alltime", "week"],
    }, ctx);
  });
  const snapshot = resources.find((r) =>
    r.instance === "leaderboard-current"
  );
  assertEquals(snapshot !== undefined, true);
  const boards = (snapshot!.data as {
    boards: Array<{ board: string; rows: Array<{ username: string }> }>;
  }).boards;
  assertEquals(boards.map((board) => board.board), ["alltime", "week"]);
  assertEquals(boards[0].rows[0].username, "user-alltime");
  assertEquals(
    logs.some((log) =>
      log.method === "info" && log.message.startsWith("collectLeaderboard:")
    ),
    true,
  );
});

Deno.test("collectLeaderboard discards a partial multi-board snapshot on failure", async () => {
  const { ctx, resources } = mockContext();
  const stub = makeFetch((url) => {
    const board = new URL(url).searchParams.get("board");
    if (board === "week") {
      return Promise.resolve(
        new Response("boom", {
          status: 500,
          statusText: "Internal Server Error",
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({
        board,
        total: 1,
        rows: [{ rank: 1, username: "alice" }],
      }), { status: 200 }),
    );
  });
  await withFetch(stub, async () => {
    const error = await captureError(() =>
      model.methods.collectLeaderboard.execute({
        boards: ["alltime", "week"],
      }, ctx)
    );
    assertStringIncludes(error.message, "500");
  });
  assertEquals(resources.length, 0);
  assertEquals(
    resources.some((r) => r.instance === "leaderboard-current"),
    false,
  );
});

Deno.test("primeTime prefers events-all-current over events-current", async () => {
  const { ctx, resources, logs } = mockContext({
    readModelData: (_modelName, specName) => {
      if (specName === "events") {
        return Promise.resolve([
          {
            name: "events-current",
            version: 5,
            attributes: { events: [event({ id: "feed-only" })] },
          },
          {
            name: "events-all-current",
            version: 3,
            attributes: {
              events: [
                event({ id: "all-1" }),
                event({ id: "all-2" }),
                event({ id: "all-3" }),
              ],
            },
          },
        ]);
      }
      return Promise.resolve([]);
    },
  });
  await model.methods.primeTime.execute({
    now: "2026-10-28T14:15:00.000Z",
  }, ctx);
  const prime = resources.find((r) => r.instance === "prime-current");
  assertEquals((prime!.data as { totalEvents: number }).totalEvents, 3);
  assertEquals(
    logs.some((log) => log.message.includes("falling back")),
    false,
  );
});

Deno.test("primeTime rejects an invalid now argument at method level", async () => {
  const { ctx } = mockContext();
  const error = await captureError(() =>
    model.methods.primeTime.execute({ now: "not-a-date" }, ctx)
  );
  assertStringIncludes(error.message, "now");
  assertStringIncludes(error.message, "not-a-date");
});

Deno.test("primeTime wraps readModelData failures with method and resource context", async () => {
  const { ctx } = mockContext({
    readModelData: () => Promise.reject(new Error("datastore offline")),
  });
  const error = await captureError(() =>
    model.methods.primeTime.execute({
      now: "2026-10-28T14:15:00.000Z",
    }, ctx)
  );
  assertStringIncludes(error.message, "primeTime");
  assertStringIncludes(error.message, "events");
  assertStringIncludes(error.message, "datastore offline");
});

Deno.test("collectRunHistory throws a clear error when queryData is absent", async () => {
  const { ctx } = mockContext();
  const error = await captureError(() =>
    model.methods.collectRunHistory.execute({}, ctx)
  );
  assertStringIncludes(error.message, "queryData");
  assertStringIncludes(error.message, "unavailable");
});

Deno.test("primeTime falls back to events-current with a warning", async () => {
  const { ctx, resources, files, logs } = mockContext({
    readModelData: (modelName, specName) => {
      if (modelName === "tide" && specName === "events") {
        return Promise.resolve([{
          name: "events-current",
          version: 2,
          attributes: { events: [event()] },
        }]);
      }
      return Promise.resolve([]);
    },
  });
  const result = await model.methods.primeTime.execute({
    now: "2026-10-28T14:15:00.000Z",
  }, ctx);
  assertEquals(result.dataHandles.length, 2);
  const prime = resources.find((r) => r.instance === "prime-current");
  assertEquals(prime !== undefined, true);
  assertEquals((prime!.data as { totalEvents: number }).totalEvents, 1);
  assertEquals(
    files.some((file) => file.instance === "report-prime-current"),
    true,
  );
  assertEquals(
    logs.some((log) =>
      log.method === "warn" && log.message.includes("falling back")
    ),
    true,
  );
  assertEquals(
    logs.some((log) =>
      log.method === "info" && log.message.startsWith("primeTime:")
    ),
    true,
  );
});
