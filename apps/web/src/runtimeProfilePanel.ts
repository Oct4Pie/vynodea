// SPDX-License-Identifier: Apache-2.0
import { fetchJson, fetchJsonDelete, postJson } from "./api.js";
import { actionButton, badge, code, detail, div, item, meta, option, p, row, strong, titleLine } from "./dom.js";
import { formatDate } from "./format.js";
import { confirmAction, toast as showToast, withLoading as runWithLoading } from "./uiState.js";
import type { JsonRecord, LoadingTarget } from "./types.js";
import { RUNTIME_IMAGE_PRESETS, SETUP_PACKAGE_PRESETS, SETUP_SCRIPT_TEMPLATES } from "@vynodea/shared";

export interface RuntimeProfilePanelRefs extends JsonRecord {
  wsRuntimeImage: HTMLInputElement;
  wsRuntimeImageOptions: HTMLDataListElement;
  wsImagePresets: HTMLElement;
  wsNetworkPolicy: HTMLSelectElement;
  wsRuntimeEnv: HTMLTextAreaElement;
  wsPackagePresets: HTMLElement;
  wsSetupPackages: HTMLTextAreaElement;
  wsSetupSecrets: HTMLTextAreaElement;
  wsProfileNotice: HTMLElement;
  wsProfileDetails: HTMLElement;
  wsSecretCount: HTMLElement;
  wsSecrets: HTMLElement;
  wsSecretName: HTMLInputElement;
  wsSecretValue: HTMLInputElement;
  wsSecretSetup: HTMLInputElement;
  wsSetupEnabled: HTMLInputElement;
  wsSetupCacheEnabled: HTMLInputElement;
  wsSetupTemplates: HTMLElement;
  wsSetupScript: HTMLTextAreaElement;
  wsRunSetup: HTMLElement;
  wsViewSetupLog: HTMLElement;
  wsClearSetupCache: HTMLElement;
  wsRecreateRuntime: HTMLElement;
  wsSetupState: HTMLElement;
  wsSetupDetails: HTMLElement;
  wsRunSetupDoctor: HTMLElement;
  wsSetupDoctor: HTMLElement;
}

export interface RuntimeProfilePanelWorkspace extends JsonRecord {
  id: string;
  runtimeImage?: string | null;
  networkPolicy?: string | null;
  runtimeEnv?: JsonRecord;
  setupPackages?: string[] | null;
  setupSecretNames?: string[] | null;
  runtimeProfileStatus?: string | null;
  setupCacheStatus?: string | null;
  setupCacheStaleReason?: string | null;
  setupScript?: string | null;
  setupScriptEnabled?: boolean | null;
  setupCacheEnabled?: boolean | null;
  setupLastStatus?: string | null;
  setupPackagePresets?: string[] | null;
  setupLastRunAt?: string | null;
  setupLastExitCode?: number | null;
  setupLastLogPath?: string | null;
  setupCacheImage?: string | null;
  setupCacheCreatedAt?: string | null;
  source?: JsonRecord | null;
}

export interface RuntimeProfilePanelState {
  summary: JsonRecord | null;
  routeWorkspaceId: string | null | undefined;
  workspaceSecrets: Record<string, JsonRecord[]>;
}

export interface RuntimeProfilePanelDeps {
  refs: RuntimeProfilePanelRefs;
  state: RuntimeProfilePanelState;
  loadSummary: () => Promise<void>;
  ensureWorkspaceSecrets: (workspaceId: string) => Promise<void>;
  findWorkspace: (workspaceId: string | null | undefined) => RuntimeProfilePanelWorkspace | null | undefined;
  actionLockKey: (action: string, ...parts: unknown[]) => string;
  toast: typeof showToast;
  setOutput: (subtitle: unknown, content: unknown) => void;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
}

interface RuntimeImagePreset {
  name: string;
  label: string;
  description: string;
  image: string;
}

interface SetupPackagePreset {
  name: string;
  label: string;
  description: string;
  packages: string[];
}

interface SetupScriptTemplate {
  name: string;
  label: string;
  description: string;
  script: string;
}

function loadingTargetFromEvent(event: Event): LoadingTarget {
  const submitter = (event as SubmitEvent).submitter ?? null;
  return submitter ?? event.currentTarget ?? null;
}

export function createRuntimeProfilePanel(deps: RuntimeProfilePanelDeps) {
  function runtimeImagePresetOptions(): RuntimeImagePreset[] {
    const presets = Array.isArray(deps.state.summary?.runtimeImagePresets) ? deps.state.summary.runtimeImagePresets : RUNTIME_IMAGE_PRESETS;
    return presets
      .map((preset) => ({
        name: String(preset.name ?? preset.value ?? ""),
        label: String(preset.label ?? preset.name ?? preset.value ?? ""),
        description: String(preset.description ?? preset.detail ?? ""),
        image: String(preset.image ?? preset.value ?? "")
      }))
      .filter((preset) => preset.image);
  }

  function setupPackagePresetOptions(): SetupPackagePreset[] {
    const presets = Array.isArray(deps.state.summary?.setupPackagePresets) ? deps.state.summary.setupPackagePresets : SETUP_PACKAGE_PRESETS;
    return presets
      .map((preset) => ({
        name: String(preset.name ?? preset.value ?? ""),
        label: String(preset.label ?? preset.name ?? preset.value ?? ""),
        description: String(preset.description ?? preset.detail ?? ""),
        packages: Array.isArray(preset.packages) ? preset.packages.map((name: unknown) => String(name)) : []
      }))
      .filter((preset) => preset.name);
  }

  function setupScriptTemplateOptions(): SetupScriptTemplate[] {
    const templates = Array.isArray(deps.state.summary?.setupScriptTemplates) ? deps.state.summary.setupScriptTemplates : SETUP_SCRIPT_TEMPLATES;
    return templates
      .map((template) => ({
        name: String(template.name ?? ""),
        label: String(template.label ?? template.name ?? ""),
        description: String(template.description ?? ""),
        script: String(template.script ?? "")
      }))
      .filter((template) => template.name && template.script);
  }

  function formatEnvLines(env: JsonRecord): string {
    return Object.entries(env)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join("\n");
  }

  function parseEnvLines(raw: string): JsonRecord {
    const env: JsonRecord = {};
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const index = trimmed.indexOf("=");
      if (index <= 0) throw new Error(`Invalid environment variable line: ${trimmed}`);
      env[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1);
    }
    return env;
  }

  function renderWorkspaceProfile(workspace: RuntimeProfilePanelWorkspace): void {
    deps.refs.wsRuntimeImage.value = String(workspace.runtimeImage ?? "");
    const imagePresets = runtimeImagePresetOptions();
    deps.refs.wsRuntimeImageOptions.replaceChildren(...imagePresets.map((preset) => option(preset.image, preset.label)));
    deps.refs.wsImagePresets.replaceChildren(
      ...imagePresets.map((preset) =>
        item([
          row([
            titleLine(preset.label, [workspace.runtimeImage === preset.image ? badge("selected", "ok") : null]),
            actionButton("Use", () => {
              deps.refs.wsRuntimeImage.value = preset.image;
              deps.toast("Image preset applied. Save profile to keep it.", "success");
            }, "primary")
          ]),
          meta(`${preset.description} - ${preset.image}`)
        ])
      )
    );
    deps.refs.wsNetworkPolicy.value = String(workspace.networkPolicy ?? "dev");
    deps.refs.wsRuntimeEnv.value = formatEnvLines(workspace.runtimeEnv ?? {});
    deps.refs.wsSetupPackages.value = (workspace.setupPackages ?? []).join("\n");
    deps.refs.wsSetupSecrets.value = (workspace.setupSecretNames ?? []).join("\n");
    const selected = new Set(workspace.setupPackagePresets ?? []);
    const packagePresets = setupPackagePresetOptions();
    deps.refs.wsPackagePresets.replaceChildren(
      ...packagePresets.map((preset) => {
        const input = document.createElement("input");
        input.type = "checkbox";
        input.value = preset.name;
        input.checked = selected.has(preset.name);
        const text = document.createElement("span");
        const packageList = Array.isArray(preset.packages) && preset.packages.length ? ` (${preset.packages.join(", ")})` : "";
        text.append(strong(preset.label), meta(`${preset.description}${packageList}`));
        const wrapper = document.createElement("label");
        wrapper.className = "checkbox-line package-preset";
        wrapper.setAttribute("aria-label", `Package preset: ${preset.label}`);
        wrapper.append(input, text);
        return wrapper;
      })
    );
    deps.refs.wsProfileDetails.replaceChildren(
      detail("Runtime", workspace.runtimeProfileStatus === "recreate_required" ? "recreate required" : "applied"),
      detail("Cache", workspace.setupCacheStatus === "stale" ? "stale - run setup again" : workspace.setupCacheStatus ?? "empty"),
      detail("Stale Reason", workspace.setupCacheStaleReason ?? "not stale")
    );
    renderWorkspaceRuntimeNotice(workspace);
  }

  function renderWorkspaceRuntimeNotice(workspace: RuntimeProfilePanelWorkspace): void {
    const actions = [];
    if (workspace.setupCacheStatus === "stale") {
      actions.push(actionButton("Run setup", (event) => void runWorkspaceSetup(event), "primary"));
      actions.push(actionButton("Clear cache", (event) => void clearWorkspaceSetupCache(event), "danger"));
    }
    if (workspace.runtimeProfileStatus === "recreate_required") {
      actions.push(actionButton("Recreate runtime", (event) => void recreateWorkspaceRuntime(event), "primary"));
    }
    if (!actions.length) {
      deps.refs.wsProfileNotice.replaceChildren();
      deps.refs.wsProfileNotice.className = "runtime-notice empty";
      return;
    }
    deps.refs.wsProfileNotice.className = "runtime-notice warn";
    deps.refs.wsProfileNotice.replaceChildren(
      div("runtime-notice-copy", [
        strong(workspace.runtimeProfileStatus === "recreate_required" ? "Runtime profile changed" : "Setup cache is stale"),
        p("meta", workspace.setupCacheStaleReason ?? "Run setup or recreate the runtime so the container matches this profile.")
      ]),
      div("quick-actions runtime-notice-actions", actions)
    );
  }

  function renderWorkspaceSecrets(workspace: RuntimeProfilePanelWorkspace, secrets: JsonRecord[] | null = null): void {
    const entries = Array.isArray(secrets) ? secrets : [];
    deps.refs.wsSecretCount.textContent = secrets === null ? "..." : String(entries.length);
    deps.refs.wsSecretCount.className = `badge ${entries.length ? "ok" : "muted"}`;
    if (secrets === null) {
      deps.refs.wsSecrets.replaceChildren(p("empty", "Loading secrets..."));
      return;
    }
    const setupNames = new Set(workspace.setupSecretNames ?? []);
    deps.refs.wsSecrets.replaceChildren(
      ...entries.map((secret) =>
        item([
          row([
            titleLine(secret.name, [setupNames.has(secret.name) ? badge("setup", "ok") : badge("command", "muted")]),
            actionButton("Delete", (event) => void deleteWorkspaceSecret(secret.name, event.currentTarget), "danger")
          ]),
          meta(`Updated ${secret.updatedAt ? formatDate(secret.updatedAt) : "unknown"}`)
        ])
      )
    );
    if (!entries.length) deps.refs.wsSecrets.append(p("empty", "No workspace secrets yet."));
  }

  async function saveWorkspaceSecret(event: Event): Promise<void> {
    event.preventDefault();
    const workspaceId = deps.state.routeWorkspaceId;
    if (!workspaceId) return;
    const name = String(deps.refs.wsSecretName.value ?? "").trim();
    const value = String(deps.refs.wsSecretValue.value ?? "");
    if (!name || !value) {
      deps.toast("Enter a secret name and value.", "warning");
      return;
    }
    await deps.withLoading(loadingTargetFromEvent(event), async () => {
      await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/secrets`, { name, value });
      const workspace = deps.findWorkspace(workspaceId);
      if (workspace && deps.refs.wsSecretSetup.checked && !(workspace.setupSecretNames ?? []).includes(name)) {
        await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/profile`, {
          runtimeImage: String(workspace.runtimeImage ?? ""),
          networkPolicy: String(workspace.networkPolicy ?? "dev"),
          runtimeEnv: workspace.runtimeEnv ?? {},
          setupPackagePresets: workspace.setupPackagePresets ?? [],
          setupPackages: workspace.setupPackages ?? [],
          setupSecretNames: [...(workspace.setupSecretNames ?? []), name]
        });
      }
      deps.refs.wsSecretValue.value = "";
      deps.refs.wsSecretSetup.checked = false;
      deps.toast("Secret saved.", "success");
      await deps.loadSummary();
      await deps.ensureWorkspaceSecrets(workspaceId);
    }, deps.actionLockKey("workspace-secret-save", workspaceId, name));
  }

  async function deleteWorkspaceSecret(name: string, target: LoadingTarget): Promise<void> {
    const workspaceId = deps.state.routeWorkspaceId;
    if (!workspaceId) return;
    if (!(await confirmAction({ title: `Delete secret ${name}?`, message: "This removes the stored value. Setup references to this secret are removed too.", confirmLabel: "Delete secret", tone: "danger" }))) return;
    await deps.withLoading(target, async () => {
      await fetchJsonDelete(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/secrets/${encodeURIComponent(String(name))}`);
      deps.toast("Secret deleted.", "success");
      await deps.loadSummary();
      await deps.ensureWorkspaceSecrets(workspaceId);
    }, deps.actionLockKey("workspace-secret-delete", workspaceId, name));
  }

  async function saveWorkspaceProfile(event: Event): Promise<void> {
    event.preventDefault();
    const workspaceId = deps.state.routeWorkspaceId;
    if (!workspaceId) return;
    await deps.withLoading(loadingTargetFromEvent(event), async () => {
      await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/profile`, {
        runtimeImage: String(deps.refs.wsRuntimeImage.value ?? ""),
        networkPolicy: String(deps.refs.wsNetworkPolicy.value ?? "dev"),
        runtimeEnv: parseEnvLines(String(deps.refs.wsRuntimeEnv.value ?? "")),
        setupPackagePresets: (Array.from(deps.refs.wsPackagePresets.querySelectorAll("input:checked")) as HTMLInputElement[]).map((input) => input.value),
        setupPackages: String(deps.refs.wsSetupPackages.value ?? "").split(/\r?\n|,/).map((name) => name.trim()).filter(Boolean),
        setupSecretNames: String(deps.refs.wsSetupSecrets.value ?? "").split(/\r?\n|,/).map((name) => name.trim()).filter(Boolean)
      });
      deps.toast("Runtime profile saved.", "success");
      await deps.loadSummary();
    }, deps.actionLockKey("workspace-profile-save", workspaceId));
  }

  function renderWorkspaceSetup(workspace: RuntimeProfilePanelWorkspace): void {
    deps.refs.wsSetupScript.value = String(workspace.setupScript ?? "");
    deps.refs.wsSetupEnabled.checked = Boolean(workspace.setupScriptEnabled);
    deps.refs.wsSetupCacheEnabled.checked = workspace.setupCacheEnabled !== false;
    deps.refs.wsSetupTemplates.replaceChildren(
      ...setupScriptTemplateOptions().map((template) =>
        item([
          row([
            titleLine(template.label),
            actionButton("Use", (event) => void applySetupScriptTemplate(template, event.currentTarget), "primary")
          ]),
          meta(template.description),
          code(template.script.split(/\r?\n/)[0] ?? "")
        ])
      )
    );
    const hasSetup = Boolean(workspace.setupScript || workspace.setupPackagePresets?.length);
    const status = String(workspace.setupLastStatus ?? (hasSetup ? "not run" : "not configured"));
    deps.refs.wsSetupState.textContent = status;
    deps.refs.wsSetupState.className = `badge ${status === "success" ? "ok" : status === "failed" ? "danger" : status === "running" ? "warn" : "muted"}`;
    deps.refs.wsSetupDetails.replaceChildren(
      detail("Auto Run", workspace.setupScriptEnabled ? "enabled" : "disabled"),
      detail("Container Cache", `${workspace.setupCacheEnabled === false ? "disabled" : "enabled"} / ${workspace.setupCacheStatus ?? "empty"}`),
      detail("Runtime Profile", workspace.runtimeProfileStatus === "recreate_required" ? "recreate required" : "applied"),
      detail("Stale Reason", workspace.setupCacheStaleReason ?? "not stale"),
      detail("Cache Image", workspace.setupCacheImage ?? "not created yet"),
      detail("Cache Created", workspace.setupCacheCreatedAt ?? "not created yet"),
      detail("Last Run", workspace.setupLastRunAt ?? "not run yet"),
      detail("Exit Code", workspace.setupLastExitCode ?? "not available"),
      detail("Log", workspace.setupLastLogPath ?? "not available")
    );
  }

  async function applySetupScriptTemplate(template: SetupScriptTemplate, target: HTMLElement | EventTarget | null): Promise<void> {
    const currentScript = String(deps.refs.wsSetupScript.value ?? "");
    if (currentScript.trim() && currentScript !== template.script) {
      const confirmed = await confirmAction({
        title: "Replace setup script?",
        message: "This replaces the script in the editor. Save setup to keep the change.",
        confirmLabel: "Use template"
      });
      if (!confirmed) return;
    }
    deps.refs.wsSetupScript.value = template.script;
    deps.refs.wsSetupEnabled.checked = true;
    if (target instanceof HTMLElement) target.blur();
    deps.toast("Setup template applied. Save setup to keep it.", "success");
  }

  async function saveWorkspaceSetup(event: Event): Promise<void> {
    event.preventDefault();
    const workspaceId = deps.state.routeWorkspaceId;
    if (!workspaceId) return;
    await deps.withLoading(loadingTargetFromEvent(event), async () => {
      await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/setup`, {
        enabled: Boolean(deps.refs.wsSetupEnabled.checked),
        cacheEnabled: Boolean(deps.refs.wsSetupCacheEnabled.checked),
        script: String(deps.refs.wsSetupScript.value ?? "")
      });
      deps.toast("Workspace setup saved.", "success");
      await deps.loadSummary();
    }, deps.actionLockKey("workspace-setup-save", workspaceId));
  }

  async function runWorkspaceSetupDoctor(event: Event): Promise<void> {
    const workspaceId = deps.state.routeWorkspaceId;
    if (!workspaceId) return;
    await deps.withLoading(loadingTargetFromEvent(event), async () => {
      const result = await fetchJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/setup/doctor`);
      renderWorkspaceSetupDoctor(result);
      deps.toast(result.checks?.some((check: JsonRecord) => check.level === "fail") ? "Setup doctor found failures." : "Setup doctor completed.", result.checks?.some((check: JsonRecord) => check.level === "fail") ? "error" : "success");
    }, deps.actionLockKey("workspace-setup-doctor", workspaceId));
  }

  function renderWorkspaceSetupDoctor(result: JsonRecord): void {
    const checks = Array.isArray(result?.checks) ? result.checks : [];
    deps.refs.wsSetupDoctor.replaceChildren(
      ...checks.map((check: JsonRecord) =>
        item([
          titleLine(check.label, [badge(check.level, check.level === "ok" ? "ok" : check.level === "fail" ? "danger" : "warn")]),
          check.detail ? meta(check.detail) : null
        ])
      ),
      ...(Array.isArray(result?.nextActions) && result.nextActions.length
        ? [item([titleLine("Next Actions", [badge(String(result.nextActions.length), "warn")]), ...result.nextActions.map((action: string) => meta(action))])]
        : [])
    );
    if (!checks.length) deps.refs.wsSetupDoctor.append(p("empty", "No setup doctor result yet."));
  }

  async function runWorkspaceSetup(event: Event): Promise<void> {
    const workspaceId = deps.state.routeWorkspaceId;
    if (!workspaceId) return;
    await deps.withLoading(loadingTargetFromEvent(event), async () => {
      await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/setup`, {
        enabled: Boolean(deps.refs.wsSetupEnabled.checked),
        cacheEnabled: Boolean(deps.refs.wsSetupCacheEnabled.checked),
        script: String(deps.refs.wsSetupScript.value ?? "")
      });
      const result = await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/setup/run`, {});
      deps.setOutput(`Workspace setup exit ${result.exitCode}`, [result.stdout, result.stderr].filter(Boolean).join("\n") || "No output.");
      deps.toast(result.exitCode === 0 ? "Workspace setup completed." : "Workspace setup failed. Check setup logs.", result.exitCode === 0 ? "success" : "error");
      await deps.loadSummary();
    }, deps.actionLockKey("workspace-setup-run", workspaceId));
  }

  async function viewWorkspaceSetupLog(event: Event): Promise<void> {
    const workspaceId = deps.state.routeWorkspaceId;
    if (!workspaceId) return;
    await deps.withLoading(loadingTargetFromEvent(event), async () => {
      const result = await fetchJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/setup/log`);
      deps.setOutput(result.logPath ? `Workspace setup log: ${result.logPath}` : "Workspace setup log", String(result.content ?? ""));
    }, deps.actionLockKey("workspace-setup-log", workspaceId));
  }

  async function clearWorkspaceSetupCache(event: Event): Promise<void> {
    const workspaceId = deps.state.routeWorkspaceId;
    if (!workspaceId) return;
    await deps.withLoading(loadingTargetFromEvent(event), async () => {
      await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/setup/cache/clear`, {});
      deps.toast("Workspace setup cache cleared.", "success");
      await deps.loadSummary();
    }, deps.actionLockKey("workspace-setup-cache-clear", workspaceId));
  }

  async function recreateWorkspaceRuntime(event: Event): Promise<void> {
    const workspaceId = deps.state.routeWorkspaceId;
    if (!workspaceId) return;
    await deps.withLoading(loadingTargetFromEvent(event), async () => {
      await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/recreate`, {});
      deps.toast("Workspace runtime recreated.", "success");
      await deps.loadSummary();
    }, deps.actionLockKey("workspace-runtime-recreate", workspaceId));
  }

  return {
    renderWorkspaceProfile,
    renderWorkspaceSecrets,
    saveWorkspaceSecret,
    deleteWorkspaceSecret,
    saveWorkspaceProfile,
    renderWorkspaceSetup,
    applySetupScriptTemplate,
    saveWorkspaceSetup,
    runWorkspaceSetupDoctor,
    renderWorkspaceSetupDoctor,
    runWorkspaceSetup,
    viewWorkspaceSetupLog,
    clearWorkspaceSetupCache,
    recreateWorkspaceRuntime
  };
}
