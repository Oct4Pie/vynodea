import { Command } from "commander";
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
  cloudGithubTokenForPrDraft
} from "../shared.js";
import {
  brightCyan,
  brightWhite,
  printSuccess,
  printWarning,
  printPair,
  printNote
} from "../terminal.js";
import { loadCloudProfile } from "../cloudProfile.js";

export function registerGitCommands(program: Command): void {
  const gitCli = program.command("git").description("Manage Git state for the active workspace.");
  const gitStashCli = gitCli.command("stash").description("Save, inspect, apply, and drop workspace stashes.");

  gitStashCli
    .command("push")
    .alias("save")
    .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
    .option("--message <message>", "Stash message")
    .option("--include-untracked", "Include untracked files")
    .option("--json", "Print JSON output")
    .description("Create a git stash for the workspace.")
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
    .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
    .option("--json", "Print JSON output")
    .description("List git stashes for the workspace.")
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
    .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
    .option("--max-bytes <bytes>", "Maximum output bytes", "1000000")
    .description("Show a stash patch.")
    .action(async (ref: string, options: { workspace?: string; maxBytes: string }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, options.workspace);
      process.stdout.write(await controller.gitStashShow({ workspaceId, ref, maxBytes: parsePositiveIntegerOption(options.maxBytes, "--max-bytes") }));
    });

  gitStashCli
    .command("pop")
    .argument("[ref]", "Stash ref", "stash@{0}")
    .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
    .description("Apply and remove a git stash.")
    .action(async (ref: string, options: { workspace?: string }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, options.workspace);
      process.stdout.write(await controller.gitStashPop({ workspaceId, ref }));
    });

  gitStashCli
    .command("drop")
    .argument("[ref]", "Stash ref", "stash@{0}")
    .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
    .description("Delete a git stash without applying it.")
    .action(async (ref: string, options: { workspace?: string }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, options.workspace);
      process.stdout.write(await controller.gitStashDrop({ workspaceId, ref }));
    });

  const github = program.command("github", { hidden: true }).description("Manage GitHub repositories linked to workspaces.");

  github
    .command("connect")
    .description("Show the GitHub App connection flow.")
    .option("--cloud", "Use the central Vynodea GitHub App for the saved cloud profile")
    .option("--self-hosted", "Use a custom GitHub App configured on this machine")
    .option("--profile <name>", "Local cloud profile name")
    .action(async (options: { cloud?: boolean; selfHosted?: boolean; profile?: string }) => {
      if (options.cloud && options.selfHosted) throw new Error("Choose either --cloud or --self-hosted, not both.");
      if (!options.selfHosted) {
        const profile = await loadCloudProfile(options.profile).catch((error: unknown) => {
          if (options.cloud) throw error;
          return undefined;
        });
        if (!profile) {
          printWarning("No Vynodea Cloud profile is configured on this machine.");
          printPair("Recommended", "vynodea login --cloud", brightCyan);
          printPair("Self-hosted", "vynodea github connect --self-hosted", brightWhite);
          return;
        }
        const url = `${profile.controlUrl}/api/github/install/start?returnTo=/`;
        printSuccess("Use the central Vynodea GitHub App for this account.");
        printPair("GitHub App", url, brightCyan);
        printNote("Open the URL and install the app on selected repos. Repositories appear in the dashboard automatically.");
        return;
      }
      printSuccess("Use a custom self-hosted GitHub App on this machine.");
      printPair("Dashboard", "http://127.0.0.1:3941/#github", brightCyan);
      printNote("Run `vynodea start` if the dashboard is not already running, then open Self-host or custom GitHub App.");
    });

  github
    .command("sync", { hidden: true })
    .description("Advanced: reconcile repositories from a connected GitHub App.")
    .option("--cloud", "Import repos from the central Vynodea GitHub App for the saved cloud profile")
    .option("--self-hosted", "Import repos from the custom GitHub App configured on this machine")
    .option("--profile <name>", "Local cloud profile name")
    .action(async (options: { cloud?: boolean; selfHosted?: boolean; profile?: string }) => {
      if (await shouldUseCloudGithub(options)) {
        const profile = await loadCloudProfile(options.profile);
        const slug = new URL(profile.publicUrl).hostname.split(".")[0];
        const response = await fetch(`${profile.controlUrl}/api/connectors/${slug}/github/repositories`, {
          headers: { authorization: `Bearer ${profile.connectorToken}` }
        });
        interface GitHubRepositoriesResponse {
          repositories?: Array<{
            fullName: string;
            cloneUrl: string;
            defaultBranch: string;
            installationId: string;
            private: boolean;
          }>;
        }
        const body = (await response.json()) as GitHubRepositoriesResponse;
        const repos = body.repositories ?? [];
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
        printSuccess(`Imported ${repos.length} repo source${repos.length === 1 ? "" : "s"} from Vynodea Cloud.`);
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
    .description("List GitHub repo sources.")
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
    .description("Add or update a repo source that can be turned into a workspace.")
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

  const githubRepo = github.command("repo", { hidden: true }).description("Compatibility aliases for GitHub repository sources.");

  githubRepo
    .command("list")
    .description("List GitHub repo sources.")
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
    .description("Add or update a repo source that can be turned into a workspace.")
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
    .option("--cloud", "Use a short-lived token from the central Vynodea GitHub App")
    .option("--self-hosted", "Use custom self-hosted GitHub credentials on this machine")
    .option("--profile <name>", "Local cloud profile name")
    .description("Create a workspace from a GitHub repo and remove remote references for safe use.")
    .action(async (repo: string, options: { workspace?: string; project?: string; targetBranch?: string; authToken?: string; cloud?: boolean; selfHosted?: boolean; profile?: string }) => {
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
    .option("--workspace <id>", "Workspace id. Defaults to active workspace")
    .option("--local-changes <mode>", "How to handle local changes: fail, stash, discard, or draft", "fail")
    .option("--auth-token <token>", "Short-lived app-layer token used for this fetch only")
    .option("--cloud", "Use a short-lived token from the central Vynodea GitHub App")
    .option("--self-hosted", "Use custom self-hosted GitHub credentials on this machine")
    .option("--profile <name>", "Local cloud profile name")
    .description("Reset a GitHub-backed workspace to the latest source branch.")
    .action(async (options: { workspace?: string; localChanges: string; authToken?: string; cloud?: boolean; selfHosted?: boolean; profile?: string }) => {
      const controller = createCliRuntimeController();
      const authToken = options.authToken ?? ((await shouldUseCloudGithub(options)) ? await cloudGithubTokenForWorkspace(controller, options.workspace, options.profile, "clone") : undefined);
      console.log(JSON.stringify(await controller.refreshGithubWorkspace({ workspaceId: options.workspace, authToken, localChanges: parseLocalChangesMode(options.localChanges) }), null, 2));
    });

  github
    .command("source-status")
    .option("--workspace <id>", "Workspace id. Defaults to active workspace")
    .option("--json", "Print JSON output")
    .description("Show GitHub source, refresh safety, stashes, and PR draft state for a workspace.")
    .action(async (options: { workspace?: string; json?: boolean }) => {
      const controller = createCliRuntimeController();
      const status = await controller.sourceStatus({ workspaceId: options.workspace });
      if (options.json) console.log(JSON.stringify(status, null, 2));
      else printSourceStatus(status);
    });

  const githubPrDraft = github.command("pr-draft").description("Manage local PR drafts.");

  githubPrDraft
    .command("list")
    .option("--workspace <id>", "Workspace id. Defaults to active workspace")
    .option("--all", "List drafts for all workspaces")
    .description("List local and published PR draft records.")
    .action(async (options: { workspace?: string; all?: boolean }) => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.listPullRequestDrafts({ workspaceId: options.workspace, all: options.all }), null, 2));
    });

  githubPrDraft
    .command("show")
    .argument("<draftId>", "Internal PR draft id")
    .description("Show one PR draft including its stored diff.")
    .action(async (draftId: string) => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.getPullRequestDraft({ draftId }), null, 2));
    });

  githubPrDraft
    .command("delete")
    .argument("<draftId>", "Internal PR draft id")
    .description("Delete a local PR draft record and stored diff. Published GitHub PRs are not deleted.")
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
    .description("Refresh a local PR draft's stored diff from current workspace changes.")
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
    .option("--workspace <id>", "Workspace id. Defaults to active workspace")
    .option("--branch <branch>", "Suggested PR branch name")
    .option("--target-branch <branch>", "Target branch")
    .option("--source-repo <repo>", "Source repo label, for example owner/repo")
    .option("--path <path...>", "Workspace-relative paths to include")
    .description("Create a local PR draft from the workspace diff.")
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
    .option("--cloud", "Use a short-lived token from the central Vynodea GitHub App")
    .option("--self-hosted", "Use custom self-hosted GitHub credentials on this machine")
    .option("--profile <name>", "Local cloud profile name")
    .description("Publish a PR draft to GitHub using app credentials.")
    .action(async (draftId: string, options: { ready?: boolean; installationToken?: string; cloud?: boolean; selfHosted?: boolean; profile?: string }) => {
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
