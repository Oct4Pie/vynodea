// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

export interface DesktopNotification {
  title: string;
  body: string;
}

export type NotifyRunner = (command: string, args: string[]) => void;

// The title and body reach AppleScript as argv, so they are never parsed as script or shell.
const APPLESCRIPT = ["on run argv", "display notification (item 2 of argv) with title (item 1 of argv)", "end run"];

const defaultRunner: NotifyRunner = (command, args) => {
  try {
    execFile(command, args, { timeout: 5000, windowsHide: true }, () => undefined).unref();
  } catch {
    // A missing notifier is fine.
  }
};

let runner = defaultRunner;

// Tests swap the runner so nothing shows on screen. Pass nothing to restore it.
export function setNotifyRunner(next?: NotifyRunner): void {
  runner = next ?? defaultRunner;
}

function envOff(): boolean {
  return /^(?:off|0|false)$/i.test(process.env.VYNODEA_NOTIFICATIONS ?? "");
}

// The dashboard Settings page writes `notifications` to config.json. It is on unless set to false.
export async function notificationsOn(dataDir: string): Promise<boolean> {
  if (envOff()) return false;
  try {
    const saved = JSON.parse(await fs.readFile(path.join(dataDir, "config.json"), "utf8")) as { notifications?: unknown };
    return saved.notifications !== false;
  } catch {
    return true;
  }
}

// Fire and forget. macOS uses osascript, Linux uses notify-send when it is installed, other systems get nothing.
export function notify(message: DesktopNotification, platform: NodeJS.Platform = process.platform): void {
  if (envOff()) return;
  try {
    if (platform === "darwin") runner("osascript", [...APPLESCRIPT.flatMap((line) => ["-e", line]), message.title, message.body]);
    else if (platform === "linux") runner("notify-send", ["--", message.title, message.body]);
  } catch {
    // Never let a notification break the caller.
  }
}
