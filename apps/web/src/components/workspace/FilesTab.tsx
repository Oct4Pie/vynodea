// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from "react";
import { FileText, FolderOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { api, apiJson } from "@/lib/api";
import type { WorkspaceFileEntry, WorkspaceFilesResponse } from "@/lib/api";

interface FilesTabProps {
  workspaceId: string;
}

export function FilesTab({ workspaceId }: FilesTabProps) {
  const [files, setFiles] = useState<WorkspaceFileEntry[]>([]);
  const [currentPath, setCurrentPath] = useState("");
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const loadDir = useCallback(async (dirPath: string) => {
    setLoading(true);
    setError("");
    setContent(null);
    const path = dirPath || "";
    try {
      const data = await apiJson<WorkspaceFilesResponse>(
        api.api.workspaces[":id"].files.$get({ param: { id: workspaceId }, query: { path } })
      );
      if (data.type === "directory") {
        setFiles(data.entries);
        setCurrentPath(dirPath);
      } else {
        setContent(data.content);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  const readFile = useCallback(async (filePath: string) => {
    setLoading(true);
    setError("");
    try {
      const data = await apiJson<WorkspaceFilesResponse>(
        api.api.workspaces[":id"].files.$get({ param: { id: workspaceId }, query: { path: filePath } })
      );
      if (data.type === "file") setContent(data.content);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => { void loadDir(""); }, [loadDir]);

  function parentDir() {
    const parts = currentPath.split("/").filter(Boolean);
    parts.pop();
    void loadDir(parts.join("/"));
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 text-sm">
        <Button size="sm" variant="ghost" onClick={() => { void loadDir(""); }} className="h-7 text-xs">/</Button>
        {currentPath && (
          <>
            <span className="text-muted-foreground">/</span>
            <Button size="sm" variant="ghost" onClick={parentDir} className="h-7 text-xs">..</Button>
          </>
        )}
        {currentPath.split("/").filter(Boolean).map((segment, index, segments) => (
          <span key={index} className="flex items-center gap-1">
            <span className="text-muted-foreground">/</span>
            <Button size="sm" variant="ghost" onClick={() => { void loadDir(segments.slice(0, index + 1).join("/")); }} className="h-7 text-xs font-mono">
              {segment}
            </Button>
          </span>
        ))}
      </div>

      {error && <div className="text-sm text-destructive bg-destructive/10 rounded-md px-3 py-2">{error}</div>}

      {loading ? <Skeleton className="h-32 w-full" /> : content !== null ? (
        <div>
          <Button size="sm" variant="ghost" onClick={() => setContent(null)} className="mb-2 h-7 text-xs">Back</Button>
          <pre className="text-xs font-mono bg-muted/30 rounded-md p-3 overflow-auto max-h-96 whitespace-pre-wrap">{content}</pre>
        </div>
      ) : (
        <div className="space-y-0.5">
          {files.map((file, index) => (
            <button
              key={index}
              type="button"
              onClick={() => { void (file.isDirectory ? loadDir(file.path) : readFile(file.path)); }}
              className="flex items-center gap-2 w-full rounded-md px-3 py-1.5 text-sm hover:bg-accent transition-colors text-left"
            >
              {file.isDirectory ? <FolderOpen className="h-4 w-4 text-amber-500 shrink-0" /> : <FileText className="h-4 w-4 text-muted-foreground shrink-0" />}
              <span className={file.isDirectory ? "font-medium" : ""}>{file.name}</span>
              {!file.isDirectory && <span className="text-[10px] text-muted-foreground ml-auto">{formatSize(file.size)}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function formatSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
