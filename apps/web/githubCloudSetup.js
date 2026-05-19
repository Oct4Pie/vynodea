import { fetchJson } from "./api.js";
import { errorMessage } from "./format.js";
let cloudSetupPoll = null;
export async function setupCloudFromDashboard(deps) {
    const popup = window.open("about:blank", "vynodea-cloud-setup");
    try {
        const setup = await fetchJson("/admin/cloud/setup-url");
        if (popup)
            popup.location.href = setup.url;
        else
            window.location.assign(setup.url);
        deps.toast("Opened Vynodea Cloud setup.", "info");
        deps.setStatus("Waiting for browser setup to finish...");
        startCloudSetupPoll(deps);
    }
    catch (error) {
        popup?.close();
        deps.toast(errorMessage(error), "error");
        deps.setStatus(errorMessage(error));
    }
}
function startCloudSetupPoll(deps) {
    if (cloudSetupPoll)
        window.clearInterval(cloudSetupPoll);
    let attempts = 0;
    cloudSetupPoll = window.setInterval(async () => {
        attempts += 1;
        await deps.loadGithubAppConfig();
        if (deps.getConfig()?.cloud?.configured) {
            window.clearInterval(cloudSetupPoll ?? undefined);
            cloudSetupPoll = null;
            deps.toast("Vynodea Cloud is connected.", "success");
            await deps.loadSummary();
        }
        else if (attempts > 90) {
            window.clearInterval(cloudSetupPoll ?? undefined);
            cloudSetupPoll = null;
            deps.setStatus("Cloud setup is still pending.");
        }
    }, 2000);
}
//# sourceMappingURL=githubCloudSetup.js.map