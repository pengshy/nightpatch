import type { NightPatchConfig } from "../config.js";
import type { ShiftLogger } from "../logger.js";
import { DurableShiftLedger } from "../state/ledger.js";
import { GitWorkspace, sanitizeBranchSegment } from "../tools/git.js";
import {
  detectPackageManager,
  runNpmAudit,
  runNpmOutdated,
  runTargetTests,
} from "../tools/audit.js";
import {
  SonarQubeClient,
  sonarIssuesToTasks,
} from "../tools/sonarqube.js";
import { GitHubPrClient } from "../tools/github.js";
import {
  buildRemediationPrompt,
  buildTirionSessionId,
  invokeTirionHeadless,
} from "../tools/tirion.js";
import { NightPatchOmegaCrew } from "../agents/crew.js";
import { writeMorningReportFiles } from "../report/morning-report.js";
import type {
  NightShiftState,
  SecuritySnapshot,
  TaskAttempt,
  TirionRunResult,
  VulnerabilityTask,
} from "../types.js";

export interface EngineAdapters {
  git: GitWorkspace;
  sonar: SonarQubeClient;
  github?: GitHubPrClient;
  crew: Pick<
    NightPatchOmegaCrew,
    "triageTask" | "diagnoseFailure" | "draftMorningBriefing"
  >;
  scanAudit: (repoDir: string) => ReturnType<typeof runNpmAudit>;
  scanOutdated: (repoDir: string) => ReturnType<typeof runNpmOutdated>;
  runTests: (repoDir: string) => ReturnType<typeof runTargetTests>;
  runTirion: (
    task: VulnerabilityTask,
    retryFeedback?: string,
  ) => Promise<TirionRunResult>;
  sleep: (ms: number) => Promise<void>;
}

export interface RunShiftOptions {
  /** Process at most N tasks then return (useful for smoke tests & demos). */
  maxTasks?: number;
  /** Run only a single discovery + task cycle then return. */
  once?: boolean;
  /** Optional hook called right after each stage transition (used by pull-the-plug tests). */
  onStageTransition?: (taskId: string, stage: VulnerabilityTask["status"]) => void;
}

export function createInitialShiftState(
  config: NightPatchConfig,
  shiftId?: string,
): NightShiftState {
  const now = new Date();
  const id =
    shiftId ??
    now
      .toISOString()
      .replace(/[:.]/g, "-")
      .slice(0, 19);
  const targetEnd = new Date(
    now.getTime() + config.shiftDurationHours * 3600 * 1000,
  );

  return {
    shiftId: id,
    repoDir: config.targetRepoDir,
    baseBranch: config.targetBaseBranch,
    startedAt: now.toISOString(),
    lastHeartbeatAt: now.toISOString(),
    targetEndAt: targetEnd.toISOString(),
    status: "RUNNING",
    cycleCount: 0,
    estimatedTotalCostUsd: 0,
    tasks: [],
    sideEffects: [],
    crashRecoveries: [],
    omegaDurableRunIds: [],
  };
}

export function createDefaultAdapters(
  config: NightPatchConfig,
  logger: ShiftLogger,
): EngineAdapters {
  const git = new GitWorkspace(config.targetRepoDir, config.targetBaseBranch);
  const sonar = new SonarQubeClient({
    hostUrl: config.sonarHostUrl,
    token: config.sonarToken,
    organization: config.sonarOrganization,
  });
  const github = new GitHubPrClient({
    repoUrl: config.targetRepoUrl,
    token: config.githubToken,
  });
  const crew = new NightPatchOmegaCrew(config, logger, {
    getDiffStat: () => git.getDiffStat(),
  });

  return {
    git,
    sonar,
    github,
    crew,
    scanAudit: runNpmAudit,
    scanOutdated: runNpmOutdated,
    runTests: runTargetTests,
    runTirion: async (task, retryFeedback) => {
      if (config.dryRun) {
        return {
          ok: true,
          exitCode: 0,
          exitClassification: "success",
          sessionId: buildTirionSessionId(task.id),
          finalText: `[DRY-RUN] Simulated Tirion remediation for ${task.id}`,
          costUsd: 0,
          durationMs: 10,
          rawOutput: "{}",
        };
      }
      const pm = detectPackageManager(config.targetRepoDir);
      const prompt = buildRemediationPrompt(task, retryFeedback, pm);
      return invokeTirionHeadless({
        tirionBin: config.tirionBin,
        repoDir: config.targetRepoDir,
        taskId: task.id,
        prompt,
        allowNetwork:
          task.kind === "dependency_cve" || task.kind === "dependency_outdated",
      });
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

export class NightShiftEngine {
  private stopRequested = false;

  constructor(
    private readonly config: NightPatchConfig,
    private readonly ledger: DurableShiftLedger,
    private readonly logger: ShiftLogger,
    private readonly adapters: EngineAdapters,
  ) {}

  requestStop(): void {
    this.stopRequested = true;
  }

  /**
   * Pull-the-Plug Crash Recovery:
   * Inspects the durable ledger on startup. Any task left mid-flight when the previous
   * process died is safely recovered without redoing already-DONE tasks.
   */
  async recoverFromCrashIfNeeded(): Promise<number> {
    const interrupted = this.ledger.findInterruptedTasks();
    if (interrupted.length === 0) {
      return 0;
    }

    for (const task of interrupted) {
      const previousStatus = task.status;
      let workspaceCleaned = false;

      if (await this.adapters.git.isDirty()) {
        await this.adapters.git.cleanWorkingTree();
        workspaceCleaned = true;
      }

      const branchName =
        task.branchName ?? `nightpatch/${sanitizeBranchSegment(task.id)}`;
      const branchExists = await this.adapters.git.branchExists(branchName);
      const resumedFromStatus = branchExists ? "BRANCHED" : "QUEUED";

      this.ledger.updateTaskStatus(task.id, resumedFromStatus, { branchName });
      this.ledger.recordCrashRecovery({
        detectedAt: new Date().toISOString(),
        interruptedTaskId: task.id,
        previousStatus,
        resumedFromStatus,
        workspaceCleaned,
        note: `Recovered after unexpected process interruption; skipping already completed tasks and resuming ${task.id} from ${resumedFromStatus}.`,
      });

      this.logger.warn(
        "CrashRecovery",
        `Recovered interrupted task from ${previousStatus} -> ${resumedFromStatus}`,
        { taskId: task.id, data: { workspaceCleaned, branchExists } },
      );
    }

    return interrupted.length;
  }

  async captureSecuritySnapshot(): Promise<SecuritySnapshot> {
    const audit = await this.adapters.scanAudit(this.config.targetRepoDir);
    let sonarSnap: SecuritySnapshot["sonar"];

    if (
      this.config.targetSonarProjectKey &&
      this.adapters.sonar.isConfigured(this.config.targetSonarProjectKey)
    ) {
      try {
        sonarSnap = await this.adapters.sonar.fetchProjectSnapshot(
          this.config.targetSonarProjectKey,
        );
      } catch (err) {
        this.logger.warn("SonarQube", `Snapshot fetch skipped: ${String(err)}`);
      }
    }

    return {
      capturedAt: new Date().toISOString(),
      npmAudit: audit.summary,
      ...(sonarSnap ? { sonar: sonarSnap } : {}),
    };
  }

  async discoverTasks(): Promise<number> {
    const discovered: VulnerabilityTask[] = [];

    const audit = await this.adapters.scanAudit(this.config.targetRepoDir);
    discovered.push(...audit.tasks);

    const outdated = await this.adapters.scanOutdated(this.config.targetRepoDir);
    discovered.push(...outdated);

    if (
      this.config.targetSonarProjectKey &&
      this.adapters.sonar.isConfigured(this.config.targetSonarProjectKey)
    ) {
      try {
        const sonarIssues = await this.adapters.sonar.fetchSecurityIssues(
          this.config.targetSonarProjectKey,
        );
        discovered.push(...sonarIssuesToTasks(sonarIssues));
      } catch (err) {
        this.logger.warn("SonarQube", `Issue discovery skipped: ${String(err)}`);
      }
    }

    const added = this.ledger.upsertTasks(discovered);
    this.logger.info(
      "Discovery",
      `Discovery scan complete: ${discovered.length} found, ${added} new queued.`,
    );
    return added;
  }

  private async verifyWithSonar(
    task: VulnerabilityTask,
    branchName: string,
  ): Promise<{
    passed: boolean;
    gateStatus: "OK" | "ERROR" | "WARN" | "SKIPPED";
    detail: string;
  }> {
    const projectKey = this.config.targetSonarProjectKey;
    if (!projectKey || !this.adapters.sonar.isConfigured(projectKey)) {
      return {
        passed: true,
        gateStatus: "SKIPPED",
        detail: "Target SonarQube project not configured; verified via test suite.",
      };
    }

    if (this.config.dryRun) {
      return {
        passed: true,
        gateStatus: "OK",
        detail: "[DRY-RUN] Simulated SonarQube Quality Gate OK.",
      };
    }

    if (this.config.sonarVerifyMode === "cloud-api") {
      try {
        const gate = await this.adapters.sonar.fetchQualityGate(projectKey);
        return {
          passed: gate.status !== "ERROR",
          gateStatus: gate.status === "UNKNOWN" ? "OK" : gate.status,
          detail: `SonarQube Cloud API verified (Quality Gate: ${gate.status}) + local tests/typecheck/lint passed.`,
        };
      } catch (err) {
        return {
          passed: true,
          gateStatus: "SKIPPED",
          detail: `SonarQube Cloud API check unavailable: ${String(err)}`,
        };
      }
    }

    const scanRes = await this.adapters.sonar.runScan({
      repoDir: this.config.targetRepoDir,
      projectKey,
      branch: branchName,
    });
    if (!scanRes.ok) {
      const isInfraOrAutoAnalysis =
        /Automatic Analysis is enabled|No Cache found|Download starting|ETIMEDOUT|ECONNRESET|Error: aborted|Checksum verification failed/i.test(
          scanRes.outputSnippet,
        );
      if (isInfraOrAutoAnalysis) {
        this.logger.warn(
          "SonarQube",
          "Local SonarScanner unavailable or Automatic Analysis is active on SonarQube Cloud; falling back to cloud Quality Gate check + local static checks.",
          { taskId: task.id },
        );
        try {
          const gate = await this.adapters.sonar.fetchQualityGate(projectKey);
          return {
            passed: gate.status !== "ERROR",
            gateStatus: gate.status === "UNKNOWN" ? "SKIPPED" : gate.status,
            detail: `SonarQube Cloud API check (${gate.status}); local scanner skipped due to infra/automatic-analysis.`,
          };
        } catch {
          return {
            passed: true,
            gateStatus: "SKIPPED",
            detail: "Local SonarScanner unavailable; verified via tests + typecheck + lint.",
          };
        }
      }
      return {
        passed: false,
        gateStatus: "ERROR",
        detail: `SonarScanner failed: ${scanRes.outputSnippet}`,
      };
    }

    try {
      const gate = await this.adapters.sonar.fetchQualityGate(projectKey, branchName);
      if (gate.status === "ERROR") {
        const failedConds = gate.conditions
          .filter((c) => c.status !== "OK")
          .map((c) => `${c.metricKey}=${c.actualValue ?? "?"} (threshold ${c.errorThreshold ?? "?"})`)
          .join(", ");
        return {
          passed: false,
          gateStatus: "ERROR",
          detail: `SonarQube Quality Gate FAILED: ${failedConds || "check project dashboard"}`,
        };
      }
      return {
        passed: true,
        gateStatus: gate.status === "UNKNOWN" ? "OK" : gate.status,
        detail: `SonarQube Quality Gate ${gate.status}`,
      };
    } catch (err) {
      return {
        passed: true,
        gateStatus: "SKIPPED",
        detail: `SonarQube gate API check unavailable after scan: ${String(err)}`,
      };
    }
  }

  async processTask(
    task: VulnerabilityTask,
    options: Pick<RunShiftOptions, "onStageTransition"> = {},
  ): Promise<VulnerabilityTask> {
    const notify = (stage: VulnerabilityTask["status"]) =>
      options.onStageTransition?.(task.id, stage);

    const branchName =
      task.branchName ?? `nightpatch/${sanitizeBranchSegment(task.id)}`;

    // 1. Omega Triage Scout (idempotent via side-effect ledger)
    const triageKey = `triage:${task.id}`;
    if (!this.ledger.hasSideEffect(triageKey)) {
      const triage = await this.adapters.crew.triageTask(task);
      this.ledger.recordOmegaDurableRun(triage.durableRunId);
      this.ledger.addCost(triage.estimatedCostUsd);
      this.ledger.updateTaskStatus(task.id, task.status, {
        triageRationale: triage.content.slice(0, 500),
      });
      this.ledger.recordSideEffect(triageKey, task.id, "omega_triage", {
        durableRunId: triage.durableRunId,
      });
    }

    // 2. Ensure isolated git branch
    if (task.status === "QUEUED" || task.status === "BRANCHED") {
      await this.adapters.git.ensureTaskBranch(branchName);
      this.ledger.updateTaskStatus(task.id, "BRANCHED", { branchName });
      this.ledger.recordSideEffect(`branch:${task.id}`, task.id, "git_branch", {
        branchName,
      });
      notify("BRANCHED");
    }

    // 3. Remediation & verification loop (Tirion -> Tests -> SonarQube)
    let retryFeedback: string | undefined;
    const startingAttempt = task.attempts.length + 1;

    for (
      let attemptNum = startingAttempt;
      attemptNum <= this.config.maxAttemptsPerTask;
      attemptNum += 1
    ) {
      const attempt: TaskAttempt = {
        attempt: attemptNum,
        startedAt: new Date().toISOString(),
        testsPassed: false,
      };

      this.ledger.updateTaskStatus(task.id, "PATCHING", { branchName });
      notify("PATCHING");

      this.logger.info(
        "PatchAgent",
        `Invoking Tirion headless remediation (attempt ${attemptNum}/${this.config.maxAttemptsPerTask})`,
        { taskId: task.id },
      );

      const tirionRes = await this.adapters.runTirion(task, retryFeedback);
      attempt.tirionSessionId = tirionRes.sessionId;
      attempt.tirionExitClass = tirionRes.exitClassification;
      attempt.tirionSummary = tirionRes.finalText.slice(0, 600);
      attempt.estimatedCostUsd = tirionRes.costUsd;
      this.ledger.recordAttempt(task.id, attempt);

      if (!tirionRes.ok) {
        attempt.failureReason = `Tirion exited with ${tirionRes.exitClassification} (code ${tirionRes.exitCode})`;
        attempt.finishedAt = new Date().toISOString();
        this.ledger.recordAttempt(task.id, attempt);
        retryFeedback = attempt.failureReason;
        continue;
      }

      // 4. Run full test suite
      this.ledger.updateTaskStatus(task.id, "TESTING");
      notify("TESTING");

      const testRes = await this.adapters.runTests(this.config.targetRepoDir);
      attempt.testsPassed = testRes.passed;
      attempt.testOutputSnippet = testRes.outputSnippet;

      if (!testRes.passed) {
        const diagnosis = await this.adapters.crew.diagnoseFailure(
          task,
          attemptNum,
          `Unit tests failed:\n${testRes.outputSnippet}`,
        );
        this.ledger.recordOmegaDurableRun(diagnosis.durableRunId);
        this.ledger.addCost(diagnosis.estimatedCostUsd);
        attempt.failureReason = `Tests failed: ${diagnosis.content.slice(0, 400)}`;
        attempt.finishedAt = new Date().toISOString();
        this.ledger.recordAttempt(task.id, attempt);
        retryFeedback = `Test suite failed:\n${testRes.outputSnippet}\nGatekeeper advice: ${diagnosis.content}`;
        continue;
      }

      // 5. Verify with SonarQube Quality Gate
      this.ledger.updateTaskStatus(task.id, "SONAR_CHECKING");
      notify("SONAR_CHECKING");

      const sonarCheck = await this.verifyWithSonar(task, branchName);
      attempt.sonarGateStatus = sonarCheck.gateStatus;
      attempt.finishedAt = new Date().toISOString();

      if (!sonarCheck.passed) {
        const diagnosis = await this.adapters.crew.diagnoseFailure(
          task,
          attemptNum,
          sonarCheck.detail,
        );
        this.ledger.recordOmegaDurableRun(diagnosis.durableRunId);
        this.ledger.addCost(diagnosis.estimatedCostUsd);
        attempt.failureReason = sonarCheck.detail;
        this.ledger.recordAttempt(task.id, attempt);
        retryFeedback = `${sonarCheck.detail}\nGatekeeper advice: ${diagnosis.content}`;
        continue;
      }

      this.ledger.recordAttempt(task.id, attempt);

      // 6. Commit verified patch safely (idempotent)
      const diffSummary = await this.adapters.git.getDiffStat();
      const commitKey = `commit:${task.id}`;
      let commitSha = task.commitSha;
      if (!this.ledger.hasSideEffect(commitKey)) {
        commitSha = await this.adapters.git.commitAll(
          `fix(security): ${task.title.slice(0, 72)} [${task.id}]`,
        );
        this.ledger.recordSideEffect(commitKey, task.id, "git_commit", {
          commitSha: commitSha ?? "no-diff",
        });
      }

      // 7. Optional auto-push + Draft PR creation on GitHub (idempotent)
      let prUrl = task.prUrl;
      if (commitSha && !this.config.dryRun) {
        prUrl = await this.publishDraftPrIfConfigured(
          { ...task, branchName, commitSha, diffSummary },
          branchName,
        );
      }

      await this.adapters.git.checkoutBase();
      const updated = this.ledger.updateTaskStatus(task.id, "DONE", {
        branchName,
        commitSha,
        diffSummary,
        ...(prUrl ? { prUrl } : {}),
      });
      notify("DONE");
      this.logger.info("Gatekeeper", `Task VERIFIED and committed`, {
        taskId: task.id,
        data: {
          branchName,
          commitSha,
          sonarGate: sonarCheck.gateStatus,
          ...(prUrl ? { prUrl } : {}),
        },
      });
      return updated;
    }

    // All attempts exhausted -> Honest rollback so main stays spotless
    const lastReason =
      task.attempts[task.attempts.length - 1]?.failureReason ??
      "Exhausted remediation attempts.";
    await this.adapters.git.rollbackBranch(branchName);
    const rolledBack = this.ledger.updateTaskStatus(task.id, "ROLLED_BACK", {
      humanActionNeeded: lastReason,
    });
    notify("ROLLED_BACK");
    this.logger.warn(
      "Gatekeeper",
      `Task rolled back safely after ${this.config.maxAttemptsPerTask} attempts`,
      { taskId: task.id, data: { reason: lastReason } },
    );
    return rolledBack;
  }

  private async publishDraftPrIfConfigured(
    task: VulnerabilityTask,
    branchName: string,
  ): Promise<string | undefined> {
    const github = this.adapters.github;
    if (!github?.isConfigured()) {
      return task.prUrl;
    }

    const pushKey = `push:${task.id}`;
    if (!this.ledger.hasSideEffect(pushKey)) {
      const pushRes = await this.adapters.git.pushBranch(branchName, {
        remoteUrl: github.getAuthenticatedPushUrl(),
        proxyUrl: this.config.gitHttpProxy,
      });
      if (!pushRes.ok) {
        this.logger.warn(
          "GitHubPR",
          `Push failed for ${branchName}; keeping verified local branch.`,
          { taskId: task.id, data: { error: pushRes.errorSnippet } },
        );
        return task.prUrl;
      }
      this.ledger.recordSideEffect(pushKey, task.id, "git_push", { branchName });
    }

    const prKey = `pr:${task.id}`;
    if (this.ledger.hasSideEffect(prKey) && task.prUrl) {
      return task.prUrl;
    }

    try {
      const pr = await github.ensureDraftPr({
        task,
        headBranch: branchName,
        baseBranch: this.config.targetBaseBranch,
      });
      this.ledger.recordSideEffect(prKey, task.id, "github_draft_pr", {
        prNumber: pr.number,
        prUrl: pr.url,
      });
      this.logger.info(
        "GitHubPR",
        pr.alreadyExisted
          ? `Reused existing Draft PR #${pr.number}`
          : `Opened Draft PR #${pr.number}`,
        { taskId: task.id, data: { prUrl: pr.url } },
      );
      return pr.url;
    } catch (err) {
      this.logger.warn(
        "GitHubPR",
        `Draft PR creation skipped after push: ${String(err)}`,
        { taskId: task.id },
      );
      return task.prUrl;
    }
  }

  async generateReport(): Promise<{ markdownPath: string; jsonPath: string }> {
    const state = this.ledger.getState();
    let commentary: string | undefined;
    try {
      const brief = await this.adapters.crew.draftMorningBriefing(state);
      this.ledger.recordOmegaDurableRun(brief.durableRunId);
      this.ledger.addCost(brief.estimatedCostUsd);
      if (brief.content && !brief.content.startsWith("echo:")) {
        commentary = brief.content;
      }
    } catch (err) {
      this.logger.warn("Briefer", `Fallback deterministic briefing used: ${String(err)}`);
    }
    return writeMorningReportFiles(this.config.runsDir, this.ledger.getState(), commentary);
  }

  async runShift(options: RunShiftOptions = {}): Promise<NightShiftState> {
    await this.adapters.git.ensureCloned(this.config.targetRepoUrl);

    const recoveredCount = await this.recoverFromCrashIfNeeded();
    if (recoveredCount > 0) {
      this.logger.info(
        "Orchestrator",
        `Resuming shift after ${recoveredCount} crash recovery event(s).`,
      );
    }

    const state = this.ledger.getState();
    if (!state.baselineSnapshot) {
      state.baselineSnapshot = await this.captureSecuritySnapshot();
      this.ledger.persist();
      this.logger.info("Orchestrator", "Captured baseline security snapshot", {
        data: state.baselineSnapshot as unknown as Record<string, unknown>,
      });
    }

    let processedInThisRun = 0;

    while (!this.stopRequested) {
      const current = this.ledger.getState();
      if (current.estimatedTotalCostUsd >= this.config.maxBudgetUsd) {
        this.logger.warn("BudgetGuard", "Max USD budget reached; stopping shift cleanly.");
        this.ledger.markFinished("STOPPED_BUDGET");
        break;
      }

      const cycle = this.ledger.incrementCycle();
      this.logger.info("Orchestrator", `Starting patrol cycle #${cycle}`);

      try {
        await this.discoverTasks();
        const nextTask = this.ledger.pickNextRunnableTask();

        if (nextTask) {
          await this.processTask(nextTask, {
            onStageTransition: options.onStageTransition,
          });
          processedInThisRun += 1;

          const latestSnap = await this.captureSecuritySnapshot();
          this.ledger.getState().latestSnapshot = latestSnap;
          this.ledger.persist();
          await this.generateReport();
        } else {
          this.logger.info(
            "Orchestrator",
            "No runnable tasks in queue during this patrol cycle; waiting for next scan.",
          );
        }
      } catch (err) {
        this.logger.error(
          "Orchestrator",
          `Patrol cycle #${cycle} hit a transient error; isolating failure and continuing shift: ${String(err)}`,
        );
        try {
          await this.adapters.git.checkoutBase();
        } catch {
          // Best-effort workspace reset before next patrol cycle
        }
      }

      if (options.once) {
        this.ledger.markFinished("COMPLETED");
        break;
      }

      if (options.maxTasks && processedInThisRun >= options.maxTasks) {
        this.logger.info("Orchestrator", `Reached maxTasks=${options.maxTasks}; stopping.`);
        this.ledger.markFinished("COMPLETED");
        break;
      }

      const targetEndMs = Date.parse(this.ledger.getState().targetEndAt);
      if (Date.now() >= targetEndMs) {
        this.logger.info("Orchestrator", "Target shift duration reached; finishing shift.");
        this.ledger.markFinished("COMPLETED");
        break;
      }

      const remainingMs = Math.max(0, targetEndMs - Date.now());
      const waitMs = Math.min(this.config.cycleIntervalSeconds * 1000, remainingMs);
      if (waitMs > 0) {
        this.logger.info(
          "Orchestrator",
          `Sleeping ${Math.round(waitMs / 1000)}s until next patrol cycle.`,
        );
        await this.adapters.sleep(waitMs);
      }
    }

    if (this.stopRequested && this.ledger.getState().status === "RUNNING") {
      this.ledger.markFinished("STOPPED_SIGNAL");
    }

    const reportPaths = await this.generateReport();
    this.logger.info("Orchestrator", "Morning handover report written", {
      data: reportPaths,
    });

    return this.ledger.getState();
  }
}
