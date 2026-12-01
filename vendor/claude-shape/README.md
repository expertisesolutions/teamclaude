# claude-shape vendor bundle

This is a vendored copy of the `opencode-claude-auth` ESM build, used by the
TeamClaude gateway to shape Claude Code first-party requests (identity prefix,
tool-name prefixing, prompt-cache boundary marking, and SSE response
un-prefixing).

Current provenance: upstream `griffinmartin/opencode-claude-auth` **v3.0.1**
(commit `d842212`), built with plain `tsc`, with the fork-local edits below
applied to the source before the build.

`index.js` is the entry point; the gateway imports `prepareClaudeRequest`,
`transformResponseStream`, `buildRequestHeaders`, and `SYSTEM_IDENTITY_PREFIX`
from it (`src/providers/anthropic.js`).

## Layout (why more than one file)

The upstream build is plain `tsc` output, **not** a single-file bundle: every
module statically imports its siblings with relative paths. The bundle is the
12 runtime files in this directory and nothing else:

- `index.js` — **fork-local** gateway entry (not an upstream build artifact;
  source in "Fork-local edits" below).
- `transforms.js` — upstream + 2 fork-local patches (below).
- `provider.js`, `credentials.js`, `betas.js`, `keychain.js`, `http.js`,
  `logger.js`, `model-config.js`, `refresh-backoff.js`, `refresh-lock.js`,
  `signing.js` — pure upstream build artifacts.

The 12 files form a closed import graph using only Node.js builtins, so the
bundle has **zero runtime dependencies** (no `node_modules`).

### Why `index.js` is fork-local (and not upstream `index.ts`)

Upstream v3.0.0 ("support OpenCode 2") turned `index.ts` into an OpenCode
plugin entry: it imports `@opencode/plugin` at load time (whose closure pulls
in `effect` and `@opencode/schema`), and v3.0.x added `oauth-method.ts` doing
the same. The TeamClaude gateway is a standalone HTTP proxy; it never runs
inside OpenCode and never uses the plugin or the OAuth-method modules.
Vendoring the upstream `index.ts` would therefore force ~5 MB of
`node_modules` into a zero-dependency repo for code the gateway cannot reach.

Instead `index.js` is a small fork-local entry that re-exports exactly the
shaping surface the gateway consumes and adds the compatibility shim (below).
This is the same structural pattern the 2.2.1-based vendor already used
(fork-local `index.js` + upstream siblings, no `node_modules`). If the
gateway ever needs the plugin or oauth-method surface, that is a later,
explicit vendor addition.

## Fork-local edits (re-apply on every update)

Applied to the upstream **source** before `tsc`; everything else in the
bundle is a byte copy of the build output.

1. `src/transforms.ts` — `toolNameMap` parameter on `unprefixName` /
   `stripToolPrefix` / `transformResponseStream`: restores the caller's exact
   original tool-name casing on the response path (native Claude Code
   `Read` vs OpenCode `bash`); without it the leading char is lowercased.
2. `src/transforms.ts` — `tool_choice` name prefixing in `transformBody`
   (a `tool_choice` pinned by name is prefixed with `mcp_` so it still matches
   the renamed tools; upstream 3.0.1 does not do this).
3. `src/gateway-entry.ts` (new file, built to `index.js`) — re-exports
   `betas`, `credentials`, `provider`, `signing`, `transforms` and defines:
   - `SYSTEM_IDENTITY_PREFIX` (= `SYSTEM_IDENTITY`), and
   - a synchronous string-in/string-out `prepareClaudeRequest(body)` that
     shadows the async Request-based export of `provider.ts` (ESM local
     exports take precedence over star re-exports). The gateway shapes bodies
     with the string form. The shim skips already-shaped bodies (detected via
     the billing header), converts a string `system` into a text block (as
     `transformBody` does) so its content is relocated into the first user
     message instead of discarded, then injects the identity prefix and runs
     `transformBody`.

   Source of `src/gateway-entry.ts`:

   ```ts
   import { transformBody, SYSTEM_IDENTITY } from "./transforms.ts"

   export * from "./betas.ts"
   export * from "./credentials.ts"
   export * from "./provider.ts"
   export * from "./signing.ts"
   export * from "./transforms.ts"

   // Fork-local entry for the teamclaude gateway, vendored as index.js. Upstream
   // index.ts is the OpenCode 2 plugin and imports @opencode/plugin; the gateway
   // needs only the request shaping modules, so this entry omits the plugin and
   // oauth-method modules and the vendor stays free of node_modules.
   // prepareClaudeRequest below shadows the async Request-based export of
   // provider.ts with the synchronous string-in/string-out form the gateway calls.
   export const SYSTEM_IDENTITY_PREFIX = SYSTEM_IDENTITY

   export function prepareClaudeRequest(body: string): string {
     if (typeof body !== "string") {
       return body
     }
     let parsed: {
       system?: string | Array<{ type?: string; text?: string }>
     }
     try {
       parsed = JSON.parse(body)
     } catch {
       return body
     }
     const alreadyShaped =
       Array.isArray(parsed.system) &&
       parsed.system.some(
         (entry) =>
           entry.type === "text" &&
           typeof entry.text === "string" &&
           entry.text.startsWith("x-anthropic-billing-header"),
       )
     if (alreadyShaped) {
       return body
     }
     if (!Array.isArray(parsed.system)) {
       // A string system becomes a text block (as transformBody does) so its
       // content is relocated into the first user message instead of discarded.
       parsed.system =
         typeof parsed.system === "string"
           ? [{ type: "text", text: parsed.system }]
           : []
     }
     parsed.system.unshift({ type: "text", text: SYSTEM_IDENTITY_PREFIX })
     return transformBody(JSON.stringify(parsed)) as string
   }
   ```

The 2.2.1-based vendor also carried the fork's `ANTHROPIC_BASE_URL`
upstream-override feature (plugin proxy mode: empty Bearer, skipped
credential recovery). It is deliberately NOT carried into this update: the
gateway never executes the plugin/fetch path it lived in, and the
`felipealmeida/opencode-claude-auth` fork keeps the feature for standalone
plugin use.

## Regenerate

    # 1. fresh checkout of upstream main
    rm -rf /tmp/oca-upstream
    git clone --branch main --depth 50 \
      https://github.com/griffinmartin/opencode-claude-auth.git /tmp/oca-upstream
    cd /tmp/oca-upstream
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm install --frozen-lockfile

    # 2. apply the fork-local edits above: patch src/transforms.ts (items 1-2)
    #    and add src/gateway-entry.ts (item 3), then
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm run build

    # 3. copy the 11 upstream .js artifacts from dist/ into
    #    vendor/claude-shape/ and dist/gateway-entry.js to
    #    vendor/claude-shape/index.js (never dist/index.js or
    #    dist/oauth-method.js — they import @opencode/plugin)

    # 4. update the provenance line above, then run:
    node test/claude-shape-vendor.test.mjs   # drift / export test
    node test/claude-shape-shaping.test.mjs  # pinned behaviour
    npm test
