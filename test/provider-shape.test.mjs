import '../src/providers/anthropic.js';
import { getProvider, configureProviders,
  defaultPrepareRequestHeaders, defaultPrepareRequestBody, defaultTransformResponse,
} from '../src/providers/provider.js';

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name); }
};

const anthropic = getProvider('anthropic');

// ── Exported no-op defaults are true identity functions ───────────────────────
{
  const h = { foo: 'bar' };
  ok('defaultPrepareRequestHeaders returns same headers object', defaultPrepareRequestHeaders(h, {}, {}) === h);
  const b = 'body-str';
  ok('defaultPrepareRequestBody returns same body', defaultPrepareRequestBody(b, {}) === b);
  const r = { status: 200 };
  ok('defaultTransformResponse returns same response', defaultTransformResponse(r, {}) === r);
}

// ── Flag ON + OAuth: header fingerprint ───────────────────────────────────────
configureProviders({ upstream: 'http://127.0.0.1:1', shapeClaudeCodeRequest: true });
{
  const account = { type: 'oauth', credential: 'pool-bearer-xyz' };
  const ctx = { reqModel: 'claude-sonnet-4-5', inboundSessionId: 'ses-inbound-abc' };
  const headers = { 'anthropic-beta': 'claude-code-20250219', 'content-type': 'application/json' };
  const shaped = anthropic.prepareRequestHeaders({ ...headers }, account, ctx);

  ok('user-agent contains claude-cli (flag ON + OAuth)',
    typeof shaped['user-agent'] === 'string' && shaped['user-agent'].includes('claude-cli'));
  ok('x-app is cli (flag ON + OAuth)', shaped['x-app'] === 'cli');
  ok('x-stainless-arch present (flag ON + OAuth)', 'x-stainless-arch' in shaped);
  ok('x-stainless-lang is js (flag ON + OAuth)', shaped['x-stainless-lang'] === 'js');
  ok('x-stainless-runtime is node (flag ON + OAuth)', shaped['x-stainless-runtime'] === 'node');
  ok('x-claude-code-session-id is inboundSessionId (flag ON + OAuth)',
    shaped['x-claude-code-session-id'] === 'ses-inbound-abc');
  ok('authorization NOT set by prepareRequestHeaders (applyAuth owns it)',
    !('authorization' in shaped));
  ok('inbound anthropic-beta preserved (claude-code-20250219)',
    typeof shaped['anthropic-beta'] === 'string' && shaped['anthropic-beta'].includes('claude-code-20250219'));

  const afterAuth = anthropic.applyAuth(account, { ...shaped });
  ok('authorization is pooled Bearer after applyAuth (not overwritten)',
    afterAuth['authorization'] === 'Bearer pool-bearer-xyz');
  ok('oauth-2025-04-20 in anthropic-beta after applyAuth',
    typeof afterAuth['anthropic-beta'] === 'string' && afterAuth['anthropic-beta'].includes('oauth-2025-04-20'));
}

// ── Flag ON + OAuth: body shaping (string input) ──────────────────────────────
{
  const account = { type: 'oauth', credential: 'pool-bearer-xyz' };
  const bodyStr = JSON.stringify({
    model: 'claude-sonnet-4-5',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'bash', description: 'shell', input_schema: { type: 'object' } }],
  });
  const shaped = anthropic.prepareRequestBody(bodyStr, account);
  ok('prepareRequestBody returns string (flag ON + OAuth)', typeof shaped === 'string');
  const parsed = JSON.parse(shaped);
  ok('billing header present in system (flag ON + OAuth)',
    Array.isArray(parsed.system) &&
    parsed.system.some(e => e.type === 'text' && typeof e.text === 'string' &&
      e.text.startsWith('x-anthropic-billing-header')));
  ok('tool name prefixed with mcp_ (flag ON + OAuth)',
    Array.isArray(parsed.tools) && parsed.tools.some(t => t.name.startsWith('mcp_')));
}

// ── Flag ON + OAuth: body shaping (Buffer input) ─────────────────────────────
{
  const account = { type: 'oauth', credential: 'pool-bearer-xyz' };
  const bodyBuf = Buffer.from(JSON.stringify({
    model: 'claude-sonnet-4-5',
    messages: [{ role: 'user', content: 'hi' }],
  }));
  const shaped = anthropic.prepareRequestBody(bodyBuf, account);
  ok('prepareRequestBody returns Buffer for Buffer input (flag ON + OAuth)',
    Buffer.isBuffer(shaped));
  const parsed = JSON.parse(shaped.toString());
  ok('Buffer body was shaped — billing header present (flag ON + OAuth)',
    Array.isArray(parsed.system) &&
    parsed.system.some(e => typeof e.text === 'string' && e.text.startsWith('x-anthropic-billing-header')));
}

// ── Flag ON + OAuth: fully-shaped body (identity + billing) — byte-identical ─
// The robust guard requires BOTH identity prefix AND billing header present exactly
// once (not billing sentinel alone). A body with only a billing header is treated
// as partial/spoofed and re-shaped; this test uses the correct fully-shaped form.
{
  const account = { type: 'oauth', credential: 'pool-bearer-xyz' };
  const preShapedStr = JSON.stringify({
    model: 'claude-sonnet-4-5',
    system: [
      { type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." },
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1; cc_entrypoint=cli; cch=abc;' },
    ],
    messages: [{ role: 'user', content: 'hi' }],
  });
  const result = anthropic.prepareRequestBody(preShapedStr, account);
  ok('fully-shaped body returned unchanged (robust idempotent guard: identity + billing present)', result === preShapedStr);
}

// ── Flag ON + OAuth: transformResponse strips mcp_ prefix from SSE stream ────
{
  const account = { type: 'oauth', credential: 'pool-bearer-xyz' };
  const sse = `event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"tool_use","name":"mcp_Bash"}}\n\n`;
  const mockRes = new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const wrapped = anthropic.transformResponse(mockRes, account);
  ok('transformResponse returns a Response (flag ON + OAuth)', wrapped instanceof Response);
  const bodyText = await wrapped.text();
  ok('mcp_ tool prefix stripped in response body', bodyText.includes('"name": "bash"'));
  ok('original mcp_Bash name not present after strip', !bodyText.includes('"name":"mcp_Bash"'));
}

// ── Exact inbound tool-name case survives OAuth shaping ──────────────────────
{
  const account = { type: 'oauth', credential: 'pool-bearer-xyz' };
  const ctx = {};
  const bodyStr = JSON.stringify({
    model: 'claude-haiku-4-5',
    messages: [{ role: 'user', content: 'read it' }],
    tools: [
      { name: 'Read', description: 'Claude Code read', input_schema: { type: 'object' } },
      { name: 'bash', description: 'OpenCode bash', input_schema: { type: 'object' } },
    ],
  });
  anthropic.prepareRequestBody(bodyStr, account, ctx);

  const pascalSse = `event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"tool_use","name":"mcp_Read"}}\n\n`;
  const pascalRes = new Response(pascalSse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const pascalText = await anthropic.transformResponse(pascalRes, account, ctx).text();
  ok('native Claude Code tool name preserves PascalCase after response shaping',
    pascalText.includes('"name": "Read"'));

  const lowerSse = `event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"tool_use","name":"mcp_Bash"}}\n\n`;
  const lowerRes = new Response(lowerSse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const lowerText = await anthropic.transformResponse(lowerRes, account, ctx).text();
  ok('OpenCode tool name preserves lowercase after response shaping',
    lowerText.includes('"name": "bash"'));
}

// ── Flag OFF: full no-op ──────────────────────────────────────────────────────
configureProviders({ upstream: 'http://127.0.0.1:1', shapeClaudeCodeRequest: false });
{
  const account = { type: 'oauth', credential: 'pool-bearer-xyz' };
  const ctx = { reqModel: 'claude-sonnet-4-5', inboundSessionId: 'ses-inbound-abc' };

  const h = { 'anthropic-beta': 'existing-beta', 'x-foo': 'bar' };
  const cloned = { ...h };
  const result = anthropic.prepareRequestHeaders(cloned, account, ctx);
  ok('prepareRequestHeaders is no-op (flag OFF) — no user-agent', !('user-agent' in result));
  ok('prepareRequestHeaders is no-op (flag OFF) — no x-app', !('x-app' in result));
  ok('prepareRequestHeaders is no-op (flag OFF) — no x-stainless-arch', !('x-stainless-arch' in result));
  ok('prepareRequestHeaders is no-op (flag OFF) — original headers intact',
    result['anthropic-beta'] === 'existing-beta' && result['x-foo'] === 'bar');

  const bodyStr = JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'bash', description: 'shell', input_schema: { type: 'object' } }] });
  ok('prepareRequestBody is no-op (flag OFF)', anthropic.prepareRequestBody(bodyStr, account) === bodyStr);

  const sse2 = `data: {"name":"mcp_Bash"}\n\n`;
  const mockRes2 = new Response(sse2, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const passthrough = anthropic.transformResponse(mockRes2, account);
  const txt2 = await passthrough.text();
  ok('transformResponse is no-op (flag OFF) — response body unchanged', txt2 === sse2);
}

// ── Flag ON + apikey account (not OAuth): full no-op ─────────────────────────
configureProviders({ upstream: 'http://127.0.0.1:1', shapeClaudeCodeRequest: true });
{
  const account = { type: 'apikey', credential: 'api-key-xyz' };
  const ctx = { reqModel: 'claude-sonnet-4-5', inboundSessionId: 'ses-123' };

  const h = { 'content-type': 'application/json' };
  const result = anthropic.prepareRequestHeaders({ ...h }, account, ctx);
  ok('prepareRequestHeaders is no-op for apikey (flag ON, non-OAuth) — no user-agent',
    !('user-agent' in result));
  ok('prepareRequestHeaders is no-op for apikey (flag ON, non-OAuth) — no x-app',
    !('x-app' in result));

  const bodyStr = JSON.stringify({ model: 'claude-sonnet-4-5', messages: [] });
  ok('prepareRequestBody is no-op for apikey (flag ON, non-OAuth)',
    anthropic.prepareRequestBody(bodyStr, account) === bodyStr);

  const sse3 = `data: {"name":"mcp_Bash"}\n\n`;
  const mockRes3 = new Response(sse3, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const passthrough3 = anthropic.transformResponse(mockRes3, account);
  const txt3 = await passthrough3.text();
  ok('transformResponse is no-op for apikey (flag ON, non-OAuth) — body unchanged', txt3 === sse3);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
