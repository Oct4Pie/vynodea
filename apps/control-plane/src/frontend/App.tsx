import { FormEvent, useEffect, useMemo, useState } from "react";
import { hc, type InferResponseType } from "hono/client";
import type { ControlPlaneApi } from "../shared/api";

const api = hc<ControlPlaneApi>("/");
type AuthStatus = InferResponseType<typeof api.api.auth.me.$get>;
type Summary = InferResponseType<typeof api.api.summary.$get>;
type RuntimeRegistration = InferResponseType<typeof api.api.runtimes.$post>;
type ConnectionBundle = InferResponseType<typeof api.api.runtimes[":id"]["connection-bundle"]["$get"]>;

export function App() {
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [slug, setSlug] = useState("");
  const [localService, setLocalService] = useState("");
  const [selectedBundle, setSelectedBundle] = useState<ConnectionBundle | null>(null);
  const [authIntent, setAuthIntent] = useState<"login" | "signup">("signup");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState("Loading control plane...");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void loadInitialState();
  }, []);

  async function loadInitialState() {
    setError(null);
    const nextAuth = await readResponse<AuthStatus>(await api.api.auth.me.$get());
    setAuth(nextAuth);
    if (nextAuth.authenticated) await loadSummary();
    else {
      setSummary(null);
      setStatus("Sign in to manage runtime connectors.");
    }
  }

  async function loadSummary() {
    setError(null);
    const next = await readResponse<Summary>(await api.api.summary.$get());
    setSummary(next);
    setStatus(`${next.runtimes.length} runtime${next.runtimes.length === 1 ? "" : "s"} · ${next.routing.defaultMode}`);
  }

  async function createRuntime(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setStatus("Reserving runtime URL...");
    try {
      const runtime = await readResponse<RuntimeRegistration>(await api.api.runtimes.$post({ json: { slug, localService: localService || undefined } }));
      setSlug("");
      setLocalService("");
      await loadSummary();
      await loadBundle(runtime.id);
      setStatus(`Reserved ${runtime.publicUrl}`);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      setStatus("Provisioning failed.");
    }
  }

  async function loadBundle(runtimeId: string) {
    setError(null);
    const bundle = await readResponse<ConnectionBundle>(await api.api.runtimes[":id"]["connection-bundle"].$get({ param: { id: runtimeId } }));
    setSelectedBundle(bundle);
  }

  async function rotateConnectorToken(runtimeId: string) {
    setError(null);
    setStatus("Issuing connector token...");
    await loadBundle(runtimeId);
    await loadSummary();
    setStatus("Connector token issued.");
  }

  async function mockLogin() {
    setError(null);
    await readResponse(await api.api.auth["mock-login"].$post({ json: { name: "Local Dev User" } }));
    await loadInitialState();
  }

  async function logout() {
    setError(null);
    await readResponse(await api.api.auth.logout.$post());
    setSelectedBundle(null);
    await loadInitialState();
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
    return setupUrl && nonce && isLoopbackSetupUrl(setupUrl) ? { setupUrl, nonce, profileName } : null;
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
      await loadInitialState();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      setStatus("Sign-in failed.");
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
      setStatus(`Configured local profile for ${bundle.mcpUrl}`);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      setStatus("Local configure failed.");
    }
  }

  async function configureRuntime(runtimeId: string) {
    const bundle = await readResponse<ConnectionBundle>(await api.api.runtimes[":id"]["connection-bundle"].$get({ param: { id: runtimeId } }));
    setSelectedBundle(bundle);
    await configureLocal(bundle);
  }

  return (
    <main>
      <header className="topbar">
        <div>
          <p className="eyebrow">Vynodea Cloud</p>
          <h1>Runtime Control Plane</h1>
          <p id="status">{status}</p>
          {error ? <p className="error">{error}</p> : null}
        </div>
        <div className="topbar-actions">
          {auth?.authenticated ? (
            <>
              <span className="meta">{auth.user?.name}</span>
              <button type="button" onClick={loadSummary}>
                Refresh
              </button>
              <button type="button" onClick={logout}>
                Logout
              </button>
            </>
          ) : auth?.authMode === "mock" ? (
            <button type="button" onClick={mockLogin}>
              Mock Login
            </button>
          ) : auth?.authMode === "password" ? (
            <span className="meta">Sign in below</span>
          ) : (
            <a className="button-link" href="/api/auth/github/start">
              GitHub Login
            </a>
          )}
        </div>
      </header>

      {auth?.authenticated ? (
        <>
          <section className="band">
            <div className="panel hero-panel">
              <div>
                <h2>Reserve a user runtime URL</h2>
                <p>
                  Reserve a hosted runtime slug like <code>{suggestedSlug}.{summary?.runtimeDomain ?? "rt.vynodea.dev"}</code>. The Worker dispatches that
                  URL to your currently registered quick-tunnel target.
                </p>
                {summary ? (
                  <p className="meta">
                    Runtime route: {summary.routing.runtimeRoute}. {localSetup ? "After reserving a URL, configure this machine with one click." : "BYO Cloudflare tunnel mode remains optional for custom domains."}
                  </p>
                ) : null}
              </div>
              <form className="provision-form" onSubmit={createRuntime}>
                <label>
                  Slug
                  <input value={slug} onChange={(event) => setSlug(event.currentTarget.value)} placeholder={suggestedSlug} required />
                </label>
                <label>
                  Local service
                  <input
                    value={localService}
                    onChange={(event) => setLocalService(event.currentTarget.value)}
                    placeholder={summary?.runtimeLocalService ?? "http://127.0.0.1:3939"}
                  />
                </label>
                <button type="submit">Provision</button>
              </form>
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
                    <code>{runtime.targetUrl ?? "not connected"}</code>
                    <span className="meta">{runtime.localService}</span>
                    <div className="button-row">
                      <button type="button" onClick={() => loadBundle(runtime.id)}>
                        Connection Bundle
                      </button>
                      {localSetup ? (
                        <button type="button" onClick={() => configureRuntime(runtime.id)}>
                          Configure Local
                        </button>
                      ) : null}
                      <button type="button" onClick={() => rotateConnectorToken(runtime.id)}>
                        New Connector Token
                      </button>
                    </div>
                  </article>
                ))}
                {!summary?.runtimes.length ? <p className="empty">No runtimes provisioned yet.</p> : null}
              </div>
            </div>

            <div className="panel">
              <div className="panel-header">
                <h2>Connection Bundle</h2>
                <span className="badge">{selectedBundle ? selectedBundle.slug : "none"}</span>
              </div>
              {selectedBundle ? (
                <div className="bundle">
                  <label>
                    MCP URL
                    <input readOnly value={selectedBundle.mcpUrl} />
                  </label>
                  <label>
                    vynodea command
                    <textarea readOnly value={selectedBundle.vynodeaCommand.map(shellQuote).join(" ")} />
                  </label>
                  <label>
                    Runtime env
                    <textarea readOnly value={Object.entries(selectedBundle.env).map(([key, value]) => `${key}=${value}`).join("\n")} />
                  </label>
                  <label>
                    Connector token
                    <textarea readOnly value={selectedBundle.connectorToken} />
                  </label>
                  {localSetup ? (
                    <button type="button" onClick={() => configureLocal(selectedBundle)}>
                      Configure This Machine
                    </button>
                  ) : null}
                </div>
              ) : (
                <p className="empty">Select a runtime to view the CLI connection bundle.</p>
              )}
            </div>
          </section>
        </>
      ) : (
        <section className="band">
          <div className="panel hero-panel">
            <div>
              <h2>Sign in required</h2>
              <p>Runtime URLs, connection bundles, and connector tokens are scoped to your account.</p>
            </div>
            <div className="provision-form">
              {auth?.authMode === "password" ? (
                <form className="provision-form" onSubmit={submitPasswordAuth}>
                  <label>
                    Email
                    <input type="email" value={email} onChange={(event) => setEmail(event.currentTarget.value)} required />
                  </label>
                  {authIntent === "signup" ? (
                    <label>
                      Name
                      <input value={name} onChange={(event) => setName(event.currentTarget.value)} placeholder="Your name" />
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
                  </label>
                  <button type="submit">{authIntent === "signup" ? "Create Account" : "Sign In"}</button>
                  <button type="button" onClick={() => setAuthIntent(authIntent === "signup" ? "login" : "signup")}>
                    {authIntent === "signup" ? "Use Existing Account" : "Create Account"}
                  </button>
                </form>
              ) : auth?.authMode === "mock" ? (
                <button type="button" onClick={mockLogin}>
                  Mock Login
                </button>
              ) : (
                <a className="button-link" href={`/api/auth/github/start?returnTo=${encodeURIComponent(`${window.location.pathname}${window.location.search}`)}`}>
                  Continue with GitHub
                </a>
              )}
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
