import http from 'node:http';
import { createProxyServer } from '../src/http/server.js';

// forward-shape-e2e.test.mjs — end-to-end gateway shape hooks wiring (Todo 6).
// Proves that forwardRequest() correctly invokes prepareRequestHeaders,
// prepareRequestBody, and transformResponse when shapeClaudeCodeRequest is ON,
// and that flag OFF leaves the direct path byte/stream-identical.
//   Re-run test/direct-path-shape.test.mjs after wiring to confirm 13/13 baseline.

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Mock SSE from upstream — carries mcp_-prefixed tool name.
// Flag ON: transformResponse must strip the prefix.
// Flag OFF: prefix passes through verbatim.
const PREFIXED_TOOL = 'mcp_Bash';

const SSE_CHUNKS = [
  `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-5","usage":{"input_tokens":10,"output_tokens":0}}}\n\n`,
  `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_1","name":"${PREFIXED_TOOL}","input":{}}}\n\n`,
  `event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n`,
  `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
];

// Mock upstream: records all headers + raw body of the last request.
// Serves JSON, full SSE stream, or mid-stream-drop based on query string.
function startUpstream() {
  let last = null;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      last = {
        headers: { ...req.headers },
        rawBody: Buffer.concat(chunks).toString(),
      };
      if (req.url.includes('midstream=1')) {
        // Send 200 headers + 1 SSE chunk then abruptly drop (mid-stream error test).
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(SSE_CHUNKS[0]);
        await sleep(30);
        res.destroy();
      } else if (req.url.includes('stream=1')) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        for (const chunk of SSE_CHUNKS) {
          if (res.destroyed) break;
          res.write(chunk);
          await sleep(25); // force separate flushes so streaming is observable
        }
        if (!res.writableEnded) res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, type: 'message' }));
      }
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, seen: () => last })));
}

// Stub AccountManager with spies on updateUsage / noteSuccess / getAccountForSession.
function makeAM(account) {
  const updateUsageCalls = [];
  const noteSuccessCalls = [];
  const accountSelections = [];
  return {
    accounts: [account],
    switchThreshold: 0.98,
    getAccountForSession(...args) { accountSelections.push(args); return account; },
    tryReserveInflight() { return true; },
    ensureTokenFresh() {}, updateQuota() {}, markRateLimited() {},
    noteSuccess() { noteSuccessCalls.push(1); },
    noteAccountSuccess() {},
    updateUsage(...args) { updateUsageCalls.push(args); },
    getStatus() { return {}; },
    noteInflightStart() {}, noteInflightEnd() {},
    allThrottledBackoff() { return 1; }, allHardCapped() { return false; },
    hasUsableApikey() { return false; },
    // Spy accessors
    _updateUsageCalls: updateUsageCalls,
    _noteSuccessCalls: noteSuccessCalls,
    _accountSelections: accountSelections,
  };
}

function startProxy(am, upPort, extraConfig = {}) {
  const server = createProxyServer(am, {
    upstream: `http://127.0.0.1:${upPort}`,
    proxy: {},
    ...extraConfig,
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

function reqJson(port, path, bodyObj, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(bodyObj);
    const r = http.request({
      host: '127.0.0.1', port, path, method: 'POST',
      headers: { 'content-type': 'application/json', ...extraHeaders },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    r.on('error', reject);
    r.end(payload);
  });
}

function reqStream(port, path, bodyObj, extraHeaders = {}) {
  return new Promise(resolve => {
    const payload = JSON.stringify(bodyObj);
    const r = http.request({
      host: '127.0.0.1', port, path, method: 'POST',
      headers: { 'content-type': 'application/json', ...extraHeaders },
    }, res => {
      const parts = [];
      const finish = () => resolve({
        status: res.statusCode, headers: res.headers,
        parts, body: Buffer.concat(parts).toString(),
      });
      res.on('data', c => parts.push(Buffer.from(c)));
      res.on('end', finish);
      res.on('error', finish); // connection reset mid-stream — resolve with what we have
    });
    r.on('error', err => resolve({ status: null, headers: {}, parts: [], body: '', networkError: err }));
    r.end(payload);
  });
}

const upstream = await startUpstream();
const upPort = upstream.srv.address().port;

// ── Section 1: Flag ON + OAuth — request shaping ─────────────────────────────
// Verifies prepareRequestHeaders (header fingerprint + inbound session id) and
// prepareRequestBody (billing entry + mcp_ tool prefix) are both called.
// Verifies applyAuth runs AFTER prepareRequestHeaders so the pooled OAuth Bearer
// overwrites the empty-string Bearer that buildRequestHeaders injected.
{
  console.log('\n--- Section 1: Flag ON + OAuth — request shaping ---');
  const INBOUND_SESSION = 'ses-e2e-abc-123';
  const oauth = {
    index: 0, name: 'oauth-e2e', type: 'oauth', status: 'active', quota: {},
    credential: 'oauth-pool-e2e-token',
  };
  const am = makeAM(oauth);
  const proxy = await startProxy(am, upPort, { shapeClaudeCodeRequest: true });

  const reqBody = {
    model: 'claude-sonnet-4-5',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'bash', description: 'shell', input_schema: { type: 'object' } }],
  };
  const { status } = await reqJson(proxy.address().port, '/v1/messages', reqBody, {
    'x-claude-code-session-id': INBOUND_SESSION,
    'anthropic-beta': 'claude-code-20250219',
  });
  const seen = upstream.seen();

  ok('s1: request reached upstream (200)', status === 200);

  // prepareRequestHeaders fingerprint
  ok('s1: user-agent contains claude-cli (prepareRequestHeaders ran)',
    typeof seen.headers['user-agent'] === 'string' && seen.headers['user-agent'].includes('claude-cli'));
  ok('s1: x-app is cli',
    seen.headers['x-app'] === 'cli');
  ok('s1: x-stainless-arch present',
    'x-stainless-arch' in seen.headers);

  // ctx.inboundSessionId forwarded via prepareRequestHeaders
  ok('s1: x-claude-code-session-id forwarded from inbound (ctx.inboundSessionId set)',
    seen.headers['x-claude-code-session-id'] === INBOUND_SESSION);

  // applyAuth ORDER: runs AFTER prepareRequestHeaders — pooled Bearer must win
  ok('s1: authorization is pooled OAuth Bearer (applyAuth wins after prepareRequestHeaders)',
    seen.headers['authorization'] === 'Bearer oauth-pool-e2e-token');

  // prepareRequestBody: billing entry + mcp_ prefix
  let parsedBody = null;
  try { parsedBody = JSON.parse(seen.rawBody); } catch { /* */ }
  ok('s1: body is valid JSON after shaping', parsedBody !== null);
  ok('s1: x-anthropic-billing-header sentinel in system (billing entry injected)',
    Array.isArray(parsedBody?.system) &&
    parsedBody.system.some(e => e.type === 'text' &&
      typeof e.text === 'string' && e.text.startsWith('x-anthropic-billing-header')));
  ok('s1: tool name prefixed with mcp_ in outbound body (prepareRequestBody ran)',
    Array.isArray(parsedBody?.tools) && parsedBody.tools.some(t => t.name.startsWith('mcp_')));

  proxy.close();
}

// ── Section 2: Flag ON + OAuth — response shaping + usage tracking ────────────
// Verifies transformResponse strips mcp_ prefix from the SSE stream AND that
// usage extraction (noteSuccess / updateUsage) still fires through the shaped body.
{
  console.log('\n--- Section 2: Flag ON + OAuth — response shaping + usage ---');
  const oauth = {
    index: 0, name: 'oauth-e2e-resp', type: 'oauth', status: 'active', quota: {},
    credential: 'oauth-resp-token',
  };
  const am = makeAM(oauth);
  const proxy = await startProxy(am, upPort, { shapeClaudeCodeRequest: true });

  const { status, body } = await reqStream(
    proxy.address().port,
    '/v1/messages?stream=1',
    { model: 'claude-sonnet-4-5', stream: true, messages: [] },
    { 'x-claude-code-session-id': 'ses-resp-test' },
  );

  ok('s2: stream response (200)', status === 200);
  // transformResponse hook: mcp_ prefix must be stripped
  ok('s2: mcp_ prefix stripped in response (transformResponse ran)',
    !(/\"name\"\s*:\s*\"mcp_/.test(body)));
  // Success seam + usage seam still work through the shaped response stream
  ok('s2: noteSuccess called (account success seam intact)',
    am._noteSuccessCalls.length > 0);
  ok('s2: updateUsage called for message_start input tokens',
    am._updateUsageCalls.some(args => args[1] > 0)); // inputTokens > 0
  ok('s2: updateUsage called for message_delta output tokens',
    am._updateUsageCalls.some(args => args[2] > 0)); // outputTokens > 0

  proxy.close();
}

// ── Section 3: Flag OFF — full no-op (regression guard) ──────────────────────
// Re-proves the existing direct path (flag OFF): body byte-identical, no header
// shaping, mcp_ prefix preserved in response. Mirrors the direct-path-shape.test.mjs
// baseline but driven through the same proxy config used for flag ON above.
{
  console.log('\n--- Section 3: Flag OFF — no-op regression ---');
  const oauth = {
    index: 0, name: 'oauth-e2e-off', type: 'oauth', status: 'active', quota: {},
    credential: 'oauth-off-token',
  };
  const am = makeAM(oauth);
  const proxy = await startProxy(am, upPort, { shapeClaudeCodeRequest: false });

  // Request: no header/body shaping
  const reqBody = {
    model: 'claude-sonnet-4-5',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'bash', description: 'shell', input_schema: { type: 'object' } }],
  };
  const rawSent = JSON.stringify(reqBody);
  await reqJson(proxy.address().port, '/v1/messages', reqBody, {
    'x-claude-code-session-id': 'ses-flag-off',
  });
  const seen = upstream.seen();
  ok('s3: no user-agent shaping (flag OFF)',
    !seen.headers['user-agent']?.includes('claude-cli'));
  ok('s3: no x-app (flag OFF)',
    seen.headers['x-app'] == null);
  ok('s3: body forwarded byte-for-byte (no body shaping, flag OFF)',
    seen.rawBody === rawSent);

  // Response: transformResponse no-op — mcp_ prefix preserved
  const { body: streamBody } = await reqStream(
    proxy.address().port,
    '/v1/messages?stream=1',
    { model: 'claude-sonnet-4-5', stream: true, messages: [] },
  );
  ok('s3: mcp_ prefix preserved in response (transformResponse no-op, flag OFF)',
    streamBody.includes(`"name":"${PREFIXED_TOOL}"`));

  proxy.close();
}

// ── Section 4: Mid-stream error — no failover after res.headersSent ───────────
// The upstream drops the connection after 200 headers + 1 SSE chunk.
// res.writeHead() was already called before streaming begins, so res.headersSent
// is true when the error propagates. Verifies the !res.headersSent guard in
// forward.js's catch block prevents any failover attempt — my hook wiring must
// NOT disturb this existing invariant.
{
  console.log('\n--- Section 4: Mid-stream error — no failover ---');
  const oauth = {
    index: 0, name: 'oauth-e2e-ms', type: 'oauth', status: 'active', quota: {},
    credential: 'oauth-ms-token',
  };
  const am = makeAM(oauth);
  // Two accounts — failover WOULD call getAccountForSession again if attempted
  am.accounts = [oauth, { ...oauth, index: 1, name: 'oauth-e2e-ms2' }];
  const proxy = await startProxy(am, upPort, { shapeClaudeCodeRequest: true });

  // Upstream responds 200, sends 1 chunk, then destroys the socket mid-stream
  const result = await reqStream(
    proxy.address().port,
    '/v1/messages?midstream=1',
    { model: 'claude-sonnet-4-5', stream: true, messages: [] },
  );

  ok('s4: client received 200 (headers sent before mid-stream drop)',
    result.status === 200);
  ok('s4: getAccountForSession called exactly once — no failover after res.headersSent',
    am._accountSelections.length === 1);

  proxy.close();
}

upstream.srv.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
