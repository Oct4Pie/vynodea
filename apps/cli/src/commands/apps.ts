// SPDX-License-Identifier: Apache-2.0
import { Command } from "commander";
import { CliError, createCliRuntimeController, printColumnTable, printJson, resolveWorkspaceId } from "../shared.js";
import { ago, print, printNote, printSuccess, shortId } from "../terminal.js";

type Controller = ReturnType<typeof createCliRuntimeController>;
type App = Awaited<ReturnType<Controller["apps"]["list"]>>[number];

const localNote = "Local apps started on this machine (stdio, Claude Code, Codex, agy) use every workspace within its mode.";

export function registerAppCommands(program: Command): void {
  const apps = program
    .command("apps")
    .description("Apps connected over OAuth and the workspaces each may use")
    .option("--json", "Print JSON")
    .addHelpText(
      "after",
      `
${localNote}
<app> is the start of a client id or an app name.

Examples:
  vynodea apps
  vynodea apps limit chatgpt app docs
  vynodea apps limit chatgpt --all
  vynodea apps block chatgpt`
    )
    .action(listApps);

  apps
    .command("limit <app> [workspaces...]")
    .description("Let an app use only these workspaces, or all of them with --all")
    .option("--all", "Let the app use every workspace")
    .action(async (selector: string, workspaces: string[], options: { all?: boolean }) => {
      if (options.all && workspaces.length) throw new CliError("Name workspaces or pass --all, not both.");
      if (!options.all && !workspaces.length) {
        throw new CliError("Name at least one workspace, or pass --all.", "To stop the app using any workspace, run `vynodea apps block <app>`.");
      }
      const controller = createCliRuntimeController();
      const app = findApp(await controller.apps.list(), selector);
      const ids = options.all ? null : await Promise.all(workspaces.map((workspace) => resolveWorkspaceId(controller, workspace)));
      const saved = await controller.apps.setWorkspaces(app.clientId, ids);
      printSuccess(saved.workspaceIds ? `${appName(saved)} can use only ${await workspaceNames(controller, saved.workspaceIds)}.` : `${appName(saved)} can use every workspace.`);
    });

  apps
    .command("block <app>")
    .description("Stop an app from using any workspace")
    .action(async (selector: string) => {
      const controller = createCliRuntimeController();
      const app = findApp(await controller.apps.list(), selector);
      await controller.apps.setWorkspaces(app.clientId, []);
      printSuccess(`${appName(app)} can't use any workspace. Undo with \`vynodea apps limit ${selector} --all\`.`);
    });
}

async function listApps(options: { json?: boolean }): Promise<void> {
  const controller = createCliRuntimeController();
  const apps = await controller.apps.list();
  if (options.json) {
    printJson(apps);
    return;
  }
  if (!apps.length) {
    print("No apps have connected over OAuth yet.");
  } else {
    const rows = await Promise.all(apps.map(async (app) => [appName(app), shortId(app.clientId), ago(app.lastSeen), await describeLimit(controller, app)]));
    printColumnTable(["APP", "CLIENT ID", "LAST SEEN", "WORKSPACES"], rows);
  }
  print("");
  printNote(localNote);
}

function findApp(apps: App[], input: string): App {
  const needle = input.trim().toLowerCase();
  const exact = apps.find((app) => app.clientId === input.trim());
  if (exact) return exact;
  const byId = apps.filter((app) => {
    const id = app.clientId.toLowerCase();
    return id.startsWith(needle) || id.slice(id.indexOf("_") + 1).startsWith(needle);
  });
  const matches = byId.length ? byId : apps.filter((app) => app.name?.toLowerCase() === needle);
  if (matches.length === 1) return matches[0];
  if (!needle || !matches.length) throw new CliError(`No app matches "${input}".`, "Run `vynodea apps` to see them.");
  throw new CliError(`"${input}" matches ${matches.length} apps.`, "Use more of the client id.");
}

function appName(app: App): string {
  return app.name ?? "Unnamed app";
}

async function describeLimit(controller: Controller, app: App): Promise<string> {
  if (app.workspaceIds === null) return "All workspaces";
  if (!app.workspaceIds.length) return "Blocked";
  return `Only: ${await workspaceNames(controller, app.workspaceIds)}`;
}

async function workspaceNames(controller: Controller, ids: string[]): Promise<string> {
  const names = new Map((await controller.listWorkspaces()).map((workspace) => [workspace.id, workspace.name]));
  return ids.map((id) => names.get(id) ?? id).join(", ");
}
