// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";

export type LogLevel = "error" | "warn" | "info" | "debug" | "verbose";

const LEVEL_ORDER: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
  verbose: 4
};

export interface Logger {
  level: LogLevel;
  error(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  debug(message: string, meta?: unknown): void;
  verbose(message: string, meta?: unknown): void;
}

export function normalizeLogLevel(value?: string): LogLevel {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "error" || normalized === "warn" || normalized === "info" || normalized === "debug" || normalized === "verbose") {
    return normalized;
  }
  return "info";
}

export function createLogger(input: { level?: string; logPath?: string; label?: string } = {}): Logger {
  const level = normalizeLogLevel(input.level);
  const label = input.label ?? "vynodea";
  const logPath = input.logPath;

  // The CLI sets VYNODEA_CONSOLE_LOG_LEVEL so the terminal only shows problems; the log file keeps everything.
  const consoleLevel = normalizeLogLevel(process.env.VYNODEA_CONSOLE_LOG_LEVEL ?? level);

  const write = (messageLevel: LogLevel, message: string, meta?: unknown) => {
    if (LEVEL_ORDER[messageLevel] > LEVEL_ORDER[level]) return;
    const line = formatLine({ level: messageLevel, label, message, meta });
    // stdout carries JSON-RPC when serving MCP over stdio, so logs never go there.
    if (LEVEL_ORDER[messageLevel] <= LEVEL_ORDER[consoleLevel]) process.stderr.write(line);
    if (logPath) {
      void appendLog(logPath, line);
    }
  };

  return {
    level,
    error: (message, meta) => write("error", message, meta),
    warn: (message, meta) => write("warn", message, meta),
    info: (message, meta) => write("info", message, meta),
    debug: (message, meta) => write("debug", message, meta),
    verbose: (message, meta) => write("verbose", message, meta)
  };
}

export function createNoopLogger(): Logger {
  const noop = () => undefined;
  return {
    level: "error",
    error: noop,
    warn: noop,
    info: noop,
    debug: noop,
    verbose: noop
  };
}

function formatLine(input: { level: LogLevel; label: string; message: string; meta?: unknown }): string {
  const timestamp = new Date().toISOString();
  const prefix = `${timestamp} ${input.level.toUpperCase().padEnd(7)} [${input.label}] ${input.message}`;
  if (input.meta === undefined) return `${prefix}\n`;
  return `${prefix} ${safeJson(input.meta)}\n`;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify({ note: "unserializable_meta" });
  }
}

async function appendLog(logPath: string, line: string): Promise<void> {
  try {
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    await fs.appendFile(logPath, line, "utf8");
  } catch {
    // Ignore log file write errors; stdout/stderr is still authoritative.
  }
}
