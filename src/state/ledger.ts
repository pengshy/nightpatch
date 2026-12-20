import fs from "node:fs";
import path from "node:path";
import type {
  CrashRecoveryEvent,
  NightShiftState,
  SideEffectRecord,
  TaskAttempt,
  TaskStatus,
  VulnerabilityTask,
} from "../types.js";

const ACTIVE_INTERRUPTABLE_STATES: ReadonlySet<TaskStatus> = new Set([
  "BRANCHED",
  "PATCHING",
  "TESTING",
  "SONAR_CHECKING",
]);

export class DurableShiftLedger {
  private readonly statePath: string;
  private state: NightShiftState;

  constructor(stateDir: string, initialState: NightShiftState) {
    fs.mkdirSync(stateDir, { recursive: true });
    this.statePath = path.join(stateDir, "shift-state.json");
    this.state = initialState;
    this.persist();
  }

  static loadOrCreate(
    stateDir: string,
    factory: () => NightShiftState,
  ): { ledger: DurableShiftLedger; resumed: boolean } {
    fs.mkdirSync(stateDir, { recursive: true });
    const statePath = path.join(stateDir, "shift-state.json");
    if (fs.existsSync(statePath)) {
      const raw = fs.readFileSync(statePath, "utf8");
      const parsed = JSON.parse(raw) as NightShiftState;
      const ledger = new DurableShiftLedger(stateDir, parsed);
      return { ledger, resumed: true };
    }
    const ledger = new DurableShiftLedger(stateDir, factory());
    return { ledger, resumed: false };
  }

  getStatePath(): string {
    return this.statePath;
  }

  getState(): NightShiftState {
    return this.state;
  }

  /** Atomic write: write temp file then rename so SIGKILL cannot corrupt state. */
  persist(): void {
    this.state.lastHeartbeatAt = new Date().toISOString();
    const tmpPath = `${this.statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), "utf8");
    fs.renameSync(tmpPath, this.statePath);
  }

  upsertTasks(incoming: VulnerabilityTask[]): number {
    const existingIds = new Set(this.state.tasks.map((t) => t.id));
    let added = 0;
    for (const task of incoming) {
      if (!existingIds.has(task.id)) {
        this.state.tasks.push(task);
        existingIds.add(task.id);
        added += 1;
      }
    }
    if (added > 0) {
      this.persist();
    }
    return added;
  }

  getTask(taskId: string): VulnerabilityTask | undefined {
    return this.state.tasks.find((t) => t.id === taskId);
  }

  updateTaskStatus(
    taskId: string,
    status: TaskStatus,
    patch?: Partial<
      Pick<
        VulnerabilityTask,
        | "branchName"
        | "commitSha"
        | "prUrl"
        | "triageRationale"
        | "humanActionNeeded"
        | "diffSummary"
      >
    >,
  ): VulnerabilityTask {
    const task = this.getTask(taskId);
    if (!task) {
      throw new Error(`Task not found in ledger: ${taskId}`);
    }
    task.status = status;
    if (patch) {
      Object.assign(task, patch);
    }
    task.updatedAt = new Date().toISOString();
    this.persist();
    return task;
  }

  recordAttempt(taskId: string, attempt: TaskAttempt): void {
    const task = this.getTask(taskId);
    if (!task) {
      throw new Error(`Task not found in ledger: ${taskId}`);
    }
    const idx = task.attempts.findIndex((a) => a.attempt === attempt.attempt);
    if (idx >= 0) {
      task.attempts[idx] = attempt;
    } else {
      task.attempts.push(attempt);
    }
    if (attempt.estimatedCostUsd && attempt.estimatedCostUsd > 0) {
      this.recomputeTotalCost();
    }
    task.updatedAt = new Date().toISOString();
    this.persist();
  }

  addCost(costUsd: number): void {
    if (costUsd <= 0 || !Number.isFinite(costUsd)) {
      return;
    }
    this.state.estimatedTotalCostUsd = Number(
      (this.state.estimatedTotalCostUsd + costUsd).toFixed(6),
    );
    this.persist();
  }

  private recomputeTotalCost(): void {
    let total = 0;
    for (const task of this.state.tasks) {
      for (const attempt of task.attempts) {
        if (attempt.estimatedCostUsd && Number.isFinite(attempt.estimatedCostUsd)) {
          total += attempt.estimatedCostUsd;
        }
      }
    }
    if (total > this.state.estimatedTotalCostUsd) {
      this.state.estimatedTotalCostUsd = Number(total.toFixed(6));
    }
  }

  hasSideEffect(key: string): boolean {
    return this.state.sideEffects.some((e) => e.key === key);
  }

  recordSideEffect(
    key: string,
    taskId: string,
    action: string,
    metadata?: Record<string, string | number | boolean>,
  ): void {
    if (this.hasSideEffect(key)) {
      return;
    }
    const entry: SideEffectRecord = {
      key,
      taskId,
      action,
      recordedAt: new Date().toISOString(),
      ...(metadata ? { metadata } : {}),
    };
    this.state.sideEffects.push(entry);
    this.persist();
  }

  recordOmegaDurableRun(runId: string): void {
    if (!this.state.omegaDurableRunIds.includes(runId)) {
      this.state.omegaDurableRunIds.push(runId);
      this.persist();
    }
  }

  /**
   * Detects any task left mid-flight when the previous process crashed or was killed
   * ("pull-the-plug test") and returns them for safe resume without redoing DONE tasks.
   */
  findInterruptedTasks(): VulnerabilityTask[] {
    return this.state.tasks.filter((t) => ACTIVE_INTERRUPTABLE_STATES.has(t.status));
  }

  recordCrashRecovery(event: CrashRecoveryEvent): void {
    this.state.crashRecoveries.push(event);
    this.persist();
  }

  pickNextRunnableTask(): VulnerabilityTask | undefined {
    // Priority 1: resume any interrupted in-flight task first
    const interrupted = this.findInterruptedTasks();
    if (interrupted.length > 0) {
      return interrupted[0];
    }

    // Priority 2: highest-severity QUEUED task
    const severityOrder: Record<VulnerabilityTask["severity"], number> = {
      CRITICAL: 0,
      HIGH: 1,
      MEDIUM: 2,
      LOW: 3,
    };
    const kindOrder: Record<VulnerabilityTask["kind"], number> = {
      sonar_vulnerability: 0,
      dependency_cve: 1,
      sonar_hotspot: 2,
      dependency_outdated: 3,
    };

    const queued = this.state.tasks
      .filter((t) => t.status === "QUEUED")
      .sort((a, b) => {
        const sevDiff = severityOrder[a.severity] - severityOrder[b.severity];
        if (sevDiff !== 0) return sevDiff;
        return kindOrder[a.kind] - kindOrder[b.kind];
      });

    return queued[0];
  }

  incrementCycle(): number {
    this.state.cycleCount += 1;
    this.persist();
    return this.state.cycleCount;
  }

  markFinished(
    status: "COMPLETED" | "STOPPED_BUDGET" | "STOPPED_SIGNAL",
  ): void {
    this.state.status = status;
    this.state.endedAt = new Date().toISOString();
    this.persist();
  }
}
