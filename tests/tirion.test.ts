import { describe, expect, it } from "vitest";
import {
  buildRemediationPrompt,
  buildTirionArgs,
  buildTirionSessionId,
  parseTirionResultJson,
} from "../src/tools/tirion.js";
import type { VulnerabilityTask } from "../src/types.js";

const sampleTask: VulnerabilityTask = {
  id: "cve-express",
  kind: "dependency_cve",
  severity: "HIGH",
  title: "Fix high CVE in express",
  description: "Upgrade express to 4.21.2",
  target: "express",
  referenceId: "GHSA-1234",
  targetVersion: "4.21.2",
  status: "QUEUED",
  attempts: [],
  createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-20T00:00:00.000Z",
};

describe("Tirion headless CLI adapter", () => {
  it("builds valid Tirion session IDs never starting with sess_", () => {
    const sid = buildTirionSessionId("sess_weird/task id!");
    expect(sid.startsWith("nightpatch-")).toBe(true);
    expect(sid).toMatch(/^[a-zA-Z0-9._-]+$/);
  });

  it("constructs resumable, in-process, auto-approved headless CLI arguments", () => {
    const args = buildTirionArgs({
      tirionBin: "tirion",
      repoDir: "/workspace/target",
      taskId: sampleTask.id,
      prompt: "Fix CVE",
      allowNetwork: true,
    });

    expect(args).toContain("--mode");
    expect(args).toContain("build");
    expect(args).toContain("--in-process");
    expect(args).toContain("--resume-existing");
    expect(args).toContain("--format");
    expect(args).toContain("result-json");
    expect(args).toContain("--allow-network");
    expect(args).toContain("--prompt");
  });

  it("parses Tirion result-json output including cost and session_id", () => {
    const parsed = parseTirionResultJson(
      JSON.stringify({
        final_text: "Upgraded express to 4.21.2 and verified 42 tests pass.",
        exit_classification: "success",
        session_id: "nightpatch-cve-express",
        usage: { cost_usd: 0.0123 },
      }),
      "fallback",
      0,
      4500,
    );

    expect(parsed.ok).toBe(true);
    expect(parsed.sessionId).toBe("nightpatch-cve-express");
    expect(parsed.costUsd).toBeCloseTo(0.0123);
    expect(parsed.finalText).toContain("4.21.2");
  });

  it("includes retry feedback in remediation prompt on subsequent attempts", () => {
    const prompt = buildRemediationPrompt(
      sampleTask,
      "Test suite failed: TypeError in router.js",
      "pnpm",
    );
    expect(prompt).toContain("express");
    expect(prompt).toContain("4.21.2");
    expect(prompt).toContain("pnpm test");
    expect(prompt).toContain("TypeError in router.js");
  });

  it("builds sonar vulnerability prompts and handles non-JSON fallback output", () => {
    const sonarPrompt = buildRemediationPrompt({
      ...sampleTask,
      kind: "sonar_vulnerability",
      target: "src/bin.ts",
      line: 42,
    });
    expect(sonarPrompt).toContain("src/bin.ts (line 42)");
    expect(sonarPrompt).toContain("NOSONAR");

    const fallback = parseTirionResultJson("plain failure output", "sid-1", 1, 500);
    expect(fallback.ok).toBe(false);
    expect(fallback.sessionId).toBe("sid-1");
    expect(fallback.finalText).toBe("plain failure output");
  });
});
