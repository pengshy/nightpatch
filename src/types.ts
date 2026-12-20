export type TaskKind =
  | "dependency_cve"
  | "dependency_outdated"
  | "sonar_vulnerability"
  | "sonar_hotspot";

export type Severity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";

export type TaskStatus =
  | "QUEUED"
  | "BRANCHED"
  | "PATCHING"
  | "TESTING"
  | "SONAR_CHECKING"
  | "DONE"
  | "ROLLED_BACK"
  | "SKIPPED";

export interface TaskAttempt {
  attempt: number;
  startedAt: string;
  finishedAt?: string;
  tirionSessionId?: string;
  tirionExitClass?: string;
  tirionSummary?: string;
  testsPassed: boolean;
  testOutputSnippet?: string;
  sonarGateStatus?: "OK" | "ERROR" | "WARN" | "SKIPPED";
  sonarNewIssues?: number;
  failureReason?: string;
  estimatedCostUsd?: number;
}

export interface VulnerabilityTask {
  id: string;
  kind: TaskKind;
  severity: Severity;
  title: string;
  description: string;
  /** Package name for dependency tasks, or file path for Sonar code issues */
  target: string;
  /** Advisory / CVE ID or SonarQube rule key */
  referenceId: string;
  currentVersion?: string;
  targetVersion?: string;
  isMajorUpgrade?: boolean;
  sonarIssueKey?: string;
  line?: number;
  status: TaskStatus;
  branchName?: string;
  commitSha?: string;
  prUrl?: string;
  attempts: TaskAttempt[];
  triageRationale?: string;
  humanActionNeeded?: string;
  diffSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SecuritySnapshot {
  capturedAt: string;
  npmAudit: {
    critical: number;
    high: number;
    moderate: number;
    low: number;
    total: number;
  };
  sonar?: {
    qualityGate: "OK" | "ERROR" | "WARN" | "UNKNOWN";
    vulnerabilities: number;
    securityHotspots: number;
    bugs: number;
    codeSmells: number;
  };
}

export interface CrashRecoveryEvent {
  detectedAt: string;
  interruptedTaskId: string;
  previousStatus: TaskStatus;
  resumedFromStatus: TaskStatus;
  workspaceCleaned: boolean;
  note: string;
}

export interface SideEffectRecord {
  key: string;
  taskId: string;
  action: string;
  recordedAt: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface NightShiftState {
  shiftId: string;
  repoDir: string;
  baseBranch: string;
  startedAt: string;
  lastHeartbeatAt: string;
  endedAt?: string;
  targetEndAt: string;
  status: "RUNNING" | "COMPLETED" | "STOPPED_BUDGET" | "STOPPED_SIGNAL";
  cycleCount: number;
  estimatedTotalCostUsd: number;
  baselineSnapshot?: SecuritySnapshot;
  latestSnapshot?: SecuritySnapshot;
  tasks: VulnerabilityTask[];
  sideEffects: SideEffectRecord[];
  crashRecoveries: CrashRecoveryEvent[];
  omegaDurableRunIds: string[];
}

export interface TirionRunResult {
  ok: boolean;
  exitCode: number;
  exitClassification: string;
  sessionId: string;
  finalText: string;
  costUsd: number;
  durationMs: number;
  rawOutput: string;
}

export interface SonarIssueItem {
  key: string;
  rule: string;
  severity: string;
  component: string;
  filePath: string;
  line?: number;
  message: string;
  type: "VULNERABILITY" | "SECURITY_HOTSPOT" | "BUG" | "CODE_SMELL";
}

export interface SonarGateResult {
  status: "OK" | "ERROR" | "WARN" | "UNKNOWN";
  conditions: Array<{
    metricKey: string;
    status: string;
    actualValue?: string;
    errorThreshold?: string;
  }>;
}
