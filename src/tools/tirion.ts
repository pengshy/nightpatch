import fs from "node:fs";
import path from "node:path";
import { runProcess } from "./exec.js";
import type { TirionRunResult, VulnerabilityTask } from "../types.js";

export interface TirionInvokeOptions {
  tirionBin: string;
  repoDir: string;
  taskId: string;
  prompt: string;
  timeoutSeconds?: number;
  maxModelRequests?: number;
  allowNetwork?: boolean;
}

/**
 * Tirion requires caller session IDs to start with an ASCII letter/digit,
 * contain only [a-zA-Z0-9._-], max 128 chars, and NOT start with "sess_".
 */
export function buildTirionSessionId(taskId: string): string {
  const collapsed = taskId.replace(/[^a-zA-Z0-9._-]+/g, "-");
  let start = 0;
  let end = collapsed.length;
  while (start < end && collapsed[start] === "-") start += 1;
  while (end > start && collapsed[end - 1] === "-") end -= 1;
  const slug = collapsed.slice(start, end).slice(0, 96);
  return `nightpatch-${slug || "task"}`;
}

export function resolveTirionBinary(configuredBin: string): string {
  if (configuredBin !== "tirion") {
    return configuredBin;
  }
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const candidate = path.join(
      process.env.LOCALAPPDATA,
      "Programs",
      "tirion",
      "tirion.exe",
    );
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return configuredBin;
}

export function buildTirionArgs(options: TirionInvokeOptions): string[] {
  const sessionId = buildTirionSessionId(options.taskId);
  const timeoutSec = options.timeoutSeconds ?? 300;
  const maxRequests = options.maxModelRequests ?? 25;

  const args = [
    "-C",
    options.repoDir,
    "--mode",
    "build",
    "--access",
    "workspace",
    "--in-process",
    "--session-id",
    sessionId,
    "--resume-existing",
    "--format",
    "result-json",
    "-q",
    "--prompt-permission-mode",
    "auto-approve-ask",
    "--timeout",
    String(timeoutSec),
    "--max-model-requests",
    String(maxRequests),
  ];

  if (options.allowNetwork) {
    args.push("--allow-network");
  }

  args.push("--prompt", options.prompt);
  return args;
}

interface RawTirionResultJson {
  final_text?: string;
  answer?: string;
  exit_classification?: string;
  session_id?: string;
  cost_usd?: number;
  total_cost_usd?: number;
  usage?: {
    cost_usd?: number;
    total_cost_usd?: number;
  };
}

export function parseTirionResultJson(
  stdout: string,
  fallbackSessionId: string,
  exitCode: number,
  durationMs: number,
): TirionRunResult {
  const trimmed = stdout.trim();
  const jsonStart = trimmed.indexOf("{");
  const jsonEnd = trimmed.lastIndexOf("}");

  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(
        trimmed.slice(jsonStart, jsonEnd + 1),
      ) as RawTirionResultJson;
      const costUsd =
        parsed.cost_usd ??
        parsed.total_cost_usd ??
        parsed.usage?.cost_usd ??
        parsed.usage?.total_cost_usd ??
        0;
      const exitClassification =
        parsed.exit_classification ?? (exitCode === 0 ? "success" : "error");
      return {
        ok: exitCode === 0 && exitClassification === "success",
        exitCode,
        exitClassification,
        sessionId: parsed.session_id ?? fallbackSessionId,
        finalText: parsed.final_text ?? parsed.answer ?? trimmed,
        costUsd: Number.isFinite(costUsd) ? costUsd : 0,
        durationMs,
        rawOutput: trimmed.slice(0, 4000),
      };
    } catch {
      // Fall through to raw text handling
    }
  }

  return {
    ok: exitCode === 0,
    exitCode,
    exitClassification: exitCode === 0 ? "success" : "error",
    sessionId: fallbackSessionId,
    finalText: trimmed.slice(0, 2000),
    costUsd: 0,
    durationMs,
    rawOutput: trimmed.slice(0, 4000),
  };
}

export function buildRemediationPrompt(
  task: VulnerabilityTask,
  retryFeedback?: string,
  packageManager: "pnpm" | "npm" = "npm",
): string {
  const lockfile =
    packageManager === "pnpm" ? "pnpm-lock.yaml" : "package-lock.json";
  const testCmd = `${packageManager} test`;
  const lines: string[] = [
    "You are the NightPatch autonomous security & upgrade coding agent (running via Tirion under Omega orchestration).",
    "",
    `Task ID: ${task.id}`,
    `Task Type: ${task.kind}`,
    `Severity: ${task.severity}`,
    `Title: ${task.title}`,
    `Target: ${task.target}${task.line ? ` (line ${task.line})` : ""}`,
    `Reference: ${task.referenceId}`,
    "",
    "Details:",
    task.description,
    "",
    "Strict requirements:",
  ];

  if (task.kind === "dependency_cve" || task.kind === "dependency_outdated") {
    lines.push(
      `1. Upgrade "${task.target}"${task.targetVersion ? ` to version "${task.targetVersion}" (or latest compatible patched version)` : ""} in package.json and update ${lockfile} using ${packageManager}.`,
      "2. If the upgrade introduces breaking API changes, minimally adapt the codebase to preserve existing behavior.",
      `3. Run \`${testCmd}\` to verify every test passes.`,
      "4. Do NOT disable tests, do NOT weaken security checks, and do NOT touch unrelated files.",
    );
  } else {
    lines.push(
      `1. Fix the security issue/hotspot in "${task.target}" cleanly at its root cause.`,
      "2. Add or update a focused regression test verifying the fix without weakening existing tests.",
      `3. Run \`${testCmd}\` to verify the full test suite passes.`,
      "4. Keep code clean, low complexity, and SonarQube Quality Gate compliant. Do NOT suppress warnings with NOSONAR.",
    );
  }

  if (retryFeedback) {
    lines.push(
      "",
      "Previous attempt failed verification. Fix the issue described below without reverting unrelated good work:",
      retryFeedback.slice(0, 2500),
    );
  }

  lines.push(
    "",
    "At the end, output a concise 3-line summary: (1) files changed, (2) verification result, (3) any caveats for the morning report.",
  );

  return lines.join("\n");
}

export async function invokeTirionHeadless(
  options: TirionInvokeOptions,
): Promise<TirionRunResult> {
  const bin = resolveTirionBinary(options.tirionBin);
  const args = buildTirionArgs(options);
  const sessionId = buildTirionSessionId(options.taskId);
  const timeoutMs = ((options.timeoutSeconds ?? 300) + 30) * 1000;

  const res = await runProcess(bin, args, {
    cwd: options.repoDir,
    timeoutMs,
  });

  return parseTirionResultJson(
    res.stdout || res.stderr,
    sessionId,
    res.exitCode,
    res.durationMs,
  );
}
