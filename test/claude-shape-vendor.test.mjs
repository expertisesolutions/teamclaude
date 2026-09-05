// Drift test for the vendored claude-shape bundle.
//
// The TeamClaude gateway shapes Claude Code first-party requests using the
// vendored opencode-claude-auth ESM build under vendor/claude-shape/. If an
// upstream rebuild renames or removes an export, or the multi-file vendor is
// copied incompletely (a missing sibling module breaks the import), this test
// fails loudly instead of the gateway silently losing request shaping.
//
// Regenerate + re-run instructions: vendor/claude-shape/README.md.

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
}

let mod;
try {
  mod = await import("../vendor/claude-shape/index.js");
} catch (err) {
  fail(
    `could not import vendored bundle ../vendor/claude-shape/index.js: ${err?.stack ?? err}`,
  );
}

const expected = {
  prepareClaudeRequest: "function",
  transformResponseStream: "function",
  SYSTEM_IDENTITY_PREFIX: "string",
};

for (const [name, type] of Object.entries(expected)) {
  const got = typeof mod[name];
  if (got !== type) {
    fail(`export "${name}": expected typeof ${type}, got ${got}`);
  }
}

console.log("PASS: vendored bundle exports verified");
