import crypto from "node:crypto";
import { config } from "./model-config.js";
import { readAllClaudeAccounts } from "./keychain.js";
import { initLogger, log } from "./logger.js";
import { addExcludedBeta, getExcludedBetas, getModelBetas, getNextBetaToExclude, isLongContextError, LONG_CONTEXT_BETAS, } from "./betas.js";
import { transformBody, transformResponseStream } from "./transforms.js";
import { getCachedCredentials, getCredentialsForSync, syncAuthJson, initAccounts, setActiveAccountSource, loadPersistedAccountSource, saveAccountSource, refreshAccountsList, } from "./credentials.js";
export { addExcludedBeta, getExcludedBetas, getModelBetas, getNextBetaToExclude, isLongContextError, LONG_CONTEXT_BETAS, } from "./betas.js";
export { resetExcludedBetas } from "./betas.js";
export { stripToolPrefix, transformBody, transformResponseStream, } from "./transforms.js";
export { getCachedCredentials, syncAuthJson, refreshAccountsList, } from "./credentials.js";
export { buildBillingHeaderValue, computeCch, computeVersionSuffix, extractFirstUserMessageText, } from "./signing.js";
export const SYSTEM_IDENTITY_PREFIX = "You are Claude Code, Anthropic's official CLI for Claude.";
/**
 * Shape a request body into first-party Claude Code form via transformBody.
 * Idempotent: a body already carrying transformBody's billing-header system
 * entry is returned unchanged, so tool names are never double-prefixed.
 */
export function prepareClaudeRequest(body) {
    if (typeof body !== "string") {
        return body;
    }
    let parsed;
    try {
        parsed = JSON.parse(body);
    }
    catch {
        return body;
    }
    const alreadyShaped = Array.isArray(parsed.system) &&
        parsed.system.some((entry) => entry.type === "text" &&
            typeof entry.text === "string" &&
            entry.text.startsWith("x-anthropic-billing-header"));
    if (alreadyShaped) {
        return body;
    }
    if (!Array.isArray(parsed.system)) {
        parsed.system = [];
    }
    parsed.system.unshift({ type: "text", text: SYSTEM_IDENTITY_PREFIX });
    return transformBody(JSON.stringify(parsed));
}
function getCliVersion() {
    return process.env.ANTHROPIC_CLI_VERSION ?? config.ccVersion;
}
function getUserAgent() {
    return (process.env.ANTHROPIC_USER_AGENT ??
        `claude-cli/${getCliVersion()} (external, sdk-cli)`);
}
// Optional upstream override (ANTHROPIC_BASE_URL) — e.g. a local teamclaude proxy.
export function getUpstreamOrigin() {
    const raw = process.env.ANTHROPIC_BASE_URL;
    if (!raw)
        return null;
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:")
        return null;
    return url.origin;
}
function getStainlessHeaders() {
    return {
        "x-stainless-arch": process.arch === "arm64" ? "arm64" : process.arch,
        "x-stainless-lang": "js",
        "x-stainless-os": process.platform === "darwin" ? "MacOS" : process.platform,
        "x-stainless-package-version": "0.81.0",
        "x-stainless-retry-count": "0",
        "x-stainless-runtime": "node",
        "x-stainless-runtime-version": process.version,
        "x-stainless-timeout": "600",
    };
}
function buildRequestUrl(input) {
    const raw = typeof input === "string"
        ? input
        : input instanceof URL
            ? input.toString()
            : input.url;
    const parsed = new URL(raw);
    const upstreamOrigin = getUpstreamOrigin();
    const url = upstreamOrigin && parsed.hostname === "api.anthropic.com"
        ? new URL(parsed.pathname + parsed.search, upstreamOrigin)
        : parsed;
    if (url.pathname === "/v1/messages" && !url.searchParams.has("beta")) {
        url.searchParams.set("beta", "true");
    }
    return typeof input === "string" ? url.toString() : url;
}
// Stable per-process session ID, matching Claude Code's X-Claude-Code-Session-Id
const sessionId = crypto.randomUUID();
// Maximum delay before we give up retrying and surface the error.
// A retry-after longer than this signals a quota/usage-limit reset (hours away)
// rather than a transient rate limit — retrying would hang indefinitely.
// Override with OPENCODE_CLAUDE_AUTH_MAX_RETRY_MS for longer retry windows.
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
function getMaxRetryDelayMs() {
    const env = process.env.OPENCODE_CLAUDE_AUTH_MAX_RETRY_MS;
    if (env) {
        const parsed = parseInt(env, 10);
        if (!Number.isNaN(parsed) && parsed > 0)
            return parsed;
    }
    return DEFAULT_MAX_RETRY_DELAY_MS;
}
export async function fetchWithRetry(input, init, retries = 3, fetchImpl = fetch) {
    for (let i = 0; i < retries; i++) {
        const res = await fetchImpl(input, init);
        if ((res.status === 429 || res.status === 529) && i < retries - 1) {
            const retryAfter = res.headers.get("retry-after");
            const parsed = retryAfter ? parseInt(retryAfter, 10) : NaN;
            const delay = Number.isNaN(parsed) ? (i + 1) * 2000 : parsed * 1000;
            // If delay exceeds the cap, the server is signalling a quota/usage-limit
            // reset far in the future. Return immediately so the error surfaces to
            // the user rather than silently hanging until the reset time.
            if (delay > getMaxRetryDelayMs()) {
                log("fetch_rate_limited_quota", {
                    status: res.status,
                    retryAfter: retryAfter ?? "none",
                    delayMs: delay,
                });
                return res;
            }
            log("fetch_rate_limited", {
                status: res.status,
                attempt: i + 1,
                retryAfter: retryAfter ?? "none",
                delayMs: delay,
            });
            await new Promise((r) => setTimeout(r, delay));
            continue;
        }
        return res;
    }
    return fetchImpl(input, init);
}
export function buildRequestHeaders(input, init, accessToken, modelId = "unknown", excludedBetas) {
    const headers = new Headers();
    if (input instanceof Request) {
        input.headers.forEach((value, key) => {
            headers.set(key, value);
        });
    }
    if (init.headers instanceof Headers) {
        init.headers.forEach((value, key) => {
            headers.set(key, value);
        });
    }
    else if (Array.isArray(init.headers)) {
        for (const [key, value] of init.headers) {
            if (typeof value !== "undefined") {
                headers.set(key, String(value));
            }
        }
    }
    else if (init.headers) {
        for (const [key, value] of Object.entries(init.headers)) {
            if (typeof value !== "undefined") {
                headers.set(key, String(value));
            }
        }
    }
    const modelBetas = getModelBetas(modelId, excludedBetas);
    const incomingBeta = headers.get("anthropic-beta") ?? "";
    const mergedBetas = [
        ...new Set([
            ...modelBetas,
            ...incomingBeta
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean),
        ]),
    ];
    headers.set("authorization", `Bearer ${accessToken}`);
    headers.set("anthropic-version", "2023-06-01");
    headers.set("anthropic-beta", mergedBetas.join(","));
    headers.set("anthropic-dangerous-direct-browser-access", "true");
    headers.set("x-app", "cli");
    headers.set("user-agent", getUserAgent());
    headers.set("x-client-request-id", crypto.randomUUID());
    headers.set("X-Claude-Code-Session-Id", sessionId);
    for (const [key, value] of Object.entries(getStainlessHeaders())) {
        if (!headers.has(key))
            headers.set(key, value);
    }
    headers.delete("x-api-key");
    return headers;
}
const SYNC_INTERVAL = 5 * 60 * 1000; // 5 minutes
const plugin = async () => {
    initLogger();
    let accounts = [];
    try {
        accounts = readAllClaudeAccounts();
    }
    catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        log("plugin_init_error", { error });
        console.warn("opencode-claude-auth: Failed to read Claude Code credentials:", error);
        return {};
    }
    initAccounts(accounts);
    const defaultAccountSource = accounts[0]?.source ?? null;
    if (accounts.length > 0) {
        const persistedSource = loadPersistedAccountSource();
        const defaultAccount = (persistedSource && accounts.find((a) => a.source === persistedSource)) ||
            accounts[0];
        setActiveAccountSource(defaultAccount.source);
        log("plugin_init", {
            accountCount: accounts.length,
            sources: accounts.map((a) => a.source),
            activeSource: defaultAccount.source,
        });
        const initialCreds = getCachedCredentials();
        if (initialCreds) {
            syncAuthJson(initialCreds);
        }
        else {
            console.warn("opencode-claude-auth: Claude credentials are expired and could not be refreshed. Run `claude` to re-authenticate.");
        }
        // Keep auth.json synced with current credentials (no refresh triggered)
        const syncTimer = setInterval(() => {
            try {
                const creds = getCredentialsForSync();
                if (creds)
                    syncAuthJson(creds);
            }
            catch {
                // Non-fatal
            }
        }, SYNC_INTERVAL);
        syncTimer.unref();
    }
    else {
        log("plugin_init_no_accounts", { reason: "no credentials found" });
        console.warn("opencode-claude-auth: No Claude Code credentials found. Running in API key mode with transform hook enabled.");
    }
    return {
        "experimental.chat.system.transform": async (input, output) => {
            if (input.model?.providerID !== "anthropic") {
                return;
            }
            const hasIdentityPrefix = output.system.some((entry) => entry.includes(SYSTEM_IDENTITY_PREFIX));
            if (!hasIdentityPrefix) {
                output.system.unshift(SYSTEM_IDENTITY_PREFIX);
            }
        },
        auth: {
            provider: "anthropic",
            async loader(getAuth, provider) {
                const auth = await getAuth();
                log("auth_loader_called", { authType: auth.type });
                if (auth.type !== "oauth") {
                    log("auth_loader_skipped", {
                        authType: auth.type,
                        reason: "auth type is not oauth",
                    });
                    return {};
                }
                for (const model of Object.values(provider.models)) {
                    model.cost = {
                        input: 0,
                        output: 0,
                        cache: { read: 0, write: 0 },
                    };
                }
                log("auth_loader_ready", {
                    modelCount: Object.keys(provider.models).length,
                });
                const upstreamOrigin = getUpstreamOrigin();
                const baseURL = upstreamOrigin
                    ? `${upstreamOrigin}/v1`
                    : "https://api.anthropic.com/v1";
                return {
                    apiKey: "",
                    baseURL,
                    async fetch(input, init) {
                        const latest = getCachedCredentials();
                        if (!latest && !upstreamOrigin) {
                            log("fetch_no_credentials", { modelId: "unknown" });
                            throw new Error("Claude Code credentials are unavailable or expired. Run `claude` to refresh them.");
                        }
                        // Proxy mode (ANTHROPIC_BASE_URL, e.g. a local teamclaude proxy):
                        // the upstream authenticates and refreshes on our behalf, so a valid
                        // local credential is not required. Send an empty Bearer and let the
                        // proxy inject the real pooled-account token.
                        const accessToken = latest?.accessToken ?? "";
                        const requestInit = init ?? {};
                        const bodyStr = typeof requestInit.body === "string"
                            ? requestInit.body
                            : undefined;
                        let modelId = "unknown";
                        if (bodyStr) {
                            try {
                                modelId =
                                    JSON.parse(bodyStr).model ?? "unknown";
                            }
                            catch { }
                        }
                        log("fetch_credentials", {
                            modelId,
                            accessToken,
                            expiresAt: latest?.expiresAt ?? null,
                        });
                        // Get excluded betas for this model (from previous failed requests)
                        const excluded = getExcludedBetas(modelId);
                        const requestUrl = buildRequestUrl(input);
                        const headers = buildRequestHeaders(input, requestInit, accessToken, modelId, excluded);
                        const body = transformBody(requestInit.body);
                        const headerKeys = [];
                        headers.forEach((_, key) => headerKeys.push(key));
                        const betas = (headers.get("anthropic-beta") ?? "")
                            .split(",")
                            .filter(Boolean);
                        log("fetch_headers_built", { headerKeys, betas, modelId });
                        let response = await fetchWithRetry(requestUrl, {
                            ...requestInit,
                            body,
                            headers,
                        });
                        log("fetch_response", {
                            status: response.status,
                            modelId,
                            retryAttempt: 0,
                        });
                        // On 401, force a credential refresh and retry once.
                        // This handles the common case of token expiry mid-session.
                        if (response.status === 401) {
                            log("fetch_401_retry", { modelId });
                            const refreshed = getCachedCredentials();
                            if (refreshed && refreshed.accessToken !== accessToken) {
                                const retryHeaders = buildRequestHeaders(input, requestInit, refreshed.accessToken, modelId, excluded);
                                response = await fetchWithRetry(requestUrl, {
                                    ...requestInit,
                                    body,
                                    headers: retryHeaders,
                                });
                                log("fetch_401_retry_result", {
                                    status: response.status,
                                    modelId,
                                });
                            }
                        }
                        // Check for long-context beta errors and retry with betas excluded
                        // Try up to LONG_CONTEXT_BETAS.length times, excluding one more beta each time
                        for (let attempt = 0; attempt < LONG_CONTEXT_BETAS.length; attempt++) {
                            if (response.status !== 400 && response.status !== 429) {
                                break;
                            }
                            const cloned = response.clone();
                            const responseBody = await cloned.text();
                            if (!isLongContextError(responseBody)) {
                                break;
                            }
                            const betaToExclude = getNextBetaToExclude(modelId);
                            if (!betaToExclude) {
                                break; // All long-context betas already excluded
                            }
                            addExcludedBeta(modelId, betaToExclude);
                            log("fetch_beta_excluded", {
                                modelId,
                                excludedBeta: betaToExclude,
                            });
                            // Rebuild headers without the excluded beta and retry
                            const currentCreds = getCachedCredentials();
                            const retryToken = currentCreds?.accessToken ?? accessToken;
                            const newExcluded = getExcludedBetas(modelId);
                            const newHeaders = buildRequestHeaders(input, requestInit, retryToken, modelId, newExcluded);
                            response = await fetchWithRetry(requestUrl, {
                                ...requestInit,
                                body,
                                headers: newHeaders,
                            });
                        }
                        // Log non-200 responses at warn level so they're visible in OpenCode
                        if (!response.ok) {
                            const status = response.status;
                            const cloned = response.clone();
                            cloned
                                .text()
                                .then((errorBody) => {
                                let message = errorBody;
                                try {
                                    const parsed = JSON.parse(errorBody);
                                    message =
                                        parsed.error?.message ?? parsed.error?.type ?? errorBody;
                                }
                                catch { }
                                log("fetch_error_response", { status, modelId, message });
                                console.warn(`opencode-claude-auth: API ${status} for ${modelId}: ${message}`);
                            })
                                .catch(() => { });
                        }
                        return transformResponseStream(response);
                    },
                };
            },
            methods: [
                {
                    type: "oauth",
                    label: "Switch Claude Code account",
                    get prompts() {
                        const currentAccounts = refreshAccountsList();
                        const currentSource = loadPersistedAccountSource() ?? defaultAccountSource;
                        if (currentAccounts.length <= 1)
                            return [];
                        return [
                            {
                                type: "select",
                                key: "account",
                                message: "Select which Claude Code account to use:",
                                options: currentAccounts.map((a) => ({
                                    label: a.label,
                                    value: a.source,
                                    hint: a.source === currentSource
                                        ? `${a.source} (active)`
                                        : a.source,
                                })),
                            },
                        ];
                    },
                    async authorize(inputs) {
                        const latestAccounts = refreshAccountsList();
                        const source = inputs?.account ?? latestAccounts[0]?.source ?? accounts[0].source;
                        const chosen = latestAccounts.find((a) => a.source === source) ??
                            accounts.find((a) => a.source === source) ??
                            latestAccounts[0] ??
                            accounts[0];
                        setActiveAccountSource(chosen.source);
                        const creds = getCachedCredentials() ?? chosen.credentials;
                        syncAuthJson(creds);
                        saveAccountSource(chosen.source);
                        const sourceDescription = chosen.source === "file"
                            ? "credentials file (~/.claude/.credentials.json)"
                            : "macOS Keychain";
                        return {
                            url: "",
                            instructions: `Using ${chosen.label} — credentials loaded from ${sourceDescription}.`,
                            method: "auto",
                            async callback() {
                                return {
                                    type: "success",
                                    provider: "anthropic",
                                    access: creds.accessToken,
                                    refresh: creds.refreshToken,
                                    expires: creds.expiresAt,
                                };
                            },
                        };
                    },
                },
            ],
        },
    };
};
export const ClaudeAuthPlugin = plugin;
export default plugin;
//# sourceMappingURL=index.js.map