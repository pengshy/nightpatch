import fs from "node:fs";
import path from "node:path";
import { runProcess } from "./exec.js";
import type {
  SecuritySnapshot,
  Severity,
  VulnerabilityTask,
} from "../types.js";

export type PackageManager = "pnpm" | "npm";

export function detectPackageManager(repoDir: string): PackageManager {
  if (fs.existsSync(path.join(repoDir, "pnpm-lock.yaml"))) {
    return "pnpm";
  }
  return "npm";
}

interface NpmAuditViaObject {
  source?: number;
  name?: string;
  title?: string;
  url?: string;
  severity?: string;
  cwe?: string[];
  range?: string;
}

interface NpmAuditVulnerability {
  name: string;
  severity: string;
  isDirect?: boolean;
  via?: Array<string | NpmAuditViaObject>;
  fixAvailable?:
    | boolean
    | {
        name: string;
        version: string;
        isSemVerMajor?: boolean;
      };
  range?: string;
}

interface PnpmAdvisory {
  id?: number;
  module_name: string;
  severity: string;
  title?: string;
  url?: string;
  vulnerable_versions?: string;
  patched_versions?: string;
  recommendation?: string;
  github_advisory_id?: string;
}

interface NpmAuditReport {
  vulnerabilities?: Record<string, NpmAuditVulnerability>;
  advisories?: Record<string, PnpmAdvisory>;
  metadata?: {
    vulnerabilities?: {
      critical?: number;
      high?: number;
      moderate?: number;
      low?: number;
      total?: number;
    };
  };
}

interface NpmOutdatedEntry {
  current?: string;
  wanted?: string;
  latest?: string;
  dependent?: string;
}

export function mapAuditSeverity(raw: string | undefined): Severity {
  switch ((raw ?? "").toLowerCase()) {
    case "critical":
      return "CRITICAL";
    case "high":
      return "HIGH";
    case "moderate":
    case "medium":
      return "MEDIUM";
    default:
      return "LOW";
  }
}

export function parseNpmAuditJson(rawJson: string): {
  summary: SecuritySnapshot["npmAudit"];
  tasks: VulnerabilityTask[];
} {
  const emptySummary: SecuritySnapshot["npmAudit"] = {
    critical: 0,
    high: 0,
    moderate: 0,
    low: 0,
    total: 0,
  };

  if (!rawJson.trim()) {
    return { summary: emptySummary, tasks: [] };
  }

  let report: NpmAuditReport;
  try {
    report = JSON.parse(rawJson) as NpmAuditReport;
  } catch {
    return { summary: emptySummary, tasks: [] };
  }

  const meta = report.metadata?.vulnerabilities;
  const computedTotal =
    (meta?.critical ?? 0) +
    (meta?.high ?? 0) +
    (meta?.moderate ?? 0) +
    (meta?.low ?? 0);
  const summary: SecuritySnapshot["npmAudit"] = {
    critical: meta?.critical ?? 0,
    high: meta?.high ?? 0,
    moderate: meta?.moderate ?? 0,
    low: meta?.low ?? 0,
    total: meta?.total ?? computedTotal,
  };

  const tasks: VulnerabilityTask[] = [];
  const now = new Date().toISOString();

  // Support pnpm audit format (`advisories`)
  for (const adv of Object.values(report.advisories ?? {})) {
    const pkg = adv.module_name;
    if (!pkg) continue;
    const taskId = `cve-${pkg.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
    if (tasks.some((t) => t.id === taskId)) continue;

    const refId = adv.github_advisory_id ?? (adv.id ? `GHSA-${adv.id}` : `audit-${pkg}`);
    const descriptionParts = [
      `Package: ${pkg}`,
      adv.vulnerable_versions ? `Vulnerable range: ${adv.vulnerable_versions}` : "",
      adv.patched_versions ? `Patched versions: ${adv.patched_versions}` : "",
      adv.recommendation ? `Recommendation: ${adv.recommendation}` : "",
      adv.url ? `Advisory: ${adv.url}` : "",
    ].filter(Boolean);

    tasks.push({
      id: taskId,
      kind: "dependency_cve",
      severity: mapAuditSeverity(adv.severity),
      title: adv.title
        ? `Fix ${adv.severity} CVE in ${pkg}: ${adv.title}`
        : `Remediate ${adv.severity} vulnerability in ${pkg}`,
      description: descriptionParts.join("\n"),
      target: pkg,
      referenceId: refId,
      currentVersion: adv.vulnerable_versions,
      targetVersion: adv.patched_versions,
      status: "QUEUED",
      attempts: [],
      createdAt: now,
      updatedAt: now,
    });
  }

  // Support npm audit v2 format (`vulnerabilities`)
  const entries = Object.values(report.vulnerabilities ?? {});

  for (const vuln of entries) {
    // Focus on actionable vulnerabilities with fix info or direct dependencies
    const fixObj =
      typeof vuln.fixAvailable === "object" && vuln.fixAvailable !== null
        ? vuln.fixAvailable
        : undefined;
    if (!vuln.isDirect && !fixObj) {
      continue;
    }

    const advisories = (vuln.via ?? []).filter(
      (v): v is NpmAuditViaObject => typeof v === "object" && v !== null,
    );
    const topAdvisory = advisories[0];
    const pkgToUpgrade = fixObj?.name ?? vuln.name;
    const targetVersion = fixObj?.version;
    const isMajorUpgrade = Boolean(fixObj?.isSemVerMajor);
    const referenceId = topAdvisory?.url
      ? topAdvisory.url.split("/").pop() ?? `audit-${pkgToUpgrade}`
      : `audit-${pkgToUpgrade}`;

    const taskId = `cve-${pkgToUpgrade.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
    if (tasks.some((t) => t.id === taskId)) {
      continue;
    }

    const title = topAdvisory?.title
      ? `Fix ${vuln.severity} CVE in ${pkgToUpgrade}: ${topAdvisory.title}`
      : `Remediate ${vuln.severity} vulnerability in ${pkgToUpgrade}`;

    const descriptionParts = [
      `Package: ${pkgToUpgrade}`,
      `Affected range: ${vuln.range ?? "unknown"}`,
      targetVersion ? `Recommended fix version: ${targetVersion}` : "Fix via npm audit/upgrade",
      isMajorUpgrade ? "Warning: semver major upgrade (may include breaking changes)." : "Non-major upgrade.",
      topAdvisory?.url ? `Advisory: ${topAdvisory.url}` : "",
    ].filter(Boolean);

    tasks.push({
      id: taskId,
      kind: "dependency_cve",
      severity: mapAuditSeverity(vuln.severity),
      title,
      description: descriptionParts.join("\n"),
      target: pkgToUpgrade,
      referenceId,
      currentVersion: vuln.range,
      targetVersion,
      isMajorUpgrade,
      status: "QUEUED",
      attempts: [],
      createdAt: now,
      updatedAt: now,
    });
  }

  return { summary, tasks };
}

export function parseNpmOutdatedJson(rawJson: string): VulnerabilityTask[] {
  if (!rawJson.trim()) {
    return [];
  }
  let parsed: Record<string, NpmOutdatedEntry>;
  try {
    parsed = JSON.parse(rawJson) as Record<string, NpmOutdatedEntry>;
  } catch {
    return [];
  }

  const now = new Date().toISOString();
  const tasks: VulnerabilityTask[] = [];

  for (const [pkg, info] of Object.entries(parsed)) {
    if (!info.current || !info.latest || info.current === info.latest) {
      continue;
    }
    const currentMajor = info.current.split(".")[0];
    const latestMajor = info.latest.split(".")[0];
    const isMajorUpgrade = currentMajor !== latestMajor;

    const resolvedTarget =
      info.wanted && info.wanted !== info.current ? info.wanted : info.latest;
    tasks.push({
      id: `dep-${pkg.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
      kind: "dependency_outdated",
      severity: isMajorUpgrade ? "LOW" : "MEDIUM",
      title: `Upgrade ${pkg} from ${info.current} to ${resolvedTarget}`,
      description: `Outdated dependency ${pkg}: current=${info.current}, wanted=${info.wanted ?? "n/a"}, latest=${info.latest}.`,
      target: pkg,
      referenceId: `outdated-${pkg}`,
      currentVersion: info.current,
      targetVersion: resolvedTarget,
      isMajorUpgrade,
      status: "QUEUED",
      attempts: [],
      createdAt: now,
      updatedAt: now,
    });
  }

  return tasks;
}

export async function runNpmAudit(repoDir: string): Promise<{
  summary: SecuritySnapshot["npmAudit"];
  tasks: VulnerabilityTask[];
}> {
  const pm = detectPackageManager(repoDir);
  // audit returns non-zero when vulnerabilities exist — stdout still contains valid JSON
  const res = await runProcess(pm, ["audit", "--json"], {
    cwd: repoDir,
    timeoutMs: 90_000,
  });
  return parseNpmAuditJson(res.stdout);
}

export async function runNpmOutdated(repoDir: string): Promise<VulnerabilityTask[]> {
  const pm = detectPackageManager(repoDir);
  const args = pm === "pnpm" ? ["outdated", "--format", "json"] : ["outdated", "--json"];
  const res = await runProcess(pm, args, {
    cwd: repoDir,
    timeoutMs: 90_000,
  });
  return parseNpmOutdatedJson(res.stdout);
}

export async function runTargetTests(repoDir: string): Promise<{
  passed: boolean;
  outputSnippet: string;
}> {
  const pm = detectPackageManager(repoDir);
  const res = await runProcess(pm, ["test"], {
    cwd: repoDir,
    timeoutMs: 180_000,
  });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  if (res.exitCode !== 0 || res.timedOut) {
    return {
      passed: false,
      outputSnippet: combined.slice(-3000),
    };
  }

  // Also run typecheck / lint if declared in target package.json
  const extraChecks = readAvailableCheckScripts(repoDir);
  const notes = [combined.slice(-2000)];
  for (const script of extraChecks) {
    const checkRes = await runProcess(pm, ["run", script], {
      cwd: repoDir,
      timeoutMs: 120_000,
    });
    const out = `${checkRes.stdout}\n${checkRes.stderr}`.trim();
    if (checkRes.exitCode !== 0 || checkRes.timedOut) {
      return {
        passed: false,
        outputSnippet: `Script "${script}" failed:\n${out.slice(-2500)}`,
      };
    }
    notes.push(`[${script}: OK]`);
  }

  return {
    passed: true,
    outputSnippet: notes.join("\n").slice(-3000),
  };
}

export function readAvailableCheckScripts(repoDir: string): string[] {
  const pkgPath = path.join(repoDir, "package.json");
  if (!fs.existsSync(pkgPath)) {
    return [];
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};
    return ["typecheck", "lint"].filter((name) => Boolean(scripts[name]));
  } catch {
    return [];
  }
}
