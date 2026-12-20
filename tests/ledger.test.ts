import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DurableShiftLedger } from "../src/state/ledger.js";
import { ShiftLogger } from "../src/logger.js";
import type { NightShiftState, VulnerabilityTask } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nightpatch-ledger-"));
  tempDirs.push(dir);
  return dir;
}

function makeState(): NightShiftState {
  const now = new Date().toISOString();
  return {
    shiftId: "test-shift-1",
    repoDir: "/tmp/repo",
    baseBranch: "main",
    startedAt: now,
    lastHeartbeatAt: now,
    targetEndAt: now,
    status: "RUNNING",
    cycleCount: 0,
    estimatedTotalCostUsd: 0,
    tasks: [],
    sideEffects: [],
    crashRecoveries: [],
    omegaDurableRunIds: [],
  };
}

function makeTask(
  id: string,
  severity: VulnerabilityTask["severity"],
  kind: VulnerabilityTask["kind"] = "dependency_cve",
): VulnerabilityTask {
  const now = new Date().toISOString();
  return {
    id,
    kind,
    severity,
    title: `Task ${id}`,
    description: "Test task",
    target: "pkg",
    referenceId: "CVE-2026-0001",
    status: "QUEUED",
    attempts: [],
    createdAt: now,
    updatedAt: now,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("DurableShiftLedger", () => {
  it("persists state atomically and reloads cleanly across restarts", () => {
    const dir = makeTempDir();
    const { ledger, resumed } = DurableShiftLedger.loadOrCreate(dir, makeState);
    expect(resumed).toBe(false);

    const added = ledger.upsertTasks([
      makeTask("low-1", "LOW"),
      makeTask("crit-1", "CRITICAL", "sonar_vulnerability"),
    ]);
    expect(added).toBe(2);
    expect(ledger.upsertTasks([makeTask("crit-1", "CRITICAL")])).toBe(0);

    ledger.recordSideEffect("triage:crit-1", "crit-1", "omega_triage");
    ledger.recordSideEffect("triage:crit-1", "crit-1", "omega_triage");
    expect(ledger.getState().sideEffects).toHaveLength(1);

    // Reload from disk simulating restart
    const reloaded = DurableShiftLedger.loadOrCreate(dir, makeState);
    expect(reloaded.resumed).toBe(true);
    expect(reloaded.ledger.pickNextRunnableTask()?.id).toBe("crit-1");
    expect(reloaded.ledger.hasSideEffect("triage:crit-1")).toBe(true);
  });

  it("prioritizes interrupted in-flight tasks over queued tasks", () => {
    const dir = makeTempDir();
    const ledger = new DurableShiftLedger(dir, makeState());
    ledger.upsertTasks([
      makeTask("t1", "HIGH"),
      makeTask("t2", "CRITICAL"),
    ]);

    ledger.updateTaskStatus("t1", "PATCHING", { branchName: "nightpatch/t1" });
    expect(ledger.findInterruptedTasks().map((t) => t.id)).toEqual(["t1"]);
    expect(ledger.pickNextRunnableTask()?.id).toBe("t1");
  });

  it("writes structured text and JSONL logs cleanly", () => {
    const dir = makeTempDir();
    const logger = new ShiftLogger(dir, "shift-log-test", false);
    logger.info("TestComp", "started", { taskId: "t1", data: { ok: true } });
    logger.warn("TestComp", "retrying");
    logger.error("TestComp", "failed", { taskId: "t1" });

    const text = fs.readFileSync(logger.getTextLogPath(), "utf8");
    const jsonl = fs.readFileSync(logger.getJsonlLogPath(), "utf8").trim().split("\n");
    expect(text).toContain("[INFO] [TestComp] [t1] started");
    expect(text).toContain("[WARN] [TestComp] retrying");
    expect(text).toContain("[ERROR] [TestComp] [t1] failed");
    expect(jsonl).toHaveLength(3);
  });
});
