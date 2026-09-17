// test/idempotence-shape.test.mjs
// Full idempotence matrix for gateway body shaping (Todo 2).
// FAILS before the fix (billing sentinel alone trusted):
//   • partial/spoofed bodies returned unchanged even without identity prefix
//   • duplicate billing/identity entries accumulate
//   • mixed prefixed/unprefixed tools not repaired when billing sentinel present
// PASSES after the fix (complete canonical check + repair path).
import '../src/providers/anthropic.js';
import { getProvider, configureProviders } from '../src/providers/provider.js';

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log('  ok  ', name); }
  else       { fail++; console.log('  FAIL', name); }
};

configureProviders({ upstream: 'http://127.0.0.1:1', shapeClaudeCodeRequest: true });
const anthropic = getProvider('anthropic');
const OAUTH = { type: 'oauth', credential: 'tok' };
const SYSTEM_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

function shapeStr(bodyStr) {
  return anthropic.prepareRequestBody(bodyStr, OAUTH);
}
function billingCount(p) {
  return (p.system ?? []).filter(e => e.type === 'text' && typeof e.text === 'string' &&
    e.text.startsWith('x-anthropic-billing-header')).length;
}
function identityCount(p) {
  return (p.system ?? []).filter(e => e.type === 'text' && e.text === SYSTEM_IDENTITY).length;
}

// ── 1. Already-complete double application — byte-identical ───────────────
{
  console.log('\n--- 1. Already-complete double application ---');
  const raw = JSON.stringify({
    model: 'x', messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'bash', description: 'sh', input_schema: { type: 'object' } }],
  });
  const shaped1 = shapeStr(raw);
  const shaped2 = shapeStr(shaped1);
  ok('1a: double application returns same string (===)', shaped1 === shaped2);
  ok('1b: shaped result is a string', typeof shaped1 === 'string');
  const p = JSON.parse(shaped1);
  ok('1c: billing sentinel present exactly once',
    billingCount(p) === 1);
  ok('1d: identity prefix present exactly once',
    identityCount(p) === 1);
  ok('1e: tool prefixed with mcp_',
    Array.isArray(p.tools) && p.tools.every(t => t.name.startsWith('mcp_')));
}

// ── 2. Spoofed billing sentinel: billing present, identity absent ──────────
{
  console.log('\n--- 2. Spoofed billing sentinel, no identity prefix ---');
  const spoofed = JSON.stringify({
    model: 'x',
    system: [{ type: 'text', text: 'x-anthropic-billing-header: spoofed; cch=bad;' }],
    messages: [],
  });
  const repaired = shapeStr(spoofed);
  const p = JSON.parse(repaired);
  ok('2a: repaired body contains identity prefix',
    identityCount(p) === 1);
  ok('2b: repaired body has exactly one billing entry',
    billingCount(p) === 1);
  // Re-application must be idempotent
  ok('2c: re-application of repaired body is idempotent (===)',
    shapeStr(repaired) === repaired);
}

// ── 3. Missing identity with billing present (same condition, different body)
{
  console.log('\n--- 3. Missing identity with billing present ---');
  const partial = JSON.stringify({
    model: 'y',
    system: [
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1; cc_entrypoint=cli; cch=xyz;' },
    ],
    messages: [{ role: 'user', content: 'test' }],
  });
  const repaired = shapeStr(partial);
  const p = JSON.parse(repaired);
  ok('3a: identity prefix added after repair',
    identityCount(p) === 1);
  ok('3b: idempotent', shapeStr(repaired) === repaired);
}

// ── 4. Duplicate billing entries ───────────────────────────────────────────
{
  console.log('\n--- 4. Duplicate billing entries ---');
  const dup = JSON.stringify({
    model: 'x',
    system: [
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1; cch=a;' },
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1; cch=b;' },
      { type: 'text', text: SYSTEM_IDENTITY },
    ],
    messages: [],
  });
  const repaired = shapeStr(dup);
  const p = JSON.parse(repaired);
  ok('4a: exactly one billing entry after repair',
    billingCount(p) === 1);
  ok('4b: exactly one identity entry after repair',
    identityCount(p) === 1);
  ok('4c: idempotent after repair', shapeStr(repaired) === repaired);
}

// ── 5. Duplicate identity entries ─────────────────────────────────────────
{
  console.log('\n--- 5. Duplicate identity entries ---');
  const dup = JSON.stringify({
    model: 'x',
    system: [
      { type: 'text', text: SYSTEM_IDENTITY },
      { type: 'text', text: SYSTEM_IDENTITY },
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1; cch=a;' },
    ],
    messages: [],
  });
  const repaired = shapeStr(dup);
  const p = JSON.parse(repaired);
  ok('5a: exactly one identity entry after repair',
    identityCount(p) === 1);
  ok('5b: exactly one billing entry after repair',
    billingCount(p) === 1);
  ok('5c: idempotent after repair', shapeStr(repaired) === repaired);
}

// ── 6. Mixed prefixed/unprefixed tools (complete system entries present) ──
{
  console.log('\n--- 6. Mixed prefixed/unprefixed tools ---');
  const mixed = JSON.stringify({
    model: 'x',
    system: [
      { type: 'text', text: SYSTEM_IDENTITY },
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1; cch=a;' },
    ],
    messages: [],
    tools: [
      { name: 'mcp_Bash', description: 'sh', input_schema: { type: 'object' } },
      { name: 'Read',     description: 'rd', input_schema: { type: 'object' } },
    ],
  });
  const repaired = shapeStr(mixed);
  const p = JSON.parse(repaired);
  ok('6a: all tools have mcp_ prefix after repair',
    Array.isArray(p.tools) && p.tools.every(t => t.name.startsWith('mcp_')));
  ok('6b: no double-prefix (mcp_mcp_Bash absent)',
    !p.tools.some(t => t.name.startsWith('mcp_mcp_')));
  ok('6c: idempotent after repair', shapeStr(repaired) === repaired);
}

// ── 7. Double response transformation guard ───────────────────────────────
{
  console.log('\n--- 7. Double response transformation ---');
  // Response with already-stripped name — transformResponse must not corrupt.
  const sseStripped = [
    `event: content_block_start`,
    `data: {"type":"content_block_start","content_block":{"type":"tool_use","name":"Bash"}}`,
    ``,
  ].join('\n') + '\n';
  const r1 = new Response(sseStripped, {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  });
  const wrapped = anthropic.transformResponse(r1, OAUTH);
  const body1 = await wrapped.text();
  ok('7a: already-stripped tool name preserved',
    body1.includes('"Bash"') && !body1.includes('"mcp_Bash"'));
  ok('7b: no mcp_ prefix reintroduced after transform', !body1.includes('mcp_Bash'));
}

// ── 8. Duplicate anthropic-beta header values ─────────────────────────────
{
  console.log('\n--- 8. Duplicate anthropic-beta header values ---');
  const headers = {
    'anthropic-beta': 'claude-code-20250219,claude-code-20250219',
    'content-type': 'application/json',
  };
  const shaped = anthropic.prepareRequestHeaders(
    { ...headers }, OAUTH, { reqModel: 'claude-x', inboundSessionId: null });
  const betaStr = shaped['anthropic-beta'] ?? '';
  const betas = betaStr.split(',').map(s => s.trim()).filter(Boolean);
  ok('8a: duplicate betas deduplicated by buildRequestHeaders',
    betas.filter(b => b === 'claude-code-20250219').length <= 1);
}

// ── 9. Buffer input — idempotent ──────────────────────────────────────────
{
  console.log('\n--- 9. Buffer input idempotence ---');
  const rawBuf = Buffer.from(JSON.stringify({
    model: 'x', messages: [{ role: 'user', content: 'hi' }],
  }));
  const shapedBuf = anthropic.prepareRequestBody(rawBuf, OAUTH);
  ok('9a: Buffer input returns Buffer', Buffer.isBuffer(shapedBuf));
  // Apply again
  const shapedBuf2 = anthropic.prepareRequestBody(shapedBuf, OAUTH);
  ok('9b: Buffer double-application is idempotent (same bytes)',
    shapedBuf.equals(shapedBuf2));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
