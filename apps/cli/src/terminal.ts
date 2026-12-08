// SPDX-License-Identifier: Apache-2.0

const ESC = "[";

export const reset = `${ESC}0m`;
export const bold = `${ESC}1m`;
export const dim = `${ESC}2m`;
export const italic = `${ESC}3m`;

export const red = `${ESC}31m`;
export const green = `${ESC}32m`;
export const yellow = `${ESC}33m`;
export const gray = `${ESC}90m`;

export const brightRed = `${ESC}91m`;
export const brightGreen = `${ESC}92m`;
export const brightYellow = `${ESC}93m`;
export const brightCyan = `${ESC}96m`;
export const brightWhite = `${ESC}97m`;

export function colorEnabled(stream: NodeJS.WriteStream = process.stdout): boolean {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== "0") return true;
  return Boolean(stream.isTTY) && process.env.TERM !== "dumb";
}

export function style(text: string, ...codes: string[]): string {
  if (!colorEnabled()) return text;
  return `${codes.join("")}${text}${reset}`;
}

export function print(text = ""): void {
  console.log(text);
}

export function printHeader(title: string): void {
  console.log();
  console.log(style(title, bold, brightWhite));
}

export function printSuccess(text: string): void {
  console.log(style(`  ${check} ${text}`, brightGreen));
}

export function printWarning(text: string): void {
  console.log(style(`  ${warn} ${text}`, brightYellow));
}

export function printError(text: string): void {
  console.log(style(`  ${cross} ${text}`, brightRed));
}

export function printInfo(text: string): void {
  console.log(style(`  ${bullet} ${text}`, brightCyan));
}

export function printNote(text: string): void {
  console.log(style(`  ${text}`, gray));
}

export function printCheck(level: "ok" | "warn" | "fail", label: string, detail?: string, fix?: string): void {
  const icon = level === "ok" ? check : level === "warn" ? warn : cross;
  const color = level === "ok" ? brightGreen : level === "warn" ? brightYellow : brightRed;
  const badge = level === "ok" ? "PASS" : level === "warn" ? "WARN" : "FAIL";
  console.log(`${style(`${icon} ${label.padEnd(26)}`, color)} ${style(badge, bold, color)}`);
  if (detail) console.log(style(`  ${detail}`, gray));
  if (fix) console.log(style(`  Fix: ${fix}`, italic));
}

export function printPair(label: string, value: string, valueColor = brightWhite): void {
  console.log(`  ${style(label.padEnd(18), dim)} ${style(value, valueColor)}`);
}

export function printCode(text: string): void {
  console.log(style(`  ${text}`, brightCyan));
}

export function printTable(rows: Array<[string, string]>, labelColor = dim, valueColor = brightWhite): void {
  const maxLabel = Math.max(...rows.map(([l]) => l.length), 12);
  for (const [label, value] of rows) {
    console.log(`  ${style(label.padEnd(maxLabel + 2), labelColor)} ${style(value, valueColor)}`);
  }
}

export function separator(width = 48): void {
  console.log(style("─".repeat(width), dim));
}

export const check = "✓";
export const cross = "✗";
export const warn = "!";
export const bullet = "•";

export function ago(iso: string, now = Date.now()): string {
  const seconds = Math.round((now - Date.parse(iso)) / 1000);
  if (!Number.isFinite(seconds)) return "-";
  if (seconds < 45) return "just now";
  return `${duration(seconds)} ago`;
}

export function timeLeft(iso: string, now = Date.now()): string {
  const seconds = Math.round((Date.parse(iso) - now) / 1000);
  if (!Number.isFinite(seconds)) return "-";
  if (seconds <= 0) return "expired";
  return `in ${duration(Math.max(seconds, 60))}`;
}

function duration(seconds: number): string {
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86_400)}d`;
}

export function truncate(text: string, width: number): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > width ? `${flat.slice(0, Math.max(1, width - 3))}...` : flat;
}

export function shortId(id: string): string {
  const underscore = id.indexOf("_");
  return id.slice(underscore + 1, underscore + 9);
}
