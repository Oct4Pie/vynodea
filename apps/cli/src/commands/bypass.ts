// SPDX-License-Identifier: Apache-2.0
import { ask, confirm, isInteractive } from "../prompts.js";
import { CliError, approvalPassword, loadCloudProfileIfPresent } from "../shared.js";
import { printWarning } from "../terminal.js";
import { readRunningState } from "./status.js";

// The runtime is reachable from outside when a remote connection is running or set up.
export async function remoteUrl(): Promise<string | undefined> {
  const running = await readRunningState();
  if (running?.remoteUrl) return running.remoteUrl;
  return (await loadCloudProfileIfPresent())?.mcpUrl;
}

// Asks twice when the runtime is reachable remotely, then for the approval password if one is set.
export async function confirmBypass(target: string): Promise<string | undefined> {
  if (!isInteractive()) throw new CliError("Turning on bypass needs a terminal.", "Run it in a terminal, or use the dashboard.");
  printWarning(`Bypass for ${target}: commands run with no sandbox and no approvals. An agent can change or delete anything your user can.`);
  if (!(await confirm("Turn on bypass?", false))) throw new CliError("Bypass not turned on.");
  const remote = await remoteUrl();
  if (remote) {
    printWarning(`This runtime is reachable through Vynodea Remote (${remote}). In bypass, anyone holding a connected client's token can run any command on this machine.`);
    if ((await ask('Type "bypass" to continue')) !== "bypass") throw new CliError("Bypass not turned on.");
  }
  return approvalPassword();
}
