# claude-shape vendor bundle

This is a vendored copy of the `opencode-claude-auth` ESM build, used by the
TeamClaude gateway to shape Claude Code first-party requests (identity prefix,
tool-name prefixing, and SSE response un-prefixing).

`index.js` is the entry point; it re-exports the symbols the gateway depends on
(`prepareClaudeRequest`, `transformResponseStream`, `SYSTEM_IDENTITY_PREFIX`,
plus the header/signing helpers).

## Layout (why more than one file)

The upstream build is plain `tsc` output, **not** a single-file bundle:
`index.js` statically imports its sibling modules with relative paths
(`./transforms.js`, `./betas.js`, `./credentials.js`, `./http.js`,
`./keychain.js`, `./logger.js`, `./model-config.js`, `./refresh-backoff.js`,
`./refresh-lock.js`, `./signing.js`). All of them must be
vendored together or `index.js` fails to resolve. The build has no
`node_modules` runtime dependencies (only relative + `node:` builtin imports),
so this set of `.js` files is self-contained.

## Regenerate

    cd /home/felipe/dev/ai-terminal-config/vendor/opencode-claude-auth
    corepack pnpm run build
    cp dist/*.js /home/felipe/dev/teamclaude/vendor/claude-shape/

(`cp dist/*.js`, not just `dist/index.js` — the sibling modules above are
required. `*.js` copies only the runtime files, not the `.d.ts`/`.js.map`.)

Then run the drift test:

    node test/claude-shape-vendor.test.mjs
