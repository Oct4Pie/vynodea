// SPDX-License-Identifier: Apache-2.0
export function Skeleton({ width, height, radius }: { width?: string; height?: string; radius?: string }) {
  return (
    <div
      className="skeleton"
      style={{
        width: width ?? "100%",
        height: height ?? "1rem",
        borderRadius: radius ?? "var(--radius-sm)",
      }}
      aria-hidden="true"
    />
  );
}

export function SkeletonCard() {
  return (
    <div className="skeleton-card" aria-hidden="true">
      <div className="skeleton-card-row">
        <Skeleton width="40%" height="1rem" />
        <Skeleton width="4.5rem" height="1.35rem" radius="var(--radius-pill)" />
      </div>
      <Skeleton width="70%" height="0.85rem" />
      <Skeleton width="55%" height="0.85rem" />
    </div>
  );
}

export function SkeletonList({ count = 3 }: { count?: number }) {
  return (
    <div className="skeleton-list" aria-label="Loading content">
      {Array.from({ length: count }, (_, i) => (
        <SkeletonCard key={i} />
      ))}
    </div>
  );
}

export function SkeletonPanel() {
  return (
    <div className="panel skeleton-panel" aria-hidden="true">
      <div className="panel-header">
        <Skeleton width="8rem" height="1.1rem" />
        <Skeleton width="2.5rem" height="1.35rem" radius="var(--radius-pill)" />
      </div>
      <div className="skeleton-list">
        <SkeletonCard />
        <SkeletonCard />
      </div>
    </div>
  );
}
