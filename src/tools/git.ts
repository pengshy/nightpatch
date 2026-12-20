import fs from "node:fs";
import path from "node:path";
import { runProcess } from "./exec.js";

export function sanitizeBranchSegment(raw: string): string {
  const collapsed = raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  let start = 0;
  let end = collapsed.length;
  while (start < end && collapsed[start] === "-") start += 1;
  while (end > start && collapsed[end - 1] === "-") end -= 1;
  return collapsed.slice(start, end).slice(0, 48);
}

export class GitWorkspace {
  constructor(
    private readonly repoDir: string,
    private readonly baseBranch: string,
  ) {}

  getRepoDir(): string {
    return this.repoDir;
  }

  getBaseBranch(): string {
    return this.baseBranch;
  }

  async ensureCloned(repoUrl?: string): Promise<void> {
    if (fs.existsSync(path.join(this.repoDir, ".git"))) {
      return;
    }
    if (!repoUrl) {
      throw new Error(
        `Target repo does not exist at ${this.repoDir} and TARGET_REPO_URL is not set.`,
      );
    }
    fs.mkdirSync(path.dirname(this.repoDir), { recursive: true });
    const res = await runProcess("git", ["clone", repoUrl, this.repoDir], {
      timeoutMs: 180_000,
    });
    if (res.exitCode !== 0) {
      throw new Error(`git clone failed: ${res.stderr || res.stdout}`);
    }
  }

  async getCurrentBranch(): Promise<string> {
    const res = await runProcess("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: this.repoDir,
    });
    if (res.exitCode !== 0) {
      throw new Error(`git rev-parse failed: ${res.stderr}`);
    }
    return res.stdout.trim();
  }

  async isDirty(): Promise<boolean> {
    const res = await runProcess("git", ["status", "--porcelain"], {
      cwd: this.repoDir,
    });
    return res.stdout.trim().length > 0;
  }

  async cleanWorkingTree(): Promise<void> {
    await runProcess("git", ["reset", "--hard", "HEAD"], { cwd: this.repoDir });
    await runProcess("git", ["clean", "-fd"], { cwd: this.repoDir });
  }

  async checkoutBase(): Promise<void> {
    await this.cleanWorkingTree();
    const res = await runProcess("git", ["checkout", this.baseBranch], {
      cwd: this.repoDir,
    });
    if (res.exitCode !== 0) {
      throw new Error(`git checkout ${this.baseBranch} failed: ${res.stderr}`);
    }
  }

  async branchExists(branchName: string): Promise<boolean> {
    const res = await runProcess(
      "git",
      ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
      { cwd: this.repoDir },
    );
    return res.exitCode === 0;
  }

  /**
   * Idempotently creates or checks out the task branch from baseBranch.
   * Safe for pull-the-plug recovery: if the branch already exists, checks it out cleanly.
   */
  async ensureTaskBranch(branchName: string): Promise<void> {
    if (await this.branchExists(branchName)) {
      await this.cleanWorkingTree();
      const res = await runProcess("git", ["checkout", branchName], {
        cwd: this.repoDir,
      });
      if (res.exitCode !== 0) {
        throw new Error(`git checkout ${branchName} failed: ${res.stderr}`);
      }
      return;
    }

    await this.checkoutBase();
    const res = await runProcess("git", ["checkout", "-b", branchName], {
      cwd: this.repoDir,
    });
    if (res.exitCode !== 0) {
      throw new Error(`git checkout -b ${branchName} failed: ${res.stderr}`);
    }
  }

  async getDiffStat(): Promise<string> {
    const res = await runProcess("git", ["diff", "--stat"], {
      cwd: this.repoDir,
    });
    return res.stdout.trim();
  }

  async commitAll(message: string): Promise<string | undefined> {
    if (!(await this.isDirty())) {
      return undefined;
    }
    const addRes = await runProcess("git", ["add", "-A"], { cwd: this.repoDir });
    if (addRes.exitCode !== 0) {
      throw new Error(`git add failed: ${addRes.stderr}`);
    }
    const commitRes = await runProcess("git", ["commit", "-m", message], {
      cwd: this.repoDir,
    });
    if (commitRes.exitCode !== 0) {
      throw new Error(`git commit failed: ${commitRes.stderr || commitRes.stdout}`);
    }
    const shaRes = await runProcess("git", ["rev-parse", "--short", "HEAD"], {
      cwd: this.repoDir,
    });
    return shaRes.stdout.trim();
  }

  async rollbackBranch(branchName: string): Promise<void> {
    await this.checkoutBase();
    if (await this.branchExists(branchName)) {
      await runProcess("git", ["branch", "-D", branchName], {
        cwd: this.repoDir,
      });
    }
  }

  async pushBranch(
    branchName: string,
    options: { remoteUrl?: string; proxyUrl?: string } = {},
  ): Promise<{ ok: boolean; errorSnippet?: string }> {
    const args: string[] = ["-c", "credential.helper="];
    if (options.proxyUrl) {
      args.push("-c", `http.proxy=${options.proxyUrl}`);
    }
    const targetRemote = options.remoteUrl ?? "origin";
    args.push("push", "--force-with-lease", targetRemote, `${branchName}:${branchName}`);

    const res = await runProcess("git", args, {
      cwd: this.repoDir,
      timeoutMs: 90_000,
    });
    if (res.exitCode === 0 && !res.timedOut) {
      return { ok: true };
    }
    // Redact any embedded token before returning error details
    const rawErr = `${res.stderr}\n${res.stdout}`.trim();
    const sanitized = rawErr.replace(/x-access-token:[^@]+@/gi, "x-access-token:***@");
    return { ok: false, errorSnippet: sanitized.slice(-500) };
  }
}
