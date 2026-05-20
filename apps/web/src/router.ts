import type { JsonRecord, RouteScreen } from "./types.js";

export interface RouteState {
  screen: RouteScreen;
  workspaceId: string | null;
  tab: string | null;
  detailId: string | null;
}

export interface WorkspaceSidebarRefs {
  wsDetailName: HTMLElement;
  wsDetailStatus: HTMLElement;
  wsDetailMark: HTMLElement;
}

export function parseHash(screens: string[], workspaceTabs: string[]): RouteState {
  const hash = window.location.hash.slice(1) || "overview";
  if (hash.startsWith("workspace/")) {
    const parts = hash.split("/");
    const workspaceId = parts[1] ? decodeURIComponent(parts[1]) : null;
    let tab = parts[2] && workspaceTabs.includes(parts[2]) ? parts[2] : "overview";
    if (parts[2] === "diff") tab = "git";
    return { screen: "workspace-detail", workspaceId, tab, detailId: null };
  }
  if (hash.startsWith("pr-draft/")) {
    const parts = hash.split("/");
    const detailId = parts[1] ? decodeURIComponent(parts[1]) : null;
    return { screen: "pr-draft-detail", workspaceId: null, tab: null, detailId };
  }
  if (screens.includes(hash)) return { screen: hash, workspaceId: null, tab: null, detailId: null };
  return { screen: "overview", workspaceId: null, tab: null, detailId: null };
}

export function navigate(screen: RouteScreen, workspaceId?: string | null, tab?: string | null, detailId?: string | null): void {
  if (screen === "workspace-detail" && workspaceId) {
    let hash = `workspace/${encodeURIComponent(workspaceId)}`;
    if (tab && tab !== "overview") hash += `/${tab}`;
    window.location.hash = hash;
  } else if (screen === "pr-draft-detail" && detailId) {
    window.location.hash = `pr-draft/${encodeURIComponent(detailId)}`;
  } else {
    window.location.hash = screen;
  }
}

export function updateGlobalSidebarActive(screen: string): void {
  document.querySelectorAll<HTMLElement>("#global-sidebar .nav-link").forEach((link) => {
    link.classList.toggle("active", link.dataset.screen === screen);
  });
}

export function activateWorkspaceTab(tab: string): void {
  document.querySelectorAll<HTMLElement>(".workspace-tabs .ws-tab").forEach((link) => {
    link.classList.toggle("active", link.dataset.tab === tab);
  });
  document.querySelectorAll<HTMLElement>(".ws-content").forEach((el) => {
    el.classList.toggle("active", el.id === `ws-tab-${tab}`);
  });
}

export function populateWorkspaceSidebar(workspace: JsonRecord | null | undefined, refs: WorkspaceSidebarRefs): void {
  if (!workspace) {
    refs.wsDetailName.textContent = "Workspace";
    refs.wsDetailStatus.textContent = "not found";
    refs.wsDetailMark.textContent = "?";
    return;
  }
  refs.wsDetailName.textContent = String(workspace.name ?? "Workspace");
  refs.wsDetailStatus.textContent = String(workspace.status ?? "Not available yet");
  refs.wsDetailMark.textContent = String(workspace.name ?? "W").slice(0, 1).toUpperCase();
}
