import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  detectPackageManager,
  mapAuditSeverity,
  parseNpmAuditJson,
  parseNpmOutdatedJson,
  readAvailableCheckScripts,
} from "../src/tools/audit.js";

describe("npm audit & outdated parsers", () => {
  it("maps audit severities consistently", () => {
    expect(mapAuditSeverity("critical")).toBe("CRITICAL");
    expect(mapAuditSeverity("high")).toBe("HIGH");
    expect(mapAuditSeverity("moderate")).toBe("MEDIUM");
    expect(mapAuditSeverity("info")).toBe("LOW");
  });

  it("parses npm audit JSON into prioritized vulnerability tasks", () => {
    const sample = JSON.stringify({
      vulnerabilities: {
        express: {
          name: "express",
          severity: "high",
          isDirect: true,
          range: "<4.21.0",
          via: [
            {
              title: "Express open redirect vulnerability",
              url: "https://github.com/advisories/GHSA-1234-5678",
              severity: "high",
            },
          ],
          fixAvailable: {
            name: "express",
            version: "4.21.2",
            isSemVerMajor: false,
          },
        },
        "transitive-no-fix": {
          name: "transitive-no-fix",
          severity: "low",
          isDirect: false,
          fixAvailable: false,
        },
      },
      metadata: {
        vulnerabilities: {
          critical: 0,
          high: 1,
          moderate: 0,
          low: 1,
          total: 2,
        },
      },
    });

    const { summary, tasks } = parseNpmAuditJson(sample);
    expect(summary).toEqual({
      critical: 0,
      high: 1,
      moderate: 0,
      low: 1,
      total: 2,
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.id).toBe("cve-express");
    expect(tasks[0]?.severity).toBe("HIGH");
    expect(tasks[0]?.targetVersion).toBe("4.21.2");
    expect(tasks[0]?.referenceId).toBe("GHSA-1234-5678");
  });

  it("parses npm outdated JSON and flags major vs minor upgrades", () => {
    const sample = JSON.stringify({
      lodash: { current: "4.17.20", wanted: "4.17.21", latest: "4.17.21" },
      chalk: { current: "4.1.2", wanted: "4.1.2", latest: "5.4.1" },
    });

    const tasks = parseNpmOutdatedJson(sample);
    expect(tasks).toHaveLength(2);
    const lodash = tasks.find((t) => t.target === "lodash");
    const chalk = tasks.find((t) => t.target === "chalk");
    expect(lodash?.isMajorUpgrade).toBe(false);
    expect(lodash?.severity).toBe("MEDIUM");
    expect(chalk?.isMajorUpgrade).toBe(true);
    expect(chalk?.severity).toBe("LOW");
  });

  it("handles empty or malformed JSON safely", () => {
    expect(parseNpmAuditJson("").tasks).toEqual([]);
    expect(parseNpmAuditJson("{bad").summary.total).toBe(0);
    expect(parseNpmOutdatedJson("{bad")).toEqual([]);
  });

  it("parses pnpm audit advisories format into tasks", () => {
    const pnpmSample = JSON.stringify({
      advisories: {
        "1099": {
          id: 1099,
          module_name: "eta",
          severity: "high",
          title: "Template injection in eta",
          github_advisory_id: "GHSA-eta-001",
          vulnerable_versions: "<4.6.0",
          patched_versions: ">=4.6.0",
          recommendation: "Upgrade eta to 4.6.0+",
          url: "https://github.com/advisories/GHSA-eta-001",
        },
      },
      metadata: {
        vulnerabilities: {
          critical: 0,
          high: 1,
          moderate: 0,
          low: 0,
        },
      },
    });

    const { summary, tasks } = parseNpmAuditJson(pnpmSample);
    expect(summary.high).toBe(1);
    expect(summary.total).toBe(1);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.id).toBe("cve-eta");
    expect(tasks[0]?.referenceId).toBe("GHSA-eta-001");
    expect(tasks[0]?.targetVersion).toBe(">=4.6.0");
  });

  it("detects pnpm vs npm and reads available check scripts", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nightpatch-pm-"));
    try {
      expect(detectPackageManager(tmp)).toBe("npm");
      expect(readAvailableCheckScripts(tmp)).toEqual([]);

      fs.writeFileSync(path.join(tmp, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      fs.writeFileSync(
        path.join(tmp, "package.json"),
        JSON.stringify({
          scripts: { test: "vitest", typecheck: "tsc --noEmit", lint: "oxlint" },
        }),
      );
      expect(detectPackageManager(tmp)).toBe("pnpm");
      expect(readAvailableCheckScripts(tmp)).toEqual(["typecheck", "lint"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
