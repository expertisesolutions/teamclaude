import http from 'node:http';
import { createProxyServer } from '../src/http/server.js';

// Baseline regression lock (model-fallback-gateway Todo 4 / gate O2). Pins the
// EXISTING direct (shared) request path of an already-shaped OAuth request on the
// current, unmodified TeamClaude — BEFORE any gateway seam changes land. There is
// no gateway flag in the code today; this drives the one and only forward path.
// After the Todo 6 seam extraction this same test re-runs with the gateway flag
// OFF to prove the shared/direct path stayed byte- and stream-identical:
//   • REQUEST: pooled OAuth Bearer injected, `oauth-2025-04-20` led into
//     anthropic-beta, the inbound proxy x-api-key stripped, and the already-shaped
//     body forwarded byte-for-byte (NOT re-shaped).
//   • RESPONSE: an SSE stream relayed RAW — identical bytes, tool names unchanged,
//     delivered incrementally (streamed, never buffered/re-chunked).
// Drives a real proxy end to end with a mock upstream that echoes what it received.
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log('  ok  ', name); } else { fail++; console.log('  FAIL', name); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A realistic already-shaped streaming response: discrete SSE events written as
// SEPARATE chunks (with gaps at the upstream) so the client can observe that the
// proxy relays them incrementally. Carries a PREFIXED tool name in
// content_block_start — the direct path must forward it verbatim (no un-prefix).
const PREFIXED_TOOL = 'mcp_Test_do_thing';
const SSE_CHUNKS = [
  `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-5","usage":{"input_tokens":10,"output_tokens":0}}}\n\n`,
  `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_1","name":"${PREFIXED_TOOL}","input":{}}}\n\n`,
  `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n`,
  `event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n`,
  `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
];

// Mock upstream. Records the exact headers + raw body of the LAST request it saw
// (so the request path can be asserted), and either echoes a JSON message or, when
// the query asks for it, emits SSE as discrete chunks with inter-chunk gaps.
function startUpstream() {
  let last = null;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      last = {
        path: req.url,
        auth: req.headers['authorization'] ?? null,
        apiKey: req.headers['x-api-key'] ?? null,
        beta: req.headers['anthropic-beta'] ?? null,
        rawBody: Buffer.concat(chunks).toString(),
      };
      if (req.url.includes('stream=1')) {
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

// Stub AccountManager serving ONE OAuth account with NO per-account upstream and no
// modelMap — so baseUrl() falls to the deployment upstream (the mock) and mapModel()
// is an identity (no body rewrite): exactly the default direct path. Exposes only
// what the forward + SSE-relay success path touches.
function makeAM(account) {
  return {
    accounts: [account],
    switchThreshold: 0.98,
    getAccountForSession() { return account; },
    tryReserveInflight() { return true; },
    ensureTokenFresh() {}, updateQuota() {}, markRateLimited() {},
    noteSuccess() {}, noteAccountSuccess() {}, updateUsage() {}, getStatus() { return {}; },
    noteInflightStart() {}, noteInflightEnd() {},
    allThrottledBackoff() { return 1; }, allHardCapped() { return false; },
  };
}

function startProxy(am, upstreamPort) {
  // config.upstream = the deployment default origin (the mock). configureProviders
  // folds it into the anthropic adapter, so the no-override OAuth account routes here.
  const server = createProxyServer(am, { upstream: `http://127.0.0.1:${upstreamPort}`, proxy: {} });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

// Non-streaming client request. Sends an inbound proxy x-api-key (must be stripped)
// and an inbound anthropic-beta (oauth gate must be prepended in front of it).
function reqJson(port, path, bodyObj, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(bodyObj);
    const r = http.request({ host: '127.0.0.1', port, path, method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'proxy-key-from-client', ...extraHeaders } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    r.on('error', reject);
    r.end(payload);
  });
}

// Streaming client request: records each 'data' delivery as its own part so we can
// prove the proxy relayed incrementally (parts.length > 1) rather than buffering.
function reqStream(port, path, bodyObj) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(bodyObj);
    const r = http.request({ host: '127.0.0.1', port, path, method: 'POST',
      headers: { 'content-type': 'application/json' } }, res => {
      const parts = [];
      res.on('data', c => parts.push(Buffer.from(c)));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        parts,
        body: Buffer.concat(parts).toString(),
      }));
    });
    r.on('error', reject);
    r.end(payload);
  });
}

const upstream = await startUpstream();
const upPort = upstream.srv.address().port;

// ── REQUEST path (flag OFF, OAuth account): already-shaped body forwarded verbatim,
//    OAuth Bearer + oauth beta injected, inbound proxy x-api-key stripped ──────────
{
  const oauth = {
    index: 0, name: 'oauth-primary', type: 'oauth', status: 'active', quota: {},
    credential: 'oauth-token-abc',
  };
  const proxy = await startProxy(makeAM(oauth), upPort);

  // Already-shaped body: system[0] carries the x-anthropic-billing-header sentinel
  // (opencode-claude-auth's idempotency marker) and a prefixed tool is declared.
  // The direct path must NOT re-shape any of this.
  const shapedBody = {
    model: 'claude-sonnet-4-5',
    system: [
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.112; cc_entrypoint=cli; cch=abcde;' },
      { type: 'text', text: 'You are Claude Code, Anthropics official CLI for Claude.' },
    ],
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: PREFIXED_TOOL, description: 't', input_schema: { type: 'object' } }],
  };
  const rawSent = JSON.stringify(shapedBody);

  const { status } = await reqJson(proxy.address().port, '/v1/messages', shapedBody,
    { 'anthropic-beta': 'claude-code-20250219' });
  const seen = upstream.seen();

  ok('request reached upstream (200)', status === 200);
  ok('pooled OAuth Bearer injected by applyAuth', seen.auth === 'Bearer oauth-token-abc');
  ok('anthropic-beta contains oauth-2025-04-20',
    typeof seen.beta === 'string' && seen.beta.split(',').map(s => s.trim()).includes('oauth-2025-04-20'));
  ok('oauth-2025-04-20 leads anthropic-beta (prepended, not appended)',
    typeof seen.beta === 'string' && seen.beta.startsWith('oauth-2025-04-20'));
  ok('inbound anthropic-beta preserved after the gate',
    typeof seen.beta === 'string' && seen.beta.includes('claude-code-20250219'));
  ok('inbound proxy x-api-key stripped (never forwarded upstream)', seen.apiKey === null);
  ok('already-shaped body forwarded byte-for-byte (NOT re-shaped)', seen.rawBody === rawSent);

  proxy.close();
}

// ── RESPONSE path (flag OFF): SSE relayed RAW — identical bytes, tool names intact,
//    streamed incrementally (not buffered/re-chunked) ──────────────────────────────
{
  const oauth = {
    index: 0, name: 'oauth-primary', type: 'oauth', status: 'active', quota: {},
    credential: 'oauth-token-abc',
  };
  const proxy = await startProxy(makeAM(oauth), upPort);
  const sentStream = SSE_CHUNKS.join('');

  const { status, headers, parts, body } =
    await reqStream(proxy.address().port, '/v1/messages?stream=1', { model: 'claude-sonnet-4-5', stream: true, messages: [] });

  ok('stream response (200)', status === 200);
  ok('content-type text/event-stream (streaming path taken)',
    (headers['content-type'] || '').includes('text/event-stream'));
  ok('chunked transfer-encoding, no content-length (streamed, not buffered)',
    headers['transfer-encoding'] === 'chunked' && headers['content-length'] == null);
  ok('SSE body byte-for-byte identical (no re-strip, no re-shape)', body === sentStream);
  ok('prefixed tool name preserved verbatim (no un-prefix)', body.includes(`"name":"${PREFIXED_TOOL}"`));
  ok('delivered incrementally across >1 chunk (no re-chunk into one buffer)', parts.length > 1);

  proxy.close();
}

upstream.srv.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
