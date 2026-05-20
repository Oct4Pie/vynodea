import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { hc, type InferResponseType } from "hono/client";
import type { ControlPlaneApi } from "../shared/api";

const api = hc<ControlPlaneApi>("/");
type AuthStatus = InferResponseType<typeof api.api.auth.me.$get>;
type Summary = InferResponseType<typeof api.api.summary.$get>;
type RuntimeRegistration = InferResponseType<typeof api.api.runtimes.$post>;
type ConnectionBundle = InferResponseType<typeof api.api.runtimes[":id"]["connection-bundle"]["$get"]>;
type GitHubStatus = InferResponseType<typeof api.api.github.status.$get>;

interface ToastMessage {
  id: number;
  message: string;
  type: "success" | "error" | "info";
}

interface ConfirmPrompt {
  title: string;
  message: string;
  confirmLabel: string;
  tone?: "danger" | "primary";
  onConfirm: () => void;
}

let toastId = 0;

export function App() {
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [githubStatus, setGithubStatus] = useState<GitHubStatus | null>(null);
  const [slug, setSlug] = useState("");
  const [localService, setLocalService] = useState("");
  const [selectedBundle, setSelectedBundle] = useState<ConnectionBundle | null>(null);
  const [authIntent, setAuthIntent] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState("Checking control plane...");
  const [error, setError] = useState<string | null>(null);
  const [localConfigured, setLocalConfigured] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [confirmPrompt, setConfirmPrompt] = useState<ConfirmPrompt | null>(null);
  const authMethods = authMethodsForStatus(auth);
  const runtimes = summary?.runtimes ?? [];
  const selectedRuntime = selectedBundle ? runtimes.find((runtime) => runtime.id === selectedBundle.runtimeId) ?? runtimes[0] : runtimes[0];
  const connectionState = selectedRuntime ? runtimeConnectionState(selectedRuntime) : "missing";
  const pendingOAuth = useMemo(() => pendingOAuthFromReturnTo(), []);
  const localSetupAttempted = useRef(false);
  const pendingActions = useRef(new Set<string>());
  const [, touchAction] = useState(0);

  function isActionPending(actionKey: string): boolean {
    return pendingActions.current.has(actionKey);
  }

  async function runAction<T>(actionKey: string, handler: () => Promise<T>): Promise<T | undefined> {
    if (pendingActions.current.has(actionKey)) return;
    pendingActions.current.add(actionKey);
    touchAction((value) => value + 1);
    try {
      return await handler();
    } finally {
      pendingActions.current.delete(actionKey);
      touchAction((value) => value + 1);
    }
  }

  useEffect(() => {
    void loadInitialState();
  }, []);

  useEffect(() => {
    if (!auth?.authenticated) return;
    const timer = window.setInterval(() => {
      void loadSummary();
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [auth?.authenticated]);

  function addToast(message: string, type: ToastMessage["type"] = "info") {
    const id = ++toastId;
    setToasts((prev) => [...prev, { id, message, type }]);
    const duration = type === "error" ? 6000 : 3200;
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, duration);
  }

  async function loadInitialState() {
    setError(null);
    try {
      const nextAuth = await readResponse<AuthStatus>(await api.api.auth.me.$get());
      setAuth(nextAuth);
      if (nextAuth.authenticated) {
        if (redirectToReturnTo()) return;
        await Promise.all([loadSummary(), loadGitHubStatus()]);
        if (pendingOAuth) setStatus(`Continue connecting ${pendingOAuth.clientLabel}.`);
      } else {
        setSummary(null);
        setGithubStatus(null);
        setStatus("Sign in to manage runtime connectors.");
      }
    } catch (e) {
      setError(errorMessage(e));
      setStatus("Failed to load initial state.");
    }
  }

  async function loadSummary() {
    setError(null);
    try {
      const next = await readResponse<Summary>(await api.api.summary.$get());
      setSummary(next);
      const localSetupRuntime = pickLocalSetupRuntime(next.runtimes, localSetup);
      if (localSetup && !localConfigured && !localSetupAttempted.current && localSetupRuntime) {
        localSetupAttempted.current = true;
        await configureRuntime(localSetupRuntime.id);
        return;
      }
      if (localSetup && !localConfigured && next.runtimes.length > 1) {
        setStatus("Choose which runtime should configure this machine.");
        return;
      }
      setStatus(`${next.runtimes.length} runtime${next.runtimes.length === 1 ? "" : "s"} · ${next.routing.defaultMode}`);
    } catch (e) {
      setError(errorMessage(e));
      setStatus("Failed to load runtimes.");
    }
  }

  async function refreshDashboard() {
    await Promise.all([loadSummary(), loadGitHubStatus()]);
  }

  async function loadGitHubStatus() {
    try {
      setGithubStatus(await readResponse<GitHubStatus>(await api.api.github.status.$get()));
    } catch {
      setGithubStatus(null);
    }
  }

  async function createRuntime(event: FormEvent) {
    event.preventDefault();
    await runAction("runtime:create", async () => {
      setError(null);
      setStatus("Reserving runtime URL...");
      try {
        const runtime = await readResponse<RuntimeRegistration>(await api.api.runtimes.$post({ json: { slug, localService: localService || undefined } }));
        setSlug("");
        setLocalService("");
        if (localSetup) {
          localSetupAttempted.current = true;
          await loadSummary();
          await configureRuntime(runtime.id);
          return;
        }
        await loadSummary();
        const bundle = await loadBundle(runtime.id);
        if (!bundle) return;
        setSelectedBundle(bundle);
        setStatus(`Reserved ${runtime.publicUrl}`);
        addToast(`Runtime ${runtime.slug} reserved.`, "success");
      } catch (error) {
        setError(error instanceof Error ? error.message : String(error));
        setStatus("Provisioning failed.");
        addToast("Provisioning failed.", "error");
      }
    });
  }

  async function loadBundle(runtimeId: string): Promise<ConnectionBundle | undefined> {
    return runAction(`bundle:load:${runtimeId}`, async () => {
      setError(null);
      setStatus("Generating setup command...");
      try {
        const bundle = await readResponse<ConnectionBundle>(await api.api.runtimes[":id"]["connection-bundle"].$get({ param: { id: runtimeId } }));
        setSelectedBundle(bundle);
        setStatus("Setup command generated. Existing connectors keep working.");
        return bundle;
      } catch (e) {
        setError(errorMessage(e));
        setStatus("Failed to load bundle.");
        throw e;
      }
    });
  }

  async function rotateConnectorToken(runtimeId: string) {
    setConfirmPrompt({
      title: "Rotate connection token?",
      message: "Existing setup commands and configured machines for this runtime will stop working until reconfigured.",
      confirmLabel: "Rotate token",
      tone: "danger",
      onConfirm: () => void rotateConnectorTokenConfirmed(runtimeId)
    });
  }

  async function rotateConnectorTokenConfirmed(runtimeId: string) {
    setConfirmPrompt(null);
    await runAction(`runtime:${runtimeId}:rotate-token`, async () => {
      setError(null);
      setStatus("Rotating connector token...");
      try {
        const bundle = await readResponse<ConnectionBundle>(await api.api.runtimes[":id"]["rotate-connector-token"].$post({ param: { id: runtimeId } }));
        setSelectedBundle(bundle);
        await loadSummary();
        await loadGitHubStatus();
        setStatus("Connector token rotated. Reconfigure any machines that should keep connecting.");
        addToast("Connector token rotated.", "success");
      } catch (e) {
        setError(errorMessage(e));
        setStatus("Token rotation failed.");
        addToast("Token rotation failed.", "error");
      }
    });
  }

  async function mockLogin() {
    setError(null);
    try {
      await readResponse(await api.api.auth["mock-login"].$post({ json: { name: "Local Dev User" } }));
      await loadInitialState();
      addToast("Logged in as dev user.", "success");
    } catch (e) {
      setError(errorMessage(e));
      addToast("Mock login failed.", "error");
    }
  }

  async function logout() {
    setError(null);
    try {
      await readResponse(await api.api.auth.logout.$post());
      setSelectedBundle(null);
      await loadInitialState();
      addToast("Logged out.", "info");
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const suggestedSlug = useMemo(() => {
    const suffix = Math.random().toString(36).slice(2, 8);
    return `user-${suffix}`;
  }, []);

  const localSetup = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    const setupUrl = params.get("localSetup");
    const nonce = params.get("nonce");
    const profileName = params.get("profile") ?? "default";
    const runtimeSlug = params.get("runtime");
    return setupUrl && nonce && isLoopbackSetupUrl(setupUrl) ? { setupUrl, nonce, profileName, runtimeSlug: safeRuntimeSlug(runtimeSlug) } : null;
  }, []);

  async function submitPasswordAuth(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setStatus(authIntent === "signup" ? "Creating account..." : "Signing in...");
    try {
      const endpoint = authIntent === "signup" ? api.api.auth.signup : api.api.auth.login;
      await readResponse(
        await endpoint.$post({
          json: authIntent === "signup" ? { email, password, name: name || undefined } : { email, password }
        })
      );
      setPassword("");
      if (redirectToReturnTo()) return;
      await loadInitialState();
      addToast(authIntent === "signup" ? "Account created." : "Signed in.", "success");
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      setStatus("Sign-in failed.");
      addToast("Authentication failed.", "error");
    }
  }

  async function configureLocal(bundle: ConnectionBundle) {
    if (!localSetup) return;
    setError(null);
    setStatus("Configuring local Vynodea CLI...");
    try {
      const response = await fetch(localSetup.setupUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          nonce: localSetup.nonce,
          profileName: localSetup.profileName,
          controlUrl: window.location.origin,
          publicUrl: bundle.publicUrl,
          mcpUrl: bundle.mcpUrl,
          registerUrl: window.location.origin,
          connectorToken: bundle.connectorToken
        })
      });
      if (!response.ok) throw new Error(`Local configure failed: ${await response.text()}`);
      setLocalConfigured(true);
      setStatus(`Configured local profile for ${bundle.mcpUrl}. Run vynodea start --cloud in your terminal.`);
      addToast("Local CLI configured.", "success");
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      setStatus("Local configure failed.");
      addToast("Local configure failed.", "error");
    }
  }

  async function configureRuntime(runtimeId: string) {
    await runAction(`runtime:${runtimeId}:configure`, async () => {
      const bundle = await loadBundle(runtimeId);
      if (!bundle) return;
      await configureLocal(bundle);
    });
  }

  function runtimeConfigureActionPending(runtimeId: string): boolean {
    return isActionPending(`runtime:${runtimeId}:configure`);
  }

  function copyToClipboard(text: string, label = "Copied") {
    void navigator.clipboard?.writeText(text);
    addToast(label, "success");
  }

  return (
    <main>
      {/* Toast container */}
      <div className="toast-container">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.type}`}>
            <span className="toast-icon">
              {t.type === "success" ? "✓" : t.type === "error" ? "✗" : "ⓘ"}
            </span>
            <span>{t.message}</span>
          </div>
        ))}
      </div>

      {confirmPrompt ? (
        <div className="confirm-overlay" role="presentation" onClick={() => setConfirmPrompt(null)}>
          <section className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-message" onClick={(event) => event.stopPropagation()}>
            <h2 id="confirm-title">{confirmPrompt.title}</h2>
            <p id="confirm-message">{confirmPrompt.message}</p>
            <div className="confirm-actions">
              <button type="button" onClick={() => setConfirmPrompt(null)}>Cancel</button>
              <button type="button" className={confirmPrompt.tone === "danger" ? "btn-danger" : "btn-primary"} onClick={confirmPrompt.onConfirm}>{confirmPrompt.confirmLabel}</button>
            </div>
          </section>
        </div>
      ) : null}

      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            V
          </span>
          <div>
            <div className="eyebrow">Vynodea Cloud</div>
            <h1>Runtime Dashboard</h1>
          </div>
        </div>
        <div className="topbar-actions">
          {auth?.authenticated ? (
            <>
              <span className="meta">{auth.user?.name}</span>
              <button type="button" onClick={refreshDashboard}>
                Refresh
              </button>
              <button type="button" className="btn-ghost" onClick={logout}>
                Logout
              </button>
            </>
          ) : authMethods.mock ? (
            <button type="button" onClick={mockLogin}>
              Mock Login
            </button>
          ) : authMethods.password ? (
            <span className="meta">Sign in below</span>
          ) : (
            <a className="button-link btn-primary" href="/api/auth/github/start">
              GitHub Login
            </a>
          )}
        </div>
      </header>

      {auth?.authenticated && pendingOAuth ? (
        <section className="band">
          <div className="panel oauth-panel">
            <div>
              <div className="eyebrow">Authorization</div>
              <h2>Continue connecting {pendingOAuth.clientLabel}</h2>
              <p>
                {pendingOAuth.clientLabel} is asking to use <code>{pendingOAuth.resourceLabel}</code> with your Vynodea account.
              </p>
              <p className="meta">Callback: {pendingOAuth.redirectHost}</p>
            </div>
            <div className="button-row">
              <button type="button" className="btn-primary" onClick={() => window.location.assign(pendingOAuth.returnTo)}>
                Continue
              </button>
              <button type="button" onClick={() => cancelPendingOAuth(pendingOAuth)}>
                Cancel
              </button>
            </div>
          </div>
        </section>
      ) : null}

      {auth?.authenticated ? (
        <>
          {/* Status bar */}
          <section className="band" style={{ paddingBottom: 0 }}>
            <p id="status" className="meta" style={{ fontSize: "0.9rem", fontWeight: 500 }}>
              {status}
            </p>
            {error ? <p className="error" style={{ marginTop: "0.5rem" }}>{error}</p> : null}
          </section>

          <section className="band">
            <div className="panel hero-panel">
              <div>
                <h2>{selectedRuntime ? "Your runtime is ready to connect" : "Reserve your runtime URL"}</h2>
                <p>
                  {selectedRuntime ? (
                    <>
                      Use <code>{selectedRuntime.publicUrl}</code> as the stable public home for this machine.
                    </>
                  ) : (
                    <>
                      Pick a hosted slug like{" "}
                      <code>
                        {suggestedSlug}-rt.{summary?.runtimeDomain ?? "vynodea.dev"}
                      </code>
                      . This stays stable while this machine reconnects with quick tunnels behind the scenes.
                    </>
                  )}
                </p>
                {summary ? (
                  <p className="meta">
                    Runtime hosts: {summary.routing.runtimeWildcard}.{" "}
                    {localSetup
                      ? selectedRuntime
                        ? "This browser can configure the CLI profile for this machine."
                        : "Creating a URL will configure this machine automatically."
                      : "Custom-domain tunnels remain optional."}
                  </p>
                ) : null}
              </div>
              {selectedRuntime ? (
                <div className="provision-form">
                  <label>
                    Agent URL
                    <div className="copy-wrapper">
                      <input readOnly value={`${selectedRuntime.publicUrl}/mcp`} />
                      <button
                        type="button"
                        className="copy-btn"
                        onClick={() => copyToClipboard(`${selectedRuntime.publicUrl}/mcp`, "Agent URL copied")}
                      >
                        Copy
                      </button>
                    </div>
                  </label>
                  <label>
                    Start command
                    <div className="copy-wrapper">
                      <input readOnly value="vynodea start --cloud" />
                      <button
                        type="button"
                        className="copy-btn"
                        onClick={() => copyToClipboard("vynodea start --cloud", "Command copied")}
                      >
                        Copy
                      </button>
                    </div>
                  </label>
                </div>
              ) : (
                <form className="provision-form" onSubmit={createRuntime}>
                  <label>
                    Slug
                    <input
                      value={slug}
                      onChange={(event) => setSlug(event.currentTarget.value)}
                      placeholder={suggestedSlug}
                      required
                    />
                  </label>
                  <label>
                    Local service
                    <input
                      value={localService}
                      onChange={(event) => setLocalService(event.currentTarget.value)}
                      placeholder={summary?.runtimeLocalService ?? "http://127.0.0.1:3939"}
                    />
                  </label>
                  <button type="submit" className="btn-primary" disabled={isActionPending("runtime:create")}>
                    Reserve runtime URL
                  </button>
                </form>
              )}
            </div>
          </section>

          <section className="band">
            <div className="panel setup-panel">
              <div className="panel-header">
                <h2>Setup Checklist</h2>
                <span
                  className={`badge ${
                    connectionState === "connected"
                      ? "badge-ok"
                      : connectionState === "stale"
                        ? "badge-warn"
                        : ""
                  }`}
                >
                  {connectionLabel(connectionState)}
                </span>
              </div>
              <ol className="steps">
                <li className="step done">
                  <div className="step-content">
                    <strong>Sign in</strong>
                    <span>{auth.user?.email ?? auth.user?.name}</span>
                  </div>
                </li>
                <li className={`step ${selectedRuntime ? "done" : "current"}`}>
                  <div className="step-content">
                    <strong>Reserve runtime URL</strong>
                    <span>{selectedRuntime ? selectedRuntime.publicUrl : "Choose a slug above."}</span>
                  </div>
                </li>
                <li
                  className={`step ${
                    localSetup
                      ? localConfigured
                        ? "done"
                        : "current"
                      : selectedRuntime
                        ? "done"
                        : ""
                  }`}
                >
                  <div className="step-content">
                    <strong>Configure local machine</strong>
                    <span>
                      {localSetupDetail(localSetup, localConfigured, selectedRuntime, summary?.runtimes.length ?? 0)}
                    </span>
                  </div>
                </li>
                <li
                  className={`step ${
                    connectionState === "connected" ? "done" : selectedRuntime ? "current" : ""
                  }`}
                >
                  <div className="step-content">
                    <strong>Start connector</strong>
                    <span>{connectorDetail(selectedRuntime)}</span>
                  </div>
                </li>
                <li className={`step ${connectionState === "connected" ? "done" : ""}`}>
                  <div className="step-content">
                    <strong>Use in your client</strong>
                    <span>{selectedRuntime ? `${selectedRuntime.publicUrl}/mcp` : "The client URL appears after setup."}</span>
                  </div>
                </li>
              </ol>
            </div>
          </section>

          <section className="band">
            <div className="panel github-panel">
              <div className="panel-header">
                <h2>GitHub Integration</h2>
                <span className={`badge ${githubStatus?.connections.length ? "badge-ok" : githubStatus?.central.configured ? "badge-info" : "badge-warn"}`}>
                  {githubConnectionLabel(githubStatus)}
                </span>
              </div>
              <div className="github-body">
                <div className="github-card">
                  <div className="row">
                    <strong>Vynodea GitHub App</strong>
                    <span className={`badge ${githubStatus?.central.configured ? "badge-ok" : "badge-warn"}`}>
                      {githubStatus?.central.configured ? "ready" : "not configured"}
                    </span>
                  </div>
                  <p className="meta">
                    Install the official app to let runtimes import repositories, refresh source-backed workspaces, or publish pull requests. Vynodea stores the installation, then mints short-lived tokens only when GitHub access is needed.
                  </p>
                  <div className="button-row">
                    {githubStatus?.central.appUrl || githubStatus?.central.installUrl ? (
                      <a className="button-link btn-primary" href={githubStatus.central.appUrl ?? `${githubStatus.central.installUrl}?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`}>
                        Open GitHub App
                      </a>
                    ) : null}
                    {githubStatus?.central.appSlug ? <span className="badge">{githubStatus.central.appSlug}</span> : null}
                  </div>
                  {githubStatus?.central.setupCallbackUrl ? <code>{githubStatus.central.setupCallbackUrl}</code> : null}
                </div>
                <div className="github-card">
                  <div className="row">
                    <strong>Custom GitHub App</strong>
                    <span className={`badge ${githubStatus?.custom.enabled ? "badge-info" : ""}`}>
                      {githubStatus?.custom.enabled ? "available locally" : "disabled"}
                    </span>
                  </div>
                  <p className="meta">
                    Advanced users who need GitHub can configure their own app in the local runtime dashboard. The private key stays on that machine.
                  </p>
                  <code>http://127.0.0.1:3941/#github</code>
                </div>
              </div>
              <div className="github-body github-lists">
                <div>
                  <div className="row list-heading">
                    <strong>Installations</strong>
                    <span className="badge">{githubStatus?.connections.length ?? 0}</span>
                  </div>
                  <div className="list compact-list">
                    {(githubStatus?.connections ?? []).map((connection) => (
                      <article className="item" key={connection.id}>
                        <div className="row">
                          <strong>{connection.accountLogin}</strong>
                          <span className={`badge ${connection.status === "active" ? "badge-ok" : "badge-warn"}`}>{connection.status}</span>
                        </div>
                        <span className="meta">{githubConnectionDetail(connection)}</span>
                      </article>
                    ))}
                    {!githubStatus?.connections.length ? <p className="empty">No GitHub installations connected yet.</p> : null}
                  </div>
                </div>
                <div>
                  <div className="row list-heading">
                    <strong>GitHub Repositories</strong>
                    <span className="badge">{githubStatus?.repositories.length ?? 0}</span>
                  </div>
                  <div className="list compact-list">
                    {(githubStatus?.repositories ?? []).slice(0, 6).map((repo) => (
                      <article className="item" key={repo.id}>
                        <div className="row">
                          <strong>{repo.fullName}</strong>
                          <span className="badge">{repo.private ? "private" : "public"}</span>
                        </div>
                        <span className="meta">{repo.defaultBranch}</span>
                      </article>
                    ))}
                    {githubStatus && githubStatus.repositories.length > 6 ? <p className="meta list-tail">+{githubStatus.repositories.length - 6} more repositories</p> : null}
                    {!githubStatus?.repositories.length ? <p className="empty">No GitHub repositories connected. Local and template workspaces still work without GitHub.</p> : null}
                  </div>
                </div>
              </div>
            </div>
          </section>

          <section className="grid">
            <div className="panel">
              <div className="panel-header">
                <h2>Runtimes</h2>
                <span className="badge">{summary?.runtimes.length ?? 0}</span>
              </div>
              <div className="list">
                {(summary?.runtimes ?? []).map((runtime) => (
                  <article className="item" key={runtime.id}>
                    <div className="row">
                      <strong>{runtime.slug}</strong>
                      <span className="badge">{runtime.status}</span>
                    </div>
                    <a href={runtime.publicUrl} target="_blank" rel="noreferrer">
                      {runtime.publicUrl}
                    </a>
                    <code>{runtime.targetUrl ?? "not connected yet"}</code>
                    <span className="meta">{runtime.localService}</span>
                    {localSetup && !localConfigured ? (
                      <div className="button-row">
                        <button
                          type="button"
                          className="btn-primary"
                          disabled={runtimeConfigureActionPending(runtime.id)}
                          onClick={() => configureRuntime(runtime.id)}
                        >
                          Configure this machine
                        </button>
                      </div>
                    ) : null}
                      <details className="runtime-settings">
                        <summary>Runtime settings</summary>
                        <div className="button-row">
                          <button type="button" disabled={isActionPending(`bundle:load:${runtime.id}`)} onClick={() => loadBundle(runtime.id)}>
                          Show setup details
                        </button>
                        <button
                          type="button"
                          className="btn-danger"
                          disabled={isActionPending(`runtime:${runtime.id}:rotate-token`)}
                          onClick={() => rotateConnectorToken(runtime.id)}
                        >
                          Rotate connector token
                        </button>
                      </div>
                    </details>
                  </article>
                ))}
                {!summary?.runtimes.length ? <p className="empty">No runtimes provisioned yet.</p> : null}
              </div>
            </div>

            <div className="panel">
              <div className="panel-header">
                <h2>Connection</h2>
                <span className="badge">{selectedBundle ? selectedBundle.slug : "none"}</span>
              </div>
              {selectedBundle ? (
                <div className="bundle">
                  <label>
                    Agent URL
                    <div className="copy-wrapper">
                      <input readOnly value={selectedBundle.mcpUrl} />
                      <button type="button" className="copy-btn" onClick={() => copyToClipboard(selectedBundle.mcpUrl, "Agent URL copied")}>
                        Copy
                      </button>
                    </div>
                  </label>
                  <label>
                    Recommended command
                    <div className="copy-wrapper">
                      <input
                        readOnly
                        value={localSetup ? "vynodea start --cloud" : selectedBundle.vynodeaCommand.map(shellQuote).join(" ")}
                      />
                      <button
                        type="button"
                        className="copy-btn"
                        onClick={() =>
                          copyToClipboard(
                            localSetup ? "vynodea start --cloud" : selectedBundle.vynodeaCommand.map(shellQuote).join(" "),
                            "Command copied"
                          )
                        }
                      >
                        Copy
                      </button>
                    </div>
                  </label>
                  <details>
                    <summary>Advanced connection details</summary>
                    <label>
                      Low-level command
                      <textarea readOnly value={selectedBundle.vynodeaCommand.map(shellQuote).join(" ")} />
                    </label>
                    <label>
                      Runtime env
                      <textarea
                        readOnly
                        value={Object.entries(selectedBundle.env)
                          .map(([key, value]) => `${key}=${value}`)
                          .join("\n")}
                      />
                    </label>
                    <label>
                      Connector token
                      <textarea readOnly value={selectedBundle.connectorToken} />
                    </label>
                  </details>
                  {localSetup && !localConfigured ? (
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={runtimeConfigureActionPending(selectedBundle.runtimeId)}
                      onClick={() => configureRuntime(selectedBundle.runtimeId)}
                    >
                      Configure this machine
                    </button>
                  ) : null}
                </div>
              ) : (
                <p className="empty">Select a runtime to view the client URL and start command.</p>
              )}
            </div>
          </section>
        </>
      ) : (
        <section className="band">
          <div className="panel hero-panel" style={{ maxWidth: "28rem", margin: "0 auto", marginTop: "3rem" }}>
            <div style={{ textAlign: "center" }}>
              <span
                className="brand-mark"
                style={{ width: "3rem", height: "3rem", fontSize: "1.5rem", marginBottom: "1rem", display: "inline-flex" }}
                aria-hidden="true"
              >
                V
              </span>
              <h2 style={{ fontSize: "1.35rem" }}>Sign in to Vynodea</h2>
              <p>Choose how you want to sign in.</p>
            </div>
            <div className="provision-form">
              {authMethods.password ? (
                <form className="provision-form" onSubmit={submitPasswordAuth}>
                  <label>
                    Email
                    <input
                      type="email"
                      value={email}
                      onChange={(event) => setEmail(event.currentTarget.value)}
                      autoComplete="email"
                      required
                    />
                  </label>
                  {authIntent === "signup" ? (
                    <label>
                      Name
                      <input
                        value={name}
                        onChange={(event) => setName(event.currentTarget.value)}
                        autoComplete="name"
                        placeholder="Your name"
                      />
                    </label>
                  ) : null}
                  <label>
                    Password
                    <input
                      type="password"
                      value={password}
                      onChange={(event) => setPassword(event.currentTarget.value)}
                      minLength={15}
                      autoComplete={authIntent === "signup" ? "new-password" : "current-password"}
                      required
                    />
                    <span className="meta" style={{ fontSize: "0.75rem", marginTop: "4px", display: "block" }}>{authIntent === "signup" ? "Must be at least 15 characters." : ""}</span>
                  </label>
                  <button type="submit" className="btn-primary">
                    {authIntent === "signup" ? "Create account" : "Sign in"}
                  </button>
                  <button type="button" className="btn-ghost" onClick={() => setAuthIntent(authIntent === "signup" ? "login" : "signup")}>
                    {authIntent === "signup" ? "I already have an account" : "Create an account"}
                  </button>
                </form>
              ) : null}
              {authMethods.github ? (
                <a
                  className="button-link btn-primary"
                  href={`/api/auth/github/start?returnTo=${encodeURIComponent(
                    safeReturnTo() ?? `${window.location.pathname}${window.location.search}`
                  )}`}
                >
                  Continue with GitHub
                </a>
              ) : null}
              {authMethods.mock ? (
                <button type="button" onClick={mockLogin}>
                  Mock Login
                </button>
              ) : null}
            </div>
          </div>
        </section>
      )}
    </main>
  );
}

async function readResponse<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return response.json() as Promise<T>;
}

function shellQuote(value: string): string {
  if (/^[a-zA-Z0-9_./:=@-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isLoopbackSetupUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
  } catch {
    return false;
  }
}

function safeRuntimeSlug(value: string | null): string | undefined {
  return value && /^[a-z0-9-]{3,63}$/u.test(value) ? value : undefined;
}

function authMethodsForStatus(auth: AuthStatus | null): AuthStatus["authMethods"] {
  if (auth?.authMethods) return auth.authMethods;
  return {
    password: auth?.authMode === "password" || auth?.authMode === "password+github",
    github: auth?.authMode === "github" || auth?.authMode === "password+github",
    mock: auth?.authMode === "mock"
  };
}

function safeReturnTo(): string | null {
  const value = new URLSearchParams(window.location.search).get("returnTo");
  if (!value || !value.startsWith("/") || value.startsWith("//")) return null;
  return value;
}

function redirectToReturnTo(): boolean {
  const returnTo = safeReturnTo();
  if (!returnTo) return false;
  window.location.assign(returnTo);
  return true;
}

interface PendingOAuthRequest {
  returnTo: string;
  clientLabel: string;
  redirectHost: string;
  redirectUri: string;
  resourceLabel: string;
  state?: string;
}

function pendingOAuthFromReturnTo(): PendingOAuthRequest | null {
  const returnTo = safeReturnTo();
  if (!returnTo || !isOAuthAuthorizeReturnTo(returnTo)) return null;
  try {
    const url = new URL(returnTo, window.location.origin);
    const redirectUri = url.searchParams.get("redirect_uri");
    const resource = url.searchParams.get("resource");
    if (!redirectUri || !resource) return null;
    const redirect = new URL(redirectUri);
    const resourceUrl = new URL(resource);
    return {
      returnTo,
      clientLabel: friendlyClientLabel(redirect.hostname),
      redirectHost: redirect.hostname,
      redirectUri,
      resourceLabel: `${resourceUrl.hostname}${resourceUrl.pathname}`,
      state: url.searchParams.get("state") ?? undefined
    };
  } catch {
    return null;
  }
}

function isOAuthAuthorizeReturnTo(returnTo: string): boolean {
  try {
    return new URL(returnTo, window.location.origin).pathname === "/oauth/authorize";
  } catch {
    return false;
  }
}

function friendlyClientLabel(hostname: string): string {
  if (hostname === "claude.ai" || hostname.endsWith(".claude.ai")) return "Claude";
  return hostname;
}

function cancelPendingOAuth(pending: PendingOAuthRequest): void {
  const redirect = new URL(pending.redirectUri);
  redirect.searchParams.set("error", "access_denied");
  if (pending.state) redirect.searchParams.set("state", pending.state);
  window.location.assign(redirect.href);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

type RuntimeListItem = NonNullable<Summary>["runtimes"][number];
type ConnectionState = "missing" | "not-connected" | "stale" | "connected";
type LocalSetupRequest = { setupUrl: string; nonce: string; profileName: string; runtimeSlug?: string } | null;

function pickLocalSetupRuntime(runtimes: RuntimeListItem[], localSetup: LocalSetupRequest): RuntimeListItem | undefined {
  if (!localSetup) return undefined;
  if (localSetup.runtimeSlug) return runtimes.find((runtime) => runtime.slug === localSetup.runtimeSlug);
  return runtimes.length === 1 ? runtimes[0] : undefined;
}

function localSetupDetail(localSetup: LocalSetupRequest, configured: boolean, runtime: RuntimeListItem | undefined, runtimeCount: number): string {
  if (!localSetup) return "Open this dashboard on your local machine to finish setup.";
  if (configured) return "Local CLI profile is configured.";
  if (!runtime) return "Reserve a runtime URL to connect automatically.";
  if (runtimeCount > 1 && !localSetup.runtimeSlug)
    return "Pick the runtime for this machine and click Configure this machine.";
  return "Configuring the local CLI profile...";
}

function runtimeConnectionState(runtime: RuntimeListItem): ConnectionState {
  if (runtime.status !== "connected" || !runtime.targetUrl || !runtime.targetUpdatedAt) return "not-connected";
  const updatedAt = Date.parse(runtime.targetUpdatedAt);
  if (!Number.isFinite(updatedAt)) return "stale";
  return Date.now() - updatedAt < 90_000 ? "connected" : "stale";
}

function connectionLabel(state: ConnectionState): string {
  if (state === "connected") return "connected now";
  if (state === "stale") return "stale";
  if (state === "not-connected") return "disconnected";
  return "not started";
}

function connectorDetail(runtime: RuntimeListItem | undefined): string {
  if (!runtime) return "Create a runtime URL first.";
  const state = runtimeConnectionState(runtime);
  if (state === "connected") return `Connected ${relativeTime(runtime.targetUpdatedAt)}.`;
  if (state === "stale") return `Last registration was ${relativeTime(runtime.targetUpdatedAt)}. Run vynodea start --cloud.`;
  return "Run vynodea start --cloud and keep it running.";
}

function githubConnectionLabel(status: GitHubStatus | null): string {
  if (!status) return "checking";
  if (status.connections.length) return `${status.connections.length} connected`;
  if (status.central.configured) return "ready";
  if (status.custom.enabled) return "custom only";
  return "not configured";
}

function githubConnectionDetail(connection: GitHubStatus["connections"][number]): string {
  const checked = connection.lastSyncedAt ? `checked ${relativeTime(connection.lastSyncedAt)}` : "repository check pending";
  return `${connection.mode} app / installation ${connection.installationId} / ${checked}`;
}

function relativeTime(value: string | undefined): string {
  if (!value) return "never";
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "when the time is available";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}
