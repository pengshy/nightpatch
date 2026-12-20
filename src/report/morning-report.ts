import fs from "node:fs";
import path from "node:path";
import type { NightShiftState, VulnerabilityTask } from "../types.js";

function formatDuration(startedAt: string, endedAt?: string): string {
  const startMs = Date.parse(startedAt);
  const endMs = endedAt ? Date.parse(endedAt) : Date.now();
  const totalSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  return `${hours}h ${minutes}m ${seconds}s`;
}

function formatDelta(before: number | undefined, after: number | undefined): string {
  if (before === undefined || after === undefined) {
    return "n/a";
  }
  const diff = after - before;
  if (diff === 0) return "0";
  return diff > 0 ? `+${diff}` : `${diff}`;
}

function renderScorecard(state: NightShiftState): string {
  const base = state.baselineSnapshot;
  const latest = state.latestSnapshot ?? base;
  if (!base || !latest) {
    return "_No baseline security snapshot captured yet._";
  }

  const rows: string[] = [
    "| Metric | Night Start | Morning End | Delta |",
    "| :--- | :---: | :---: | :---: |",
    `| npm audit — Critical | ${base.npmAudit.critical} | ${latest.npmAudit.critical} | ${formatDelta(base.npmAudit.critical, latest.npmAudit.critical)} |`,
    `| npm audit — High | ${base.npmAudit.high} | ${latest.npmAudit.high} | ${formatDelta(base.npmAudit.high, latest.npmAudit.high)} |`,
    `| npm audit — Moderate | ${base.npmAudit.moderate} | ${latest.npmAudit.moderate} | ${formatDelta(base.npmAudit.moderate, latest.npmAudit.moderate)} |`,
    `| npm audit — Total | ${base.npmAudit.total} | ${latest.npmAudit.total} | ${formatDelta(base.npmAudit.total, latest.npmAudit.total)} |`,
  ];

  if (base.sonar && latest.sonar) {
    rows.push(
      `| SonarQube Quality Gate | ${base.sonar.qualityGate} | ${latest.sonar.qualityGate} | - |`,
      `| SonarQube Vulnerabilities | ${base.sonar.vulnerabilities} | ${latest.sonar.vulnerabilities} | ${formatDelta(base.sonar.vulnerabilities, latest.sonar.vulnerabilities)} |`,
      `| SonarQube Security Hotspots | ${base.sonar.securityHotspots} | ${latest.sonar.securityHotspots} | ${formatDelta(base.sonar.securityHotspots, latest.sonar.securityHotspots)} |`,
      `| SonarQube Bugs | ${base.sonar.bugs} | ${latest.sonar.bugs} | ${formatDelta(base.sonar.bugs, latest.sonar.bugs)} |`,
    );
  }

  return rows.join("\n");
}

function renderShippedSection(doneTasks: VulnerabilityTask[]): string {
  if (doneTasks.length === 0) {
    return "_No patches cleared both test suite and SonarQube verification during this shift._";
  }

  return doneTasks
    .map((task) => {
      const lastAttempt = task.attempts[task.attempts.length - 1];
      const parts = [
        `### [${task.severity}] ${task.title}`,
        `- **Task ID:** \`${task.id}\` (${task.kind})`,
        `- **Target:** \`${task.target}\` · **Ref:** \`${task.referenceId}\``,
        `- **Branch / Commit:** \`${task.branchName ?? "n/a"}\` (${task.commitSha ?? "uncommitted"})`,
        ...(task.prUrl ? [`- **Draft PR:** [${task.prUrl}](${task.prUrl})`] : []),
        `- **Verification:** Tests PASSED · SonarQube Gate \`${lastAttempt?.sonarGateStatus ?? "SKIPPED"}\` · Attempts: ${task.attempts.length}`,
      ];
      if (lastAttempt?.tirionSessionId) {
        parts.push(`- **Tirion Session:** \`${lastAttempt.tirionSessionId}\``);
      }
      if (task.diffSummary) {
        parts.push(`- **Diff Stat:** \`${task.diffSummary.replace(/\r?\n/g, " | ")}\``);
      }
      if (lastAttempt?.tirionSummary) {
        parts.push(`- **What changed:** ${lastAttempt.tirionSummary.split(/\r?\n/)[0]}`);
      }
      return parts.join("\n");
    })
    .join("\n\n");
}

function renderHonestFailuresSection(failedTasks: VulnerabilityTask[]): string {
  if (failedTasks.length === 0) {
    return "_Zero failed or rolled-back tasks this shift. Every attempted task passed verification._";
  }

  return failedTasks
    .map((task) => {
      const lastAttempt = task.attempts[task.attempts.length - 1];
      const reason =
        task.humanActionNeeded ??
        lastAttempt?.failureReason ??
        "Exhausted retry attempts without passing tests and SonarQube verification.";
      const parts = [
        `### [${task.severity}] ${task.title}`,
        `- **Task ID:** \`${task.id}\` · **Status:** \`${task.status}\` (working tree safely rolled back to \`main\`)`,
        `- **Target:** \`${task.target}\` · **Ref:** \`${task.referenceId}\``,
        `- **Attempts made:** ${task.attempts.length}`,
        `- **What went wrong (honest diagnosis):** ${reason}`,
      ];
      if (lastAttempt?.testOutputSnippet) {
        const oneLine = lastAttempt.testOutputSnippet
          .split(/\r?\n/)
          .filter(Boolean)
          .slice(-3)
          .join(" | ")
          .slice(0, 300);
        parts.push(`- **Last test/verify tail:** \`${oneLine}\``);
      }
      parts.push(
        `- **Suggested next step for you:** Review the breaking API change or security trade-off manually before re-enabling this task.`,
      );
      return parts.join("\n");
    })
    .join("\n\n");
}

function renderCrashRecoverySection(state: NightShiftState): string {
  if (state.crashRecoveries.length === 0) {
    return "_No unexpected crashes or process interruptions occurred during this shift._";
  }

  const lines = [
    "| Detected At | Interrupted Task | Previous Stage | Resumed From | Workspace Cleaned | Note |",
    "| :--- | :--- | :---: | :---: | :---: | :--- |",
  ];
  for (const ev of state.crashRecoveries) {
    lines.push(
      `| ${ev.detectedAt} | \`${ev.interruptedTaskId}\` | \`${ev.previousStatus}\` | \`${ev.resumedFromStatus}\` | ${ev.workspaceCleaned ? "Yes" : "No"} | ${ev.note} |`,
    );
  }
  return lines.join("\n");
}

export function renderMorningReportMarkdown(
  state: NightShiftState,
  executiveCommentary?: string,
): string {
  const doneTasks = state.tasks.filter((t) => t.status === "DONE");
  const failedTasks = state.tasks.filter(
    (t) => t.status === "ROLLED_BACK" || t.status === "SKIPPED",
  );
  const remainingTasks = state.tasks.filter(
    (t) => t.status !== "DONE" && t.status !== "ROLLED_BACK" && t.status !== "SKIPPED",
  );
  const duration = formatDuration(state.startedAt, state.endedAt);

  const sections: string[] = [
    `# NightPatch Morning Handover Report`,
    "",
    `> **Shift ID:** \`${state.shiftId}\` · **Status:** \`${state.status}\` · **Duration:** ${duration} · **Estimated Cost:** $${state.estimatedTotalCostUsd.toFixed(4)}`,
    "",
    "## Coffee-Length TL;DR",
    "",
    executiveCommentary?.trim()
      ? executiveCommentary.trim()
      : `Good morning. While you slept (${duration}, ${state.cycleCount} patrol cycles), the NightPatch Omega + Tirion + SonarQube crew processed **${doneTasks.length + failedTasks.length}** security & upgrade items: **${doneTasks.length} verified & ready to merge**, **${failedTasks.length} honestly rolled back for human review**, and **${remainingTasks.length} left queued**.`,
    "",
    `- **Verified & Ready to Merge:** ${doneTasks.length}`,
    `- **Rolled Back / Needs Your Call:** ${failedTasks.length}`,
    `- **Still Queued for Next Shift:** ${remainingTasks.length}`,
    `- **Crash / Pull-the-Plug Recoveries:** ${state.crashRecoveries.length}`,
    `- **Omega Durable Runs Recorded:** ${state.omegaDurableRunIds.length}`,
    `- **Idempotent Side-Effects Logged:** ${state.sideEffects.length}`,
    "",
    "## Before vs. After Security Scorecard",
    "",
    renderScorecard(state),
    "",
    "## Ready to Merge (Tests + SonarQube Verified)",
    "",
    renderShippedSection(doneTasks),
    "",
    "## Honest Failures & Needs Your Decision",
    "",
    renderHonestFailuresSection(failedTasks),
    "",
    "## Crash & Pull-the-Plug Resilience Log",
    "",
    renderCrashRecoverySection(state),
    "",
    "## Shift Telemetry",
    "",
    `- **Started:** ${state.startedAt}`,
    `- **Ended / Last Heartbeat:** ${state.endedAt ?? state.lastHeartbeatAt}`,
    `- **Target Repo:** \`${state.repoDir}\` (base: \`${state.baseBranch}\`)`,
    `- **Total Patrol Cycles:** ${state.cycleCount}`,
    `- **Estimated Model + Tirion Spend:** $${state.estimatedTotalCostUsd.toFixed(4)}`,
    "",
  ];

  return sections.join("\n");
}

export function writeMorningReportFiles(
  runsDir: string,
  state: NightShiftState,
  executiveCommentary?: string,
): { markdownPath: string; jsonPath: string } {
  fs.mkdirSync(runsDir, { recursive: true });
  const md = renderMorningReportMarkdown(state, executiveCommentary);
  const markdownPath = path.join(runsDir, `morning-report-${state.shiftId}.md`);
  const latestMarkdownPath = path.join(runsDir, "MORNING_REPORT.md");
  const jsonPath = path.join(runsDir, `morning-report-${state.shiftId}.json`);

  fs.writeFileSync(markdownPath, md, "utf8");
  fs.writeFileSync(latestMarkdownPath, md, "utf8");
  fs.writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        executiveCommentary: executiveCommentary ?? null,
        state,
      },
      null,
      2,
    ),
    "utf8",
  );

  return { markdownPath, jsonPath };
}
