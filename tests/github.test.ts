import { describe, expect, it, vi } from "vitest";
import {
  buildAuthenticatedPushUrl,
  buildDraftPrBody,
  GitHubPrClient,
  parseGitHubRepo,
} from "../src/tools/github.js";
import type { VulnerabilityTask } from "../src/types.js";

const sampleTask: VulnerabilityTask = {
  id: "sonar-vuln-1",
  kind: "sonar_vulnerability",
  severity: "CRITICAL",
  title: "Fix localeCompare sort in src/bin.ts",
  description: "Provide localeCompare compareFn",
  target: "src/bin.ts",
  referenceId: "typescript:S2871",
  line: 42,
  status: "DONE",
  branchName: "nightpatch/sonar-vuln-1",
  commitSha: "5c94a8e",
  triageRationale: "High value deterministic sorting fix with low blast radius.",
  diffSummary: "src/bin.ts | 5 +++--",
  attempts: [
    {
      attempt: 1,
      startedAt: "2026-12-20T03:00:00.000Z",
      finishedAt: "2026-12-20T03:01:00.000Z",
      tirionSessionId: "nightpatch-sonar-vuln-1",
      tirionSummary: "Added sortedEndpointKeys helper and regression tests.",
      testsPassed: true,
      sonarGateStatus: "OK",
    },
  ],
  createdAt: "2026-12-20T03:00:00.000Z",
  updatedAt: "2026-12-20T03:01:00.000Z",
};

describe("GitHubPrClient", () => {
  it("parses HTTPS and SSH GitHub repo URLs and rejects invalid URLs", () => {
    expect(parseGitHubRepo("https://github.com/pengshy/json-server.git")).toEqual({
      owner: "pengshy",
      repo: "json-server",
    });
    expect(parseGitHubRepo("https://github.com/pengshy/json-server/")).toEqual({
      owner: "pengshy",
      repo: "json-server",
    });
    expect(parseGitHubRepo("git@github.com:pengshy/json-server.git")).toEqual({
      owner: "pengshy",
      repo: "json-server",
    });
    expect(parseGitHubRepo("https://gitlab.com/a/b")).toBeUndefined();
    expect(parseGitHubRepo(undefined)).toBeUndefined();
  });

  it("builds authenticated push URLs and rich Draft PR bodies", () => {
    const url = buildAuthenticatedPushUrl(
      { owner: "pengshy", repo: "json-server" },
      "ghp_secret",
    );
    expect(url).toBe(
      "https://x-access-token:ghp_secret@github.com/pengshy/json-server.git",
    );

    const body = buildDraftPrBody(sampleTask);
    expect(body).toContain("Draft PR");
    expect(body).toContain("typescript:S2871");
    expect(body).toContain("nightpatch-sonar-vuln-1");
    expect(body).toContain("`src/bin.ts` (line 42)");
  });

  it("creates a new Draft PR when none exists and reuses existing open PR idempotently", async () => {
    let createdCount = 0;
    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (init?.method === "GET" && href.includes("/pulls")) {
        if (createdCount === 0) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response(
          JSON.stringify([
            {
              html_url: "https://github.com/pengshy/json-server/pull/42",
              number: 42,
            },
          ]),
          { status: 200 },
        );
      }
      if (init?.method === "POST" && href.includes("/pulls")) {
        createdCount += 1;
        const payload = JSON.parse(String(init.body)) as { draft?: boolean };
        expect(payload.draft).toBe(true);
        return new Response(
          JSON.stringify({
            html_url: "https://github.com/pengshy/json-server/pull/42",
            number: 42,
          }),
          { status: 201 },
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const client = new GitHubPrClient({
      repoUrl: "https://github.com/pengshy/json-server.git",
      token: "ghp_test",
      fetchImpl: mockFetch,
    });

    expect(client.isConfigured()).toBe(true);
    expect(client.getRepoRef()).toEqual({ owner: "pengshy", repo: "json-server" });
    expect(client.getAuthenticatedPushUrl()).toContain("x-access-token:ghp_test");

    const first = await client.ensureDraftPr({
      task: sampleTask,
      headBranch: "nightpatch/sonar-vuln-1",
      baseBranch: "main",
    });
    expect(first).toEqual({
      url: "https://github.com/pengshy/json-server/pull/42",
      number: 42,
      alreadyExisted: false,
    });

    const second = await client.ensureDraftPr({
      task: sampleTask,
      headBranch: "nightpatch/sonar-vuln-1",
      baseBranch: "main",
    });
    expect(second.alreadyExisted).toBe(true);
    expect(createdCount).toBe(1);
  });

  it("handles unconfigured client safely", async () => {
    const client = new GitHubPrClient({});
    expect(client.isConfigured()).toBe(false);
    expect(client.getAuthenticatedPushUrl()).toBeUndefined();
    expect(await client.findExistingPr("feat")).toBeUndefined();
    await expect(
      client.ensureDraftPr({
        task: sampleTask,
        headBranch: "feat",
        baseBranch: "main",
      }),
    ).rejects.toThrow("not configured");
  });
});
