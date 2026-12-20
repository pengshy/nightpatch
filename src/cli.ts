import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { ShiftLogger } from "./logger.js";
import { DurableShiftLedger } from "./state/ledger.js";
import {
  createDefaultAdapters,
  createInitialShiftState,
  NightShiftEngine,
} from "./orchestrator/engine.js";
import { writeMorningReportFiles } from "./report/morning-report.js";
import { resolveTirionBinary } from "./tools/tirion.js";
import { runProcess } from "./tools/exec.js";
import { SonarQubeClient, stripTrailingSlashes } from "./tools/sonarqube.js";

interface CliFlags {
  command: string;
  once: boolean;
  dryRun: boolean;
  fresh: boolean;
  maxTasks?: number;
  hours?: number;
  intervalSeconds?: number;
  repoDir?: string;
}

function parseCliArgs(argv: string[]): CliFlags {
  const args = argv.slice(2);
  const command = args[0] && !args[0].startsWith("-") ? args[0] : "run";
  const flags: CliFlags = {
    command,
    once: false,
    dryRun: false,
    fresh: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const next = args[i + 1];
    if (arg === "--once") flags.once = true;
    else if (arg === "--dry-run") flags.dryRun = true;
    else if (arg === "--fresh") flags.fresh = true;
    else if (arg === "--max-tasks" && next) {
      flags.maxTasks = Number(next);
      i += 1;
    } else if (arg === "--hours" && next) {
      flags.hours = Number(next);
      i += 1;
    } else if (arg === "--interval" && next) {
      flags.intervalSeconds = Number(next);
      i += 1;
    } else if (arg === "--repo-dir" && next) {
      flags.repoDir = path.resolve(next);
      i += 1;
    }
  }

  return flags;
}

async function main(): Promise<void> {
  const flags = parseCliArgs(process.argv);
  const config = loadConfig();

  if (flags.command === "scan") {
    if (!config.targetSonarProjectKey) {
      throw new Error("TARGET_SONAR_PROJECT_KEY is required for scan.");
    }
    const sonar = new SonarQubeClient({
      hostUrl: config.sonarHostUrl,
      token: config.sonarToken,
      organization: config.sonarOrganization,
    });
    const res = await sonar.runScan({
      repoDir: config.targetRepoDir,
      projectKey: config.targetSonarProjectKey,
    });
    console.log(res.outputSnippet);
    if (!res.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (flags.command === "doctor") {
    const tirionBin = resolveTirionBinary(config.tirionBin);
    const tirionVer = await runProcess(tirionBin, ["--version"], { timeoutMs: 10_000 });
    const omegaVer = await runProcess("omega", ["--version"], { timeoutMs: 10_000 });

    const sonarSummary: Record<string, unknown> = {
      hostUrl: config.sonarHostUrl,
      organization: config.sonarOrganization ?? null,
      targetProjectKey: config.targetSonarProjectKey ?? null,
      tokenConfigured: Boolean(config.sonarToken),
    };

    if (config.sonarToken) {
      const headers = {
        Accept: "application/json",
        Authorization: `Bearer ${config.sonarToken}`,
      };
      try {
        const base = stripTrailingSlashes(config.sonarHostUrl);
        const orgRes = await fetch(`${base}/api/organizations/search?member=true`, {
          headers,
        });
        if (orgRes.ok) {
          const orgData = (await orgRes.json()) as {
            organizations?: Array<{ key: string; name: string }>;
          };
          sonarSummary.memberOrganizations = (orgData.organizations ?? []).map(
            (o) => ({ key: o.key, name: o.name }),
          );
        }
        const projRes = await fetch(`${base}/api/projects/search_my_projects`, {
          headers,
        });
        if (projRes.ok) {
          const projData = (await projRes.json()) as {
            projects?: Array<{ key: string; name: string; organization?: string }>;
          };
          sonarSummary.accessibleProjects = (projData.projects ?? []).map((p) => ({
            key: p.key,
            name: p.name,
            organization: p.organization,
          }));
        } else {
          sonarSummary.projectsHttpStatus = projRes.status;
        }
      } catch (err) {
        sonarSummary.projectsError = String(err);
      }

      if (config.targetSonarProjectKey) {
        const sonar = new SonarQubeClient({
          hostUrl: config.sonarHostUrl,
          token: config.sonarToken,
          organization: config.sonarOrganization,
        });
        try {
          sonarSummary.targetSnapshot = await sonar.fetchProjectSnapshot(
            config.targetSonarProjectKey,
          );
          const issues = await sonar.fetchSecurityIssues(config.targetSonarProjectKey);
          sonarSummary.targetSecurityIssueCount = issues.length;
        } catch (err) {
          sonarSummary.targetSnapshotError = String(err);
        }
      }
    }

    console.log(
      JSON.stringify(
        {
          node: process.version,
          tirion: {
            bin: tirionBin,
            ok: tirionVer.exitCode === 0,
            version: (tirionVer.stdout || tirionVer.stderr).trim(),
          },
          omega: {
            ok: omegaVer.exitCode === 0,
            version: (omegaVer.stdout || omegaVer.stderr).trim(),
            model: config.omegaModel,
            deepseekKeyConfigured: Boolean(config.deepseekApiKey),
          },
          sonarQube: sonarSummary,
          targetRepo: {
            url: config.targetRepoUrl ?? null,
            dir: config.targetRepoDir,
            exists: fs.existsSync(path.join(config.targetRepoDir, ".git")),
            baseBranch: config.targetBaseBranch,
          },
        },
        null,
        2,
      ),
    );
    return;
  }

  if (flags.dryRun) config.dryRun = true;
  if (flags.hours && Number.isFinite(flags.hours)) {
    config.shiftDurationHours = flags.hours;
  }
  if (flags.intervalSeconds && Number.isFinite(flags.intervalSeconds)) {
    config.cycleIntervalSeconds = flags.intervalSeconds;
  }
  if (flags.repoDir) {
    config.targetRepoDir = flags.repoDir;
  }

  const { ledger, resumed } = flags.fresh
    ? {
        ledger: new DurableShiftLedger(
          config.stateDir,
          createInitialShiftState(config),
        ),
        resumed: false,
      }
    : DurableShiftLedger.loadOrCreate(config.stateDir, () =>
        createInitialShiftState(config),
      );

  const state = ledger.getState();

  if (flags.command === "status") {
    const done = state.tasks.filter((t) => t.status === "DONE").length;
    const failed = state.tasks.filter((t) => t.status === "ROLLED_BACK").length;
    const queued = state.tasks.filter((t) => t.status === "QUEUED").length;
    const inFlight = ledger.findInterruptedTasks().length;
    console.log(
      JSON.stringify(
        {
          shiftId: state.shiftId,
          status: state.status,
          resumed,
          cycles: state.cycleCount,
          tasks: { total: state.tasks.length, done, failed, queued, inFlight },
          crashRecoveries: state.crashRecoveries.length,
          omegaDurableRuns: state.omegaDurableRunIds.length,
          estimatedTotalCostUsd: state.estimatedTotalCostUsd,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (flags.command === "report") {
    const paths = writeMorningReportFiles(config.runsDir, state);
    console.log(`Morning report written to:\n- ${paths.markdownPath}\n- ${paths.jsonPath}`);
    return;
  }

  const logger = new ShiftLogger(config.runsDir, state.shiftId, true);
  logger.info(
    "CLI",
    resumed
      ? `Resuming existing NightPatch shift ${state.shiftId}`
      : `Starting new NightPatch shift ${state.shiftId}`,
    {
      data: {
        model: config.omegaModel,
        hours: config.shiftDurationHours,
        dryRun: config.dryRun,
        logFile: logger.getTextLogPath(),
      },
    },
  );

  const adapters = createDefaultAdapters(config, logger);
  const engine = new NightShiftEngine(config, ledger, logger, adapters);

  process.on("SIGINT", () => {
    logger.warn("CLI", "Received SIGINT — requesting graceful stop after checkpoint.");
    engine.requestStop();
  });
  process.on("SIGTERM", () => {
    logger.warn("CLI", "Received SIGTERM — requesting graceful stop after checkpoint.");
    engine.requestStop();
  });

  await engine.runShift({
    once: flags.once,
    maxTasks: flags.maxTasks,
  });
}

main().catch((err) => {
  console.error("NightPatch fatal error:", err);
  process.exitCode = 1;
});
