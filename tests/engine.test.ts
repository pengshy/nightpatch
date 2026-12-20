import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { ShiftLogger } from "../src/logger.js";
import { DurableShiftLedger } from "../src/state/ledger.js";
import { GitWorkspace } from "../src/tools/git.js";
import { runProcess } from "../src/tools/exec.js";
import { SonarQubeClient } from "../src/tools/sonarqube.js";
import { GitHubPrClient } from "../src/tools/github.js";
import { NightPatchOmegaCrew } from "../src/agents/crew.js";
import {
  createInitialShiftState,
  NightShiftEngine,
  type EngineAdapters,
} from "../src/orchestrator/engine.js";
import { renderMorningReportMarkdown } from "../src/report/morning-report.js";
import type { VulnerabilityTask } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempGitRepo(repoDir: string): Promise<void> {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({ name: "target-demo", version: "1.0.0" }, null, 2),
    "utf8",
  );
  fs.writeFileSync(path.join(repoDir, "app.js"), "module.exports = 'v1';\n", "utf8");

  await runProcess("git", ["init", "-b", "main"], { cwd: repoDir });
  await runProcess("git", ["config", "user.email", "nightpatch@example.com"], {
    cwd: repoDir,
  });
  await runProcess("git", ["config", "user.name", "NightPatch Bot"], {
    cwd: repoDir,
  });
  await runProcess("git", ["add", "-A"], { cwd: repoDir });
  await runProcess("git", ["commit", "-m", "chore: initial target commit"], {
    cwd: repoDir,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
});

describe("NightShiftEngine pull-the-plug recovery and honest rollback", () => {
  it(
    "recovers from mid-flight crash without redoing finished tasks and rolls back failing tasks honestly",
    async () => {
    const rootDir = makeTempDir("nightpatch-e2e-");
    const repoDir = path.join(rootDir, "target-repo");
    const stateDir = path.join(rootDir, "state");
    const runsDir = path.join(rootDir, "runs");
    await initTempGitRepo(repoDir);

    const config = loadConfig({
      OMEGA_MODEL: "echo",
      DRY_RUN: "true",
      TARGET_REPO_DIR: repoDir,
      TARGET_BASE_BRANCH: "main",
      NIGHTPATCH_STATE_DIR: stateDir,
      NIGHTPATCH_RUNS_DIR: runsDir,
      MAX_ATTEMPTS_PER_TASK: "2",
      SHIFT_DURATION_HOURS: "1",
      CYCLE_INTERVAL_SECONDS: "5",
    });

    const now = new Date().toISOString();
    const tasks: VulnerabilityTask[] = [
      {
        id: "cve-alpha",
        kind: "dependency_cve",
        severity: "CRITICAL",
        title: "Upgrade alpha to fix RCE",
        description: "Upgrade alpha",
        target: "alpha",
        referenceId: "GHSA-alpha",
        status: "QUEUED",
        attempts: [],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "sonar-beta",
        kind: "sonar_vulnerability",
        severity: "HIGH",
        title: "Fix CORS wildcard in app.js",
        description: "Restrict CORS origin",
        target: "app.js",
        referenceId: "javascript:S5122",
        status: "QUEUED",
        attempts: [],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "cve-gamma-breaking",
        kind: "dependency_cve",
        severity: "MEDIUM",
        title: "Upgrade gamma (breaking API)",
        description: "Breaking major upgrade",
        target: "gamma",
        referenceId: "GHSA-gamma",
        status: "QUEUED",
        attempts: [],
        createdAt: now,
        updatedAt: now,
      },
    ];

    const tirionCalls: Record<string, number> = {};

    const buildAdapters = (logger: ShiftLogger): EngineAdapters => {
      const git = new GitWorkspace(repoDir, "main");
      const sonar = new SonarQubeClient({ hostUrl: "https://sonarcloud.io" });
      const crew = new NightPatchOmegaCrew(config, logger, {
        getDiffStat: () => git.getDiffStat(),
      });

      return {
        git,
        sonar,
        crew,
        scanAudit: async () => ({
          summary: { critical: 1, high: 1, moderate: 1, low: 0, total: 3 },
          tasks,
        }),
        scanOutdated: async () => [],
        runTests: async () => {
          const branch = await git.getCurrentBranch();
          if (branch.includes("cve-gamma-breaking")) {
            return { passed: false, outputSnippet: "FAIL test/api.test.js: breaking API" };
          }
          return { passed: true, outputSnippet: "12 passing (120ms)" };
        },
        runTirion: async (task) => {
          tirionCalls[task.id] = (tirionCalls[task.id] ?? 0) + 1;
          fs.writeFileSync(
            path.join(repoDir, "app.js"),
            `module.exports = 'patched-${task.id}';\n`,
            "utf8",
          );
          return {
            ok: true,
            exitCode: 0,
            exitClassification: "success",
            sessionId: `nightpatch-${task.id}`,
            finalText: `Applied verified patch for ${task.id}`,
            costUsd: 0.002,
            durationMs: 25,
            rawOutput: "{}",
          };
        },
        sleep: async () => undefined,
      };
    };

    // === RUN 1: Complete task #1 (cve-alpha), then simulate PULL-THE-PLUG during task #2 (sonar-beta) ===
    const firstBoot = DurableShiftLedger.loadOrCreate(stateDir, () =>
      createInitialShiftState(config, "shift-plug-test"),
    );
    const logger1 = new ShiftLogger(runsDir, "shift-plug-test", false);
    const engine1 = new NightShiftEngine(
      config,
      firstBoot.ledger,
      logger1,
      buildAdapters(logger1),
    );

    // Run task #1 completely
    await engine1.runShift({ maxTasks: 1 });
    expect(firstBoot.ledger.getTask("cve-alpha")?.status).toBe("DONE");
    expect(tirionCalls["cve-alpha"]).toBe(1);

    // Simulate hard crash mid-PATCHING on task #2 with dirty uncommitted file in working tree
    const git = new GitWorkspace(repoDir, "main");
    await git.ensureTaskBranch("nightpatch/sonar-beta");
    fs.writeFileSync(path.join(repoDir, "HALF_WRITTEN.tmp"), "corrupt-partial-edit", "utf8");
    firstBoot.ledger.updateTaskStatus("sonar-beta", "PATCHING", {
      branchName: "nightpatch/sonar-beta",
    });
    firstBoot.ledger.getState().status = "RUNNING";
    firstBoot.ledger.persist();

    // === RUN 2: Cold restart after pull-the-plug ===
    const secondBoot = DurableShiftLedger.loadOrCreate(stateDir, () =>
      createInitialShiftState(config, "should-not-create-new"),
    );
    expect(secondBoot.resumed).toBe(true);
    expect(secondBoot.ledger.getState().shiftId).toBe("shift-plug-test");

    const logger2 = new ShiftLogger(runsDir, "shift-plug-test", false);
    const engine2 = new NightShiftEngine(
      config,
      secondBoot.ledger,
      logger2,
      buildAdapters(logger2),
    );

    const finalState = await engine2.runShift({ maxTasks: 2 });

    // 1. Task #1 was NOT redone!
    expect(tirionCalls["cve-alpha"]).toBe(1);
    expect(finalState.tasks.find((t) => t.id === "cve-alpha")?.status).toBe("DONE");

    // 2. Task #2 recovered cleanly, cleaned partial file, and completed!
    expect(finalState.crashRecoveries).toHaveLength(1);
    expect(finalState.crashRecoveries[0]?.interruptedTaskId).toBe("sonar-beta");
    expect(finalState.crashRecoveries[0]?.workspaceCleaned).toBe(true);
    expect(fs.existsSync(path.join(repoDir, "HALF_WRITTEN.tmp"))).toBe(false);
    expect(finalState.tasks.find((t) => t.id === "sonar-beta")?.status).toBe("DONE");

    // 3. Task #3 exhausted retries and honestly rolled back, leaving main clean!
    expect(finalState.tasks.find((t) => t.id === "cve-gamma-breaking")?.status).toBe(
      "ROLLED_BACK",
    );
    expect(await git.getCurrentBranch()).toBe("main");
    expect(await git.isDirty()).toBe(false);

    // 4. Omega durable runs were persisted to disk!
    expect(finalState.omegaDurableRunIds.length).toBeGreaterThanOrEqual(4);
    expect(fs.existsSync(path.join(stateDir, "omega-durable-runs.json"))).toBe(true);

    // 5. Morning Report accurately reflects shipped patches, honest failures, and crash recovery!
    const reportMd = renderMorningReportMarkdown(finalState);
    expect(reportMd).toContain("Ready to Merge");
    expect(reportMd).toContain("cve-alpha");
    expect(reportMd).toContain("sonar-beta");
    expect(reportMd).toContain("Honest Failures & Needs Your Decision");
    expect(reportMd).toContain("cve-gamma-breaking");
    expect(reportMd).toContain("Crash & Pull-the-Plug Resilience Log");
    },
    30_000,
  );

  it(
    "handles SonarQube verification pass, cloud fallback on Automatic Analysis, and budget stop",
    async () => {
      const rootDir = makeTempDir("nightpatch-sonar-");
      const repoDir = path.join(rootDir, "target-repo");
      const stateDir = path.join(rootDir, "state");
      const runsDir = path.join(rootDir, "runs");
      await initTempGitRepo(repoDir);

      const config = loadConfig({
        OMEGA_MODEL: "echo",
        DRY_RUN: "false",
        SONAR_TOKEN: "tok",
        TARGET_SONAR_PROJECT_KEY: "demo_proj",
        TARGET_REPO_DIR: repoDir,
        TARGET_BASE_BRANCH: "main",
        NIGHTPATCH_STATE_DIR: stateDir,
        NIGHTPATCH_RUNS_DIR: runsDir,
        MAX_ATTEMPTS_PER_TASK: "2",
        MAX_BUDGET_USD: "0.001",
      });

      const git = new GitWorkspace(repoDir, "main");
      const logger = new ShiftLogger(runsDir, "shift-sonar-test", false);
      const crew = new NightPatchOmegaCrew(config, logger);
      const sonar = new SonarQubeClient({
        hostUrl: "https://sonarcloud.io",
        token: "tok",
      });
      sonar.fetchProjectSnapshot = async () => ({
        qualityGate: "OK",
        vulnerabilities: 1,
        securityHotspots: 0,
        bugs: 0,
        codeSmells: 0,
      });
      sonar.fetchSecurityIssues = async () => [
        {
          key: "AY-1",
          rule: "typescript:S2871",
          severity: "CRITICAL",
          component: "demo_proj:app.js",
          filePath: "app.js",
          line: 1,
          message: "Use localeCompare",
          type: "VULNERABILITY",
        },
      ];
      sonar.runScan = async () => ({
        ok: false,
        outputSnippet: "You are running CI analysis while Automatic Analysis is enabled",
      });
      sonar.fetchQualityGate = async () => ({ status: "OK", conditions: [] });

      const { ledger } = DurableShiftLedger.loadOrCreate(stateDir, () =>
        createInitialShiftState(config, "shift-sonar-test"),
      );

      git.pushBranch = async () => ({ ok: true });
      const github = new GitHubPrClient({
        repoUrl: "https://github.com/pengshy/json-server.git",
        token: "ghp_test",
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          if (init?.method === "GET") {
            return new Response(JSON.stringify([]), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              html_url: "https://github.com/pengshy/json-server/pull/99",
              number: 99,
            }),
            { status: 201 },
          );
        }) as unknown as typeof fetch,
      });

      const engine = new NightShiftEngine(config, ledger, logger, {
        git,
        sonar,
        github,
        crew,
        scanAudit: async () => ({
          summary: { critical: 0, high: 0, moderate: 0, low: 0, total: 0 },
          tasks: [],
        }),
        scanOutdated: async () => [],
        runTests: async () => ({ passed: true, outputSnippet: "all pass" }),
        runTirion: async (task) => {
          fs.writeFileSync(path.join(repoDir, "app.js"), "module.exports = 'v2';\n", "utf8");
          return {
            ok: true,
            exitCode: 0,
            exitClassification: "success",
            sessionId: `nightpatch-${task.id}`,
            finalText: "Fixed S2871",
            costUsd: 0.005,
            durationMs: 10,
            rawOutput: "{}",
          };
        },
        sleep: async () => undefined,
      });

      const finalState = await engine.runShift({ maxTasks: 5 });
      expect(finalState.tasks[0]?.status).toBe("DONE");
      expect(finalState.tasks[0]?.prUrl).toBe(
        "https://github.com/pengshy/json-server/pull/99",
      );
      expect(finalState.status).toBe("STOPPED_BUDGET");
      const md = renderMorningReportMarkdown(finalState);
      expect(md).toContain("https://github.com/pengshy/json-server/pull/99");
    },
    30_000,
  );
});
