import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  renderMorningReportMarkdown,
  writeMorningReportFiles,
} from "../src/report/morning-report.js";
import type { NightShiftState } from "../src/types.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Morning Report generator", () => {
  it("renders scorecard deltas, shipped fixes, honest failures, and writes files", () => {
    const state: NightShiftState = {
      shiftId: "2026-12-20-night",
      repoDir: "/workspace/json-server",
      baseBranch: "main",
      startedAt: "2026-12-20T00:00:00.000Z",
      lastHeartbeatAt: "2026-12-20T06:15:00.000Z",
      endedAt: "2026-12-20T06:15:00.000Z",
      targetEndAt: "2026-12-20T06:00:00.000Z",
      status: "COMPLETED",
      cycleCount: 18,
      estimatedTotalCostUsd: 0.1425,
      baselineSnapshot: {
        capturedAt: "2026-12-20T00:00:00.000Z",
        npmAudit: { critical: 2, high: 5, moderate: 4, low: 1, total: 12 },
        sonar: {
          qualityGate: "ERROR",
          vulnerabilities: 3,
          securityHotspots: 4,
          bugs: 2,
          codeSmells: 18,
        },
      },
      latestSnapshot: {
        capturedAt: "2026-12-20T06:15:00.000Z",
        npmAudit: { critical: 0, high: 2, moderate: 3, low: 1, total: 6 },
        sonar: {
          qualityGate: "OK",
          vulnerabilities: 1,
          securityHotspots: 2,
          bugs: 1,
          codeSmells: 15,
        },
      },
      tasks: [
        {
          id: "cve-express",
          kind: "dependency_cve",
          severity: "CRITICAL",
          title: "Upgrade express to 4.21.2",
          description: "Fix open redirect",
          target: "express",
          referenceId: "GHSA-1234",
          status: "DONE",
          branchName: "nightpatch/cve-express",
          commitSha: "abc1234",
          diffSummary: "package.json | 2 +-",
          attempts: [
            {
              attempt: 1,
              startedAt: "2026-12-20T00:10:00.000Z",
              finishedAt: "2026-12-20T00:14:00.000Z",
              tirionSessionId: "nightpatch-cve-express",
              tirionSummary: "Upgraded express and verified 42 mocha tests pass.",
              testsPassed: true,
              sonarGateStatus: "OK",
            },
          ],
          createdAt: "2026-12-20T00:01:00.000Z",
          updatedAt: "2026-12-20T00:14:00.000Z",
        },
        {
          id: "dep-chalk",
          kind: "dependency_outdated",
          severity: "LOW",
          title: "Upgrade chalk to v5 (ESM breaking)",
          description: "Major ESM migration",
          target: "chalk",
          referenceId: "outdated-chalk",
          status: "ROLLED_BACK",
          humanActionNeeded: "Chalk v5 is pure ESM; requires CommonJS refactor.",
          attempts: [
            {
              attempt: 1,
              startedAt: "2026-12-20T02:00:00.000Z",
              finishedAt: "2026-12-20T02:05:00.000Z",
              testsPassed: false,
              testOutputSnippet: "ERR_REQUIRE_ESM: require() of ES Module chalk",
              failureReason: "Chalk v5 is pure ESM",
            },
          ],
          createdAt: "2026-12-20T00:01:00.000Z",
          updatedAt: "2026-12-20T02:05:00.000Z",
        },
      ],
      sideEffects: [],
      crashRecoveries: [],
      omegaDurableRunIds: ["run-1", "run-2"],
    };

    const md = renderMorningReportMarkdown(
      state,
      "Coffee is hot and main is green. We shipped express 4.21.2 and honestly backed out chalk v5.",
    );

    expect(md).toContain("6h 15m 0s");
    expect(md).toContain("| npm audit — Critical | 2 | 0 | -2 |");
    expect(md).toContain("| SonarQube Vulnerabilities | 3 | 1 | -2 |");
    expect(md).toContain("Coffee is hot and main is green");
    expect(md).toContain("Chalk v5 is pure ESM");

    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightpatch-report-"));
    tempDirs.push(outDir);
    const paths = writeMorningReportFiles(outDir, state, "Brief note");
    expect(fs.existsSync(paths.markdownPath)).toBe(true);
    expect(fs.existsSync(path.join(outDir, "MORNING_REPORT.md"))).toBe(true);
    expect(fs.existsSync(paths.jsonPath)).toBe(true);
  });
});
