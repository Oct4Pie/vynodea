// SPDX-License-Identifier: Apache-2.0
import { Command, Option } from "commander";
import {
  createCliRuntimeController,
  resolveWorkspaceId,
  printGitStashes,
  printSourceStatus,
  parsePositiveIntegerOption,
  parseLocalChangesMode,
  shouldUseCloudGithub,
  cloudGithubTokenForRepo,
  cloudGithubTokenForWorkspace,
  cloudGithubTokenForPrDraft,
  fetchCloudGithubRepositories
} from "../shared.js";
import {
  brightCyan,
  printSuccess,
  printPair,
  printNote
} from "../terminal.js";
import { controlPlaneBrowserUrl } from "@vynodea/shared";
import { loadCloudProfile } from "../cloudProfile.js";

export function registerGitCommands(program: Command): void {
  const gitCli = program
    .command("git")
    .description("Manage git stashes in a workspace")
    .addHelpText(
      "after",
      `
Examples:
  vynodea git stash list --workspace demo
  vynodea git stash push --workspace demo --message "before refactor"
  vynodea git stash pop --workspace demo`
    );
  const gitStashCli = gitCli.command("stash").description("Save, inspect, apply and drop workspace stashes");

  gitStashCli
    .command("push")
    .alias("save")
    .requiredOption("--workspace <workspace>", "Workspace id, name, or slug")
    .option("--message <message>", "Stash message")
    .option("--include-untracked", "Include untracked files")
    .option("--json", "Print JSON output")
    .description("Create a git stash for the workspace")
    .action(async (options: { workspace?: string; message?: string; includeUntracked?: boolean; json?: boolean }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, options.workspace);
      const stash = await controller.gitStash({ workspaceId, message: options.message, includeUntracked: options.includeUntracked });
      if (options.json) console.log(JSON.stringify(stash, null, 2));
      else printSuccess(`Saved ${stash.ref}: ${stash.message}`);
    });

  gitStashCli
    .command("list")
    .alias("ls")
    .requiredOption("--workspace <workspace>", "Workspace id, name, or slug")
    .option("--json", "Print JSON output")
    .description("List git stashes for the workspace")
    .action(async (options: { workspace?: string; json?: boolean }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, options.workspace);
      const stashes = await controller.gitStashList({ workspaceId });
      if (options.json) console.log(JSON.stringify(stashes, null, 2));
      else printGitStashes(stashes);
    });

  gitStashCli
    .command("show")
    .argument("[ref]", "Stash ref", "stash@{0}")
    .requiredOption("--workspace <workspace>", "Workspace id, name, or slug")
    .option("--max-bytes <bytes>", "Maximum output bytes", "1000000")
    .description("Show a stash patch")
    .action(async (ref: string, options: { workspace?: string; maxBytes: string }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, options.workspace);
      process.stdout.write(await controller.gitStashShow({ workspaceId, ref, maxBytes: parsePositiveIntegerOption(options.maxBytes, "--max-bytes") }));
    });

  gitStashCli
    .command("pop")
    .argument("[ref]", "Stash ref", "stash@{0}")
    .requiredOption("--workspace <workspace>", "Workspace id, name, or slug")
    .description("Apply and remove a git stash")
    .action(async (ref: string, options: { workspace?: string }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, options.workspace);
      process.stdout.write(await controller.gitStashPop({ workspaceId, ref }));
    });

  gitStashCli
    .command("drop")
    .argument("[ref]", "Stash ref", "stash@{0}")
    .requiredOption("--workspace <workspace>", "Workspace id, name, or slug")
    .description("Delete a git stash without applying it")
    .action(async (ref: string, options: { workspace?: string }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, options.workspace);
      process.stdout.write(await controller.gitStashDrop({ workspaceId, ref }));
    });

  const github = program.command("github", { hidden: true }).description("Manage GitHub repositories linked to workspaces");

  github
    .command("connect")
    .description("Show the GitHub App connection flow")
    .option("--remote", "Use the GitHub App integration from a saved remote profile")
    .addOption(new Option("--cloud", "Compatibility alias for --remote").hideHelp())
    .option("--self-hosted", "Use the GitHub App configured on this machine")
    .option("--profile <name>", "Local remote profile name")
    .action(async (options: { cloud?: boolean; remote?: boolean; selfHosted?: boolean; profile?: string }) => {
      const wantsRemote = options.remote === true || options.cloud === true;
      if (wantsRemote && options.selfHosted) throw new Error("Choose either --remote or --self-hosted, not both.");
      if (wantsRemote) {
        const profile = await loadCloudProfile(options.profile);
        const url = controlPlaneBrowserUrl(profile.controlUrl, "githubInstallStart");
        printSuccess("Use the GitHub App integration from the saved remote profile.");
        printPair("GitHub App", url, brightCyan);
        printNote("Open the URL and install the app on selected repos, then sync explicitly.");
        return;
      }
      printSuccess("Use the local GitHub App on this machine.");
      printPair("Dashboard", "http://127.0.0.1:3941/#github", brightCyan);
      printNote("Run `vynodea start` if the dashboard is not already running, configure the local App ID/private key, then sync installed repositories.");
    });

  github
    .command("sync", { hidden: true })
    .description("Advanced: reconcile repositories from a connected GitHub App")
    .option("--remote", "Import repos from the GitHub App integration in a saved remote profile")
    .addOption(new Option("--cloud", "Compatibility alias for --remote").hideHelp())
    .option("--self-hosted", "Import repos from the custom GitHub App configured on this machine")
    .option("--profile <name>", "Local remote profile name")
    .action(async (options: { cloud?: boolean; remote?: boolean; selfHosted?: boolean; profile?: string }) => {
      if (await shouldUseCloudGithub(options)) {
        const profile = await loadCloudProfile(options.profile);
        const repos = await fetchCloudGithubRepositories(profile);
        const controller = createCliRuntimeController();
        for (const repo of repos) {
          await controller.addGithubRepository({
            fullName: repo.fullName,
            cloneUrl: repo.cloneUrl,
            defaultBranch: repo.defaultBranch,
            installationId: repo.installationId,
            visibility: repo.private ? "private" : "public"
          });
        }
        printSuccess(`Imported ${repos.length} repo source${repos.length === 1 ? "" : "s"} from Vynodea Remote.`);
        return;
      }
      const controller = createCliRuntimeController();
      const repos = await controller.listGithubAppRepositories();
      for (const repo of repos) {
        await controller.addGithubRepository({
          fullName: repo.fullName,
          cloneUrl: repo.cloneUrl,
          defaultBranch: repo.defaultBranch,
          installationId: repo.installationId,
          visibility: repo.private ? "private" : "public"
        });
      }
      printSuccess(`Imported ${repos.length} repo source${repos.length === 1 ? "" : "s"} from the local GitHub App.`);
    });

  github
    .command("list")
    .description("List GitHub repo sources")
    .action(async () => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.listGithubRepositories(), null, 2));
    });

  github
    .command("add")
    .argument("<fullName>", "GitHub repository full name, for example owner/repo")
    .option("--clone-url <url>", "Clone URL. Defaults to https://github.com/<owner>/<repo>.git")
    .option("--default-branch <branch>", "Default branch", "main")
    .option("--target-branch <branch>", "Target branch for prepared workspaces")
    .option("--installation-id <id>", "GitHub App installation id metadata used for PR publishing")
    .description("Add or update a repo source that can be turned into a workspace")
    .action(async (fullName: string, options: { cloneUrl?: string; defaultBranch?: string; targetBranch?: string; installationId?: string }) => {
      const controller = createCliRuntimeController();
      console.log(
        JSON.stringify(
          await controller.addGithubRepository({
            fullName,
            cloneUrl: options.cloneUrl,
            defaultBranch: options.defaultBranch,
            targetBranch: options.targetBranch,
            installationId: options.installationId
          }),
          null,
          2
        )
      );
    });

  const githubRepo = github.command("repo", { hidden: true }).description("Compatibility aliases for GitHub repository sources");

  githubRepo
    .command("list")
    .description("List GitHub repo sources")
    .action(async () => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.listGithubRepositories(), null, 2));
    });

  githubRepo
    .command("add")
    .argument("<fullName>", "GitHub repository full name, for example owner/repo")
    .option("--clone-url <url>", "Clone URL. Defaults to https://github.com/<owner>/<repo>.git")
    .option("--default-branch <branch>", "Default branch", "main")
    .option("--target-branch <branch>", "Target branch for prepared workspaces")
    .option("--installation-id <id>", "GitHub App installation id metadata")
    .description("Add or update a repo source that can be turned into a workspace")
    .action(async (fullName: string, options: { cloneUrl?: string; defaultBranch?: string; targetBranch?: string; installationId?: string }) => {
      const controller = createCliRuntimeController();
      console.log(
        JSON.stringify(
          await controller.addGithubRepository({
            fullName,
            cloneUrl: options.cloneUrl,
            defaultBranch: options.defaultBranch,
            targetBranch: options.targetBranch,
            installationId: options.installationId
          }),
          null,
          2
        )
      );
    });

  github
    .command("prepare")
    .argument("<repo>", "Repo source id or owner/repo")
    .option("--workspace <name>", "Workspace name")
    .option("--project <name>", "Project name")
    .option("--target-branch <branch>", "Target branch")
    .option("--auth-token <token>", "Short-lived app-layer token used for this clone only")
    .option("--remote", "Use a short-lived token from a saved remote profile")
    .addOption(new Option("--cloud", "Compatibility alias for --remote").hideHelp())
    .option("--self-hosted", "Use custom self-hosted GitHub credentials on this machine")
    .option("--profile <name>", "Local remote profile name")
    .description("Create a workspace from a GitHub repo and remove remote references for safe use")
    .action(async (repo: string, options: { workspace?: string; project?: string; targetBranch?: string; authToken?: string; cloud?: boolean; remote?: boolean; selfHosted?: boolean; profile?: string }) => {
      const controller = createCliRuntimeController();
      const isFullName = repo.includes("/");
      const authToken = options.authToken ?? ((await shouldUseCloudGithub(options)) ? await cloudGithubTokenForRepo(controller, repo, options.profile, "clone") : undefined);
      console.log(
        JSON.stringify(
          await controller.prepareGithubWorkspace({
            repoSourceId: isFullName ? undefined : repo,
            fullName: isFullName ? repo : undefined,
            workspaceName: options.workspace,
            projectName: options.project,
            targetBranch: options.targetBranch,
            authToken
          }),
          null,
          2
        )
      );
    });

  github
    .command("refresh")
    .requiredOption("--workspace <id>", "Workspace id")
    .option("--local-changes <mode>", "How to handle local changes: fail, stash, discard, or draft", "fail")
    .option("--auth-token <token>", "Short-lived app-layer token used for this fetch only")
    .option("--remote", "Use a short-lived token from a saved remote profile")
    .addOption(new Option("--cloud", "Compatibility alias for --remote").hideHelp())
    .option("--self-hosted", "Use custom self-hosted GitHub credentials on this machine")
    .option("--profile <name>", "Local remote profile name")
    .description("Reset a GitHub-backed workspace to the latest source branch")
    .action(async (options: { workspace?: string; localChanges: string; authToken?: string; cloud?: boolean; remote?: boolean; selfHosted?: boolean; profile?: string }) => {
      const controller = createCliRuntimeController();
      const authToken = options.authToken ?? ((await shouldUseCloudGithub(options)) ? await cloudGithubTokenForWorkspace(controller, options.workspace, options.profile, "clone") : undefined);
      console.log(JSON.stringify(await controller.refreshGithubWorkspace({ workspaceId: options.workspace, authToken, localChanges: parseLocalChangesMode(options.localChanges) }), null, 2));
    });

  github
    .command("source-status")
    .requiredOption("--workspace <id>", "Workspace id")
    .option("--json", "Print JSON output")
    .description("Show GitHub source, refresh safety, stashes, and PR draft state for a workspace")
    .action(async (options: { workspace?: string; json?: boolean }) => {
      const controller = createCliRuntimeController();
      const status = await controller.sourceStatus({ workspaceId: options.workspace });
      if (options.json) console.log(JSON.stringify(status, null, 2));
      else printSourceStatus(status);
    });

  const githubPrDraft = github.command("pr-draft").description("Manage local PR drafts");

  githubPrDraft
    .command("list")
    .requiredOption("--workspace <id>", "Workspace id")
    .option("--all", "List drafts for all workspaces")
    .description("List local and published PR draft records")
    .action(async (options: { workspace?: string; all?: boolean }) => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.listPullRequestDrafts({ workspaceId: options.workspace, all: options.all }), null, 2));
    });

  githubPrDraft
    .command("show")
    .argument("<draftId>", "Internal PR draft id")
    .description("Show one PR draft including its stored diff")
    .action(async (draftId: string) => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.getPullRequestDraft({ draftId }), null, 2));
    });

  githubPrDraft
    .command("delete")
    .argument("<draftId>", "Internal PR draft id")
    .description("Delete a local PR draft record and stored diff. Published GitHub PRs are not deleted")
    .action(async (draftId: string) => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.deletePullRequestDraft({ draftId }), null, 2));
    });

  githubPrDraft
    .command("update")
    .argument("<draftId>", "Internal PR draft id")
    .option("--title <title>", "Update draft title")
    .option("--description <description>", "Update draft description")
    .option("--branch <branch>", "Update suggested PR branch name")
    .option("--target-branch <branch>", "Update target branch")
    .option("--path <path...>", "Workspace-relative paths to include. Omit to keep existing scope.")
    .description("Refresh a local PR draft's stored diff from workspace changes")
    .action(async (draftId: string, options: { title?: string; description?: string; branch?: string; targetBranch?: string; path?: string[] }) => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.updatePullRequestDraft({
        draftId,
        title: options.title,
        description: options.description,
        branchName: options.branch,
        targetBranch: options.targetBranch,
        paths: options.path
      }), null, 2));
    });

  githubPrDraft
    .command("create")
    .requiredOption("--title <title>", "Draft title")
    .option("--description <description>", "Draft description", "")
    .requiredOption("--workspace <id>", "Workspace id")
    .option("--branch <branch>", "Suggested PR branch name")
    .option("--target-branch <branch>", "Target branch")
    .option("--source-repo <repo>", "Source repo label, for example owner/repo")
    .option("--path <path...>", "Workspace-relative paths to include")
    .description("Create a local PR draft from the workspace diff")
    .action(async (options: { title: string; description: string; workspace?: string; branch?: string; targetBranch?: string; sourceRepo?: string; path?: string[] }) => {
      const controller = createCliRuntimeController();
      console.log(
        JSON.stringify(
          await controller.draftPullRequest({
            workspaceId: options.workspace,
            title: options.title,
            description: options.description,
            branchName: options.branch,
            targetBranch: options.targetBranch,
            sourceRepo: options.sourceRepo,
            paths: options.path
          }),
          null,
          2
        )
      );
    });

  github
    .command("publish-pr")
    .argument("<draftId>", "Internal PR draft id")
    .option("--ready", "Create a normal PR instead of a GitHub draft PR")
    .option("--installation-token <token>", "Short-lived installation token for this publish only")
    .option("--remote", "Use a short-lived token from a saved remote profile")
    .addOption(new Option("--cloud", "Compatibility alias for --remote").hideHelp())
    .option("--self-hosted", "Use custom self-hosted GitHub credentials on this machine")
    .option("--profile <name>", "Local remote profile name")
    .description("Publish a PR draft to GitHub using app credentials")
    .action(async (draftId: string, options: { ready?: boolean; installationToken?: string; cloud?: boolean; remote?: boolean; selfHosted?: boolean; profile?: string }) => {
      const controller = createCliRuntimeController();
      const installationToken = options.installationToken ?? ((await shouldUseCloudGithub(options)) ? await cloudGithubTokenForPrDraft(controller, draftId, options.profile) : undefined);
      console.log(
        JSON.stringify(
          await controller.publishPullRequestDraft({
            draftId,
            githubDraft: !options.ready,
            installationToken
          }),
          null,
          2
        )
      );
    });
}
