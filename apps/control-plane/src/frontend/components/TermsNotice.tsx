// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { X } from "lucide-react";
import { legalPagePaths, TERMS_VERSION } from "@vynodea/shared";
import { Button } from "@/components/ui/button";
import { friendlyErrorMessage } from "./shared";

const DISMISS_KEY = `vynodea-terms-dismissed-${TERMS_VERSION}`;

export function TermsNotice({ onAccept }: { onAccept: () => Promise<void> }) {
  const [hidden, setHidden] = useState(() => sessionStorage.getItem(DISMISS_KEY) === "1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (hidden) return null;

  async function accept() {
    setBusy(true);
    setError(null);
    try {
      await onAccept();
    } catch (e) {
      setError(friendlyErrorMessage(e, "terms"));
      setBusy(false);
    }
  }

  function dismiss() {
    sessionStorage.setItem(DISMISS_KEY, "1");
    setHidden(true);
  }

  return (
    <div className="flex items-start gap-3 rounded-lg border bg-muted/40 p-4 text-sm">
      <div className="flex flex-1 flex-col items-start gap-3">
        <p>
          We added <a href={legalPagePaths.terms} className="underline underline-offset-4">terms of use</a>, an{" "}
          <a href={legalPagePaths.acceptableUse} className="underline underline-offset-4">acceptable use policy</a> and a{" "}
          <a href={legalPagePaths.privacy} className="underline underline-offset-4">privacy note</a>. Please read them and accept to keep
          using Vynodea.
        </p>
        {error && <p className="text-destructive">{error}</p>}
        <Button size="sm" disabled={busy} onClick={() => void accept()}>
          Accept
        </Button>
      </div>
      <button type="button" className="text-muted-foreground hover:text-foreground" onClick={dismiss} aria-label="Dismiss">
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
