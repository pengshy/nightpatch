import { describe, expect, it, vi } from "vitest";
import {
  extractRelativePath,
  mapSonarSeverity,
  resolveLocalJavaExe,
  SonarQubeClient,
  sonarIssuesToTasks,
} from "../src/tools/sonarqube.js";

describe("SonarQubeClient", () => {
  it("normalizes component paths and severities", () => {
    expect(extractRelativePath("org_proj:lib/server/router.js")).toBe(
      "lib/server/router.js",
    );
    expect(mapSonarSeverity("BLOCKER")).toBe("CRITICAL");
    expect(mapSonarSeverity("MAJOR")).toBe("HIGH");
    expect(mapSonarSeverity("MINOR")).toBe("MEDIUM");
  });

  it("fetches vulnerabilities, security hotspots, and quality gate via API", async () => {
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.includes("/api/issues/search")) {
        return new Response(
          JSON.stringify({
            issues: [
              {
                key: "AY-101",
                rule: "javascript:S5122",
                severity: "CRITICAL",
                component: "demo:lib/server/index.js",
                line: 24,
                message: "Make sure enabling CORS is safe here.",
                type: "VULNERABILITY",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (href.includes("/api/hotspots/search")) {
        return new Response(
          JSON.stringify({
            hotspots: [
              {
                key: "AY-202",
                ruleKey: "javascript:S5689",
                vulnerabilityProbability: "HIGH",
                component: "demo:lib/server/app.js",
                line: 12,
                message: "Disable X-Powered-By header in Express.",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (href.includes("/api/qualitygates/project_status")) {
        return new Response(
          JSON.stringify({
            projectStatus: {
              status: "OK",
              conditions: [{ metricKey: "new_bugs", status: "OK", actualValue: "0" }],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          component: {
            measures: [
              { metric: "vulnerabilities", value: "1" },
              { metric: "security_hotspots", value: "2" },
              { metric: "bugs", value: "0" },
              { metric: "code_smells", value: "7" },
            ],
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const client = new SonarQubeClient({
      hostUrl: "https://sonarcloud.io",
      token: "test-token",
      organization: "test-org",
      fetchImpl: mockFetch,
    });

    const issues = await client.fetchSecurityIssues("demo");
    expect(issues).toHaveLength(2);
    const tasks = sonarIssuesToTasks(issues);
    expect(tasks[0]?.kind).toBe("sonar_vulnerability");
    expect(tasks[1]?.kind).toBe("sonar_hotspot");

    const snap = await client.fetchProjectSnapshot("demo");
    expect(snap).toEqual({
      qualityGate: "OK",
      vulnerabilities: 1,
      securityHotspots: 2,
      bugs: 0,
      codeSmells: 7,
    });
  });

  it("reports error when runScan is called without token and resolves java safely", async () => {
    const unauth = new SonarQubeClient({ hostUrl: "https://sonarcloud.io" });
    expect(unauth.isConfigured("demo")).toBe(false);
    const res = await unauth.runScan({ repoDir: process.cwd(), projectKey: "demo" });
    expect(res.ok).toBe(false);
    expect(res.outputSnippet).toContain("SONAR_TOKEN");

    const javaPath = resolveLocalJavaExe();
    expect(javaPath === undefined || typeof javaPath === "string").toBe(true);
  });
});
