import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runProcess } from "./exec.js";
import type {
  SecuritySnapshot,
  Severity,
  SonarGateResult,
  SonarIssueItem,
  VulnerabilityTask,
} from "../types.js";

interface SonarIssuesResponse {
  issues?: Array<{
    key: string;
    rule: string;
    severity?: string;
    component: string;
    line?: number;
    message: string;
    type?: string;
  }>;
}

interface SonarHotspotsResponse {
  hotspots?: Array<{
    key: string;
    ruleKey?: string;
    vulnerabilityProbability?: string;
    component: string;
    line?: number;
    message: string;
  }>;
}

interface SonarMeasuresResponse {
  component?: {
    measures?: Array<{
      metric: string;
      value?: string;
    }>;
  };
}

interface SonarQualityGateResponse {
  projectStatus?: {
    status?: string;
    conditions?: Array<{
      metricKey: string;
      status: string;
      actualValue?: string;
      errorThreshold?: string;
    }>;
  };
}

export function mapSonarSeverity(raw: string | undefined): Severity {
  switch ((raw ?? "").toUpperCase()) {
    case "BLOCKER":
    case "CRITICAL":
      return "CRITICAL";
    case "MAJOR":
    case "HIGH":
      return "HIGH";
    case "MINOR":
    case "MEDIUM":
      return "MEDIUM";
    default:
      return "LOW";
  }
}

export function extractRelativePath(componentKey: string): string {
  const colonIdx = componentKey.indexOf(":");
  return colonIdx >= 0 ? componentKey.slice(colonIdx + 1) : componentKey;
}

export function sonarIssuesToTasks(issues: SonarIssueItem[]): VulnerabilityTask[] {
  const now = new Date().toISOString();
  return issues.map((issue) => {
    const isHotspot = issue.type === "SECURITY_HOTSPOT";
    const prefix = isHotspot ? "sonar-hotspot" : "sonar-vuln";
    const safeKey = issue.key.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 32);

    return {
      id: `${prefix}-${safeKey}`,
      kind: isHotspot ? "sonar_hotspot" : "sonar_vulnerability",
      severity: mapSonarSeverity(issue.severity),
      title: `[${issue.rule}] ${issue.message.slice(0, 100)}`,
      description: [
        `SonarQube ${issue.type}: ${issue.message}`,
        `Rule: ${issue.rule}`,
        `File: ${issue.filePath}${issue.line ? `:${issue.line}` : ""}`,
        `Issue Key: ${issue.key}`,
      ].join("\n"),
      target: issue.filePath,
      referenceId: issue.rule,
      sonarIssueKey: issue.key,
      line: issue.line,
      status: "QUEUED",
      attempts: [],
      createdAt: now,
      updatedAt: now,
    };
  });
}

export function resolveLocalJavaExe(): string | undefined {
  if (process.env.SONAR_JAVA_EXE && fs.existsSync(process.env.SONAR_JAVA_EXE)) {
    return process.env.SONAR_JAVA_EXE;
  }
  const exeName = process.platform === "win32" ? "java.exe" : "java";
  if (process.env.JAVA_HOME) {
    const candidate = path.join(process.env.JAVA_HOME, "bin", exeName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  if (process.platform === "win32") {
    const jbRoot = "C:\\Program Files\\JetBrains";
    if (fs.existsSync(jbRoot)) {
      for (const entry of fs.readdirSync(jbRoot)) {
        const candidate = path.join(jbRoot, entry, "jbr", "bin", "java.exe");
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }
  return undefined;
}

function resolveSonarScannerScript(): string | undefined {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(
    thisDir,
    "../../node_modules/@sonar/scan/bin/sonar-scanner.js",
  );
  return fs.existsSync(candidate) ? candidate : undefined;
}

export function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") {
    end -= 1;
  }
  return url.slice(0, end);
}

export class SonarQubeClient {
  private readonly hostUrl: string;
  private readonly token?: string;
  private readonly organization?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    hostUrl: string;
    token?: string;
    organization?: string;
    fetchImpl?: typeof fetch;
  }) {
    this.hostUrl = stripTrailingSlashes(options.hostUrl);
    this.token = options.token;
    this.organization = options.organization;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  isConfigured(projectKey?: string): boolean {
    return Boolean(this.token && projectKey);
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private async getJson<T>(endpoint: string, params: Record<string, string>): Promise<T> {
    const url = new URL(`${this.hostUrl}${endpoint}`);
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, v);
    }
    const res = await this.fetchImpl(url.toString(), {
      method: "GET",
      headers: this.buildHeaders(),
    });
    if (!res.ok) {
      throw new Error(`SonarQube API ${endpoint} failed with HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  async fetchSecurityIssues(projectKey: string): Promise<SonarIssueItem[]> {
    const results: SonarIssueItem[] = [];

    const issuesData = await this.getJson<SonarIssuesResponse>("/api/issues/search", {
      componentKeys: projectKey,
      types: "VULNERABILITY,BUG",
      resolved: "false",
      ps: "50",
    });

    for (const issue of issuesData.issues ?? []) {
      const normalizedType =
        issue.type === "BUG" ? "BUG" : "VULNERABILITY";
      results.push({
        key: issue.key,
        rule: issue.rule,
        severity: issue.severity ?? "MAJOR",
        component: issue.component,
        filePath: extractRelativePath(issue.component),
        line: issue.line,
        message: issue.message,
        type: normalizedType,
      });
    }

    try {
      const hotspotsData = await this.getJson<SonarHotspotsResponse>(
        "/api/hotspots/search",
        {
          projectKey,
          status: "TO_REVIEW",
          ps: "50",
        },
      );
      for (const hotspot of hotspotsData.hotspots ?? []) {
        results.push({
          key: hotspot.key,
          rule: hotspot.ruleKey ?? "security-hotspot",
          severity: hotspot.vulnerabilityProbability ?? "MEDIUM",
          component: hotspot.component,
          filePath: extractRelativePath(hotspot.component),
          line: hotspot.line,
          message: hotspot.message,
          type: "SECURITY_HOTSPOT",
        });
      }
    } catch {
      // Some projects may not have hotspots enabled; keep vulnerabilities
    }

    return results;
  }

  async fetchQualityGate(
    projectKey: string,
    branch?: string,
  ): Promise<SonarGateResult> {
    const params: Record<string, string> = { projectKey };
    if (branch) {
      params.branch = branch;
    }
    const data = await this.getJson<SonarQualityGateResponse>(
      "/api/qualitygates/project_status",
      params,
    );
    const rawStatus = data.projectStatus?.status;
    const status: SonarGateResult["status"] =
      rawStatus === "OK" || rawStatus === "ERROR" || rawStatus === "WARN"
        ? rawStatus
        : "UNKNOWN";

    return {
      status,
      conditions: data.projectStatus?.conditions ?? [],
    };
  }

  async fetchProjectSnapshot(
    projectKey: string,
  ): Promise<NonNullable<SecuritySnapshot["sonar"]>> {
    const [gate, measuresData] = await Promise.all([
      this.fetchQualityGate(projectKey),
      this.getJson<SonarMeasuresResponse>("/api/measures/component", {
        component: projectKey,
        metricKeys: "vulnerabilities,security_hotspots,bugs,code_smells",
      }),
    ]);

    const metrics = new Map<string, number>();
    for (const m of measuresData.component?.measures ?? []) {
      metrics.set(m.metric, Number(m.value ?? 0));
    }

    return {
      qualityGate: gate.status,
      vulnerabilities: metrics.get("vulnerabilities") ?? 0,
      securityHotspots: metrics.get("security_hotspots") ?? 0,
      bugs: metrics.get("bugs") ?? 0,
      codeSmells: metrics.get("code_smells") ?? 0,
    };
  }

  async runScan(options: {
    repoDir: string;
    projectKey: string;
    branch?: string;
  }): Promise<{ ok: boolean; outputSnippet: string }> {
    if (!this.token) {
      return { ok: false, outputSnippet: "SONAR_TOKEN is not configured." };
    }

    const sonarArgs = [
      `-Dsonar.projectKey=${options.projectKey}`,
      `-Dsonar.host.url=${this.hostUrl}`,
      "-Dsonar.exclusions=node_modules/**,dist/**,coverage/**",
    ];
    if (this.organization) {
      sonarArgs.push(`-Dsonar.organization=${this.organization}`);
    }
    if (options.branch) {
      sonarArgs.push(`-Dsonar.branch.name=${options.branch}`);
    }

    const sonarUserHome = process.env.SONAR_USER_HOME
      ? path.resolve(process.env.SONAR_USER_HOME)
      : path.resolve(process.cwd(), ".nightpatch", "sonar-cache");
    fs.mkdirSync(sonarUserHome, { recursive: true });
    sonarArgs.push(`-Dsonar.userHome=${sonarUserHome}`);

    const proxyUrl = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
    if (proxyUrl) {
      try {
        const parsedProxy = new URL(proxyUrl);
        if (parsedProxy.hostname) {
          sonarArgs.push(`-Dsonar.scanner.proxyHost=${parsedProxy.hostname}`);
          if (parsedProxy.port) {
            sonarArgs.push(`-Dsonar.scanner.proxyPort=${parsedProxy.port}`);
          }
        }
      } catch {
        // Ignore malformed proxy URL
      }
    }

    const localJava = resolveLocalJavaExe();
    const scanEnv: NodeJS.ProcessEnv = {
      ...process.env,
      SONAR_TOKEN: this.token,
    };

    if (localJava) {
      sonarArgs.push(
        "-Dsonar.scanner.skipJreProvisioning=true",
        `-Dsonar.scanner.javaExePath=${localJava}`,
      );
      const javaBinDir = path.dirname(localJava);
      scanEnv.JAVA_HOME = path.dirname(javaBinDir);
      scanEnv.PATH = `${javaBinDir}${path.delimiter}${scanEnv.PATH ?? ""}`;
    }

    const localScript = resolveSonarScannerScript();
    const res = localScript
      ? await runProcess(process.execPath, [localScript, ...sonarArgs], {
          cwd: options.repoDir,
          env: scanEnv,
          timeoutMs: 300_000,
        })
      : await runProcess("npx", ["@sonar/scan", ...sonarArgs], {
          cwd: options.repoDir,
          env: scanEnv,
          timeoutMs: 300_000,
        });

    const combined = `${res.stdout}\n${res.stderr}`.trim();
    return {
      ok: res.exitCode === 0 && !res.timedOut,
      outputSnippet: combined.slice(-2000),
    };
  }
}
