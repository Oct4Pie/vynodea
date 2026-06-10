// SPDX-License-Identifier: Apache-2.0
import { renderGithubCloudCard } from "./githubCloudCard.js";
import type { JsonRecord } from "./types.js";

export interface GithubAppConfigRenderDeps {
  refs: JsonRecord;
  setupCloud: () => Promise<unknown> | unknown;
}

export function renderGithubAppConfig(cfg: JsonRecord | null | undefined, deps: GithubAppConfigRenderDeps): void {
  if (!cfg) return;
  const { refs } = deps;
  const cloudReady = Boolean(cfg.cloud?.configured);
  refs.githubConfigBadge.textContent = cloudReady ? "vynodea app" : cfg.configured ? "self-hosted app" : "not configured";
  refs.githubConfigBadge.className = `badge ${cloudReady || cfg.configured ? "ok" : "warn"}`;
  refs.githubAppStatus.textContent = cloudReady
    ? "Using the Vynodea GitHub App by default. Custom self-hosted apps are available below."
    : cfg.configured
      ? "Using a custom self-hosted GitHub App on this machine."
      : "Connect Vynodea Cloud to use the central GitHub App, or open the self-hosted settings below.";
  renderGithubCloudCard(cfg.cloud, { target: refs.githubCloudCard, setupCloud: deps.setupCloud });
  refs.githubAppId.value = cfg.appId ?? "";
  refs.githubAppSlug.value = cfg.slug ?? "";

  if (cfg.installUrl) {
    refs.githubInstallLink.href = cfg.installUrl;
    refs.githubInstallLink.style.display = "inline-flex";
  } else {
    refs.githubInstallLink.style.display = "none";
  }
}
