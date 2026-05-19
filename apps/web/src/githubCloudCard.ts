import { actionButton, badge, code, div, linkButton, meta, row, titleLine } from "./dom.js";
import type { JsonRecord } from "./types.js";

export interface GithubCloudCardDeps {
  target: HTMLElement | null | undefined;
  setupCloud: () => Promise<unknown> | unknown;
}

export function renderGithubCloudCard(cloud: JsonRecord | null | undefined, deps: GithubCloudCardDeps): void {
  const target = deps.target;
  if (!target) return;
  if (cloud?.configured) {
    target.replaceChildren(
      div("connection-copy", [
        row([
          titleLine("Vynodea GitHub App", [badge("default", "ok"), badge(`profile: ${cloud.profileName ?? "cloud"}`, "info")]),
          div("actions", [linkButton("Open GitHub App", cloud.githubAppUrl ?? cloud.installUrl)])
        ]),
        meta(`Account profile: ${cloud.profileName ?? "default"}`),
        code(cloud.mcpUrl ?? cloud.publicUrl ?? ""),
        meta("Private repo clones and PR publishing use short-lived installation tokens. Repositories appear below after the app is installed.")
      ])
    );
    return;
  }
  target.replaceChildren(
    div("connection-copy", [
      row([
        titleLine("Vynodea GitHub App", [badge("recommended", "info"), badge("not configured", "warn")]),
        div("actions", [actionButton("Connect Vynodea Cloud", () => void deps.setupCloud(), "primary")])
      ]),
      meta(cloud?.error ?? "Open this machine in your browser and connect to your Vynodea account."),
      meta("This opens Vynodea Cloud, configures this machine through the local dashboard, then you can install the GitHub App from here."),
      meta("For self-hosted deployments, open the advanced section and enter your own GitHub App credentials.")
    ])
  );
}
