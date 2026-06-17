// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from "react";
import { Check, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { api, apiJson } from "@/lib/api";

type TaskStatus = "all" | "todo" | "in_progress" | "done";

interface Task {
  id: string;
  title: string;
  description?: string;
  status: string;
  createdAt: string;
  completedAt?: string;
}

interface TasksTabProps {
  workspaceId: string;
  toastError: (error: unknown, context?: string) => void;
}

export function TasksTab({ workspaceId, toastError }: TasksTabProps) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [newTitle, setNewTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState<TaskStatus>("all");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setTasks(await apiJson<Task[]>(
        api.api.workspaces[":id"].tasks.$get({
          param: { id: workspaceId },
          query: filter !== "all" ? { status: filter } : {} as Record<string, string>
        })
      ));
    } catch (e) {
      toastError(e, "tasks");
    } finally {
      setLoading(false);
    }
  }, [workspaceId, filter, toastError]);

  useEffect(() => { void load(); }, [load]);

  async function create() {
    if (!newTitle.trim()) return;
    setCreating(true);
    try {
      await apiJson<unknown>(api.api.workspaces[":id"].tasks.$post({ param: { id: workspaceId }, json: { title: newTitle.trim() } }));
      setNewTitle("");
      await load();
    } catch (e) {
      toastError(e, "creating task");
    } finally {
      setCreating(false);
    }
  }

  async function toggleStatus(taskId: string, current: string) {
    try {
      const next = current === "todo" ? "in_progress" : current === "in_progress" ? "done" : "todo";
      await apiJson<unknown>(api.api.workspaces[":id"].tasks[":taskId"].$post({ param: { id: workspaceId, taskId }, json: { status: next } }));
      await load();
    } catch (e) {
      toastError(e, "updating task");
    }
  }

  async function deleteTask(taskId: string) {
    try {
      await apiJson<unknown>(api.api.workspaces[":id"].tasks[":taskId"].$delete({ param: { id: workspaceId, taskId } }));
      await load();
    } catch (e) {
      toastError(e, "deleting task");
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Input
          placeholder="New task..."
          value={newTitle}
          onChange={(e) => setNewTitle(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void create(); }}
          className="max-w-sm text-sm"
        />
        <Button size="sm" onClick={() => { void create(); }} disabled={creating || !newTitle.trim()}>
          {creating ? "..." : "Add"}
        </Button>
        <div className="flex-1" />
        {(["all", "todo", "in_progress", "done"] as const).map((nextFilter) => (
          <Button key={nextFilter} size="sm" variant={filter === nextFilter ? "default" : "ghost"} onClick={() => setFilter(nextFilter)} className="text-xs capitalize">
            {nextFilter.replace("_", " ")}
          </Button>
        ))}
      </div>

      {loading ? <Skeleton className="h-24 w-full" /> : tasks.length === 0 ? (
        <Card><CardContent className="py-8 text-center text-sm text-muted-foreground">{filter === "all" ? "No tasks yet." : `No ${filter.replace("_", " ")} tasks.`}</CardContent></Card>
      ) : (
        <div className="space-y-1">
          {tasks.map((task) => (
            <div key={task.id} className={`flex items-center gap-3 rounded-md border px-3 py-2 text-sm transition-colors ${task.status === "done" ? "opacity-60" : ""}`}>
              <button type="button" onClick={() => { void toggleStatus(task.id, task.status); }} className="shrink-0 mt-0.5">
                {task.status === "done" ? (
                  <div className="h-4 w-4 rounded border-2 border-primary bg-primary flex items-center justify-center">
                    <Check className="h-3 w-3 text-primary-foreground" />
                  </div>
                ) : task.status === "in_progress" ? (
                  <div className="h-4 w-4 rounded-full border-2 border-amber-500 bg-amber-500/20" />
                ) : (
                  <div className="h-4 w-4 rounded-full border-2 border-muted-foreground/30" />
                )}
              </button>
              <div className="flex-1 min-w-0">
                <p className={`${task.status === "done" ? "line-through text-muted-foreground" : ""}`}>{task.title}</p>
                {task.description && <p className="text-xs text-muted-foreground mt-0.5 truncate">{task.description}</p>}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Badge variant={task.status === "done" ? "success" : task.status === "in_progress" ? "warning" : "secondary"} className="text-[10px] capitalize">
                  {task.status.replace("_", " ")}
                </Badge>
                <span className="text-[10px] text-muted-foreground">{new Date(task.createdAt).toLocaleDateString()}</span>
                <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => { void deleteTask(task.id); }}>
                  <Trash2 className="h-3 w-3" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
