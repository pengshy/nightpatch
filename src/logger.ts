import fs from "node:fs";
import path from "node:path";

export type LogLevel = "INFO" | "WARN" | "ERROR" | "DEBUG";

export interface LogEvent {
  timestamp: string;
  level: LogLevel;
  component: string;
  message: string;
  taskId?: string;
  data?: Record<string, unknown>;
}

export class ShiftLogger {
  private readonly textLogPath: string;
  private readonly jsonlLogPath: string;
  private readonly echoToConsole: boolean;

  constructor(runsDir: string, shiftId: string, echoToConsole = true) {
    fs.mkdirSync(runsDir, { recursive: true });
    this.textLogPath = path.join(runsDir, `night-shift-${shiftId}.log`);
    this.jsonlLogPath = path.join(runsDir, `night-shift-${shiftId}.jsonl`);
    this.echoToConsole = echoToConsole;
  }

  getTextLogPath(): string {
    return this.textLogPath;
  }

  getJsonlLogPath(): string {
    return this.jsonlLogPath;
  }

  log(
    level: LogLevel,
    component: string,
    message: string,
    extra?: { taskId?: string; data?: Record<string, unknown> },
  ): void {
    const event: LogEvent = {
      timestamp: new Date().toISOString(),
      level,
      component,
      message,
      ...(extra?.taskId ? { taskId: extra.taskId } : {}),
      ...(extra?.data ? { data: extra.data } : {}),
    };

    const taskTag = event.taskId ? ` [${event.taskId}]` : "";
    const dataTag = event.data ? ` ${JSON.stringify(event.data)}` : "";
    const line = `${event.timestamp} [${event.level}] [${event.component}]${taskTag} ${event.message}${dataTag}\n`;

    fs.appendFileSync(this.textLogPath, line, "utf8");
    fs.appendFileSync(this.jsonlLogPath, `${JSON.stringify(event)}\n`, "utf8");

    if (this.echoToConsole) {
      if (level === "ERROR") {
        console.error(line.trimEnd());
      } else {
        console.log(line.trimEnd());
      }
    }
  }

  info(
    component: string,
    message: string,
    extra?: { taskId?: string; data?: Record<string, unknown> },
  ): void {
    this.log("INFO", component, message, extra);
  }

  warn(
    component: string,
    message: string,
    extra?: { taskId?: string; data?: Record<string, unknown> },
  ): void {
    this.log("WARN", component, message, extra);
  }

  error(
    component: string,
    message: string,
    extra?: { taskId?: string; data?: Record<string, unknown> },
  ): void {
    this.log("ERROR", component, message, extra);
  }
}
