import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitWorkspace, sanitizeBranchSegment } from "../src/tools/git.js";
import { runProcess } from "../src/tools/exec.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
});

describe("GitWorkspace", () => {
  it("sanitizes branch segments safely", () => {
    expect(sanitizeBranchSegment("CVE/Express @4.21! ")).toBe("cve-express-4.21");
  });

  it("throws clearly when repo directory is missing and no URL is provided", async () => {
    const missingDir = path.join(makeTempDir("nightpatch-missing-"), "repo");
    const ws = new GitWorkspace(missingDir, "main");
    await expect(ws.ensureCloned()).rejects.toThrow("TARGET_REPO_URL is not set");
  });

  it(
    "manages branches, commits, rollbacks, and redacts embedded tokens on push failure",
    async () => {
      const repoDir = path.join(makeTempDir("nightpatch-git-"), "repo");
      fs.mkdirSync(repoDir, { recursive: true });

      await runProcess("git", ["init", "-b", "main"], { cwd: repoDir });
      await runProcess("git", ["config", "user.email", "bot@example.com"], { cwd: repoDir });
      await runProcess("git", ["config", "user.name", "Bot"], { cwd: repoDir });
      fs.writeFileSync(path.join(repoDir, "index.js"), "console.log('init');\n", "utf8");
      await runProcess("git", ["add", "-A"], { cwd: repoDir });
      await runProcess("git", ["commit", "-m", "init"], { cwd: repoDir });

      const ws = new GitWorkspace(repoDir, "main");
      expect(ws.getRepoDir()).toBe(repoDir);
      expect(ws.getBaseBranch()).toBe("main");
      await ws.ensureCloned();

      await ws.ensureTaskBranch("nightpatch/fix-1");
      expect(await ws.commitAll("noop")).toBeUndefined();

      fs.writeFileSync(path.join(repoDir, "index.js"), "console.log('fixed');\n", "utf8");
      expect(await ws.getDiffStat()).toContain("index.js");

      const sha = await ws.commitAll("fix: security patch");
      expect(sha).toBeTruthy();

      const pushFail = await ws.pushBranch("nightpatch/fix-1", {
        remoteUrl: "https://x-access-token:supersecret@127.0.0.1:1/invalid.git",
        proxyUrl: "http://127.0.0.1:1",
      });
      expect(pushFail.ok).toBe(false);
      expect(pushFail.errorSnippet).not.toContain("supersecret");

      await ws.rollbackBranch("nightpatch/fix-1");
      expect(await ws.branchExists("nightpatch/fix-1")).toBe(false);
      expect(await ws.getCurrentBranch()).toBe("main");
    },
    30_000,
  );
});
