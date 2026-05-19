export async function fetchJson(url) {
    const response = await fetch(url);
    if (!response.ok)
        throw new Error(await responseErrorMessage(response));
    return response.json();
}
export async function fetchJsonDelete(url) {
    const response = await fetch(url, { method: "DELETE" });
    if (!response.ok)
        throw new Error(await responseErrorMessage(response));
    return response.json();
}
export async function fetchText(url) {
    const response = await fetch(url);
    if (!response.ok)
        throw new Error(await responseErrorMessage(response));
    return response.text();
}
export async function postJson(url, body = {}) {
    const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
    });
    if (!response.ok)
        throw new Error(await responseErrorMessage(response));
    return response.json();
}
async function responseErrorMessage(response) {
    const text = await response.text();
    if (!text)
        return `HTTP ${response.status}`;
    try {
        const body = JSON.parse(text);
        if (body?.error)
            return String(body.error);
    }
    catch {
        // Plain text error response.
    }
    return text;
}
//# sourceMappingURL=api.js.map