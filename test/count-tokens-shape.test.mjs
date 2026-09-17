// test/count-tokens-shape.test.mjs
// Regression guard: /v1/messages/count_tokens goes through forwardRequest and
// therefore through the same provider hook path (prepareRequestHeaders +
// prepareRequestBody) as /v1/messages.  Should pass before and after the fix.
import http from 'node:http';
import { createProxyServer } from '../src/http/server.js';

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log('  ok  ', name); }
  else       { fail++; console.log('  FAIL', name); }
};

function startUpstream() {
  let last = null;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      last = { url: req.url, headers: { ...req.headers }, rawBody: Buffer.concat(chunks).toString() };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: 42 }));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1',
    () => r({ srv, seen: () => last, port: srv.address().port })));
}

function makeAM(account) {
  return {
    accounts: [account],
    switchThreshold: 0.98,
    getAccountForSession: () => account,
    tryReserveInflight: () => true,
    ensureTokenFresh: async () => {},
    updateQuota: () => {},
    markRateLimited: () => {},
    noteSuccess: () => {},
    noteAccountSuccess: () => {},
    updateUsage: () => {},
    getStatus: () => ({}),
    noteInflightStart: () => {},
    noteInflightEnd: () => {},
    allThrottledBackoff: () => 1,
    allHardCapped: () => false,
    hasUsableApikey: () => false,
  };
}

function startProxy(am, upPort, cfg = {}) {
  const server = createProxyServer(am, {
    upstream: `http://127.0.0.1:${upPort}`,
    proxy: {},
    ...cfg,
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

function postJson(port, path, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port, path, method: 'POST',
      headers: { 'content-type': 'application/json' },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    r.on('error', reject);
    r.end(payload);
  });
}

const up = await startUpstream();

// ── Flag ON + OAuth: count_tokens shaped through provider hooks ───────────
{
  console.log('\n--- count_tokens shaped with flag ON + OAuth ---');
  const oauth = {
    index: 0, name: 'ct-oauth', type: 'oauth', status: 'active',
    quota: {}, credential: 'ct-token',
  };
  const am = makeAM(oauth);
  const proxy = await startProxy(am, up.port, { shapeClaudeCodeRequest: true });

  const { status } = await postJson(proxy.address().port, '/v1/messages/count_tokens', {
    model: 'claude-sonnet-4-5',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{ name: 'bash', description: 'shell', input_schema: { type: 'object' } }],
  });
  const seen = up.seen();

  ok('count_tokens reached upstream (200)', status === 200);
  ok('count_tokens: user-agent contains claude-cli (shaped)',
    typeof seen?.headers?.['user-agent'] === 'string' &&
    seen.headers['user-agent'].includes('claude-cli'));
  ok('count_tokens: authorization is Bearer (applyAuth ran)',
    seen?.headers?.['authorization'] === 'Bearer ct-token');

  let parsed = null;
  try { parsed = JSON.parse(seen?.rawBody ?? 'null'); } catch {}
  ok('count_tokens: billing sentinel in body (prepareRequestBody ran)',
    Array.isArray(parsed?.system) &&
    parsed.system.some(e =>
      e.type === 'text' && typeof e.text === 'string' &&
      e.text.startsWith('x-anthropic-billing-header')));

  ok('count_tokens URL forwarded verbatim',
    seen?.url?.startsWith('/v1/messages/count_tokens'));

  proxy.close();
}

up.srv.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
