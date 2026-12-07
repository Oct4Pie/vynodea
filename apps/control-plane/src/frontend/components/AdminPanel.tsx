// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from "react";
import { MoreHorizontal, RefreshCw } from "lucide-react";
import {
  ADMIN_PAGE_SIZE,
  adminRoutes,
  callRoute,
  relativeTime,
  type AdminOverview,
  type AdminRuntime,
  type AdminUser,
  type ServiceSettings,
} from "@vynodea/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { friendlyErrorMessage, useDebounce } from "./shared";

interface Page<T> {
  items: T[];
  total: number;
}

interface PendingAction {
  title: string;
  description: string;
  confirmLabel: string;
  needsReason?: boolean;
  run: (reason: string) => Promise<unknown>;
}

const origin = () => window.location.origin;

export function AdminPanel({ currentUserId }: { currentUserId?: string }) {
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [userSearch, setUserSearch] = useState("");
  const [runtimeSearch, setRuntimeSearch] = useState("");
  const [userOffset, setUserOffset] = useState(0);
  const [runtimeOffset, setRuntimeOffset] = useState(0);
  const [users, setUsers] = useState<Page<AdminUser> | null>(null);
  const [runtimes, setRuntimes] = useState<Page<AdminRuntime> | null>(null);
  const userQuery = useDebounce(userSearch.trim(), 250);
  const runtimeQuery = useDebounce(runtimeSearch.trim(), 250);

  const loadOverview = useCallback(async () => {
    try {
      setOverview(await callRoute(origin(), adminRoutes.overview, {}));
    } catch (e) {
      setError(friendlyErrorMessage(e, "admin overview"));
    }
  }, []);

  const loadUsers = useCallback(async () => {
    try {
      setUsers(await callRoute(origin(), adminRoutes.users, { query: { q: userQuery || undefined, offset: userOffset } }));
    } catch (e) {
      setError(friendlyErrorMessage(e, "users"));
    }
  }, [userQuery, userOffset]);

  const loadRuntimes = useCallback(async () => {
    try {
      setRuntimes(await callRoute(origin(), adminRoutes.runtimes, { query: { q: runtimeQuery || undefined, offset: runtimeOffset } }));
    } catch (e) {
      setError(friendlyErrorMessage(e, "runtimes"));
    }
  }, [runtimeQuery, runtimeOffset]);

  useEffect(() => void loadOverview(), [loadOverview]);
  useEffect(() => void loadUsers(), [loadUsers]);
  useEffect(() => void loadRuntimes(), [loadRuntimes]);

  async function act(label: string, run: () => Promise<unknown>) {
    setError(null);
    setNotice(null);
    try {
      await run();
      setNotice(label);
    } catch (e) {
      setError(friendlyErrorMessage(e, "admin action"));
    }
    await Promise.all([loadOverview(), loadUsers(), loadRuntimes()]);
  }

  function updateSettings(patch: Partial<ServiceSettings>, label: string) {
    return act(label, () => callRoute(origin(), adminRoutes.updateSettings, { body: patch }));
  }

  const settings = overview?.settings;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">Admin</h2>
          <p className="text-sm text-muted-foreground">Accounts, runtimes and service switches.</p>
        </div>
        <Button variant="ghost" size="icon" onClick={() => void Promise.all([loadOverview(), loadUsers(), loadRuntimes()])} aria-label="Refresh">
          <RefreshCw className="h-4 w-4" />
        </Button>
      </div>

      {error && <p className="text-sm text-destructive">{error}</p>}
      {notice && <p className="text-sm text-muted-foreground">{notice}</p>}

      <div className="flex flex-wrap gap-3">
        <Stat label="Users" value={overview?.users} />
        <Stat label="Runtimes" value={overview?.runtimes} />
        <Stat label="Connected now" value={overview?.connectedRuntimes} />
        <Stat label="Requests today" value={overview?.requestsToday} />
        <Stat label="Requests, 7 days" value={overview?.requestsWeek} />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Service</CardTitle>
          <CardDescription>These apply to everyone right away.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <Switch
            title="New sign-ups"
            detail={settings?.signupsOpen === false ? "Closed. Existing accounts can still sign in." : "Open."}
            actionLabel={settings?.signupsOpen === false ? "Open sign-ups" : "Close sign-ups"}
            disabled={!settings}
            onClick={() =>
              settings &&
              void updateSettings({ signupsOpen: !settings.signupsOpen }, settings.signupsOpen ? "Sign-ups closed." : "Sign-ups opened.")
            }
          />
          <Switch
            title="Relay"
            detail={settings?.relayPaused ? "Paused. Every runtime URL answers 503." : "Running."}
            actionLabel={settings?.relayPaused ? "Resume relay" : "Pause relay"}
            destructive={!settings?.relayPaused}
            disabled={!settings}
            onClick={() => {
              if (!settings) return;
              if (settings.relayPaused) {
                void updateSettings({ relayPaused: false }, "Relay resumed.");
                return;
              }
              setPending({
                title: "Pause the relay?",
                description: "Every runtime URL will answer 503 until you resume it.",
                confirmLabel: "Pause relay",
                run: () => updateSettings({ relayPaused: true }, "Relay paused."),
              });
            }}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Users</CardTitle>
          <CardDescription>Newest first.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <Input
            placeholder="Search by email or name"
            value={userSearch}
            onChange={(e) => {
              setUserSearch(e.target.value);
              setUserOffset(0);
            }}
          />
          <Table headers={["Email", "Created", "Verified", "Terms", "Runtimes", "Last active", "Status", ""]}>
            {users?.items.map((user) => (
              <tr key={user.id} className="border-t align-top">
                <td className="py-2 pr-3">
                  <div className="font-medium">{user.email ?? user.name}</div>
                  {user.suspensionReason && <div className="text-xs text-muted-foreground">{user.suspensionReason}</div>}
                </td>
                <td className="py-2 pr-3 whitespace-nowrap">{shortDate(user.createdAt)}</td>
                <td className="py-2 pr-3">{user.emailVerified ? "yes" : "no"}</td>
                <td className="py-2 pr-3 whitespace-nowrap">{user.termsAcceptedAt ? shortDate(user.termsAcceptedAt) : "no"}</td>
                <td className="py-2 pr-3">{user.runtimes}</td>
                <td className="py-2 pr-3 whitespace-nowrap">{relativeTime(user.lastActiveAt)}</td>
                <td className="py-2 pr-3">
                  {user.suspendedAt ? <Badge variant="destructive">suspended</Badge> : <Badge variant="success">active</Badge>}
                </td>
                <td className="py-2 text-right">
                  <RowMenu>
                    {user.suspendedAt ? (
                      <DropdownMenuItem onClick={() => void act("User unsuspended.", () => callRoute(origin(), adminRoutes.unsuspendUser, { params: { id: user.id } }))}>
                        Unsuspend
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem
                        disabled={user.id === currentUserId}
                        className="text-destructive"
                        onClick={() =>
                          setPending({
                            title: `Suspend ${user.email ?? user.name}?`,
                            description: "They are signed out, cannot sign in or get tokens, and their runtimes answer 403.",
                            confirmLabel: "Suspend",
                            needsReason: true,
                            run: (reason) =>
                              act("User suspended.", () => callRoute(origin(), adminRoutes.suspendUser, { params: { id: user.id }, body: { reason } })),
                          })
                        }
                      >
                        Suspend
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem onClick={() => void act("Sessions revoked.", () => callRoute(origin(), adminRoutes.revokeSessions, { params: { id: user.id } }))}>
                      Revoke sessions
                    </DropdownMenuItem>
                  </RowMenu>
                </td>
              </tr>
            ))}
          </Table>
          <Pager page={users} offset={userOffset} onOffset={setUserOffset} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Runtimes</CardTitle>
          <CardDescription>Active runtimes, newest first.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <Input
            placeholder="Search by name or owner email"
            value={runtimeSearch}
            onChange={(e) => {
              setRuntimeSearch(e.target.value);
              setRuntimeOffset(0);
            }}
          />
          <Table headers={["Runtime", "Owner", "Status", "Last seen", "Today", "7 days", ""]}>
            {runtimes?.items.map((runtime) => (
              <tr key={runtime.id} className="border-t align-top">
                <td className="py-2 pr-3">
                  <div className="font-medium">{runtime.slug}</div>
                  <div className="text-xs text-muted-foreground">{runtime.publicUrl.replace(/^https:\/\//, "")}</div>
                </td>
                <td className="py-2 pr-3">{runtime.ownerEmail ?? runtime.userId}</td>
                <td className="py-2 pr-3">
                  <Badge variant={runtime.status === "connected" ? "success" : runtime.status === "error" ? "warning" : "secondary"}>{runtime.status}</Badge>
                </td>
                <td className="py-2 pr-3 whitespace-nowrap">{relativeTime(runtime.lastSeenAt)}</td>
                <td className="py-2 pr-3">{runtime.requestsToday}</td>
                <td className="py-2 pr-3">{runtime.requestsWeek}</td>
                <td className="py-2 text-right">
                  <RowMenu>
                    <DropdownMenuItem
                      onClick={() => void act("Runtime disconnected.", () => callRoute(origin(), adminRoutes.disconnectRuntime, { params: { id: runtime.id } }))}
                    >
                      Disconnect
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="text-destructive"
                      onClick={() =>
                        setPending({
                          title: `Delete ${runtime.slug}?`,
                          description: "The URL stops working and its tokens and grants are revoked. The owner can't undo this.",
                          confirmLabel: "Delete runtime",
                          run: () => act("Runtime deleted.", () => callRoute(origin(), adminRoutes.deleteRuntime, { params: { id: runtime.id } })),
                        })
                      }
                    >
                      Delete
                    </DropdownMenuItem>
                  </RowMenu>
                </td>
              </tr>
            ))}
          </Table>
          <Pager page={runtimes} offset={runtimeOffset} onOffset={setRuntimeOffset} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Audit log</CardTitle>
          <CardDescription>The 50 most recent admin actions.</CardDescription>
        </CardHeader>
        <CardContent>
          {overview && overview.audit.length === 0 && <p className="text-sm text-muted-foreground">No admin actions yet.</p>}
          <div className="flex flex-col gap-2">
            {overview?.audit.map((entry) => (
              <div key={entry.id} className="flex flex-col gap-1 rounded-md border p-3 text-sm">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span>
                    <span className="font-mono text-xs">{entry.action}</span> {entry.target}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {entry.adminEmail}, {new Date(entry.createdAt).toLocaleString()}
                  </span>
                </div>
                {entry.reason && <p className="text-xs text-muted-foreground">{entry.reason}</p>}
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {pending && <ConfirmAction action={pending} onClose={() => setPending(null)} />}
    </div>
  );
}

function Stat({ label, value }: { label: string; value?: number }) {
  return (
    <Card className="min-w-36 flex-1">
      <CardContent className="flex flex-col gap-1 p-4">
        <div className="text-xs text-muted-foreground">{label}</div>
        <div className="text-2xl font-semibold tabular-nums">{value ?? "-"}</div>
      </CardContent>
    </Card>
  );
}

function Switch(props: { title: string; detail: string; actionLabel: string; destructive?: boolean; disabled: boolean; onClick: () => void }) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-md border p-3">
      <div>
        <div className="text-sm font-medium">{props.title}</div>
        <div className="text-xs text-muted-foreground">{props.detail}</div>
      </div>
      <Button size="sm" variant={props.destructive ? "destructive" : "outline"} disabled={props.disabled} onClick={props.onClick}>
        {props.actionLabel}
      </Button>
    </div>
  );
}

function Table({ headers, children }: { headers: string[]; children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-muted-foreground">
            {headers.map((header, index) => (
              <th key={`${header}-${index}`} className="pb-2 pr-3 font-medium">
                {header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function RowMenu({ children }: { children: React.ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="h-7 w-7" aria-label="Actions">
          <MoreHorizontal className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

function Pager<T>({ page, offset, onOffset }: { page: Page<T> | null; offset: number; onOffset: (offset: number) => void }) {
  if (!page) return null;
  if (page.total === 0) return <p className="text-sm text-muted-foreground">Nothing found.</p>;
  const end = Math.min(offset + ADMIN_PAGE_SIZE, page.total);
  return (
    <div className="flex items-center justify-between text-xs text-muted-foreground">
      <span>
        {offset + 1}-{end} of {page.total}
      </span>
      <span className="flex gap-2">
        <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => onOffset(Math.max(0, offset - ADMIN_PAGE_SIZE))}>
          Previous
        </Button>
        <Button size="sm" variant="outline" disabled={end >= page.total} onClick={() => onOffset(offset + ADMIN_PAGE_SIZE)}>
          Next
        </Button>
      </span>
    </div>
  );
}

function ConfirmAction({ action, onClose }: { action: PendingAction; onClose: () => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  async function confirm() {
    setBusy(true);
    try {
      await action.run(reason.trim());
    } finally {
      setBusy(false);
      onClose();
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{action.title}</DialogTitle>
          <DialogDescription>{action.description}</DialogDescription>
        </DialogHeader>
        {action.needsReason && (
          <Input placeholder="Reason (shown in the audit log)" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} autoFocus />
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={busy || (action.needsReason && !reason.trim())} onClick={() => void confirm()}>
            {action.confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function shortDate(value: string): string {
  return new Date(value).toLocaleDateString();
}
