import path from "node:path";
import { z } from "zod";
import dotenv from "dotenv";

const configSchema = z.object({
  deepseekApiKey: z.string().optional(),
  omegaModel: z.string().min(1).default("deepseek:deepseek-chat"),
  tirionBin: z.string().min(1).default("tirion"),
  sonarHostUrl: z.string().url().default("https://sonarcloud.io"),
  sonarToken: z.string().optional(),
  sonarOrganization: z.string().optional(),
  targetSonarProjectKey: z.string().optional(),
  sonarVerifyMode: z.enum(["auto", "local-scan", "cloud-api"]).default("auto"),
  targetRepoUrl: z.string().optional(),
  targetRepoDir: z.string().min(1).default("./target-workspace/repo"),
  targetBaseBranch: z.string().min(1).default("main"),
  githubToken: z.string().optional(),
  gitHttpProxy: z.string().optional(),
  shiftDurationHours: z.coerce.number().positive().max(24).default(6),
  cycleIntervalSeconds: z.coerce.number().int().min(5).max(3600).default(300),
  maxAttemptsPerTask: z.coerce.number().int().min(1).max(5).default(3),
  maxBudgetUsd: z.coerce.number().positive().default(5),
  dryRun: z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((v) => v === "true" || v === "1"),
  stateDir: z.string().min(1).default("./.nightpatch"),
  runsDir: z.string().min(1).default("./runs"),
});

export type NightPatchConfig = z.infer<typeof configSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): NightPatchConfig {
  dotenv.config({ quiet: true } as Parameters<typeof dotenv.config>[0]);

  const parsed = configSchema.parse({
    deepseekApiKey: env.DEEPSEEK_API_KEY || undefined,
    omegaModel: env.OMEGA_MODEL || "deepseek:deepseek-chat",
    tirionBin: env.TIRION_BIN || "tirion",
    sonarHostUrl: env.SONAR_HOST_URL || "https://sonarcloud.io",
    sonarToken: env.SONAR_TOKEN || undefined,
    sonarOrganization: env.SONAR_ORGANIZATION || undefined,
    targetSonarProjectKey: env.TARGET_SONAR_PROJECT_KEY || undefined,
    sonarVerifyMode: env.SONAR_VERIFY_MODE || "auto",
    targetRepoUrl: env.TARGET_REPO_URL || undefined,
    targetRepoDir: env.TARGET_REPO_DIR || "./target-workspace/repo",
    targetBaseBranch: env.TARGET_BASE_BRANCH || "main",
    githubToken: env.GITHUB_TOKEN || undefined,
    gitHttpProxy: env.GIT_HTTP_PROXY || undefined,
    shiftDurationHours: env.SHIFT_DURATION_HOURS ?? 6,
    cycleIntervalSeconds: env.CYCLE_INTERVAL_SECONDS ?? 300,
    maxAttemptsPerTask: env.MAX_ATTEMPTS_PER_TASK ?? 3,
    maxBudgetUsd: env.MAX_BUDGET_USD ?? 5,
    dryRun: env.DRY_RUN ?? "false",
    stateDir: env.NIGHTPATCH_STATE_DIR || "./.nightpatch",
    runsDir: env.NIGHTPATCH_RUNS_DIR || "./runs",
  });

  return {
    ...parsed,
    targetRepoDir: path.resolve(parsed.targetRepoDir),
    stateDir: path.resolve(parsed.stateDir),
    runsDir: path.resolve(parsed.runsDir),
  };
}
