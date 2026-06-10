// SPDX-License-Identifier: Apache-2.0
import {
  type AdminRequestContext,
  sendJson,
  sendText,
  readJson,
  requiredString,
  optionalString,
  cloudGithubConfig,
  combineGithubStatus,
  cloudGithubTokenForRepo,
  cloudGithubTokenForPrDraft,
  findGithubRepoSource,
  findGithubRepoSourceForWorkspace,
  listCloudGithubRepositories,
  optionalGithubVisibility,
  optionalLocalChangesMode,
} from "../dashboardServer.js";

export async function handleGitRoutes(ctx: AdminRequestContext): Promise<boolean> {
  const { req, res, url, controller, config } = ctx;

  if (req.method === "GET" && url.pathname === "/admin/pr-drafts") {
    sendJson(res, 200, await controller.listPullRequestDrafts({ all: true }));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/github/status") {
    const [status, repos, cloud] = await Promise.all([
      controller.githubStatus(),
      controller.listGithubRepositories(),
      cloudGithubConfig(config)
    ]);
    sendJson(res, 200, combineGithubStatus(status, cloud, repos));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/github/repos") {
    sendJson(res, 200, await controller.listGithubRepositories());
    return true;
  }

  if (req.method === "POST" && url.pathname === "/admin/github/repos") {
    const body = await readJson(req);
    sendJson(
      res,
      200,
      await controller.addGithubRepository({
        fullName: requiredString(body.fullName, "fullName"),
        cloneUrl: optionalString(body.cloneUrl),
        defaultBranch: optionalString(body.defaultBranch),
        targetBranch: optionalString(body.targetBranch),
        installationId: optionalString(body.installationId),
        visibility: optionalGithubVisibility(body.visibility)
      })
    );
    return true;
  }

  const githubWorkspaceMatch = url.pathname.match(/^\/admin\/github\/repos\/([^/]+)\/workspace$/);
  if (req.method === "POST" && githubWorkspaceMatch) {
    const body = await readJson(req);
    const repoSourceId = decodeURIComponent(githubWorkspaceMatch[1]);
    const repoSource = await findGithubRepoSource(controller, repoSourceId);
    const authToken = optionalString(body.authToken) ?? (await cloudGithubTokenForRepo(config, repoSource, "clone"));
    sendJson(
      res,
      200,
      await controller.prepareGithubWorkspace({
        repoSourceId,
        workspaceName: optionalString(body.workspaceName),
        projectName: optionalString(body.projectName),
        targetBranch: optionalString(body.targetBranch),
        authToken
      })
    );
    return true;
  }

  const githubWorkspaceRefreshMatch = url.pathname.match(/^\/admin\/github\/workspaces\/([^/]+)\/refresh$/);
  if (req.method === "POST" && githubWorkspaceRefreshMatch) {
    const body = await readJson(req);
    const workspaceId = decodeURIComponent(githubWorkspaceRefreshMatch[1]);
    const repoSource = await findGithubRepoSourceForWorkspace(controller, workspaceId);
    const authToken = optionalString(body.authToken) ?? (repoSource ? await cloudGithubTokenForRepo(config, repoSource, "clone") : undefined);
    sendJson(
      res,
      200,
      await controller.refreshGithubWorkspace({
        workspaceId,
        authToken,
        localChanges: optionalLocalChangesMode(body.localChanges)
      })
    );
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/github/app-config") {
    const status = await controller.githubStatus();
    const cloud = await cloudGithubConfig(config);
    sendJson(res, 200, {
      appId: config.githubAppId,
      slug: config.githubAppSlug,
      configured: status.appConfigured,
      installUrl: status.installUrl,
      cloud,
      custom: {
        configured: status.appConfigured,
        installUrl: status.installUrl
      }
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/admin/github/app-config") {
    const body = await readJson(req);
    sendJson(
      res,
      200,
      await controller.saveGithubAppConfig({
        appId: optionalString(body.appId),
        privateKey: optionalString(body.privateKey),
        slug: optionalString(body.slug),
        installationToken: optionalString(body.installationToken)
      })
    );
    return true;
  }

  if (req.method === "POST" && url.pathname === "/admin/github/app-config/test") {
    sendJson(res, 200, await controller.testGithubAppConnection());
    return true;
  }

  const githubRepoDeleteMatch = url.pathname.match(/^\/admin\/github\/repos\/([^/]+)$/);
  if (req.method === "DELETE" && githubRepoDeleteMatch) {
    await controller.removeGithubRepository(decodeURIComponent(githubRepoDeleteMatch[1]));
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/github/app-repos") {
    if (url.searchParams.get("provider") === "custom") {
      sendJson(res, 200, (await controller.listGithubAppRepositories()).map((repo) => ({ ...repo, source: "custom-github-app" })));
      return true;
    }
    const cloudRepos = await listCloudGithubRepositories(config);
    sendJson(res, 200, cloudRepos ?? (await controller.listGithubAppRepositories()).map((repo) => ({ ...repo, source: "custom-github-app" })));
    return true;
  }

  const githubRepoBranchesMatch = url.pathname.match(/^\/admin\/github\/repos\/([^/]+)\/branches$/);
  if ((req.method === "GET" || req.method === "POST") && githubRepoBranchesMatch) {
    const repoSourceId = decodeURIComponent(githubRepoBranchesMatch[1]);
    const repoSource = await findGithubRepoSource(controller, repoSourceId);
    const body = req.method === "POST" ? await readJson(req) : {};
    const authToken = optionalString(body.authToken) ?? (await cloudGithubTokenForRepo(config, repoSource, "clone"));
    sendJson(res, 200, await controller.listGithubBranches({ repoSourceId, authToken }));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/admin/pr-drafts") {
    const body = await readJson(req);
    sendJson(
      res,
      200,
      await controller.createPullRequestDraft({
        workspaceId: requiredString(body.workspaceId, "workspaceId"),
        title: requiredString(body.title, "title"),
        description: optionalString(body.description),
        branchName: optionalString(body.branchName),
        targetBranch: optionalString(body.targetBranch)
      })
    );
    return true;
  }

  const prDraftMatch = url.pathname.match(/^\/admin\/pr-drafts\/([^/]+)$/);
  if (req.method === "GET" && prDraftMatch) {
    sendJson(res, 200, await controller.getPullRequestDraft({ draftId: decodeURIComponent(prDraftMatch[1]) }));
    return true;
  }
  if (req.method === "DELETE" && prDraftMatch) {
    sendJson(res, 200, await controller.deletePullRequestDraft({ draftId: decodeURIComponent(prDraftMatch[1]) }));
    return true;
  }

  const prDraftUpdateMatch = url.pathname.match(/^\/admin\/pr-drafts\/([^/]+)\/update$/);
  if (req.method === "POST" && prDraftUpdateMatch) {
    const body = await readJson(req);
    sendJson(
      res,
      200,
      await controller.updatePullRequestDraft({
        draftId: decodeURIComponent(prDraftUpdateMatch[1]),
        title: optionalString(body.title),
        description: optionalString(body.description),
        branchName: optionalString(body.branchName),
        targetBranch: optionalString(body.targetBranch),
        paths: Array.isArray(body.paths) ? body.paths.filter((item): item is string => typeof item === "string") : undefined
      })
    );
    return true;
  }

  const prDraftPublishMatch = url.pathname.match(/^\/admin\/pr-drafts\/([^/]+)\/publish$/);
  if (req.method === "POST" && prDraftPublishMatch) {
    const body = await readJson(req);
    const draftId = decodeURIComponent(prDraftPublishMatch[1]);
    const installationToken = optionalString(body.installationToken) ?? (await cloudGithubTokenForPrDraft(config, controller, draftId));
    sendJson(
      res,
      200,
      await controller.publishPullRequestDraft({
        draftId,
        githubDraft: body.githubDraft !== false,
        installationToken
      })
    );
    return true;
  }

  const workspaceGitStatusMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/git-status$/);
  if (req.method === "GET" && workspaceGitStatusMatch) {
    sendJson(res, 200, { status: await controller.gitStatusForWorkspace(decodeURIComponent(workspaceGitStatusMatch[1])) });
    return true;
  }

  const workspaceSourceStatusMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/source-status$/);
  if (req.method === "GET" && workspaceSourceStatusMatch) {
    sendJson(res, 200, await controller.sourceStatus({ workspaceId: decodeURIComponent(workspaceSourceStatusMatch[1]) }));
    return true;
  }

  const workspaceGitBranchMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/git-branch$/);
  if (req.method === "GET" && workspaceGitBranchMatch) {
    sendJson(res, 200, await controller.gitBranchForWorkspace(decodeURIComponent(workspaceGitBranchMatch[1])));
    return true;
  }

  const workspaceGitStashesMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/git-stashes$/);
  if (workspaceGitStashesMatch) {
    const workspaceId = decodeURIComponent(workspaceGitStashesMatch[1]);
    if (req.method === "GET") {
      sendJson(res, 200, await controller.gitStashList({ workspaceId }));
      return true;
    }
    if (req.method === "POST") {
      const body = await readJson(req);
      sendJson(res, 200, await controller.gitStash({ workspaceId, message: optionalString(body.message), includeUntracked: body.includeUntracked === true }));
      return true;
    }
  }

  const workspaceGitStashShowMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/git-stashes\/show$/);
  if (req.method === "GET" && workspaceGitStashShowMatch) {
    const maxBytes = Number(url.searchParams.get("maxBytes") ?? "1000000");
    sendText(res, 200, await controller.gitStashShow({
      workspaceId: decodeURIComponent(workspaceGitStashShowMatch[1]),
      ref: optionalString(url.searchParams.get("ref")),
      maxBytes: Number.isFinite(maxBytes) ? maxBytes : undefined
    }), "text/plain; charset=utf-8");
    return true;
  }

  const workspaceGitStashActionMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/git-stashes\/(pop|drop)$/);
  if (req.method === "POST" && workspaceGitStashActionMatch) {
    const body = await readJson(req);
    const workspaceId = decodeURIComponent(workspaceGitStashActionMatch[1]);
    const ref = optionalString(body.ref);
    const output = workspaceGitStashActionMatch[2] === "pop"
      ? await controller.gitStashPop({ workspaceId, ref })
      : await controller.gitStashDrop({ workspaceId, ref });
    sendJson(res, 200, { output });
    return true;
  }

  const workspaceGitCommitMatch = url.pathname.match(/^\/admin\/workspaces\/([^/]+)\/git-commit$/);
  if (req.method === "POST" && workspaceGitCommitMatch) {
    const body = await readJson(req);
    sendJson(
      res,
      200,
      await controller.gitCommitForWorkspace(
        decodeURIComponent(workspaceGitCommitMatch[1]),
        requiredString(body.message, "message"),
        Array.isArray(body.paths) ? body.paths.filter((p: unknown) => typeof p === "string") : undefined,
        body.includeUntracked === true,
        body.forceRuntimeArtifacts === true
      )
    );
    return true;
  }

  if (req.method === "GET" && url.pathname === "/admin/diff") {
    const workspaceId = requiredString(url.searchParams.get("workspaceId"), "workspaceId");
    sendText(res, 200, await controller.gitDiff(await controller.status(workspaceId)), "text/plain; charset=utf-8");
    return true;
  }

  return false;
}
