// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { legalPagePaths, TERMS_VERSION } from "@vynodea/shared";
import { Button } from "@/components/ui/button";
import { Notice } from "./shared/Layout";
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
    <Notice
      tone={error ? "error" : "info"}
      action={
        <>
          <Button size="sm" disabled={busy} onClick={() => void accept()}>
            Accept
          </Button>
          <Button size="sm" variant="ghost" onClick={dismiss}>
            Later
          </Button>
        </>
      }
    >
      {error ?? (
        <>
          We added <a href={legalPagePaths.terms} className="underline underline-offset-2">terms of use</a>, an{" "}
          <a href={legalPagePaths.acceptableUse} className="underline underline-offset-2">acceptable use policy</a> and a{" "}
          <a href={legalPagePaths.privacy} className="underline underline-offset-2">privacy note</a>. Please read them and accept to keep
          using Vynodea.
        </>
      )}
    </Notice>
  );
}
