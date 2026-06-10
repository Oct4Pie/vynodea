// SPDX-License-Identifier: Apache-2.0
export function SectionError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="section-error" role="alert">
      <span>⚠ {message}</span>
      {onRetry ? (
        <button type="button" className="btn-sm" onClick={onRetry}>Retry</button>
      ) : null}
    </div>
  );
}
