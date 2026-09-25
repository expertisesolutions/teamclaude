import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/http/server.js';

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name); }
};

function request(port, sessionId) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ model: 'claude-opus-4-8', messages: [] });
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/v1/messages',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'x-claude-code-session-id': sessionId,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function runScenario(error) {
  const hits = [];
  const upstream = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const account = String(req.headers.authorization || '').replace('Bearer tok-', '');
      hits.push(account);
      if (account === 'bad') {
        res.writeHead(403, {
          'content-type': 'application/json',
          'request-id': 'req-forbidden',
        });
        res.end(JSON.stringify(error));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'message', ok: true }));
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));

  const manager = new AccountManager([
    { name: 'bad', type: 'oauth', accessToken: 'tok-bad', refreshToken: 'r', expiresAt: Date.now() + 1e9 },
    { name: 'good', type: 'oauth', accessToken: 'tok-good', refreshToken: 'r', expiresAt: Date.now() + 1e9 },
  ], 0.98, {});
  const bad = manager.accounts.find(account => account.name === 'bad');
  manager.sessionBindings.set('sess-oauth-org', {
    index: bad.index,
    lastUsedAt: Date.now(),
    boundAt: Date.now(),
    firstSeenAt: Date.now(),
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
  });

  const proxy = createProxyServer(manager, {
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    proxy: {},
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));

  try {
    return {
      result: await request(proxy.address().port, 'sess-oauth-org'),
      hits,
      manager,
      bad,
    };
  } finally {
    proxy.close();
    upstream.close();
  }
}

{
  const { result, hits, manager, bad } = await runScenario({
    type: 'error',
    error: {
      type: 'permission_error',
      message: 'OAuth authentication is currently not allowed for this organization.',
      details: { error_code: 'oauth_not_allowed_for_organization' },
    },
    request_id: 'req-oauth-org',
  });
  const rebound = manager.sessionBindings.get('sess-oauth-org');

  ok('organization OAuth 403 fails over and returns the healthy account response', result.status === 200);
  ok('organization OAuth 403 tries each account once', hits.join(',') === 'bad,good');
  ok('organization OAuth 403 blocks the rejected account', bad.status === 'error');
  ok('organization OAuth 403 remains distinct from an invalid credential', !bad.authError);
  ok('warm session rebinds to the healthy account', manager.accounts[rebound.index].name === 'good');
}

{
  const ordinary = {
    type: 'error',
    error: { type: 'permission_error', message: 'Request not allowed' },
    request_id: 'req-ordinary-403',
  };
  const { result, hits, bad } = await runScenario(ordinary);

  ok('ordinary 403 is returned without account failover', result.status === 403 && hits.join(',') === 'bad');
  ok('ordinary 403 preserves the upstream body', JSON.parse(result.body).request_id === ordinary.request_id);
  ok('ordinary 403 preserves upstream headers', result.headers['request-id'] === 'req-forbidden');
  ok('ordinary 403 does not block the account', bad.status === 'active');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
