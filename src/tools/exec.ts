import { spawn } from "node:child_process";

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;

function resolveCommandForPlatform(
  command: string,
  args: string[],
): {
  cmd: string;
  finalArgs: string[];
} {
  if (process.platform !== "win32") {
    return { cmd: command, finalArgs: args };
  }
  const lower = command.toLowerCase();
  if (
    lower === "npm" ||
    lower === "npx" ||
    lower === "pnpm" ||
    lower === "omega"
  ) {
    return {
      cmd: process.env.ComSpec || "cmd.exe",
      finalArgs: ["/d", "/s", "/c", `${command}.cmd`, ...args],
    };
  }
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    return {
      cmd: process.env.ComSpec || "cmd.exe",
      finalArgs: ["/d", "/s", "/c", command, ...args],
    };
  }
  return { cmd: command, finalArgs: args };
}

function appendCapped(
  current: string,
  chunk: string,
  maxBytes: number,
): string {
  if (current.length >= maxBytes) {
    return current;
  }
  const remaining = maxBytes - current.length;
  return current + chunk.slice(0, remaining);
}

/**
 * Safe subprocess runner that always passes arguments as an array
 * and enforces an optional wall-clock timeout.
 */
export function runProcess(
  command: string,
  args: string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  const startedAt = Date.now();
  const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const { cmd, finalArgs } = resolveCommandForPlatform(command, args);

  return new Promise((resolve) => {
    const child = spawn(cmd, finalArgs, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
            setTimeout(() => child.kill("SIGKILL"), 3000).unref();
          }, options.timeoutMs)
        : undefined;

    child.stdout?.on("data", (buf: Buffer) => {
      stdout = appendCapped(stdout, buf.toString("utf8"), maxBytes);
    });

    child.stderr?.on("data", (buf: Buffer) => {
      stderr = appendCapped(stderr, buf.toString("utf8"), maxBytes);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        exitCode: 1,
        stdout,
        stderr: appendCapped(stderr, `\n${err.message}`, maxBytes),
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    });
  });
}
