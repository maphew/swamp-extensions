/** Collector-local read-only probe. Defines the probe contract locally. */
export type Probe = (
  command: string,
  args: string[],
  cwd: string,
  timeoutMs?: number,
  env?: Record<string, string>,
  signal?: AbortSignal,
) => Promise<{ code: number; stdout: string; stderr: string }>;

// Preserve executable selection and transport/auth settings, but no inherited
// repository, index, object, namespace, discovery or config-injection routing.
const gitTransport = new Set([
  "GIT_EXEC_PATH",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_SSH_VARIANT",
  "GIT_ASKPASS",
  "GIT_TERMINAL_PROMPT",
  "GIT_PROXY_COMMAND",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
  "GIT_SSL_CERT",
  "GIT_SSL_KEY",
  "GIT_SSL_NO_VERIFY",
  "GIT_SSL_CERT_PASSWORD_PROTECTED",
]);

export function landingEnvironment(
  command: string,
  env: Record<string, string>,
): Record<string, string> {
  const inherited = Deno.env.toObject();
  if (command === "git") {
    for (const key of Object.keys(inherited)) {
      if (key.startsWith("GIT_") && !gitTransport.has(key)) {
        delete inherited[key];
      }
    }
  }
  return { ...inherited, ...env, LC_ALL: "C" };
}

/** Bounded direct-child probe for read-only Git/bd queries, not a process-tree supervisor.
 * Optional signal is for direct callers; the collector's Probe API is unchanged.
 */
export const landingProbe = async (
  command: string,
  args: string[],
  cwd: string,
  timeoutMs = 5000,
  env: Record<string, string> = {},
  signal?: AbortSignal,
): ReturnType<Probe> => {
  signal?.throwIfAborted();
  const controller = new AbortController();
  // swamp-quality-ignore deno-command
  const child = new Deno.Command(command, {
    args,
    cwd,
    clearEnv: true,
    env: landingEnvironment(command, env),
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const cancel = () => {
    controller.abort(Error("Landing probe timed out or cancelled"));
    try {
      child.kill("SIGKILL");
    } catch { /* already exited */ }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, timeoutMs);
  const read = (stream: ReadableStream<Uint8Array>) =>
    new Response(stream.pipeThrough(new TransformStream(), {
      signal: controller.signal,
    })).text();
  try {
    const [status, stdout, stderr] = await Promise.all([
      child.status,
      read(child.stdout),
      read(child.stderr),
    ]);
    controller.signal.throwIfAborted();
    return { code: status.code, stdout, stderr };
  } finally {
    await child.status;
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
};
