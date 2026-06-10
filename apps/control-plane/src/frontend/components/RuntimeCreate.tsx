// SPDX-License-Identifier: Apache-2.0
import { FormEvent, useEffect, useState } from "react";
import type { Summary } from "./shared";
import { useDebounce, navigate } from "./shared";
import { api } from "./shared/api";

interface RuntimeCreateProps {
  summary: Summary | null;
  suggestedSlug: string;
  isCreating: boolean;
  onCreate: (slug: string, localService: string) => void;
}

export function RuntimeCreate({ summary, suggestedSlug, isCreating, onCreate }: RuntimeCreateProps) {
  const [slug, setSlug] = useState("");
  const [localService, setLocalService] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [slugAvailable, setSlugAvailable] = useState<"unknown" | "checking" | "available" | "taken">("unknown");

  const slugValid = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(slug);
  const debouncedSlug = useDebounce(slug, 400);

  // Debounced slug availability check
  useEffect(() => {
    if (!debouncedSlug || !slugValid) {
      setSlugAvailable("unknown");
      return;
    }
    let cancelled = false;
    setSlugAvailable("checking");

    void (async () => {
      try {
        // Use a simple fetch to check if the slug is taken
        const res = await fetch(`/api/runtimes/${encodeURIComponent(debouncedSlug)}`);
        if (cancelled) return;
        if (res.status === 404 || res.status === 401) {
          // 404 = not found (available), 401 = not authenticated but slug doesn't exist
          setSlugAvailable("available");
        } else if (res.ok) {
          setSlugAvailable("taken");
        } else {
          setSlugAvailable("available"); // Assume available on other errors
        }
      } catch {
        if (!cancelled) setSlugAvailable("available"); // Assume available on network error
      }
    })();

    return () => { cancelled = true; };
  }, [debouncedSlug, slugValid]);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!slugValid || slugAvailable === "taken") return;
    onCreate(slug, localService);
  }

  const formValid = slugValid && slugAvailable !== "taken" && slugAvailable !== "checking";

  return (
    <div className="runtime-create-page">
      <div className="page-header">
        <h2>Reserve a Runtime URL</h2>
        <p className="page-desc">
          Pick a hosted slug to get a stable public URL for your machine.
          This stays stable while the connector reconnects behind the scenes.
        </p>
      </div>

      <form className="create-runtime-form" onSubmit={handleSubmit} noValidate>
        <div className="form-field">
          <label htmlFor="slug-input">
            Slug
            <span className="field-tooltip" title="A unique identifier that becomes part of your public URL. Use lowercase letters, numbers, and hyphens.">
              What is this?
            </span>
          </label>
          <div className="slug-input-wrapper">
            <input
              id="slug-input"
              value={slug}
              onChange={(e) => setSlug(e.currentTarget.value.toLowerCase())}
              onBlur={() => setSlugTouched(true)}
              placeholder={suggestedSlug}
              required
              className={slugTouched && slug && !slugValid ? "input-error" : ""}
              aria-invalid={slugTouched && slug ? !slugValid : undefined}
              aria-describedby="slug-hint slug-status"
            />
            {slug && slugValid ? (
              <span id="slug-status" className={`slug-status slug-status-${slugAvailable}`} aria-live="polite">
                {slugAvailable === "checking" ? "⟳" : slugAvailable === "available" ? "✓" : slugAvailable === "taken" ? "✗" : ""}
              </span>
            ) : null}
          </div>
          <span id="slug-hint" className="field-hint">
            Lowercase letters, numbers, and hyphens. 3–63 characters. Your URL will be:{" "}
            <code>{slug || suggestedSlug}-rt.{summary?.runtimeDomain ?? "vynodea.dev"}</code>
          </span>
          {slugTouched && slug && !slugValid ? (
            <span className="field-error">Must be 3–63 chars: lowercase, numbers, hyphens only. Must start and end with a letter or number.</span>
          ) : null}
          {slugAvailable === "taken" ? (
            <span className="field-error">This slug is already taken. Try another one.</span>
          ) : null}
        </div>

        <div className="form-field">
          <label htmlFor="local-service-input">Local service</label>
          <span className="field-hint" style={{ marginBottom: "4px" }}>
            The local address your MCP server listens on. The connector forwards traffic here.
            Leave blank to use the default.
          </span>
          <input
            id="local-service-input"
            value={localService}
            onChange={(e) => setLocalService(e.currentTarget.value)}
            placeholder={summary?.runtimeLocalService ?? "http://127.0.0.1:3939"}
            aria-describedby="local-service-hint"
          />
          <span id="local-service-hint" className="field-hint">
            Example: <code>http://127.0.0.1:3939</code> or <code>http://localhost:8080</code>
          </span>
        </div>

        <div className="form-actions">
          <button type="submit" className="btn-primary" disabled={isCreating || !formValid}>
            {isCreating ? "Reserving..." : "Reserve runtime URL"}
          </button>
          <button type="button" className="btn-ghost" onClick={() => navigate({ page: "runtimes" })}>
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}
