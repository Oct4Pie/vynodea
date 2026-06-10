// SPDX-License-Identifier: Apache-2.0
import { fetchJson } from "./api.js";
import { friendlyErrorMessage } from "./format.js";
import type { JsonRecord } from "./types.js";

export interface GithubCloudSetupDeps {
  getConfig: () => JsonRecord | null | undefined;
  loadGithubAppConfig: () => Promise<unknown>;
  loadSummary: () => Promise<unknown>;
  toast: (message: string, type?: string) => void;
  setStatus: (message: string) => void;
}

let cloudSetupPoll: number | null = null;

export async function setupCloudFromDashboard(deps: GithubCloudSetupDeps): Promise<void> {
  const popup = window.open("about:blank", "vynodea-cloud-setup");
  try {
    const setup = await fetchJson<{ url: string }>("/admin/cloud/setup-url");
    if (popup) popup.location.href = setup.url;
    else window.location.assign(setup.url);
    deps.toast("Opened Vynodea Cloud setup.", "info");
    deps.setStatus("Waiting for browser setup to finish...");
    startCloudSetupPoll(deps);
  } catch (error) {
    popup?.close();
    deps.toast(friendlyErrorMessage(error, "cloud setup"), "error");
    deps.setStatus(friendlyErrorMessage(error, "cloud setup"));
  }
}

function startCloudSetupPoll(deps: GithubCloudSetupDeps): void {
  if (cloudSetupPoll) window.clearInterval(cloudSetupPoll);
  let attempts = 0;
  cloudSetupPoll = window.setInterval(async () => {
    attempts += 1;
    await deps.loadGithubAppConfig();
    if (deps.getConfig()?.cloud?.configured) {
      window.clearInterval(cloudSetupPoll ?? undefined);
      cloudSetupPoll = null;
      deps.toast("Vynodea Cloud is connected.", "success");
      await deps.loadSummary();
    } else if (attempts > 90) {
      window.clearInterval(cloudSetupPoll ?? undefined);
      cloudSetupPoll = null;
      deps.setStatus("Cloud setup is still pending.");
    }
  }, 2000);
}
