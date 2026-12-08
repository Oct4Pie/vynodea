// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import notifier from "node-notifier";

export interface DesktopNotification {
  title: string;
  body: string;
  // Opened when the notification itself is clicked.
  url?: string;
  // Buttons. The notification then waits up to timeoutSeconds for a choice.
  actions?: string[];
  timeoutSeconds?: number;
}

// Gets the button the user chose, or "open" when they clicked the notification.
export type NotifyChoice = (choice: string) => void;
export type NotifySender = (message: DesktopNotification, onChoice: NotifyChoice) => void;

// node-notifier uses Notification Center on macOS, toasts on Windows and notify-send on Linux.
// Text goes to those tools as arguments, never through a shell.
const defaultSender: NotifySender = (message, onChoice) => {
  const waits = Boolean(message.actions?.length);
  notifier.notify(
    {
      title: message.title,
      message: message.body,
      sound: false,
      ...(waits ? { actions: message.actions, timeout: message.timeoutSeconds ?? 600 } : {}),
      // Without buttons macOS opens the link itself; elsewhere a plain notification can't report a click.
      ...(!waits && process.platform === "darwin" && message.url ? { open: message.url } : {})
    },
    (error, _response, metadata) => {
      if (error || !waits) return;
      if (metadata?.activationType === "actionClicked" && metadata.activationValue) onChoice(metadata.activationValue);
      else if (metadata?.activationType === "contentsClicked") onChoice("open");
    }
  );
};

let sender = defaultSender;

// Tests swap the sender so nothing shows on screen. Pass nothing to restore it.
export function setNotifySender(next?: NotifySender): void {
  sender = next ?? defaultSender;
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

// `vynodea start` and `vynodea dashboard` record the dashboard address in running.json.
export async function dashboardUrl(dataDir: string): Promise<string> {
  try {
    const running = JSON.parse(await fs.readFile(path.join(dataDir, "running.json"), "utf8")) as { dashboardUrl?: unknown };
    if (typeof running.dashboardUrl === "string" && running.dashboardUrl) return running.dashboardUrl;
  } catch {
    // Not running from the CLI.
  }
  return "http://127.0.0.1:3941";
}

export function openUrl(url: string): void {
  const [command, args] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    execFile(command, args, { timeout: 5000, windowsHide: true }, () => undefined).unref();
  } catch {
    // Nothing to open with.
  }
}

// Fire and forget: a notification never blocks or breaks the caller.
export function notify(message: DesktopNotification, onChoice: NotifyChoice = () => undefined): void {
  if (envOff()) return;
  try {
    sender(message, (choice) => {
      try {
        onChoice(choice);
      } catch {
        // Ignore.
      }
    });
  } catch {
    // A missing notifier is fine.
  }
}
