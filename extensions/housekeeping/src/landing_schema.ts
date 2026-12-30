/** Shared schemas for the read-only landing observer and its report. */
import { z } from "npm:zod@4";
import { isAbsolute } from "node:path";

const absolute = z.string().refine(isAbsolute, "Use an absolute path");

export const LandingArgs = z.object({
  actor: z.string().trim().min(1),
  repositories: z.array(z.object({
    path: absolute,
    beadsDir: absolute.optional().describe(
      "Explicit tracker directory, including for linked worktrees",
    ),
    doltRemoteRef: z.string().regex(/^[A-Za-z0-9_./-]+$/).optional().describe(
      "Local Dolt remote-tracking ref, e.g. origin/main; never fetched",
    ),
  })).min(1),
  timeoutMs: z.number().int().min(100).max(60000).default(10000),
});

export const CheckSchema = z.object({
  state: z.enum(["clear", "attention", "unknown"]),
  detail: z.string(),
  count: z.number().int().nonnegative().nullable(),
});
export type Check = z.infer<typeof CheckSchema>;

export const LandingSnapshot = z.object({
  startedAt: z.string(),
  finishedAt: z.string(),
  actor: z.string(),
  repositories: z.array(z.object({
    path: z.string(),
    gitTree: CheckSchema,
    gitCommits: CheckSchema,
    doltTree: CheckSchema,
    doltCommits: CheckSchema,
    activeBeads: CheckSchema,
    beadIds: z.array(z.string()),
    consistency: z.literal("sequential observations; not an atomic snapshot"),
    verdict: z.enum(["local_clear", "attention", "unknown"]),
  })),
});
export type Snapshot = z.infer<typeof LandingSnapshot>;
