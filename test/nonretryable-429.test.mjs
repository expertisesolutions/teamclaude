import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/http/server.js';

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log('  ok  ', name); } else { fail++; console.log('  FAIL', name); } };

const accounts = [
  { name: 'a0', type: 'oauth', accessToken: 'tok-a0', refreshToken: 'r', expiresAt: Date.now() + 1e9 },
  { name: 'a1', type: 'oauth', accessToken: 'tok-a1', refreshToken: 'r', expiresAt: Date.now() + 1e9 },
  { name: 'a2', type: 'oauth', accessToken: 'tok-a2', refreshToken: 'r', expiresAt: Date.now() + 1e9 },
];

const hits = [];
const upstream = http.createServer((req, res) => {
  const account = String(req.headers.authorization || '').replace('Bearer tok-', '');
  hits.push(account);
  res.writeHead(429, {
    'content-type': 'application/json',
    'x-should-retry': 'false',
    'request-id': `req-${account}`,
  });
  res.end(JSON.stringify({
    type: 'error',
    error: { type: 'rate_limit_error', message: `nonretryable-${account}` },
    request_id: `req-${account}`,
  }));
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));

const manager = new AccountManager(accounts, 0.98, {});
const proxy = createProxyServer(manager, {
  upstream: `http://127.0.0.1:${upstream.address().port}`,
  proxy: {},
  allThrottledHoldBudgetSec: 0.6,
  holdPollSec: 0.2,
});
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));

const started = Date.now();
const result = await new Promise((resolve, reject) => {
  const payload = JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 16, messages: [{ role: 'user', content: 'test' }] });
  const req = http.request({
    host: '127.0.0.1',
    port: proxy.address().port,
    path: '/v1/messages?beta=true',
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
      'x-claude-code-session-id': 'nonretryable-session',
    },
  }, res => {
    const chunks = [];
    res.on('data', chunk => chunks.push(chunk));
    res.on('end', () => resolve({
      status: res.statusCode,
      headers: res.headers,
      body: Buffer.concat(chunks).toString('utf8'),
      elapsedMs: Date.now() - started,
    }));
  });
  req.on('error', reject);
  req.end(payload);
});

const parsed = JSON.parse(result.body);
ok('tries every OAuth account exactly once', hits.length === 3 && new Set(hits).size === 3);
ok('returns upstream 429 without entering the hold budget', result.status === 429 && result.elapsedMs < 450);
ok('preserves explicit nonretryable header', result.headers['x-should-retry'] === 'false');
ok('preserves the last upstream error body', parsed.error?.message === `nonretryable-${hits.at(-1)}`);
ok('preserves the last upstream request id', result.headers['request-id'] === `req-${hits.at(-1)}`);

proxy.close();
upstream.close();

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
