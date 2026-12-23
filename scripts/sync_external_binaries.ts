/**
 * Sync authoritative standalone scripts from sibling repositories into
 * `extensions/` so Swamp packages can bundle them via `binaries:` without
 * symlinks or logic drift.
 *
 * Usage:
 *   deno run --allow-read --allow-write --allow-env scripts/sync_external_binaries.ts --apply
 *   deno run --allow-read --allow-env scripts/sync_external_binaries.ts --check [--strict]
 *
 * Override the mhwcode checkout path with `--mhwcode-dir <path>` or `MHWCODE_DIR`.
 *
 * @module
 */

interface SyncEntry {
  repo: "mhwcode";
  source: string;
  destination: string;
}

const SYNC_ENTRIES: readonly SyncEntry[] = [
  {
    repo: "mhwcode",
    source: "tools/atuin/gemini-takeout/import_gemini_threads.py",
    destination: "extensions/atuin/gemini-takeout/import_gemini_threads.py",
  },
];

function joinPath(...parts: string[]): string {
  return parts
    .map((part, idx) => {
      const normalized = part.replaceAll("\\", "/");
      if (idx === 0) return normalized.replace(/\/+$/, "");
      return normalized.replace(/^\/+|\/+$/g, "");
    })
    .filter((part) => part.length > 0)
    .join("/");
}

function dirname(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/");
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return ".";
  return normalized.slice(0, idx);
}

async function sha256Hex(filePath: string): Promise<string | null> {
  try {
    const data = await Deno.readFile(filePath);
    const digest = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      return null;
    }
    throw err;
  }
}

function parseArgs(args: string[]): {
  mode: "apply" | "check";
  strict: boolean;
  mhwcodeDir: string;
} {
  let mode: "apply" | "check" | null = null;
  let strict = false;
  let mhwcodeDir = Deno.env.get("MHWCODE_DIR") ??
    joinPath(Deno.cwd(), "..", "mhwcode");

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--apply") {
      mode = "apply";
    } else if (arg === "--check") {
      mode = "check";
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--mhwcode-dir") {
      const next = args[++i];
      if (!next) {
        throw new Error("--mhwcode-dir requires a path argument");
      }
      mhwcodeDir = next;
    } else if (arg.startsWith("--mhwcode-dir=")) {
      mhwcodeDir = arg.slice("--mhwcode-dir=".length);
    } else if (arg === "--") {
      continue;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    mode: mode ?? "check",
    strict,
    mhwcodeDir,
  };
}

async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    const stat = await Deno.stat(dirPath);
    return stat.isDirectory;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      return false;
    }
    throw err;
  }
}

async function main(): Promise<number> {
  const opts = parseArgs(Deno.args);
  const repoDirs: Record<SyncEntry["repo"], string> = {
    mhwcode: opts.mhwcodeDir,
  };

  if (!(await directoryExists(repoDirs.mhwcode))) {
    const message =
      `Source repository 'mhwcode' not found at ${repoDirs.mhwcode}`;
    if (opts.strict || opts.mode === "apply") {
      console.error(`ERROR: ${message}`);
      return 1;
    }
    console.log(`SKIP: ${message} (pass --strict to require it)`);
    return 0;
  }

  let drift = 0;
  for (const entry of SYNC_ENTRIES) {
    const srcPath = joinPath(repoDirs[entry.repo], entry.source);
    const dstPath = joinPath(Deno.cwd(), entry.destination);
    const srcHash = await sha256Hex(srcPath);
    if (srcHash === null) {
      console.error(`ERROR: missing source file: ${srcPath}`);
      return 1;
    }
    const dstHash = await sha256Hex(dstPath);

    if (opts.mode === "apply") {
      if (srcHash === dstHash) {
        console.log(`unchanged ${entry.destination} (sha256=${srcHash})`);
        continue;
      }
      await Deno.mkdir(dirname(dstPath), { recursive: true });
      await Deno.copyFile(srcPath, dstPath);
      console.log(`updated   ${entry.destination} (sha256=${srcHash})`);
    } else {
      if (dstHash === null) {
        console.error(
          `MISSING   ${entry.destination} (expected sha256=${srcHash} from ${entry.repo}:${entry.source})`,
        );
        drift++;
      } else if (dstHash !== srcHash) {
        console.error(
          `DRIFT     ${entry.destination} (dst=${dstHash}, src=${srcHash} from ${entry.repo}:${entry.source})`,
        );
        drift++;
      } else {
        console.log(`ok        ${entry.destination} (sha256=${srcHash})`);
      }
    }
  }

  if (drift > 0) {
    console.error(
      `${drift} synced binary file(s) out of date. Run: deno task sync:binaries`,
    );
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  Deno.exit(await main());
}
