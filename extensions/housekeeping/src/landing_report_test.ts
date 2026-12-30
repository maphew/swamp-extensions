import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { renderLanding, report } from "./landing_report.ts";
import type { Snapshot } from "./landing_schema.ts";

const sampleSnapshot: Snapshot = {
  actor: "actor-test",
  startedAt: "2026-12-30T00:00:00.000Z",
  finishedAt: "2026-12-30T00:00:01.000Z",
  repositories: [{
    path: "/path/to/repo",
    consistency: "sequential observations; not an atomic snapshot",
    verdict: "local_clear",
    gitTree: { state: "clear", count: 0, detail: "clean" },
    gitCommits: { state: "clear", count: 0, detail: "no local commits" },
    doltTree: { state: "clear", count: 0, detail: "clean" },
    doltCommits: { state: "clear", count: 0, detail: "no local commits" },
    activeBeads: { state: "clear", count: 0, detail: "none" },
    beadIds: ["repo-123"],
  }],
};

Deno.test("renderLanding formats table rows and escapes pipes/newlines", () => {
  const md = renderLanding({
    ...sampleSnapshot,
    actor: "a|b\nc",
  });
  assert(md.includes("Actor: a\\|b c"));
  assert(md.includes("| /path/to/repo | local_clear | gitTree | clear | 0 | clean |"));
  assert(md.includes("Actor-owned beads: repo-123"));
});

Deno.test("renderLanding keeps the table contiguous across multiple repos and lists beads after it", () => {
  const md = renderLanding({
    ...sampleSnapshot,
    repositories: [
      sampleSnapshot.repositories[0],
      {
        ...sampleSnapshot.repositories[0],
        path: "/path/to/other",
        verdict: "attention",
        gitTree: { state: "attention", count: 1, detail: "dirty" },
        beadIds: ["other-456", "other-789"],
      },
    ],
  });
  const lines = md.split("\n");
  const tableRows = lines.filter((l) => l.startsWith("| "));
  const tableLineCount = 1 + 1 + 2 * 5;
  assertEquals(tableRows.length, tableLineCount);
  const firstTable = lines.findIndex((l) => l.startsWith("| Repository"));
  assertEquals(
    lines.slice(firstTable, firstTable + tableLineCount).every((l) =>
      l.startsWith("| ")
    ),
    true,
    "table rows must be contiguous with no blank line",
  );
  const lastTable = tableRows.length
    ? lines.lastIndexOf(tableRows[tableRows.length - 1])
    : -1;
  const beadLines = lines.filter((l) => l.startsWith("Actor-owned beads:"));
  assertEquals(beadLines.length, 2);
  assertEquals(beadLines[0], "Actor-owned beads: repo-123 (/path/to/repo)");
  assertEquals(
    beadLines[1],
    "Actor-owned beads: other-456, other-789 (/path/to/other)",
  );
  const firstBead = lines.findIndex((l) => l.startsWith("Actor-owned beads:"));
  assert(firstBead > lastTable, "bead lines must follow the table");
});

Deno.test("report.execute returns observed for valid pinned handle", async () => {
  const result = await report.execute({
    modelType: "@maphew/housekeeping/landing",
    modelId: "fixture",
    dataHandles: [{ name: "landing-current", version: 3 }],
    dataRepository: {
      getContent: async (_t, _i, name, version) => {
        assertEquals(name, "landing-current");
        assertEquals(version, 3);
        return new TextEncoder().encode(JSON.stringify(sampleSnapshot));
      },
    },
  });
  assertEquals(result.json.status, "observed");
  assert(result.markdown.includes("local_clear"));
});

Deno.test("report.execute returns unknown on failure, missing handle, corrupt data, or read error", async () => {
  const base = {
    modelType: "@maphew/housekeeping/landing",
    modelId: "fixture",
    dataHandles: [{ name: "landing-current", version: 1 }],
    dataRepository: {
      getContent: async () => new TextEncoder().encode(JSON.stringify(sampleSnapshot)),
    },
  };
  assertEquals(
    (await report.execute({ ...base, executionStatus: "failed" })).json.status,
    "unknown",
  );
  assertEquals(
    (await report.execute({ ...base, dataHandles: [] })).json.status,
    "unknown",
  );
  assertEquals(
    (await report.execute({
      ...base,
      dataRepository: { getContent: async () => null },
    })).json.status,
    "unknown",
  );
  assertEquals(
    (await report.execute({
      ...base,
      dataRepository: { getContent: async () => new TextEncoder().encode("{}") },
    })).json.status,
    "unknown",
  );
  assertEquals(
    (await report.execute({
      ...base,
      dataRepository: {
        getContent: async () => {
          throw new Error("read failure");
        },
      },
    })).json.status,
    "unknown",
  );
});
