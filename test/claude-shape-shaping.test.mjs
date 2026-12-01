// test/claude-shape-shaping.test.mjs
// Behavioural tests for the vendored claude-shape request shaping, pinned
// after the vendor update to upstream opencode-claude-auth v3.0.1 (commit
// d842212). Pure/offline: the pure prepareClaudeRequest/transformBody
// functions only — no server, no network, no credentials.
//
// What this file locks:
//  1. A STRING `system` is converted to a text block and relocated into the
//     first user message (v3.0.1 fix; the 2.2.1-based vendor discarded it —
//     that is why Bifrost/LiteLLM OpenAI-chat clients lost their instructions).
//  2. Array-form system behaviour is unchanged: non-core system text is
//     relocated, billing header + identity prefix are the only blocks kept.
//  3. Idempotence: a second prepareClaudeRequest pass over a shaped body
//     returns it byte-identical.
//  4. Fork-local extensions survive the update: tool_choice name prefixing
//     and the toolNameMap-aware response un-prefixing.
//  5. New v3.0.1 prompt-cache marking: clean bodies get the first-party
//     boundary marks + a top-level cache_control field; bodies that already
//     carry marks get no automatic marks (and no top-level field).
import {
  prepareClaudeRequest,
  SYSTEM_IDENTITY_PREFIX,
  stripToolPrefix,
} from "../vendor/claude-shape/index.js";

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log("  ok  ", name); }
  else { fail++; console.log("  FAIL", name); }
};

const BILLING = (text) =>
  typeof text === "string" && text.startsWith("x-anthropic-billing-header");
// system holds ONLY the billing header and the identity prefix.
const systemOnlyCore = (system) =>
  Array.isArray(system) &&
  system.length > 0 &&
  system.every(
    (e) => e.type === "text" && (BILLING(e.text) || e.text === SYSTEM_IDENTITY_PREFIX),
  );
const userTexts = (message) =>
  (Array.isArray(message.content)
    ? message.content
    : [{ type: "text", text: message.content }]
  )
    .map((b) => b.text ?? "")
    .join("\n");

// ── 1. string system → relocated into the first user message ──────────────
{
  console.log("\n--- string system, string user content ---");
  const out = prepareClaudeRequest(
    JSON.stringify({
      model: "claude-haiku-4-5",
      system: "The secret word is ZEBRA.",
      messages: [{ role: "user", content: "What is the secret word?" }],
    }),
  );
  ok("returns a JSON string", typeof out === "string" && out !== undefined);
  const parsed = JSON.parse(out);
  const firstUser = parsed.messages[0];
  ok("secret text relocated into the first user message",
    userTexts(firstUser).includes("ZEBRA"));
  ok("original user text preserved after the relocated text",
    userTexts(firstUser).includes("What is the secret word?"));
  ok("system holds only billing header + identity prefix", systemOnlyCore(parsed.system));
  ok("identity prefix present",
    parsed.system.some((e) => e.text === SYSTEM_IDENTITY_PREFIX));
  ok("billing header present", parsed.system.some((e) => BILLING(e.text)));
  ok("idempotent: second pass byte-identical", prepareClaudeRequest(out) === out);
}
{
  console.log("\n--- string system, array user content ---");
  const out = prepareClaudeRequest(
    JSON.stringify({
      model: "claude-haiku-4-5",
      system: "The secret word is ZEBRA.",
      messages: [{ role: "user", content: [{ type: "text", text: "What is the secret word?" }] }],
    }),
  );
  const parsed = JSON.parse(out);
  const firstUser = parsed.messages[0];
  ok("relocated as a leading text block of the first user message",
    Array.isArray(firstUser.content) &&
    firstUser.content.some((b) => b.type === "text" && b.text.includes("ZEBRA")));
  ok("relocated block leads the content array",
    Array.isArray(firstUser.content) &&
    firstUser.content[0]?.type === "text" &&
    firstUser.content[0]?.text.includes("ZEBRA"));
  ok("system holds only billing header + identity prefix", systemOnlyCore(parsed.system));
  ok("idempotent: second pass byte-identical", prepareClaudeRequest(out) === out);
}

// ── 2. array-form system: behaviour unchanged ──────────────────────────────
{
  console.log("\n--- array system (unchanged behaviour) ---");
  const out = prepareClaudeRequest(
    JSON.stringify({
      model: "claude-sonnet-4-5",
      system: [
        { type: "text", text: "CUSTOM SYSTEM TEXT" },
        SYSTEM_IDENTITY_PREFIX,
      ],
      messages: [{ role: "user", content: "hello" }],
    }),
  );
  const parsed = JSON.parse(out);
  ok("non-core system text relocated into the first user message",
    userTexts(parsed.messages[0]).includes("CUSTOM SYSTEM TEXT"));
  ok("system holds only billing header + identity prefix", systemOnlyCore(parsed.system));
  ok("billing header is system[0]", BILLING(parsed.system[0]?.text));
  ok("idempotent: second pass byte-identical", prepareClaudeRequest(out) === out);
}
{
  console.log("\n--- no system at all ---");
  const out = prepareClaudeRequest(
    JSON.stringify({
      model: "claude-sonnet-4-5",
      messages: [{ role: "user", content: "hi" }],
    }),
  );
  const parsed = JSON.parse(out);
  ok("system created with billing + identity", systemOnlyCore(parsed.system));
  ok("user content semantically unchanged", userTexts(parsed.messages[0]) === "hi");
  ok("idempotent: second pass byte-identical", prepareClaudeRequest(out) === out);
}
{
  console.log("\n--- no user message (relocation guard) ---");
  const out = prepareClaudeRequest(
    JSON.stringify({
      model: "claude-sonnet-4-5",
      system: [{ type: "text", text: "CUSTOM SYSTEM TEXT" }],
      messages: [],
    }),
  );
  const parsed = JSON.parse(out);
  ok("non-core system text stays in system when there is no user message",
    Array.isArray(parsed.system) &&
    parsed.system.some((e) => e.text === "CUSTOM SYSTEM TEXT"));
}

// ── 4. fork-local extensions survive the update ────────────────────────────
{
  console.log("\n--- fork-local: tool_choice prefixing ---");
  const out = prepareClaudeRequest(
    JSON.stringify({
      model: "claude-sonnet-4-5",
      tools: [{ name: "bash", description: "b", input_schema: { type: "object" } }],
      tool_choice: { type: "tool", name: "bash" },
      messages: [{ role: "user", content: "hi" }],
    }),
  );
  const parsed = JSON.parse(out);
  ok("tools prefixed mcp_", parsed.tools[0].name === "mcp_Bash");
  ok("tool_choice name prefixed to match", parsed.tool_choice?.name === "mcp_Bash");
}
{
  console.log("\n--- fork-local: toolNameMap response un-prefixing ---");
  // The regex captures the name AFTER mcp_, so map keys are the unprefixed
  // upstream names — exactly how src/providers/anthropic.js builds
  // ctx.toolNameMap (upstream name -> caller's original casing).
  ok("with map: mcp_Read restored to caller casing",
    stripToolPrefix('{"name":"mcp_Read"}', { Read: "Read" }) === '{"name": "Read"}');
  ok("with map: mcp_Bash restored to lowercase original",
    stripToolPrefix('{"name":"mcp_Bash"}', { Bash: "bash" }) === '{"name": "bash"}');
  ok("without map: leading char lowercased (upstream default)",
    stripToolPrefix('{"name":"mcp_Read"}') === '{"name": "read"}');
}

// ── 5. v3.0.1 prompt-cache marking ─────────────────────────────────────────
{
  console.log("\n--- prompt-cache marks (new v3.0.1 behaviour) ---");
  const clean = prepareClaudeRequest(
    JSON.stringify({
      model: "claude-sonnet-4-5",
      tools: [{ name: "read", description: "r", input_schema: { type: "object" } }],
      system: [{ type: "text", text: "sys one" }],
      messages: [
        { role: "user", content: "a" },
        { role: "assistant", content: [{ type: "text", text: "b" }] },
        { role: "user", content: "c" },
      ],
    }),
  );
  const cp = JSON.parse(clean);
  const blockMarks = (body) =>
    (body.tools ?? []).filter((t) => t.cache_control).length +
    (body.system ?? []).filter((e) => e.cache_control).length +
    (body.messages ?? []).reduce(
      (n, m) => n + (Array.isArray(m.content) ? m.content.filter((b) => b.cache_control).length : 0),
      0,
    );
  ok("clean body: top-level cache_control {ephemeral}",
    JSON.stringify(cp.cache_control) === JSON.stringify({ type: "ephemeral" }));
  ok("clean body: bounded block marks (<= 3)", blockMarks(cp) <= 3 && blockMarks(cp) >= 1);

  const pre = prepareClaudeRequest(
    JSON.stringify({
      model: "claude-sonnet-4-5",
      system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: "hi" }],
    }),
  );
  const pp = JSON.parse(pre);
  ok("pre-marked body: no top-level cache_control added", pp.cache_control === undefined);
  ok("pre-marked body: client mark preserved on the relocated block",
    Array.isArray(pp.messages[0].content) &&
    pp.messages[0].content.some((b) => (b.text ?? "").startsWith("sys") && b.cache_control?.type === "ephemeral"));
  ok("pre-marked body: no automatic block marks beyond the client's",
    blockMarks(pp) === 1);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
