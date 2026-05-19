import { fetchText } from "./api.js";
import { formString } from "./dom.js";
export async function serviceAction(service, action, deps) {
    await deps.postAndRefresh(`/admin/services/${encodeURIComponent(service)}/${action}`, {}, `Service ${action} requested.`);
}
export async function loadServiceLogs(service, deps) {
    const text = await fetchText(`/admin/services/${encodeURIComponent(service)}/logs?tail=240`);
    deps.setOutput("Last 240 lines.", text || "No logs available.");
    deps.navigate("settings");
}
export async function loadProcessLogs(processId, deps) {
    const text = await fetchText(`/admin/processes/${encodeURIComponent(processId)}/logs?maxBytes=120000`);
    deps.setOutput("Tail of tracked process log.", text || "No logs available.");
    deps.navigate("settings");
}
export async function stopProcess(processId, deps) {
    await deps.postAndRefresh(`/admin/processes/${encodeURIComponent(processId)}/stop`, {}, "Process stopped.");
}
export async function openPreview(event, deps) {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const port = formString(formData, "port");
    await deps.withLoading(event.submitter, async () => {
        await deps.postAndRefresh("/admin/previews/open", { port }, "Preview opened.");
        form.reset();
    }, deps.actionLockKey("preview-open", port));
}
export async function closePreview(previewId, deps) {
    await deps.postAndRefresh(`/admin/previews/${encodeURIComponent(previewId)}/close`, {}, "Preview closed.");
}
//# sourceMappingURL=workspaceActions.js.map