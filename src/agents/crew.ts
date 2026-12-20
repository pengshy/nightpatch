import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  agent,
  createOmega,
  createProviderFromModel,
  DurableRunController,
  EchoModelProvider,
  FileDurableRunStore,
  tool,
  type ModelProvider,
  type OmegaApp,
} from "@future-agi/omega-core";
import type { NightPatchConfig } from "../config.js";
import type { ShiftLogger } from "../logger.js";
import type { NightShiftState, VulnerabilityTask } from "../types.js";

export interface CrewRunSummary {
  durableRunId: string;
  content: string;
  estimatedCostUsd: number;
}

export interface CrewCallbacks {
  getDiffStat?: () => Promise<string>;
}

function resolveOmegaProvider(
  config: NightPatchConfig,
  logger: ShiftLogger,
): { provider: ModelProvider; modelId: string } {
  const wantsEcho =
    config.omegaModel === "echo" ||
    config.dryRun ||
    (!config.deepseekApiKey && config.omegaModel.startsWith("deepseek:"));

  if (wantsEcho) {
    logger.info(
      "OmegaCrew",
      "Using Omega EchoModelProvider (dry-run or no DEEPSEEK_API_KEY).",
    );
    const echo = new EchoModelProvider();
    return { provider: echo, modelId: echo.id };
  }

  const provider = createProviderFromModel(config.omegaModel);
  return { provider, modelId: provider.id };
}

export class NightPatchOmegaCrew {
  readonly app: OmegaApp;
  readonly durableStore: FileDurableRunStore;
  readonly durableController: DurableRunController;
  readonly modelId: string;

  constructor(
    private readonly config: NightPatchConfig,
    private readonly logger: ShiftLogger,
    callbacks: CrewCallbacks = {},
  ) {
    const { provider, modelId } = resolveOmegaProvider(config, logger);
    this.modelId = modelId;

    const inspectDiffTool = tool({
      name: "inspect_workspace_diff",
      description:
        "Inspect git diff --stat of the current remediation branch in the target repository.",
      inputSchema: {
        type: "object",
        properties: {},
      },
      execute: async () => {
        if (!callbacks.getDiffStat) {
          return { diffStat: "(diff callback not attached)" };
        }
        const diffStat = await callbacks.getDiffStat();
        return { diffStat: diffStat || "(working tree clean)" };
      },
    });

    const triageScout = agent({
      id: "triage-scout",
      name: "Triage Scout",
      model: modelId,
      instructions: [
        "You are the NightPatch Triage Scout running on Omega.",
        "Given a vulnerability or outdated dependency task, evaluate business risk, blast radius, and recommended fix strategy.",
        "Keep your answer to 2-3 crisp sentences suitable for a developer shift log.",
      ].join(" "),
    });

    const gatekeeper = agent({
      id: "security-gatekeeper",
      name: "Security Gatekeeper",
      model: modelId,
      tools: [inspectDiffTool],
      instructions: [
        "You are the NightPatch Security Gatekeeper running on Omega.",
        "Analyze failed verification outputs (unit tests and/or SonarQube Quality Gate) after a Tirion remediation attempt.",
        "Return a short, concrete diagnosis of what broke and one specific instruction for either the next Tirion retry or the human morning handover.",
      ].join(" "),
    });

    const morningBriefer = agent({
      id: "morning-briefer",
      name: "Morning Handover Briefer",
      model: modelId,
      instructions: [
        "You are the NightPatch Morning Handover Briefer running on Omega.",
        "Write a concise (3-5 sentence), clear, slightly witty, and brutally honest coffee-length morning briefing for a developer waking up.",
        "Always highlight verified wins AND be completely transparent about anything rolled back or left for human judgment. Never exaggerate.",
      ].join(" "),
    });

    this.app = createOmega({
      providers: [provider],
      agents: [triageScout, gatekeeper, morningBriefer],
      defaultAgent: "triage-scout",
      maxTurns: 4,
    });

    const omegaHome = path.join(config.stateDir, "omega-home");
    fs.mkdirSync(omegaHome, { recursive: true });
    process.env.OMEGA_HOME = omegaHome;
    if (!process.env.OMEGA_STORE_KEY) {
      const keyPath = path.join(omegaHome, "store.key");
      if (fs.existsSync(keyPath)) {
        process.env.OMEGA_STORE_KEY = fs.readFileSync(keyPath, "utf8").trim();
      } else {
        const key = crypto.randomBytes(32).toString("base64");
        fs.writeFileSync(keyPath, `${key}\n`, { encoding: "utf8", mode: 0o600 });
        process.env.OMEGA_STORE_KEY = key;
      }
    }

    const storePath = path.join(config.stateDir, "omega-durable-runs.json");
    this.durableStore = new FileDurableRunStore(storePath);
    this.durableController = new DurableRunController({
      runtime: this.app.runtime,
      store: this.durableStore,
    });
  }

  /**
   * Executes an agent turn via Omega's DurableRunController + FileDurableRunStore
   * so every run is checkpointed to disk and idempotently deduplicated by runKey.
   */
  private async runDurableAgent(
    agentId: string,
    runKey: string,
    prompt: string,
  ): Promise<CrewRunSummary> {
    const spec = this.app.getAgent(agentId);

    const existing = await this.durableStore.list();
    const prior = existing.find(
      (r) =>
        r.metadata &&
        typeof r.metadata === "object" &&
        r.metadata.nightpatchRunKey === runKey,
    );

    let record = prior;
    if (!record) {
      record = await this.durableController.submit(
        spec,
        { input: prompt },
        { metadata: { nightpatchRunKey: runKey, agentId } },
      );
    }

    if (record.status === "queued" || record.status === "paused") {
      record = await this.durableController.dispatch(record.id);
    }

    const rawContent = record.output?.content;
    const content =
      typeof rawContent === "string"
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent
              .map((part) =>
                typeof part === "object" && part !== null && "text" in part
                  ? String((part as { text?: unknown }).text ?? "")
                  : "",
              )
              .filter(Boolean)
              .join("\n")
          : "";
    const totalTokens = record.output?.usage?.totalTokens ?? 0;
    // Conservative DeepSeek blended estimate (~$0.0005 / 1k tokens) when provider does not report exact USD
    const estimatedCostUsd =
      totalTokens > 0 ? Number(((totalTokens / 1000) * 0.0005).toFixed(6)) : 0;

    return {
      durableRunId: record.id,
      content,
      estimatedCostUsd,
    };
  }

  async triageTask(task: VulnerabilityTask): Promise<CrewRunSummary> {
    const prompt = [
      `Triage this security/upgrade task for overnight remediation:`,
      `ID: ${task.id}`,
      `Kind: ${task.kind} | Severity: ${task.severity}`,
      `Title: ${task.title}`,
      `Target: ${task.target} | Ref: ${task.referenceId}`,
      `Details:\n${task.description}`,
    ].join("\n");

    const runKey = `triage:${task.id}`;
    this.logger.info("OmegaCrew", `Dispatching durable Triage Scout run`, {
      taskId: task.id,
      data: { runKey, model: this.modelId },
    });
    return this.runDurableAgent("triage-scout", runKey, prompt);
  }

  async diagnoseFailure(
    task: VulnerabilityTask,
    attemptNumber: number,
    failureContext: string,
  ): Promise<CrewRunSummary> {
    const prompt = [
      `Verification failed for task ${task.id} (attempt ${attemptNumber}):`,
      `Title: ${task.title}`,
      `Target: ${task.target}`,
      `Failure details:\n${failureContext.slice(0, 2000)}`,
      `Explain concisely what failed and what concrete fix Tirion or a human should apply next.`,
    ].join("\n");

    const runKey = `gatekeeper:${task.id}:attempt-${attemptNumber}`;
    this.logger.info("OmegaCrew", `Dispatching durable Gatekeeper diagnosis`, {
      taskId: task.id,
      data: { runKey },
    });
    return this.runDurableAgent("security-gatekeeper", runKey, prompt);
  }

  async draftMorningBriefing(state: NightShiftState): Promise<CrewRunSummary> {
    const done = state.tasks.filter((t) => t.status === "DONE");
    const rolledBack = state.tasks.filter((t) => t.status === "ROLLED_BACK");
    const queued = state.tasks.filter((t) => t.status === "QUEUED");

    const prompt = [
      `Draft the coffee-length morning handover note for NightPatch shift ${state.shiftId}.`,
      `Stats: cycles=${state.cycleCount}, verified_fixes=${done.length}, rolled_back=${rolledBack.length}, remaining_queued=${queued.length}, crash_recoveries=${state.crashRecoveries.length}, estimated_cost_usd=${state.estimatedTotalCostUsd.toFixed(4)}.`,
      `Verified fixes: ${done.map((t) => `${t.severity}:${t.target}`).join(", ") || "none"}.`,
      `Rolled back (be honest about these!): ${rolledBack.map((t) => `${t.target} (${t.humanActionNeeded ?? "failed verification"})`).join("; ") || "none"}.`,
    ].join("\n");

    const runKey = `briefer:${state.shiftId}:cycle-${state.cycleCount}`;
    return this.runDurableAgent("morning-briefer", runKey, prompt);
  }
}
