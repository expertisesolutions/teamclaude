// test/warmer-shape.test.mjs
// Proves warmOne routes OAuth warm requests through the provider hooks
// (prepareRequestHeaders + prepareRequestBody + applyAuth) — the same canonical
// path as /v1/messages.  Without this, an OAuth warm fires raw headers: no
// sdk-cli fingerprint → Anthropic bills it as third-party usage, which can flag
// the account.  FAILS before the fix (raw headers); PASSES after.
import http from 'node:http';
import '../src/providers/anthropic.js';
import { configureProviders } from '../src/providers/provider.js';
import { warmOne } from '../src/auth/warmer.js';

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log('  ok  ', name); }
  else       { fail++; console.log('  FAIL', name); }
};

// Mock upstream: records request headers + body, returns 200 with a
// plausible rate-limit header so warmOne's quota-update path runs cleanly.
function startUpstream() {
  let last = null;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      last = { headers: { ...req.headers }, rawBody: Buffer.concat(chunks).toString() };
      res.writeHead(200, {
        'content-type': 'application/json',
        'anthropic-ratelimit-unified-7d-utilization': '0.20',
      });
      res.end('{}');
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1',
    () => r({ srv, seen: () => last, port: srv.address().port })));
}

const up = await startUpstream();
const upUrl = `http://127.0.0.1:${up.port}`;

function mkMgr(account) {
  return {
    accounts: [account],
    ensureTokenFresh: async () => {},
    updateQuota: () => {},
  };
}

// ── Flag ON + OAuth: provider hooks MUST fire ─────────────────────────────
configureProviders({ upstream: upUrl, shapeClaudeCodeRequest: true });
{
  console.log('\n--- Flag ON + OAuth ---');
  const account = {
    index: 0, name: 'warm-oauth', type: 'oauth', status: 'active',
    quota: {}, credential: 'warm-pool-tok',
  };
  await warmOne(mkMgr(account), account, upUrl);
  const seen = up.seen();

  ok('user-agent contains claude-cli (prepareRequestHeaders hook ran)',
    typeof seen?.headers?.['user-agent'] === 'string' &&
    seen.headers['user-agent'].includes('claude-cli'));
  ok('x-app is cli (first-party fingerprint)',
    seen?.headers?.['x-app'] === 'cli');
  ok('x-stainless-arch present',
    'x-stainless-arch' in (seen?.headers ?? {}));
  ok('authorization is pooled Bearer (applyAuth ran after prepareRequestHeaders)',
    seen?.headers?.['authorization'] === 'Bearer warm-pool-tok');
  ok('anthropic-beta includes oauth-2025-04-20',
    typeof seen?.headers?.['anthropic-beta'] === 'string' &&
    seen.headers['anthropic-beta'].includes('oauth-2025-04-20'));

  let parsed = null;
  try { parsed = JSON.parse(seen?.rawBody ?? 'null'); } catch {}
  ok('billing sentinel in system (prepareRequestBody hook ran)',
    Array.isArray(parsed?.system) &&
    parsed.system.some(e =>
      e.type === 'text' && typeof e.text === 'string' &&
      e.text.startsWith('x-anthropic-billing-header')));
}

// ── Flag OFF: raw OAuth headers, no shaping ──────────────────────────────
configureProviders({ upstream: upUrl, shapeClaudeCodeRequest: false });
{
  console.log('\n--- Flag OFF: no shaping ---');
  const account = {
    index: 0, name: 'warm-raw', type: 'oauth', status: 'active',
    quota: {}, credential: 'raw-tok',
  };
  await warmOne(mkMgr(account), account, upUrl);
  const seen = up.seen();

  ok('flag OFF: user-agent does NOT include claude-cli',
    !seen?.headers?.['user-agent']?.includes('claude-cli'));
  ok('flag OFF: authorization is still Bearer (applyAuth still runs)',
    seen?.headers?.['authorization'] === 'Bearer raw-tok');
}

// ── apikey account: x-api-key, no shaping regardless of flag ─────────────
configureProviders({ upstream: upUrl, shapeClaudeCodeRequest: true });
{
  console.log('\n--- apikey account ---');
  const account = {
    index: 0, name: 'warm-key', type: 'apikey', status: 'active',
    quota: {}, credential: 'sk-key',
  };
  await warmOne(mkMgr(account), account, upUrl);
  const seen = up.seen();

  ok('apikey: x-api-key set',
    seen?.headers?.['x-api-key'] === 'sk-key');
  ok('apikey: no claude-cli user-agent (not OAuth → hooks are no-op)',
    !seen?.headers?.['user-agent']?.includes('claude-cli'));
}

up.srv.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
