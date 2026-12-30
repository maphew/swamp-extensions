/** Reusable transformation of one collector execution's pinned snapshot. */
import { LandingSnapshot } from "./landing_schema.ts";
import type { Snapshot } from "./landing_schema.ts";

type Context = {
  modelType: string;
  modelId: string;
  executionStatus?: string;
  dataHandles: { name: string; version: number }[];
  dataRepository: {
    getContent: (
      type: string,
      id: string,
      name: string,
      version: number,
    ) => Promise<Uint8Array | null>;
  };
};

const cell = (value: string) =>
  value.replaceAll("|", "\\|").replaceAll(/[\r\n]/g, " ");

export function renderLanding(snapshot: Snapshot): string {
  const lines = [
    "# Landing status",
    "",
    `Actor: ${cell(snapshot.actor)}`,
    `Observed: ${snapshot.startedAt} to ${snapshot.finishedAt}`,
    "",
    "Sequential observations, not an atomic snapshot. Remote fetch skipped; remote freshness is unverified. local_clear means all local checks are clear.",
    "",
    "| Repository | Verdict | Check | State | Count | Evidence / limit |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  const beadLines: string[] = [];
  for (const repo of snapshot.repositories) {
    for (
      const name of [
        "gitTree",
        "gitCommits",
        "doltTree",
        "doltCommits",
        "activeBeads",
      ] as const
    ) {
      const check = repo[name];
      lines.push(
        `| ${cell(repo.path)} | ${repo.verdict} | ${name} | ${check.state} | ${
          check.count ?? "unknown"
        } | ${cell(check.detail)} |`,
      );
    }
    if (repo.beadIds.length) {
      beadLines.push(
        `Actor-owned beads: ${repo.beadIds.map(cell).join(", ")} (${
          cell(repo.path)
        })`,
      );
    }
  }
  if (beadLines.length) {
    lines.push("", ...beadLines);
  }
  return lines.join("\n");
}

export const report = {
  name: "@maphew/housekeeping/landing",
  description:
    "Read-only session-end landing evidence and explicit uncertainty",
  scope: "model" as const,
  labels: ["landing", "git", "beads"],
  execute: async (ctx: Context) => {
    try {
      if (ctx.executionStatus === "failed") throw Error();
      const handle = ctx.dataHandles.find((h) => h.name === "landing-current");
      if (!handle) throw Error();
      const bytes = await ctx.dataRepository.getContent(
        ctx.modelType,
        ctx.modelId,
        handle.name,
        handle.version,
      );
      if (!bytes) throw Error();
      const snapshot = LandingSnapshot.parse(
        JSON.parse(new TextDecoder().decode(bytes)),
      );
      return {
        markdown: renderLanding(snapshot),
        json: { status: "observed", snapshot },
      };
    } catch {
      return {
        markdown:
          "# Landing status\n\nunknown: this execution has no valid landing snapshot. Re-run collection; do not infer success from older data.",
        json: { status: "unknown" },
      };
    }
  },
};
