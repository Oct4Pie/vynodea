// SPDX-License-Identifier: Apache-2.0
import { useRef, useState } from "react";

export function CopyButton({ text, label = "Copied!" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  function handleCopy() {
    void navigator.clipboard?.writeText(text);
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 2000);
  }

  return (
    <button
      type="button"
      className={`copy-btn${copied ? " copied" : ""}`}
      onClick={handleCopy}
      aria-label={copied ? label : "Copy to clipboard"}
    >
      {copied ? "✓ Copied!" : "Copy"}
    </button>
  );
}
