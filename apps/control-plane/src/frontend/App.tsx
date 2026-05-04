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
      setStatus("Sign in to manage runtime tunnels.");
    }
  }

  async function loadSummary() {
    setError(null);
    const next = await readResponse<Summary>(await api.api.summary.$get());
    setSummary(next);
    setStatus(`${next.runtimes.length} runtime${next.runtimes.length === 1 ? "" : "s"} · Cloudflare ${next.cloudflareMode}`);
  }

  async function createRuntime(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setStatus("Provisioning runtime tunnel...");
    try {
      const runtime = await readResponse<RuntimeRegistration>(await api.api.runtimes.$post({ json: { slug, localService: localService || undefined } }));
      setSlug("");
      setLocalService("");
      await loadSummary();
      await loadBundle(runtime.id);
      setStatus(`Provisioned ${runtime.publicUrl}`);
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

  async function rotateToken(runtimeId: string) {
    setError(null);
    setStatus("Rotating tunnel token...");
    await readResponse<RuntimeRegistration>(await api.api.runtimes[":id"]["rotate-token"].$post({ param: { id: runtimeId } }));
    await loadSummary();
    await loadBundle(runtimeId);
    setStatus("Tunnel token rotated.");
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

  return (
    <main>
      <header className="topbar">
        <div>
          <p className="eyebrow">DevRuntime Cloud</p>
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
                  Create a managed Cloudflare Tunnel and map a runtime slug like <code>{suggestedSlug}.{summary?.rootDomain ?? "devruntime.dev"}</code> to a
                  local MCP runtime.
                </p>
                {summary ? (
                  <p className="meta">
                    Managed tunnel capacity: {summary.managedTunnelCapacity.used}/{summary.managedTunnelCapacity.limit}. If full, use user-owned Cloudflare mode.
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
                    <code>{runtime.tunnelTarget}</code>
                    <span className="meta">{runtime.localService}</span>
                    <div className="button-row">
                      <button type="button" onClick={() => loadBundle(runtime.id)}>
                        Connection Bundle
                      </button>
                      <button type="button" onClick={() => rotateToken(runtime.id)}>
                        Rotate Token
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
                <span className="badge">{selectedBundle ? selectedBundle.tunnelName : "none"}</span>
              </div>
              {selectedBundle ? (
                <div className="bundle">
                  <label>
                    MCP URL
                    <input readOnly value={selectedBundle.mcpUrl} />
                  </label>
                  <label>
                    cloudflared command
                    <textarea readOnly value={selectedBundle.cloudflaredCommand.map(shellQuote).join(" ")} />
                  </label>
                  <label>
                    Runtime env
                    <textarea readOnly value={Object.entries(selectedBundle.env).map(([key, value]) => `${key}=${value}`).join("\n")} />
                  </label>
                  <label>
                    Tunnel token
                    <textarea readOnly value={selectedBundle.tunnelToken} />
                  </label>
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
              <p>Runtime tunnels, connection bundles, and token rotation are scoped to your account.</p>
            </div>
            <div className="provision-form">
              {auth?.authMode === "mock" ? (
                <button type="button" onClick={mockLogin}>
                  Mock Login
                </button>
              ) : (
                <a className="button-link" href="/api/auth/github/start">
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
