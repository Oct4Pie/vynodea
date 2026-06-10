// SPDX-License-Identifier: Apache-2.0
/**
 * ANSI terminal styling helpers for the Vynodea CLI.
 * Uses raw escape codes — no external dependencies.
 */

const ESC = "[";

export const reset = `${ESC}0m`;
export const bold = `${ESC}1m`;
export const dim = `${ESC}2m`;
export const italic = `${ESC}3m`;
export const underline = `${ESC}4m`;

// Foreground colors
export const black = `${ESC}30m`;
export const red = `${ESC}31m`;
export const green = `${ESC}32m`;
export const yellow = `${ESC}33m`;
export const blue = `${ESC}34m`;
export const magenta = `${ESC}35m`;
export const cyan = `${ESC}36m`;
export const white = `${ESC}37m`;
export const gray = `${ESC}90m`;

// Bright foreground colors
export const brightRed = `${ESC}91m`;
export const brightGreen = `${ESC}92m`;
export const brightYellow = `${ESC}93m`;
export const brightBlue = `${ESC}94m`;
export const brightCyan = `${ESC}96m`;
export const brightWhite = `${ESC}97m`;

/**
 * Wrap text with ANSI codes and reset.
 */
export function style(text: string, ...codes: string[]): string {
  return `${codes.join("")}${text}${reset}`;
}

/**
 * Print a styled line to stdout.
 */
export function print(text = ""): void {
  console.log(text);
}

/**
 * Print a section header with a subtle separator.
 */
export function printHeader(title: string): void {
  console.log();
  console.log(style(title, bold, brightWhite));
  console.log(style("─".repeat(Math.min(title.length + 4, 60)), dim));
}

/**
 * Print a success message with a checkmark.
 */
export function printSuccess(text: string): void {
  console.log(style(`  ${check} ${text}`, brightGreen));
}

/**
 * Print a warning message.
 */
export function printWarning(text: string): void {
  console.log(style(`  ${warn} ${text}`, brightYellow));
}

/**
 * Print an error message.
 */
export function printError(text: string): void {
  console.log(style(`  ${cross} ${text}`, brightRed));
}

/**
 * Print an info message.
 */
export function printInfo(text: string): void {
  console.log(style(`  ${bullet} ${text}`, brightCyan));
}

/**
 * Print a dimmed note.
 */
export function printNote(text: string): void {
  console.log(style(`  ${text}`, gray));
}

/**
 * Print a doctor/status check result.
 */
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

/**
 * Print a key-value pair with aligned labels.
 */
export function printPair(label: string, value: string, valueColor = brightWhite): void {
  const padded = label.padEnd(18);
  console.log(`  ${style(padded, dim)} ${style(value, valueColor)}`);
}

/**
 * Print a code/command block.
 */
export function printCode(command: string, language = "bash"): void {
  console.log(style(`  ${dim}# ${language}${reset}`));
  console.log(style(`  $ ${command}`, brightCyan));
}

/**
 * Print a simple table of rows.
 */
export function printTable(rows: Array<[string, string]>, labelColor = dim, valueColor = brightWhite): void {
  const maxLabel = Math.max(...rows.map(([l]) => l.length), 12);
  for (const [label, value] of rows) {
    console.log(`  ${style(label.padEnd(maxLabel + 2), labelColor)} ${style(value, valueColor)}`);
  }
}

/**
 * Print a horizontal separator line.
 */
export function separator(width = 48): void {
  console.log(style("─".repeat(width), dim));
}

// Unicode icons
export const check = "✓";   // ✓
export const cross = "✗";   // ✗
export const warn = "⚠";    // ⚠
export const bullet = "•";  // •
export const arrow = "→";   // →
export const info = "ℹ";    // ℹ

/**
 * Strip ANSI codes from text.
 */
export function stripAnsi(text: string): string {
  return text.replace(/\[[0-9;]*m/g, "");
}

/**
 * Pad a string to a target width, accounting for ANSI codes.
 */
export function padEndAnsi(text: string, width: number): string {
  const plain = stripAnsi(text);
  const padding = Math.max(0, width - plain.length);
  return text + " ".repeat(padding);
}
