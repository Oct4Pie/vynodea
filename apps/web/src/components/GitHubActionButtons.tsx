// SPDX-License-Identifier: Apache-2.0
import { ExternalLink, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { GitHubStatus } from "@/lib/api";

type GitHubAction = GitHubStatus["githubActions"][number];

interface GitHubActionButtonsProps {
  actions?: GitHubAction[];
  syncing: boolean;
  onSync: () => void | Promise<void>;
}

export function GitHubActionButtons({ actions = [], syncing, onSync }: GitHubActionButtonsProps) {
  if (actions.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {actions.map((action) => (
        <GitHubActionButton key={githubActionKey(action)} action={action} syncing={syncing} onSync={onSync} />
      ))}
    </div>
  );
}

function githubActionKey(action: GitHubAction): string {
  return action.kind === "open_url" ? `${action.kind}:${action.label}:${action.href}` : `${action.kind}:${action.label}`;
}

function GitHubActionButton({ action, syncing, onSync }: { action: GitHubAction; syncing: boolean; onSync: () => void | Promise<void> }) {
  const variant = action.variant === "primary" ? "default" : "outline";
  if (action.kind === "open_url") {
    return (
      <Button variant={variant} size="sm" asChild>
        <a href={action.href} target="_blank" rel="noopener noreferrer">
          <ExternalLink className="h-4 w-4 mr-2" />
          {action.label}
        </a>
      </Button>
    );
  }
  return (
    <Button
      variant={variant}
      size="sm"
      onClick={onSync}
      disabled={syncing || !action.enabled}
      title={action.enabled ? undefined : action.disabledReason}
    >
      <RefreshCw className={`h-4 w-4 mr-2 ${syncing ? "animate-spin" : ""}`} />
      {syncing ? "Syncing..." : action.label}
    </Button>
  );
}
