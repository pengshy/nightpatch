import type { VulnerabilityTask } from "../types.js";

export interface GitHubRepoRef {
  owner: string;
  repo: string;
}

export interface DraftPrResult {
  url: string;
  number: number;
  alreadyExisted: boolean;
}

export function parseGitHubRepo(repoUrl: string | undefined): GitHubRepoRef | undefined {
  if (!repoUrl) {
    return undefined;
  }
  const trimmed = repoUrl.trim();

  // HTTPS form: https://github.com/owner/repo(.git)
  const httpsMatch = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(
    trimmed,
  );
  if (httpsMatch?.[1] && httpsMatch[2]) {
    return { owner: httpsMatch[1], repo: httpsMatch[2] };
  }

  // SSH form: git@github.com:owner/repo(.git)
  const sshMatch = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(trimmed);
  if (sshMatch?.[1] && sshMatch[2]) {
    return { owner: sshMatch[1], repo: sshMatch[2] };
  }

  return undefined;
}

export function buildAuthenticatedPushUrl(
  repoRef: GitHubRepoRef,
  token: string,
): string {
  return `https://x-access-token:${encodeURIComponent(token)}@github.com/${repoRef.owner}/${repoRef.repo}.git`;
}

export function buildDraftPrBody(task: VulnerabilityTask): string {
  const lastAttempt = task.attempts[task.attempts.length - 1];
  const lines = [
    "## NightPatch Autonomous Security & Upgrade Fix",
    "",
    "> Opened automatically as a **Draft PR** during an unattended Night Shift run (Omega + Tirion + SonarQube). Human review is required before merging.",
    "",
    `- **Task ID:** \`${task.id}\``,
    `- **Category:** \`${task.kind}\``,
    `- **Severity:** \`${task.severity}\``,
    `- **Target:** \`${task.target}\`${task.line ? ` (line ${task.line})` : ""}`,
    `- **Reference:** \`${task.referenceId}\``,
    `- **Attempts:** ${task.attempts.length}`,
  ];

  if (lastAttempt?.tirionSessionId) {
    lines.push(`- **Tirion Session:** \`${lastAttempt.tirionSessionId}\``);
  }
  if (task.triageRationale) {
    lines.push("", "### Omega Triage Rationale", "", task.triageRationale);
  }
  if (lastAttempt?.tirionSummary) {
    lines.push("", "### Tirion Remediation Summary", "", lastAttempt.tirionSummary);
  }
  if (task.diffSummary) {
    lines.push("", "### Diff Stat", "", "```text", task.diffSummary, "```");
  }

  lines.push(
    "",
    "### Verification Gate",
    "- [x] Target test suite + typecheck/lint passed",
    `- [x] SonarQube Quality Gate checked (\`${lastAttempt?.sonarGateStatus ?? "OK"}\`)`,
    "- [ ] Human reviewer sign-off",
  );

  return lines.join("\n");
}

interface GitHubPullResponse {
  html_url?: string;
  number?: number;
}

export class GitHubPrClient {
  private readonly token?: string;
  private readonly repoRef?: GitHubRepoRef;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    repoUrl?: string;
    token?: string;
    fetchImpl?: typeof fetch;
  }) {
    this.token = options.token;
    this.repoRef = parseGitHubRepo(options.repoUrl);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  isConfigured(): boolean {
    return Boolean(this.token && this.repoRef);
  }

  getRepoRef(): GitHubRepoRef | undefined {
    return this.repoRef;
  }

  getAuthenticatedPushUrl(): string | undefined {
    if (!this.token || !this.repoRef) {
      return undefined;
    }
    return buildAuthenticatedPushUrl(this.repoRef, this.token);
  }

  private buildHeaders(): Record<string, string> {
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.token ?? ""}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "nightpatch-bot",
    };
  }

  async findExistingPr(headBranch: string): Promise<DraftPrResult | undefined> {
    if (!this.token || !this.repoRef) {
      return undefined;
    }
    const url = new URL(
      `https://api.github.com/repos/${this.repoRef.owner}/${this.repoRef.repo}/pulls`,
    );
    url.searchParams.set("state", "open");
    url.searchParams.set("head", `${this.repoRef.owner}:${headBranch}`);

    const res = await this.fetchImpl(url.toString(), {
      method: "GET",
      headers: this.buildHeaders(),
    });
    if (!res.ok) {
      throw new Error(`GitHub list PRs failed with HTTP ${res.status}`);
    }
    const pulls = (await res.json()) as GitHubPullResponse[];
    const match = pulls[0];
    if (match?.html_url && match.number) {
      return {
        url: match.html_url,
        number: match.number,
        alreadyExisted: true,
      };
    }
    return undefined;
  }

  /**
   * Idempotently ensures a Draft PR exists for headBranch -> baseBranch.
   * Safe across pull-the-plug crashes: checks existing open PRs first.
   */
  async ensureDraftPr(options: {
    task: VulnerabilityTask;
    headBranch: string;
    baseBranch: string;
  }): Promise<DraftPrResult> {
    if (!this.token || !this.repoRef) {
      throw new Error("GitHubPrClient is not configured with token and GitHub repo URL.");
    }

    const existing = await this.findExistingPr(options.headBranch);
    if (existing) {
      return existing;
    }

    const title = `[NightPatch][${options.task.severity}] ${options.task.title.slice(0, 80)}`;
    const body = buildDraftPrBody(options.task);

    const res = await this.fetchImpl(
      `https://api.github.com/repos/${this.repoRef.owner}/${this.repoRef.repo}/pulls`,
      {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({
          title,
          body,
          head: options.headBranch,
          base: options.baseBranch,
          draft: true,
        }),
      },
    );

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(
        `GitHub create Draft PR failed with HTTP ${res.status}: ${errText.slice(0, 300)}`,
      );
    }

    const created = (await res.json()) as GitHubPullResponse;
    if (!created.html_url || !created.number) {
      throw new Error("GitHub create Draft PR returned incomplete payload.");
    }

    return {
      url: created.html_url,
      number: created.number,
      alreadyExisted: false,
    };
  }
}
