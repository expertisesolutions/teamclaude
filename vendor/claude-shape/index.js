import { transformBody, SYSTEM_IDENTITY } from "./transforms.js";
export * from "./betas.js";
export * from "./credentials.js";
export * from "./provider.js";
export * from "./signing.js";
export * from "./transforms.js";
// Fork-local entry for the teamclaude gateway, vendored as index.js. Upstream
// index.ts is the OpenCode 2 plugin and imports @opencode/plugin; the gateway
// needs only the request shaping modules, so this entry omits the plugin and
// oauth-method modules and the vendor stays free of node_modules.
// prepareClaudeRequest below shadows the async Request-based export of
// provider.ts with the synchronous string-in/string-out form the gateway calls.
export const SYSTEM_IDENTITY_PREFIX = SYSTEM_IDENTITY;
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
        // A string system becomes a text block (as transformBody does) so its
        // content is relocated into the first user message instead of discarded.
        parsed.system =
            typeof parsed.system === "string"
                ? [{ type: "text", text: parsed.system }]
                : [];
    }
    parsed.system.unshift({ type: "text", text: SYSTEM_IDENTITY_PREFIX });
    return transformBody(JSON.stringify(parsed));
}
//# sourceMappingURL=gateway-entry.js.map