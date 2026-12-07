// SPDX-License-Identifier: Apache-2.0

const ESC = "[";

export const reset = `${ESC}0m`;
export const bold = `${ESC}1m`;
export const dim = `${ESC}2m`;
export const italic = `${ESC}3m`;
export const underline = `${ESC}4m`;

export const black = `${ESC}30m`;
export const red = `${ESC}31m`;
export const green = `${ESC}32m`;
export const yellow = `${ESC}33m`;
export const blue = `${ESC}34m`;
export const magenta = `${ESC}35m`;
export const cyan = `${ESC}36m`;
export const white = `${ESC}37m`;
export const gray = `${ESC}90m`;

export const brightRed = `${ESC}91m`;
export const brightGreen = `${ESC}92m`;
export const brightYellow = `${ESC}93m`;
export const brightBlue = `${ESC}94m`;
export const brightCyan = `${ESC}96m`;
export const brightWhite = `${ESC}97m`;

export function style(text: string, ...codes: string[]): string {
  return `${codes.join("")}${text}${reset}`;
}

export function print(text = ""): void {
  console.log(text);
}

export function printHeader(title: string): void {
  console.log();
  console.log(style(title, bold, brightWhite));
  console.log(style("─".repeat(Math.min(title.length + 4, 60)), dim));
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
  const labelStr = style(`${icon} ${label.padEnd(22)}`, color);
  const badgeStr = style(badge, bold, color);
  const detailStr = detail ? style(`  ${detail}`, gray) : "";
  const fixStr = fix ? style(`       Fix: ${fix}`, dim, italic) : "";
  console.log(`${labelStr} ${badgeStr}${detailStr ? "\n" + detailStr : ""}${fixStr ? "\n" + fixStr : ""}`);
}

export function printPair(label: string, value: string, valueColor = brightWhite): void {
  const padded = label.padEnd(18);
  console.log(`  ${style(padded, dim)} ${style(value, valueColor)}`);
}

export function printCode(command: string, language = "bash"): void {
  console.log(style(`  ${dim}# ${language}${reset}`));
  console.log(style(`  $ ${command}`, brightCyan));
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
export const warn = "⚠";
export const bullet = "•";
export const arrow = "→";
export const info = "ℹ";

export function stripAnsi(text: string): string {
  return text.replace(/\[[0-9;]*m/g, "");
}

export function padEndAnsi(text: string, width: number): string {
  const plain = stripAnsi(text);
  const padding = Math.max(0, width - plain.length);
  return text + " ".repeat(padding);
}
