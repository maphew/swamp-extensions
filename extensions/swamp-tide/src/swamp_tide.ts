/**
 * Swamp tide model.
 *
 * Trolls the Swamp Club activity logs to find when people (and their
 * agents) are participating: a 7x24 heatmap of event density over the
 * club feed plus run-history, registry, and leaderboard sources, with
 * peak-slot detection, a prime-time oracle, and markdown tide reports.
 *
 * Methods:
 *   - `collect`            harvest the club feed RSS into normalized events
 *   - `heatmap`            bucket events by day-of-week and hour
 *   - `collectRunHistory`  turn this repo's versioned data writes into run events
 *   - `collectRegistry`    turn registry publishes/updates into events
 *   - `collectLeaderboard` snapshot the public leaderboard boards
 *   - `collectActivity`    merge feed + run + registry events into one stream
 *   - `primeTime`          answer "is now a good time to post?" from the merged
 *                          stream, with confidence, human/agent split, and the
 *                          next best windows
 *
 * @module
 */

import { XMLParser } from "npm:fast-xml-parser@5.12.2";
import { z } from "npm:zod@4";

// ---------- schemas ---------------------------------------------------------

const EventSchema = z.object({
  id: z.string().describe("Stable event id (feed guid or link)"),
  ts: z.string().describe("ISO-8601 event timestamp in UTC"),
  source: z.string().describe(
    "Activity log this event came from (e.g. feed, run, registry)",
  ),
  kind: z.string().describe("Event kind, e.g. feed_post or run"),
  actor: z.string().describe("Who (or what) produced the event"),
  actorKind: z.enum(["human", "agent", "unknown"]).describe(
    "Participation class: person, automated agent, or undetermined",
  ),
  url: z.string().nullable().describe("Link back to the source item"),
  title: z.string().describe("Short human-readable summary"),
  detail: z.string().nullable().describe("Longer text, HTML stripped"),
});

const EventsReportSchema = z.object({
  collectedAt: z.string().describe("ISO-8601 collection time"),
  feedUrl: z.string().describe("Feed the events were harvested from"),
  count: z.number().int(),
  events: z.array(EventSchema),
});

const SourceEventsSchema = z.object({
  collectedAt: z.string(),
  source: z.string(),
  url: z.string(),
  count: z.number().int(),
  events: z.array(EventSchema),
});
export type SourceEvents = z.infer<typeof SourceEventsSchema>;

const SourceStatusSchema = z.object({
  name: z.string(),
  url: z.string(),
  ok: z.boolean(),
  count: z.number().int(),
  error: z.string().nullable(),
});
type SourceStatus = z.infer<typeof SourceStatusSchema>;

const SourcesReportSchema = z.object({
  collectedAt: z.string(),
  count: z.number().int(),
  sources: z.array(SourceStatusSchema),
});
export type SourcesReport = z.infer<typeof SourcesReportSchema>;

const LeaderboardRowSchema = z.object({
  rank: z.number().int(),
  username: z.string(),
  score: z.number().nullable(),
  streak: z.number().nullable(),
  tier: z.string().nullable(),
  board: z.string().optional(),
});
export type LeaderboardRow = z.infer<typeof LeaderboardRowSchema>;

const LeaderboardBoardSchema = z.object({
  board: z.string(),
  total: z.number().int(),
  asOf: z.string().nullable(),
  rows: z.array(LeaderboardRowSchema),
});
type LeaderboardBoard = z.infer<typeof LeaderboardBoardSchema>;

const LeaderboardSchema = z.object({
  collectedAt: z.string(),
  boards: z.array(LeaderboardBoardSchema),
});
export type LeaderboardSnapshot = z.infer<typeof LeaderboardSchema>;

const SlotSchema = z.object({
  day: z.number().int().min(0).max(6),
  dayName: z.string(),
  hour: z.number().int().min(0).max(23),
  count: z.number().int(),
  human: z.number().int(),
  agent: z.number().int(),
  score: z.number().describe("0..100 relative density for this slot"),
  startsAt: z.string().describe(
    "ISO-8601 UTC slot boundary: the start of the current hour for the current slot, or the next future occurrence for upcoming slots",
  ),
});
type Slot = z.infer<typeof SlotSchema>;

const PrimeTimeSchema = z.object({
  asOf: z.string(),
  timezone: z.string(),
  horizonHours: z.number().int(),
  totalEvents: z.number().int(),
  weightedEvents: z.number().describe(
    "Recency- and source-weighted event mass",
  ),
  confidence: z.enum(["low", "medium", "high"]),
  verdict: z.string(),
  score: z.number().describe("0..100 current-slot score"),
  summary: z.string(),
  advice: z.string(),
  humanShare: z.number().describe("Share of events with a human actor"),
  agentShare: z.number().describe("Share of events with an agent actor"),
  sources: z.record(z.string(), z.number().int()),
  current: SlotSchema,
  nextBest: SlotSchema,
  upcoming: z.array(SlotSchema),
  leaderboard: z.array(LeaderboardRowSchema).describe(
    "A short cross-board leaderboard pulse, best rank first",
  ),
});
export type PrimeTimeReport = z.infer<typeof PrimeTimeSchema>;

const HeatmapCellSchema = z.object({
  day: z.number().int().min(0).max(6).describe(
    "0=Sunday .. 6=Saturday, in the report timezone",
  ),
  dayName: z.string().describe("Three-letter day name"),
  hour: z.number().int().min(0).max(23),
  count: z.number().int(),
  actors: z.array(z.string()).describe("Distinct actors active in this slot"),
  sourceCounts: z.record(z.string(), z.number()).describe(
    "Events per source in this slot",
  ),
});
type HeatmapCell = z.infer<typeof HeatmapCellSchema>;

const DailyCountSchema = z.object({
  day: z.string().describe("Calendar day, YYYY-MM-DD, in the report timezone"),
  count: z.number().int(),
});
type DailyCount = z.infer<typeof DailyCountSchema>;

const ProfilesSchema = z.object({
  hourly: z.array(z.number().int()).length(24).describe(
    "Events per hour of day, 00:00..23:00",
  ),
  weekday: z.array(z.number().int()).length(7).describe(
    "Events per weekday, Sunday..Saturday",
  ),
  month: z.array(z.number().int()).length(31).describe(
    "Events per day of month, 1..31",
  ),
  daily: z.array(DailyCountSchema).describe(
    "Events per calendar day, chronological",
  ),
});
/** Chart profiles: hourly, weekday, day-of-month and daily trajectory. */
export type Profiles = z.infer<typeof ProfilesSchema>;

const HeatmapReportSchema = z.object({
  generatedAt: z.string(),
  timezone: z.string().describe("IANA timezone the buckets were computed in"),
  from: z.string().nullable().describe("Earliest event timestamp"),
  to: z.string().nullable().describe("Latest event timestamp"),
  totalEvents: z.number().int(),
  uniqueActors: z.number().int(),
  cells: z.array(HeatmapCellSchema).describe("All 168 day/hour slots"),
  peaks: z.array(HeatmapCellSchema).describe("Top 3 busiest slots"),
  profiles: ProfilesSchema.describe(
    "Hour-of-day, weekday, day-of-month and daily-trajectory profiles",
  ),
});
type HeatmapReport = z.infer<typeof HeatmapReportSchema>;

const GlobalArgsSchema = z.object({
  feedUrl: z.string().url().default("https://swamp-club.com/feed.xml").describe(
    "Club activity feed RSS to troll",
  ),
  timezone: z.string().default("UTC").describe(
    "IANA timezone for the heatmap buckets",
  ),
  source: z.string().default("feed").describe(
    "Source label recorded on collected events",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const HeatmapArgumentsSchema = z.object({
  events: z.array(EventSchema).describe(
    'Events to bucket; wire from the collect step via data.latest(tideModel, "events-current").attributes.events',
  ),
});

const RunHistoryArgsSchema = z.object({
  sinceDays: z.number().int().min(1).max(365).default(30).describe(
    "How many days of run history to collect",
  ),
  limit: z.number().int().min(1).max(20_000).default(5_000).describe(
    "Maximum run events to emit",
  ),
  excludeSelf: z.boolean().default(true).describe(
    "Exclude tide's own runs so the oracle does not feed on itself",
  ),
});
type RunHistoryArgs = z.infer<typeof RunHistoryArgsSchema>;

const RegistryArgsSchema = z.object({
  query: z.string().default("").describe(
    "Registry search query; empty lists recent",
  ),
  registryUrl: z.string().url().default("https://swamp-club.com"),
  sort: z.enum(["relevance", "new", "updated", "name"]).default("new"),
  pages: z.number().int().min(1).max(10).default(2),
  perPage: z.number().int().min(1).max(100).default(50),
  timeoutMs: z.number().int().min(100).max(120_000).default(15_000),
});

const LeaderboardArgsSchema = z.object({
  boards: z.array(z.string()).max(20).default([
    "alltime",
    "week",
    "today",
    "streaks",
  ]),
  registryUrl: z.string().url().default("https://swamp-club.com"),
  perPage: z.number().int().min(1).max(100).default(10),
  timeoutMs: z.number().int().min(100).max(120_000).default(15_000),
});

const ActivityArgsSchema = z.object({
  sinceDays: z.number().int().min(1).max(365).default(30),
  limit: z.number().int().min(1).max(20_000).default(5_000),
  includeFeed: z.boolean().default(true).describe(
    "Merge the latest club-feed events collected by the base tide method",
  ),
  includeRunHistory: z.boolean().default(true),
  includeRegistry: z.boolean().default(true),
  includeLeaderboard: z.boolean().default(true),
  registryQuery: z.string().default(""),
  registryPages: z.number().int().min(1).max(10).default(2),
  registryPerPage: z.number().int().min(1).max(100).default(50),
  leaderboardBoards: z.array(z.string()).max(20).default([
    "alltime",
    "week",
    "today",
    "streaks",
  ]),
  leaderboardPerPage: z.number().int().min(1).max(100).default(10),
  registryUrl: z.string().url().default("https://swamp-club.com"),
  timeoutMs: z.number().int().min(100).max(120_000).default(15_000),
});

const PrimeTimeArgsSchema = z.object({
  events: z.array(EventSchema).optional().describe(
    "Events to assess; when omitted, the latest merged or feed events are used",
  ),
  now: z.string().optional().describe(
    "Assessment instant (ISO-8601); defaults to the current time",
  ),
  horizonHours: z.number().int().min(1).max(168).default(48).describe(
    "How far ahead to look for the next good window",
  ),
  halfLifeDays: z.number().min(1).max(365).default(14).describe(
    "Recency half-life for weighting older events",
  ),
});

// ---------- API / query shapes ----------------------------------------------

/** One row returned by `context.queryData` (only the fields this module uses). */
export interface QueryRecord {
  name?: string;
  version?: number;
  createdAt?: string | Date;
  modelId?: string;
  modelName?: string;
  modelType?: string;
  workflowName?: string;
  workflowRunId?: string;
  jobName?: string;
  stepName?: string;
  ownerRef?: string;
  specName?: string;
  tags?: Record<string, string>;
}

export interface RegistryExtension {
  name: string;
  latestVersion?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  author?: { username?: string | null } | null;
}

export interface RegistryResponse {
  extensions?: RegistryExtension[];
  meta?: { page?: number; perPage?: number; total?: number };
}

export interface LeaderboardApiRow {
  rank?: number;
  username?: string;
  score?: number | null;
  streak?: number | null;
  tier?: { tierName?: string | null } | null;
}

export interface LeaderboardApiResponse {
  board?: string;
  page?: number;
  perPage?: number;
  total?: number;
  asOf?: string | null;
  rows?: LeaderboardApiRow[];
}

// ---------- types -----------------------------------------------------------

/** Normalized activity-log event, the common currency across sources. */
export type Event = z.infer<typeof EventSchema>;

type RawFeedItem = {
  title?: unknown;
  link?: unknown;
  guid?: unknown;
  "dc:creator"?: unknown;
  pubDate?: unknown;
  description?: unknown;
};

interface DataRecord extends QueryRecord {
  attributes?: Record<string, unknown>;
}

export type ModelContext = {
  globalArgs: Record<string, unknown>;
  definition?: { name?: string };
  queryData?: (predicate: string, select?: string) => Promise<unknown[]>;
  readModelData?: (
    modelName: string,
    specName?: string,
  ) => Promise<DataRecord[]>;
  writeResource: (
    spec: string,
    instance: string,
    data: unknown,
  ) => Promise<{ name: string }>;
  createFileWriter: (spec: string, instance: string) => {
    writeText: (text: string) => Promise<{ name: string }>;
  };
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warn: (msg: string, props?: Record<string, unknown>) => void;
  };
};

// ---------- helpers ---------------------------------------------------------

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const QUARTER_MS = 15 * 60_000;
const DENSITY_SCALE = " .:-=+*#%@";
const HTML_TAG_RE = /<[^>]+>/g;

const SOURCE_WEIGHT: Record<string, number> = {
  feed: 1,
  run: 0.65,
  registry: 0.8,
  leaderboard: 0,
};
const ACTOR_WEIGHT = { human: 1, agent: 0.75, unknown: 0.5 } as const;
const SELF_MODEL_NAMES = new Set([
  "tide",
  "swamp-tide",
  "@maphew/swamp-tide",
  "swamp-tide-oracle",
  "@maphew/swamp-tide-oracle",
]);

const parser = new XMLParser({
  ignoreAttributes: true,
  isArray: (name: string) => name === "item",
});

/** Parse an RSS 2.0 document into its raw <item> entries. */
export function parseFeedItems(xml: string): RawFeedItem[] {
  const doc = parser.parse(xml) as {
    rss?: { channel?: { item?: RawFeedItem | RawFeedItem[] } };
  };
  const items = doc?.rss?.channel?.item;
  if (!items) return [];
  return Array.isArray(items) ? items : [items];
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Normalize one feed item into the common event shape. Feed posts are
 * written by operatives, so actorKind is "human"; run-history and
 * registry sources set "agent" when the actor is automated.
 * Returns null when the item carries no parseable timestamp.
 */
export function feedItemToEvent(
  item: RawFeedItem,
  source: string,
): Event | null {
  const date = new Date(asString(item.pubDate));
  if (Number.isNaN(date.getTime())) return null;
  const title = asString(item.title) || "(untitled)";
  const guid = asString(item.guid);
  const link = asString(item.link);
  const detail = asString(item.description)
    .replace(HTML_TAG_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  return {
    id: guid || link || `${source}:${title}`,
    ts: date.toISOString(),
    source,
    kind: "feed_post",
    actor: asString(item["dc:creator"]) || "unknown",
    actorKind: "human",
    url: link || null,
    title,
    detail: detail || null,
  };
}

function asIso(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toValidDate(value: Date | string, name: string): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(
      `Invalid ${name} argument: "${
        String(value)
      }" is not a parseable date or ISO-8601 timestamp`,
    );
  }
  return date;
}

const BUCKET_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function bucketFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = BUCKET_FORMATTERS.get(timezone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      });
    } catch (error) {
      throw new Error(
        `Invalid timezone argument: "${timezone}" is not a supported IANA timezone (${
          error instanceof Error ? error.message : String(error)
        })`,
      );
    }
    BUCKET_FORMATTERS.set(timezone, formatter);
  }
  return formatter;
}

type LocalParts = {
  year: number;
  month: number;
  dayOfMonth: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

function localParts(date: Date, timezone: string): LocalParts {
  let year = 0;
  let month = 0;
  let dayOfMonth = 0;
  let day = -1;
  let hour = -1;
  let minute = -1;
  let second = -1;
  for (const part of bucketFormatter(timezone).formatToParts(date)) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") dayOfMonth = Number(part.value);
    else if (part.type === "weekday") day = DAY_INDEX[part.value] ?? -1;
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  return { year, month, dayOfMonth, day, hour, minute, second };
}

function bucketPartsDetailed(
  ts: string,
  timezone: string,
): { day: number; hour: number; minute: number } {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) {
    return { day: -1, hour: -1, minute: -1 };
  }
  const parts = localParts(date, timezone);
  return { day: parts.day, hour: parts.hour, minute: parts.minute };
}

/** Day-of-week (0=Sun) and hour for a timestamp in an IANA timezone. */
export function bucketParts(
  ts: string,
  timezone: string,
): { day: number; hour: number } {
  const { day, hour } = bucketPartsDetailed(ts, timezone);
  return { day, hour };
}

const CALENDAR_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function calendarFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = CALENDAR_FORMATTERS.get(timezone);
  if (!formatter) {
    bucketFormatter(timezone);
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    CALENDAR_FORMATTERS.set(timezone, formatter);
  }
  return formatter;
}

/** Calendar day (YYYY-MM-DD) of a timestamp in the report timezone. */
export function calendarDay(ts: string, timezone: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  return calendarFormatter(timezone).format(date);
}

/**
 * Bucket events into the full 7x24 grid. Unbucketable events (bad
 * timestamps, unknown timezones) are skipped; every cell exists even
 * when empty so the grid always renders.
 */
export function buildHeatmap(
  events: Event[],
  timezone: string,
): HeatmapReport {
  bucketFormatter(timezone);
  const slots = new Map<string, HeatmapCell>();
  const actors = new Set<string>();
  let from: string | null = null;
  let to: string | null = null;
  let total = 0;

  for (const event of events) {
    const { day, hour } = bucketParts(event.ts, timezone);
    if (day < 0 || hour < 0) continue;
    total++;
    actors.add(event.actor);
    if (from === null || event.ts < from) from = event.ts;
    if (to === null || event.ts > to) to = event.ts;

    const key = `${day}-${hour}`;
    const existing = slots.get(key);
    if (existing) {
      existing.count += 1;
      if (!existing.actors.includes(event.actor)) {
        existing.actors.push(event.actor);
      }
      existing.sourceCounts[event.source] =
        (existing.sourceCounts[event.source] ?? 0) + 1;
    } else {
      slots.set(key, {
        day,
        dayName: DAY_NAMES[day],
        hour,
        count: 1,
        actors: [event.actor],
        sourceCounts: { [event.source]: 1 },
      });
    }
  }

  const cells: HeatmapCell[] = [];
  for (let day = 0; day < 7; day++) {
    for (let hour = 0; hour < 24; hour++) {
      const slot = slots.get(`${day}-${hour}`);
      cells.push(
        slot ?? {
          day,
          dayName: DAY_NAMES[day],
          hour,
          count: 0,
          actors: [],
          sourceCounts: {},
        },
      );
    }
  }

  const peaks = [...cells]
    .sort((a, b) => b.count - a.count || a.day - b.day || a.hour - b.hour)
    .slice(0, 3);

  return {
    generatedAt: new Date().toISOString(),
    timezone,
    from,
    to,
    totalEvents: total,
    uniqueActors: actors.size,
    cells,
    peaks,
    profiles: buildProfiles(events, timezone),
  };
}

/**
 * Aggregate events into the chart profiles: events per hour of
 * day, per weekday, per day of month, and a chronological
 * per-day trajectory. All buckets are computed in the report
 * timezone; empty buckets stay zero so charts always render.
 */
export function buildProfiles(
  events: Event[],
  timezone: string,
): Profiles {
  bucketFormatter(timezone);
  const hourly = new Array<number>(24).fill(0);
  const weekday = new Array<number>(7).fill(0);
  const month = new Array<number>(31).fill(0);
  const dailyMap = new Map<string, number>();

  for (const event of events) {
    const { day, hour } = bucketParts(event.ts, timezone);
    if (day < 0 || hour < 0) continue;
    hourly[hour] += 1;
    weekday[day] += 1;

    const key = calendarDay(event.ts, timezone);
    if (!key) continue;
    const dayOfMonth = Number(key.slice(8, 10));
    if (dayOfMonth >= 1 && dayOfMonth <= 31) month[dayOfMonth - 1] += 1;
    dailyMap.set(key, (dailyMap.get(key) ?? 0) + 1);
  }

  const daily = [...dailyMap.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([day, count]) => ({ day, count }));

  return { hourly, weekday, month, daily };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Escape text for use inside a Markdown table cell or inline prose. */
function escapeMarkdown(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "&#124;");
}

/** Label step so at most ~12 axis labels fit under the bars. */
function labelStep(count: number): number {
  return Math.max(1, Math.ceil(count / 12));
}

/**
 * Render a bar chart as a self-contained inline SVG, styled
 * after the club device Activity chart: one bar per bucket,
 * the peak bar darker, dashed gridlines, sparse axis labels.
 */
export function barChartSvg(
  title: string,
  values: number[],
  labels: string[],
): string {
  const width = 720;
  const height = 180;
  const padTop = 30;
  const padBottom = 24;
  const padX = 10;
  const chartW = width - padX * 2;
  const chartH = height - padTop - padBottom;
  const max = Math.max(1, ...values);
  const peak = Math.max(0, ...values);
  const n = values.length;
  const slot = chartW / n;
  const barW = Math.max(2, slot * 0.72);
  const step = labelStep(n);

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${
      escapeXml(title)
    }">`,
    `<text x="${padX}" y="18" font-family="monospace" font-size="14">${
      escapeXml(title)
    }</text>`,
  ];
  for (let g = 1; g <= 3; g++) {
    const y = padTop + chartH - (chartH * g) / 3;
    parts.push(
      `<line x1="${padX}" y1="${y.toFixed(1)}" x2="${width - padX}" y2="${
        y.toFixed(1)
      }" stroke="currentColor" stroke-opacity="0.15" stroke-dasharray="2 3"/>`,
    );
  }
  for (let i = 0; i < n; i++) {
    const h = values[i] <= 0 ? 0 : Math.max(2, (values[i] / max) * chartH);
    const x = padX + i * slot + (slot - barW) / 2;
    const y = padTop + chartH - h;
    const fill = values[i] === peak && peak > 0 ? "#0e7a4d" : "#3aa675";
    parts.push(
      `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${
        barW.toFixed(1)
      }" height="${h.toFixed(1)}" rx="1" fill="${fill}"/>`,
    );
    if (i % step === 0) {
      parts.push(
        `<text x="${(padX + i * slot + slot / 2).toFixed(1)}" y="${
          height - 6
        }" font-family="monospace" font-size="10" text-anchor="middle" fill="currentColor">${
          escapeXml(labels[i] ?? "")
        }</text>`,
      );
    }
  }
  parts.push("</svg>");
  return parts.join("\n");
}

/**
 * Render a chronological line/area chart as a self-contained
 * inline SVG, styled after the club device Trajectory chart.
 */
export function lineChartSvg(
  title: string,
  points: number[],
  labels: string[],
): string {
  const width = 720;
  const height = 180;
  const padTop = 30;
  const padBottom = 24;
  const padX = 10;
  const chartW = width - padX * 2;
  const chartH = height - padTop - padBottom;
  const max = Math.max(1, ...points);
  const n = points.length;

  const xAt = (i: number): number =>
    n <= 1 ? padX + chartW / 2 : padX + (i / (n - 1)) * chartW;
  const yAt = (v: number): number => padTop + chartH - (v / max) * chartH;

  const coords = points.map((v, i) =>
    `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`
  );
  const area = `${padX},${padTop + chartH} ${coords.join(" ")} ${
    padX + chartW
  },${padTop + chartH}`;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${
      escapeXml(title)
    }">`,
    `<text x="${padX}" y="18" font-family="monospace" font-size="14">${
      escapeXml(title)
    }</text>`,
  ];
  for (let g = 1; g <= 3; g++) {
    const y = padTop + chartH - (chartH * g) / 3;
    parts.push(
      `<line x1="${padX}" y1="${y.toFixed(1)}" x2="${width - padX}" y2="${
        y.toFixed(1)
      }" stroke="currentColor" stroke-opacity="0.15" stroke-dasharray="2 3"/>`,
    );
  }
  parts.push(`<polygon points="${area}" fill="#3aa675" fill-opacity="0.18"/>`);
  parts.push(
    `<polyline points="${
      coords.join(" ")
    }" fill="none" stroke="#0e7a4d" stroke-width="2"/>`,
  );
  const shown = n <= 1 ? [0] : [0, Math.floor((n - 1) / 2), n - 1];
  for (const i of shown) {
    parts.push(
      `<text x="${xAt(i).toFixed(1)}" y="${
        height - 6
      }" font-family="monospace" font-size="10" text-anchor="middle" fill="currentColor">${
        escapeXml(labels[i] ?? "")
      }</text>`,
    );
  }
  parts.push("</svg>");
  return parts.join("\n");
}

/** Render the heatmap report as markdown with an ASCII density grid. */
export function renderHeatmapMarkdown(report: HeatmapReport): string {
  const lines: string[] = [];
  lines.push("# Swamp Tide");
  lines.push("");
  lines.push(`- Timezone: \`${report.timezone}\``);
  lines.push(
    `- Events: ${report.totalEvents} from ${report.uniqueActors} actor(s)`,
  );
  if (report.from && report.to) {
    lines.push(`- Window: ${report.from} → ${report.to}`);
  }
  lines.push("");

  const peak = report.peaks[0];
  if (peak && peak.count > 0) {
    lines.push(
      `The swamp bites hardest **${peak.dayName} ${pad2(peak.hour)}:00** ` +
        `(${report.timezone}) — ${peak.count} event(s), ` +
        `${peak.actors.map(escapeMarkdown).join(", ")}.`,
    );
  } else {
    lines.push("The swamp is silent: no events in this window.");
  }
  lines.push("");

  const max = Math.max(1, ...report.cells.map((c) => c.count));
  const glyph = (count: number): string =>
    count <= 0 ? "·" : DENSITY_SCALE[
      Math.min(
        DENSITY_SCALE.length - 1,
        Math.ceil((count / max) * (DENSITY_SCALE.length - 1)),
      )
    ];

  const header = "     " +
    Array.from({ length: 24 }, (_, h) => pad2(h)).join(" ");
  lines.push(header);
  for (let day = 0; day < 7; day++) {
    const row = report.cells.slice(day * 24, day * 24 + 24);
    lines.push(
      `${DAY_NAMES[day].padEnd(4)} ` +
        row.map((c) => ` ${glyph(c.count)} `).join(""),
    );
  }
  lines.push("");
  lines.push("Legend: · quiet, @ peak density");
  lines.push("");

  const p = report.profiles;
  lines.push("## Activity — hour of day");
  lines.push("");
  lines.push(
    barChartSvg(
      "Events by hour of day",
      p.hourly,
      Array.from({ length: 24 }, (_, h) => pad2(h)),
    ),
  );
  lines.push("");

  lines.push("## Activity — day of week");
  lines.push("");
  lines.push(barChartSvg("Events by weekday", p.weekday, DAY_NAMES));
  lines.push("");

  lines.push("## Activity — day of month");
  lines.push("");
  lines.push(
    barChartSvg(
      "Events by day of month",
      p.month,
      Array.from({ length: 31 }, (_, d) => String(d + 1)),
    ),
  );
  lines.push("");

  lines.push("## Trajectory — events per day");
  lines.push("");
  lines.push(
    lineChartSvg(
      "Events per day",
      p.daily.map((d) => d.count),
      p.daily.map((d) => d.day),
    ),
  );
  lines.push("");

  lines.push("## Peak slots");
  lines.push("");
  const live = report.peaks.filter((p) => p.count > 0);
  if (live.length === 0) {
    lines.push("No activity recorded.");
  } else {
    for (const p of live) {
      lines.push(
        `- ${p.dayName} ${pad2(p.hour)}:00 — ${p.count} event(s) · ${
          p.actors.map(escapeMarkdown).join(", ")
        }`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

/** Deduplicate events by id, keeping the newest timestamp. */
export function mergeEvents(...groups: Event[][]): Event[] {
  const byId = new Map<string, Event>();
  for (const group of groups) {
    for (const event of group) {
      const existing = byId.get(event.id);
      if (!existing || event.ts > existing.ts) byId.set(event.id, event);
    }
  }
  return [...byId.values()].sort((a, b) => b.ts.localeCompare(a.ts));
}

/**
 * Map swamp data records to one event per method/workflow run.
 *
 * Data records are written once per output, so several records share a run.
 * Grouping by model and truncated timestamp collapses those writes without
 * losing distinct runs.
 */
export function runRecordsToEvents(
  records: QueryRecord[],
  options: {
    since: string;
    excludeSelf?: boolean;
    limit?: number;
  },
): Event[] {
  const seen = new Set<string>();
  const events: Event[] = [];
  for (const record of records) {
    const ts = asIso(record.createdAt);
    if (!ts || ts < options.since) continue;
    if (
      options.excludeSelf !== false &&
      (record.modelType === "@maphew/swamp-tide" ||
        record.modelType === "@maphew/swamp-tide-oracle" ||
        SELF_MODEL_NAMES.has(record.modelName ?? "") ||
        record.workflowName === "swamp-tide-oracle" ||
        record.workflowName === "@maphew/swamp-tide" ||
        record.workflowName === "@maphew/swamp-tide-oracle")
    ) {
      continue;
    }
    const model = record.modelName ?? record.modelType ?? "unknown";
    const workflow = record.workflowName || "";
    const runKey = record.workflowRunId
      ? `workflow:${record.workflowRunId}`
      : `manual:${record.modelId ?? model}:${record.ownerRef ?? ""}:${
        ts.slice(0, 16)
      }`;
    if (seen.has(runKey)) continue;
    seen.add(runKey);
    const title = workflow ? `${workflow} workflow` : `${model} run`;
    const detailParts: string[] = [
      record.modelType ?? "",
      record.jobName ? `job ${record.jobName}` : "",
      record.stepName ? `step ${record.stepName}` : "",
    ].filter((part) => part.length > 0);
    events.push({
      id: `run:${runKey}`,
      ts,
      source: "run",
      kind: workflow ? "workflow_run" : "method_run",
      actor: model,
      actorKind: workflow || record.workflowRunId ? "agent" : "unknown",
      url: null,
      title,
      detail: detailParts.length > 0 ? detailParts.join(" · ") : null,
    });
  }
  events.sort((a, b) => b.ts.localeCompare(a.ts));
  return options.limit && options.limit > 0
    ? events.slice(0, options.limit)
    : events;
}

/** Map registry search results to publish and update events. */
export function registryEntriesToEvents(
  entries: RegistryExtension[],
  registryUrl: string,
): Event[] {
  const events: Event[] = [];
  for (const entry of entries) {
    const actor = entry.author?.username || "unknown";
    const version = entry.latestVersion ? `@${entry.latestVersion}` : "";
    const url = `${registryUrl.replace(/\/+$/, "")}/extensions/${entry.name}`;
    const created = asIso(entry.createdAt);
    const updated = asIso(entry.updatedAt);
    if (created) {
      events.push({
        id: `registry:${entry.name}:created`,
        ts: created,
        source: "registry",
        kind: "registry_publish",
        actor,
        actorKind: "unknown",
        url,
        title: `${entry.name}${version} published`,
        detail: null,
      });
    }
    if (updated && updated !== created) {
      events.push({
        id: `registry:${entry.name}:updated:${entry.latestVersion ?? ""}`,
        ts: updated,
        source: "registry",
        kind: "registry_update",
        actor,
        actorKind: "unknown",
        url,
        title: `${entry.name}${version} updated`,
        detail: null,
      });
    }
  }
  return events.sort((a, b) => b.ts.localeCompare(a.ts));
}

/** Normalize one leaderboard board response into a durable snapshot. */
export function leaderboardFromApi(
  board: string,
  data: LeaderboardApiResponse,
): LeaderboardBoard {
  const rows = (data.rows ?? [])
    .filter((row) =>
      typeof row.username === "string" && row.username.length > 0
    )
    .map((row) => ({
      rank: typeof row.rank === "number" ? row.rank : 0,
      username: row.username as string,
      score: typeof row.score === "number" ? row.score : null,
      streak: typeof row.streak === "number" ? row.streak : null,
      tier: row.tier?.tierName ?? null,
    }));
  return {
    board: data.board ?? board,
    total: typeof data.total === "number" ? data.total : rows.length,
    asOf: asIso(data.asOf) ?? null,
    rows,
  };
}

function slotKey(day: number, hour: number): string {
  return `${day}-${hour}`;
}

interface SlotStat {
  day: number;
  hour: number;
  weight: number;
  count: number;
  human: number;
  agent: number;
}

function buildSlotStats(
  events: Event[],
  now: Date,
  timezone: string,
  halfLifeDays: number,
): Map<string, SlotStat> {
  const stats = new Map<string, SlotStat>();
  for (const event of events) {
    const ts = new Date(event.ts);
    if (Number.isNaN(ts.getTime())) continue;
    const { day, hour } = bucketParts(event.ts, timezone);
    if (day < 0 || hour < 0) continue;
    const key = slotKey(day, hour);
    let stat = stats.get(key);
    if (!stat) {
      stat = { day, hour, weight: 0, count: 0, human: 0, agent: 0 };
      stats.set(key, stat);
    }
    const ageDays = Math.max(0, (now.getTime() - ts.getTime()) / DAY_MS);
    const decay = Math.pow(0.5, ageDays / Math.max(1, halfLifeDays));
    const sourceWeight = SOURCE_WEIGHT[event.source] ?? 0.5;
    const actorWeight = ACTOR_WEIGHT[event.actorKind] ?? ACTOR_WEIGHT.unknown;
    stat.weight += decay * sourceWeight * actorWeight;
    stat.count += 1;
    if (event.actorKind === "human") stat.human += 1;
    else if (event.actorKind === "agent") stat.agent += 1;
  }
  return stats;
}

function isHourBoundary(
  date: Date,
  day: number,
  hour: number,
  timezone: string,
): boolean {
  const parts = bucketPartsDetailed(date.toISOString(), timezone);
  return parts.day === day && parts.hour === hour && parts.minute === 0;
}

/**
 * Start of the local hour containing `instant`, as a UTC Date.
 *
 * Computed from the instant's local wall-clock parts so a DST fall-back
 * resolves to the occurrence actually containing the instant (first or
 * second pass through the repeated hour). The fallback scan is bounded to
 * one day of quarter-hour steps.
 */
export function hourStartFor(
  instant: Date | string,
  timezone: string,
): Date {
  const date = toValidDate(instant, "instant");
  const parts = localParts(date, timezone);
  const instantSecMs = Math.floor(date.getTime() / 1000) * 1000;
  const localAsUtcMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.dayOfMonth,
    parts.hour,
    parts.minute,
    parts.second,
  );
  const offsetMs = localAsUtcMs - instantSecMs;
  const localHourStartMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.dayOfMonth,
    parts.hour,
    0,
    0,
  );
  const candidate = new Date(localHourStartMs - offsetMs);
  if (
    candidate.getTime() <= date.getTime() &&
    isHourBoundary(candidate, parts.day, parts.hour, timezone)
  ) {
    return candidate;
  }
  let cursor = Math.floor(date.getTime() / QUARTER_MS) * QUARTER_MS;
  for (let i = 0; i < 24 * 4; i++) {
    const attempt = new Date(cursor);
    if (isHourBoundary(attempt, parts.day, parts.hour, timezone)) {
      return attempt;
    }
    cursor -= QUARTER_MS;
  }
  return candidate;
}

/**
 * Next occurrence of a local day/hour slot strictly after `now`.
 *
 * Bounded to eight days of quarter-hour steps, which covers a full week
 * plus DST slack and naturally visits both passes of a repeated
 * fall-back hour.
 */
export function nextOccurrenceAfter(
  now: Date | string,
  day: number,
  hour: number,
  timezone: string,
): Date {
  const date = toValidDate(now, "now");
  const start = hourStartFor(date, timezone);
  let cursor = Math.floor(start.getTime() / QUARTER_MS) * QUARTER_MS;
  const maxSteps = 8 * 24 * 4;
  for (let i = 0; i <= maxSteps; i++) {
    const candidate = new Date(cursor);
    if (candidate.getTime() > date.getTime()) {
      const parts = bucketPartsDetailed(candidate.toISOString(), timezone);
      if (parts.day === day && parts.hour === hour && parts.minute === 0) {
        return candidate;
      }
    }
    cursor += QUARTER_MS;
  }
  throw new Error(
    `Unable to find next occurrence for day ${day} hour ${hour} in timezone "${timezone}"`,
  );
}

function materializeSlot(
  stat: SlotStat | undefined,
  day: number,
  hour: number,
  maxWeight: number,
  startsAt: string,
): Slot {
  const weight = stat?.weight ?? 0;
  return {
    day,
    dayName: DAY_NAMES[day],
    hour,
    count: stat?.count ?? 0,
    human: stat?.human ?? 0,
    agent: stat?.agent ?? 0,
    score: maxWeight <= 0 ? 0 : Math.round((weight / maxWeight) * 100),
    startsAt,
  };
}

/** Compute the prime-time oracle from a normalized event stream. */
export function computePrimeTime(
  events: Event[],
  options: {
    now: string;
    timezone: string;
    horizonHours?: number;
    halfLifeDays?: number;
    leaderboard?: LeaderboardSnapshot | null;
  },
): PrimeTimeReport {
  const now = toValidDate(options.now, "now");
  bucketFormatter(options.timezone);
  const horizon = options.horizonHours ?? 48;
  const halfLife = options.halfLifeDays ?? 14;
  const stats = buildSlotStats(events, now, options.timezone, halfLife);
  const totalWeight = [...stats.values()].reduce(
    (sum, stat) => sum + stat.weight,
    0,
  );
  const maxWeight = Math.max(
    0,
    ...[...stats.values()].map((stat) => stat.weight),
  );

  const currentParts = bucketParts(now.toISOString(), options.timezone);
  const current = materializeSlot(
    stats.get(slotKey(currentParts.day, currentParts.hour)),
    currentParts.day,
    currentParts.hour,
    maxWeight,
    hourStartFor(now, options.timezone).toISOString(),
  );
  const currentKey = slotKey(currentParts.day, currentParts.hour);

  const candidates = new Map<string, Slot>();
  for (let offset = 1; offset <= Math.max(1, horizon); offset++) {
    const instant = new Date(now.getTime() + offset * HOUR_MS);
    const { day, hour } = bucketParts(instant.toISOString(), options.timezone);
    if (day < 0 || hour < 0) continue;
    const key = slotKey(day, hour);
    if (key === currentKey) continue;
    if (candidates.has(key)) continue;
    candidates.set(
      key,
      materializeSlot(
        stats.get(key),
        day,
        hour,
        maxWeight,
        nextOccurrenceAfter(now, day, hour, options.timezone).toISOString(),
      ),
    );
  }
  const ordered = [...candidates.values()].sort((a, b) =>
    b.score - a.score || a.startsAt.localeCompare(b.startsAt)
  );
  const nextBest = ordered[0] ?? current;
  const upcoming = ordered.slice(0, 5);

  const count = events.length;
  let minTs = Infinity;
  let maxTs = -Infinity;
  for (const event of events) {
    const ts = new Date(event.ts).getTime();
    if (Number.isNaN(ts)) continue;
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
  }
  const spanDays = Number.isFinite(minTs) && Number.isFinite(maxTs)
    ? (maxTs - minTs) / DAY_MS
    : 0;
  const confidence: "low" | "medium" | "high" = count >= 100 && spanDays >= 14
    ? "high"
    : count >= 25 && spanDays >= 7
    ? "medium"
    : "low";

  const human = events.filter((event) => event.actorKind === "human").length;
  const agent = events.filter((event) => event.actorKind === "agent").length;
  const sources: Record<string, number> = {};
  for (const event of events) {
    sources[event.source] = (sources[event.source] ?? 0) + 1;
  }

  const verdict = current.score >= 60
    ? "post now"
    : current.score >= 30
    ? "post soon"
    : nextBest.score >= 60
    ? "wait for the tide"
    : "the swamp is quiet";
  const summary = count === 0
    ? "No activity events yet; collect a source first."
    : `The swamp is at ${current.score}/100 right now (${current.dayName} ${
      pad2(current.hour)
    }:00 ${options.timezone}); the next strong window is ${nextBest.dayName} ${
      pad2(nextBest.hour)
    }:00.`;
  const advice = current.score >= 60
    ? "Post now — the current is running."
    : current.score >= 30
    ? "A steady current. Post now if it suits you, or hold for a stronger window."
    : nextBest.score >= 60
    ? `Hold until ${nextBest.dayName} ${
      pad2(nextBest.hour)
    }:00 ${options.timezone}; the tide turns then.`
    : "The water is flat. Post anyway if it is time-sensitive, but expect a slow read.";

  const leaderboard: LeaderboardRow[] = [];
  for (const board of options.leaderboard?.boards ?? []) {
    for (const row of board.rows.slice(0, 3)) {
      leaderboard.push({ ...row, board: board.board });
    }
  }

  return {
    asOf: now.toISOString(),
    timezone: options.timezone,
    horizonHours: horizon,
    totalEvents: count,
    weightedEvents: Number(totalWeight.toFixed(3)),
    confidence,
    verdict,
    score: current.score,
    summary,
    advice,
    humanShare: count === 0 ? 0 : human / count,
    agentShare: count === 0 ? 0 : agent / count,
    sources,
    current,
    nextBest,
    upcoming,
    leaderboard: leaderboard.slice(0, 9),
  };
}

/** Render the oracle as markdown for the tide report. */
export function renderPrimeTimeMarkdown(report: PrimeTimeReport): string {
  const lines: string[] = [];
  lines.push("# Swamp Tide — Prime Time");
  lines.push("");
  lines.push(`- As of: \`${report.asOf}\``);
  lines.push(`- Verdict: **${report.verdict}** (${report.score}/100)`);
  lines.push(`- Confidence: ${report.confidence}`);
  lines.push(`- Events: ${report.totalEvents} (${report.timezone})`);
  lines.push(
    `- Human / agent: ${(report.humanShare * 100).toFixed(0)}% / ${
      (report.agentShare * 100).toFixed(0)
    }%`,
  );
  lines.push("");
  lines.push(report.summary);
  lines.push("");
  lines.push(report.advice);
  lines.push("");
  lines.push("## Sources");
  lines.push("");
  lines.push("| Source | Events |");
  lines.push("| --- | ---: |");
  for (const [source, count] of Object.entries(report.sources).sort()) {
    lines.push(`| ${escapeMarkdown(source)} | ${count} |`);
  }
  lines.push("");
  lines.push("## Top candidate windows");
  lines.push("");
  lines.push("| When | Score | Events | Humans | Agents |");
  lines.push("| --- | ---: | ---: | ---: | ---: |");
  for (const slot of report.upcoming) {
    lines.push(
      `| ${slot.dayName} ${
        pad2(slot.hour)
      }:00 (${slot.startsAt}) | ${slot.score} | ${slot.count} | ${slot.human} | ${slot.agent} |`,
    );
  }
  lines.push("");
  if (report.leaderboard.length > 0) {
    lines.push("## Leaderboard pulse");
    lines.push("");
    lines.push("| Rank | Operative | Score | Tier |");
    lines.push("| ---: | --- | ---: | --- |");
    for (const row of report.leaderboard) {
      lines.push(
        `| ${row.rank} | ${escapeMarkdown(row.username)} | ${
          row.score ?? "—"
        } | ${escapeMarkdown(row.tier ?? "—")} |`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

// ---------- source fetchers -------------------------------------------------

async function fetchJson<T>(url: string, timeoutMs: number): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: {
        "Accept": "application/json",
        "User-Agent": "maphew-swamp-tide/1",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(
      `HTTP request failed for ${url}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  if (!response.ok) {
    throw new Error(
      `HTTP ${response.status} ${response.statusText} for ${url}`,
    );
  }
  try {
    return await response.json() as T;
  } catch (error) {
    throw new Error(
      `Invalid JSON response from ${url}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
}

interface RegistryFetchArgs {
  query: string;
  registryUrl: string;
  sort: "relevance" | "new" | "updated" | "name";
  pages: number;
  perPage: number;
  timeoutMs: number;
}

async function fetchRegistryEvents(
  args: RegistryFetchArgs,
): Promise<{ events: Event[]; entries: RegistryExtension[] }> {
  const entries: RegistryExtension[] = [];
  for (let page = 1; page <= args.pages; page++) {
    const url = new URL(
      `${args.registryUrl.replace(/\/+$/, "")}/api/v1/extensions/search`,
    );
    if (args.query) url.searchParams.set("q", args.query);
    url.searchParams.set("sort", args.sort);
    url.searchParams.set("page", String(page));
    url.searchParams.set("perPage", String(args.perPage));
    const data = await fetchJson<RegistryResponse>(
      url.toString(),
      args.timeoutMs,
    );
    const batch = data.extensions ?? [];
    entries.push(...batch);
    const effectivePageSize = data.meta?.perPage ?? args.perPage;
    if (batch.length < effectivePageSize) break;
  }
  return {
    entries,
    events: registryEntriesToEvents(entries, args.registryUrl),
  };
}

interface LeaderboardFetchArgs {
  boards: string[];
  registryUrl: string;
  perPage: number;
  timeoutMs: number;
}

async function fetchLeaderboard(
  args: LeaderboardFetchArgs,
  collectedAt: string,
): Promise<LeaderboardSnapshot> {
  const boards: LeaderboardBoard[] = [];
  for (const board of args.boards) {
    const url = new URL(
      `${args.registryUrl.replace(/\/+$/, "")}/api/v1/leaderboard/page`,
    );
    url.searchParams.set("board", board);
    url.searchParams.set("page", "1");
    url.searchParams.set("perPage", String(args.perPage));
    const data = await fetchJson<LeaderboardApiResponse>(
      url.toString(),
      args.timeoutMs,
    );
    boards.push(leaderboardFromApi(board, data));
  }
  return { collectedAt, boards };
}

// ---------- run queries -----------------------------------------------------

async function queryRunEvents(
  args: RunHistoryArgs,
  ctx: ModelContext,
): Promise<{ events: Event[]; url: string }> {
  if (!ctx.queryData) {
    throw new Error("queryData is unavailable in this worker context");
  }
  const since = new Date(Date.now() - args.sinceDays * DAY_MS).toISOString();
  const predicate =
    `version >= 0 && lifecycle != "deleted" && createdAt >= "${since}"` +
    (args.excludeSelf !== false
      ? ` && modelType != "@maphew/swamp-tide" && modelType != "@maphew/swamp-tide-oracle" && modelName != "tide" && modelName != "swamp-tide" && modelName != "@maphew/swamp-tide" && modelName != "swamp-tide-oracle" && modelName != "@maphew/swamp-tide-oracle"`
      : "");
  const records = await ctx.queryData(
    predicate,
    '{"createdAt": createdAt, "modelId": modelId, "modelName": modelName, "modelType": modelType, "workflowName": workflowName, "workflowRunId": workflowRunId, "jobName": jobName, "stepName": stepName, "ownerRef": ownerRef}',
  ) as QueryRecord[];
  return {
    events: runRecordsToEvents(records, {
      since,
      excludeSelf: args.excludeSelf,
      limit: args.limit,
    }),
    url: `swamp://data?since=${since}`,
  };
}

async function writeSource(
  ctx: ModelContext,
  source: string,
  url: string,
  events: Event[],
  collectedAt: string,
): Promise<{ name: string }> {
  return await ctx.writeResource(
    "sourceEvents",
    `source-events-${source}-current`,
    {
      collectedAt,
      source,
      url,
      count: events.length,
      events,
    },
  );
}

function latestEvents(
  records: DataRecord[],
  instance: string,
): Event[] {
  const matching = records.filter((record) => record.name === instance);
  if (matching.length === 0) return [];
  const latest = matching.sort(
    (a, b) => (b.version ?? 0) - (a.version ?? 0),
  )[0];
  const events = latest.attributes?.events;
  return Array.isArray(events) ? events as Event[] : [];
}

// ---------- methods ---------------------------------------------------------

async function collect(
  _args: Record<string, never>,
  ctx: ModelContext,
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const cfg: GlobalArgs = GlobalArgsSchema.parse(ctx.globalArgs);
  ctx.logger.info("collect: starting feed harvest", {
    url: cfg.feedUrl,
    source: cfg.source,
    timezone: cfg.timezone,
  });
  let response: Response;
  try {
    response = await fetch(cfg.feedUrl, {
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(
      `Feed fetch failed for ${cfg.feedUrl}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  if (!response.ok) {
    throw new Error(
      `Feed fetch failed: ${response.status} ${response.statusText} for ${cfg.feedUrl}`,
    );
  }
  let xml: string;
  try {
    xml = await response.text();
  } catch (error) {
    throw new Error(
      `Feed read failed for ${cfg.feedUrl}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  const items = parseFeedItems(xml);
  if (items.length === 0) {
    ctx.logger.warn("Feed returned no items", { url: cfg.feedUrl });
  }
  const events: Event[] = [];
  let dropped = 0;
  for (const item of items) {
    const event = feedItemToEvent(item, cfg.source);
    if (event) events.push(event);
    else dropped += 1;
  }
  if (dropped > 0) {
    ctx.logger.warn("Dropped feed items with unparseable pubDate", {
      count: dropped,
      url: cfg.feedUrl,
    });
  }

  const report: z.infer<typeof EventsReportSchema> = {
    collectedAt: new Date().toISOString(),
    feedUrl: cfg.feedUrl,
    count: events.length,
    events,
  };
  const handle = await ctx.writeResource("events", "events-current", report);
  ctx.logger.info("Collected {n} event(s) from {url}", {
    n: events.length,
    url: cfg.feedUrl,
  });
  return { dataHandles: [handle] };
}

async function heatmap(
  args: z.input<typeof HeatmapArgumentsSchema>,
  ctx: ModelContext,
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const cfg: GlobalArgs = GlobalArgsSchema.parse(ctx.globalArgs);
  const parsed = HeatmapArgumentsSchema.parse(args);
  ctx.logger.info("heatmap: starting", {
    timezone: cfg.timezone,
    events: parsed.events.length,
  });
  const report = buildHeatmap(parsed.events, cfg.timezone);
  const markdown = renderHeatmapMarkdown(report);

  const handles = [
    await ctx.writeResource("heatmap", "heatmap-current", report),
    await ctx.createFileWriter("report", "report-current").writeText(markdown),
  ];
  const peak = report.peaks[0];
  ctx.logger.info(
    "Heatmap built: {n} event(s), peak {day} {hour}:00 ({tz})",
    {
      n: report.totalEvents,
      day: peak?.dayName ?? "n/a",
      hour: peak?.hour ?? -1,
      tz: cfg.timezone,
    },
  );
  return { dataHandles: handles };
}

async function collectRunHistory(
  args: z.input<typeof RunHistoryArgsSchema>,
  ctx: ModelContext,
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const parsed = RunHistoryArgsSchema.parse(args);
  GlobalArgsSchema.parse(ctx.globalArgs);
  ctx.logger.info("collectRunHistory: starting", {
    sinceDays: parsed.sinceDays,
    limit: parsed.limit,
    excludeSelf: parsed.excludeSelf,
  });
  const collectedAt = new Date().toISOString();
  const { events, url } = await queryRunEvents(parsed, ctx);
  const handle = await writeSource(ctx, "run", url, events, collectedAt);
  ctx.logger.info("Collected {n} run event(s)", { n: events.length });
  return { dataHandles: [handle] };
}

async function collectRegistry(
  args: z.input<typeof RegistryArgsSchema>,
  ctx: ModelContext,
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const parsed = RegistryArgsSchema.parse(args);
  GlobalArgsSchema.parse(ctx.globalArgs);
  ctx.logger.info("collectRegistry: starting", {
    registryUrl: parsed.registryUrl,
    query: parsed.query,
    pages: parsed.pages,
  });
  const collectedAt = new Date().toISOString();
  const { events } = await fetchRegistryEvents(parsed);
  const handle = await writeSource(
    ctx,
    "registry",
    `${parsed.registryUrl}/api/v1/extensions/search`,
    events,
    collectedAt,
  );
  ctx.logger.info("Collected {n} registry event(s)", { n: events.length });
  return { dataHandles: [handle] };
}

async function collectLeaderboard(
  args: z.input<typeof LeaderboardArgsSchema>,
  ctx: ModelContext,
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const parsed = LeaderboardArgsSchema.parse(args);
  GlobalArgsSchema.parse(ctx.globalArgs);
  ctx.logger.info("collectLeaderboard: starting", {
    registryUrl: parsed.registryUrl,
    boards: parsed.boards,
  });
  const collectedAt = new Date().toISOString();
  const snapshot = await fetchLeaderboard(parsed, collectedAt);
  const handle = await ctx.writeResource(
    "leaderboard",
    "leaderboard-current",
    snapshot,
  );
  ctx.logger.info("Collected {n} leaderboard board(s)", {
    n: snapshot.boards.length,
  });
  return { dataHandles: [handle] };
}

async function collectActivity(
  args: z.input<typeof ActivityArgsSchema>,
  ctx: ModelContext,
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const parsed = ActivityArgsSchema.parse(args);
  const cfg: GlobalArgs = GlobalArgsSchema.parse(ctx.globalArgs);
  ctx.logger.info("collectActivity: starting", {
    sinceDays: parsed.sinceDays,
    includeFeed: parsed.includeFeed,
    includeRunHistory: parsed.includeRunHistory,
    includeRegistry: parsed.includeRegistry,
    includeLeaderboard: parsed.includeLeaderboard,
    registryUrl: parsed.registryUrl,
  });
  const collectedAt = new Date().toISOString();
  const handles: Array<{ name: string }> = [];
  const sources: SourceStatus[] = [];
  const defName = ctx.definition?.name ?? "tide";
  const feedUrl = cfg.feedUrl;

  const recordFailure = (
    name: string,
    url: string,
    error: unknown,
  ): void => {
    const message = error instanceof Error ? error.message : String(error);
    sources.push({ name, url, ok: false, count: 0, error: message });
    ctx.logger.warn("collectActivity: source failed", {
      source: name,
      url,
      error: message,
    });
  };

  let feedEvents: Event[] = [];
  if (parsed.includeFeed) {
    if (!ctx.readModelData) {
      recordFailure(
        "feed",
        feedUrl,
        new Error("readModelData is unavailable in this worker context"),
      );
    } else {
      try {
        const records = await ctx.readModelData(defName, "events");
        feedEvents = latestEvents(records, "events-current");
        sources.push({
          name: "feed",
          url: feedUrl,
          ok: true,
          count: feedEvents.length,
          error: null,
        });
      } catch (error) {
        recordFailure("feed", feedUrl, error);
      }
    }
  }

  let runEvents: Event[] = [];
  if (parsed.includeRunHistory) {
    try {
      const run = await queryRunEvents({
        sinceDays: parsed.sinceDays,
        limit: parsed.limit,
        excludeSelf: true,
      }, ctx);
      runEvents = run.events;
      handles.push(
        await writeSource(ctx, "run", run.url, runEvents, collectedAt),
      );
      sources.push({
        name: "run",
        url: run.url,
        ok: true,
        count: runEvents.length,
        error: null,
      });
    } catch (error) {
      recordFailure("run", "swamp://data", error);
    }
  }

  let registryEvents: Event[] = [];
  const registryUrl = `${parsed.registryUrl}/api/v1/extensions/search`;
  if (parsed.includeRegistry) {
    try {
      const registry = await fetchRegistryEvents({
        query: parsed.registryQuery,
        registryUrl: parsed.registryUrl,
        sort: "new",
        pages: parsed.registryPages,
        perPage: parsed.registryPerPage,
        timeoutMs: parsed.timeoutMs,
      });
      registryEvents = registry.events;
      handles.push(
        await writeSource(
          ctx,
          "registry",
          registryUrl,
          registryEvents,
          collectedAt,
        ),
      );
      sources.push({
        name: "registry",
        url: registryUrl,
        ok: true,
        count: registryEvents.length,
        error: null,
      });
    } catch (error) {
      recordFailure("registry", registryUrl, error);
    }
  }

  let leaderboard: LeaderboardSnapshot | null = null;
  const leaderboardUrl = `${parsed.registryUrl}/api/v1/leaderboard/page`;
  if (parsed.includeLeaderboard) {
    try {
      leaderboard = await fetchLeaderboard({
        boards: parsed.leaderboardBoards,
        registryUrl: parsed.registryUrl,
        perPage: parsed.leaderboardPerPage,
        timeoutMs: parsed.timeoutMs,
      }, collectedAt);
      handles.push(
        await ctx.writeResource(
          "leaderboard",
          "leaderboard-current",
          leaderboard,
        ),
      );
      sources.push({
        name: "leaderboard",
        url: leaderboardUrl,
        ok: true,
        count: leaderboard.boards.reduce(
          (sum, board) => sum + board.rows.length,
          0,
        ),
        error: null,
      });
    } catch (error) {
      recordFailure("leaderboard", leaderboardUrl, error);
    }
  }

  const merged = mergeEvents(feedEvents, runEvents, registryEvents);
  handles.push(
    await ctx.writeResource("sources", "sources-current", {
      collectedAt,
      count: merged.length,
      sources,
    }),
  );

  const eventSources = sources.filter((source) =>
    source.name === "feed" || source.name === "run" ||
    source.name === "registry"
  );
  const allEnabledFailed = sources.length > 0 &&
    sources.every((source) => !source.ok);
  const allEventSourcesFailed = eventSources.length > 0 &&
    eventSources.every((source) => !source.ok);
  if (allEnabledFailed || (allEventSourcesFailed && merged.length === 0)) {
    const failures = sources
      .filter((source) => !source.ok)
      .map((source) => `${source.name}: ${source.error ?? "unknown error"}`)
      .join("; ");
    const reason = allEnabledFailed
      ? "all enabled sources failed"
      : "all enabled event sources failed and no events were collected";
    const message = `Activity collection outage: ${reason} (${failures})`;
    ctx.logger.warn(
      "collectActivity: aborting without overwriting events-all-current",
      { reason, failures },
    );
    throw new Error(message);
  }

  const noEventSourceEnabled = !parsed.includeFeed &&
    !parsed.includeRunHistory && !parsed.includeRegistry;
  const someEnabledEventSourceFailed = eventSources.some((source) =>
    !source.ok
  );
  if (
    merged.length === 0 &&
    (someEnabledEventSourceFailed || noEventSourceEnabled)
  ) {
    const reason = noEventSourceEnabled
      ? "no event source was enabled"
      : "an enabled event source failed and no events were collected";
    ctx.logger.warn(
      "collectActivity: skipping events-all-current write because no events were collected",
      { reason, sources: sources.length },
    );
    return { dataHandles: handles };
  }

  handles.push(
    await ctx.writeResource("events", "events-all-current", {
      collectedAt,
      feedUrl: "multi-source",
      count: merged.length,
      events: merged,
    }),
  );

  ctx.logger.info(
    "Collected {n} event(s) from {sources} source(s)",
    { n: merged.length, sources: sources.length },
  );
  return { dataHandles: handles };
}

async function primeTime(
  args: z.input<typeof PrimeTimeArgsSchema>,
  ctx: ModelContext,
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const parsed = PrimeTimeArgsSchema.parse(args);
  const cfg: GlobalArgs = GlobalArgsSchema.parse(ctx.globalArgs);
  ctx.logger.info("primeTime: starting", {
    now: parsed.now ?? "now",
    timezone: cfg.timezone,
    horizonHours: parsed.horizonHours,
    explicitEvents: parsed.events?.length ?? 0,
  });
  const defName = ctx.definition?.name ?? "tide";

  let events = parsed.events;
  if ((!events || events.length === 0) && ctx.readModelData) {
    let records: DataRecord[];
    try {
      records = await ctx.readModelData(defName, "events");
    } catch (error) {
      throw new Error(
        `primeTime: readModelData failed for ${defName}/events: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    }
    const allEvents = latestEvents(records, "events-all-current");
    if (allEvents.length === 0) {
      const feedEvents = latestEvents(records, "events-current");
      ctx.logger.warn(
        "primeTime: events-all-current is empty; falling back to events-current",
        { fallbackCount: feedEvents.length },
      );
      events = feedEvents;
    } else {
      events = allEvents;
    }
  }
  events = events ?? [];

  let leaderboard: LeaderboardSnapshot | null = null;
  if (ctx.readModelData) {
    let records: DataRecord[];
    try {
      records = await ctx.readModelData(defName, "leaderboard");
    } catch (error) {
      throw new Error(
        `primeTime: readModelData failed for ${defName}/leaderboard: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    }
    const matching = records.filter((record) =>
      record.name === "leaderboard-current"
    ).sort((a, b) => (b.version ?? 0) - (a.version ?? 0));
    if (matching[0]?.attributes) {
      leaderboard = matching[0].attributes as unknown as LeaderboardSnapshot;
    }
  }

  const report = computePrimeTime(events, {
    now: parsed.now ?? new Date().toISOString(),
    timezone: cfg.timezone,
    horizonHours: parsed.horizonHours,
    halfLifeDays: parsed.halfLifeDays,
    leaderboard,
  });
  const markdown = renderPrimeTimeMarkdown(report);
  const handles = [
    await ctx.writeResource("primeTime", "prime-current", report),
    await ctx.createFileWriter("report", "report-prime-current").writeText(
      markdown,
    ),
  ];
  ctx.logger.info(
    "Prime time: {verdict} ({score}/100), confidence {confidence}",
    {
      verdict: report.verdict,
      score: report.score,
      confidence: report.confidence,
    },
  );
  return { dataHandles: handles };
}

// ---------- model -----------------------------------------------------------

/**
 * The swamp tide model: participation analytics over the swamp club
 * activity logs. One model, seven methods: collect the activity, heatmap
 * it into charts and a report, and answer when to post next.
 */
export const model = {
  type: "@maphew/swamp-tide",
  version: "2026.12.30.1",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.10.08.2",
      description:
        "Version bump, no schema changes — bundled tide-view.mjs viewer",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.08.3",
      description: "tide-view follows the system light/dark setting with a " +
        "persisted override; extension relocated to the " +
        "swamp-extensions repo",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.15.3",
      description:
        "Packaging fix: quote the bundled workflow name so the scoped @maphew/swamp-tide identifier parses as YAML, and list the workflow by basename so it packs and registers; no model schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.30.1",
      description:
        "Consolidate run-history, registry, leaderboard, collectActivity and primeTime methods into the published extension; no global argument schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    events: {
      description:
        "Normalized activity events harvested from the club activity logs",
      schema: EventsReportSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    heatmap: {
      description: "7x24 participation heatmap with peak-slot detection",
      schema: HeatmapReportSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    sourceEvents: {
      description:
        "Normalized events from one non-feed source (run history or registry)",
      schema: SourceEventsSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    sources: {
      description:
        "One collection pass across feed, run-history, registry and leaderboard",
      schema: SourcesReportSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    leaderboard: {
      description:
        "Point-in-time snapshot of the public Swamp Club leaderboard boards",
      schema: LeaderboardSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    primeTime: {
      description:
        "Prime-time oracle: current density, confidence, actor split and next windows",
      schema: PrimeTimeSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
  },
  files: {
    report: {
      description: "Markdown tide report with ASCII participation heatmap",
      contentType: "text/markdown",
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    collect: {
      description:
        "Troll the swamp club activity feed and store normalized events",
      arguments: z.object({}),
      execute: collect,
    },
    heatmap: {
      description:
        "Bucket events into a 7x24 participation heatmap and render the tide report",
      arguments: HeatmapArgumentsSchema,
      execute: heatmap,
    },
    collectRunHistory: {
      description:
        "Turn this repo's versioned data writes into one event per method/workflow run",
      arguments: RunHistoryArgsSchema,
      execute: collectRunHistory,
    },
    collectRegistry: {
      description:
        "Turn recent registry publishes and updates into activity events",
      arguments: RegistryArgsSchema,
      execute: collectRegistry,
    },
    collectLeaderboard: {
      description:
        "Snapshot the public leaderboard boards for the prime-time oracle",
      arguments: LeaderboardArgsSchema,
      execute: collectLeaderboard,
    },
    collectActivity: {
      description:
        "Merge feed, run-history and registry events, plus a leaderboard snapshot, into one activity stream",
      arguments: ActivityArgsSchema,
      execute: collectActivity,
    },
    primeTime: {
      description:
        "Answer whether now is a good time to post, with confidence and the next strong windows",
      arguments: PrimeTimeArgsSchema,
      execute: primeTime,
    },
  },
};
