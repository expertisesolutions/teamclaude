import http from 'node:http';
import { createProxyServer } from '../src/http/server.js';
import { AccountManager } from '../src/account-manager.js';

// Regression: a session warm-bound to an account that starts 429'ing with NO
// retry-after header must fail over to a DIFFERENT account WITHIN the same
// client request (retryCount 0..maxRetries), not just retry the same bound
// account maxRetries times and fall into holdForThrottle. A header-less 429
// never benches the account (core/bench.js — reactive-only), so without the
// per-round excludeIndexes (http/forward.js → core/session.js/selection.js)
// getAccountForSession keeps re-selecting the still-"not blocked" warm binding
// on every failover attempt, burning the whole retry budget on the one bad
// account while a healthy account in the pool sits untried.
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log('  ok  ', name); } else { fail++; console.log('  FAIL', name); } };

// Mock upstream: account "bad" (tok-bad) always 429s with no retry-after;
// account "good" (tok-good) always 200s. Records how many times each was hit.
const hits = { bad: 0, good: 0 };
function startUpstream() {
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', c => b += c); req.on('end', () => {
      const auth = req.headers['authorization'] || '';
      if (auth.includes('tok-bad')) {
        hits.bad++;
        res.writeHead(429, { 'content-type': 'application/json', 'x-should-retry': 'false' }); // no retry-after
        res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }));
        return;
      }
      hits.good++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, type: 'message' }));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv)));
}

function req(port, sessionId) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST',
      headers: { 'content-type': 'application/json', 'x-claude-code-session-id': sessionId } }, res => {
      res.on('data', () => {}); res.on('end', () => resolve({ status: res.statusCode }));
    });
    r.on('error', reject);
    r.end(JSON.stringify({ model: 'claude-sonnet-4-6', messages: [] }));
  });
}

const upstream = await startUpstream();
const upPort = upstream.address().port;

const am = new AccountManager([
  { name: 'bad', type: 'oauth', accessToken: 'tok-bad', refreshToken: 'r', expiresAt: Date.now() + 1e9 },
  { name: 'good', type: 'oauth', accessToken: 'tok-good', refreshToken: 'r', expiresAt: Date.now() + 1e9 },
], 0.98, {});

// Pre-warm-bind the session to the "bad" account — mirrors production: a
// long-running Claude Code session already sticky-bound to one account before
// that account starts 429'ing.
am.getAccountForSession('sess-A'); // binds to whichever the picker prefers first
const badIdx = am.accounts.find(a => a.name === 'bad').index;
am.sessionBindings.set('sess-A', {
  index: badIdx, lastUsedAt: Date.now(), boundAt: Date.now(),
  firstSeenAt: Date.now(), requests: 0, inputTokens: 0, outputTokens: 0,
});

const server = createProxyServer(am, { upstream: `http://127.0.0.1:${upPort}`, proxy: {} });
const proxy = await new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));

const { status } = await req(proxy.address().port, 'sess-A');

ok('one client request still gets 200 despite starting on the 429-ing account', status === 200);
ok('the bad account was tried (429 observed)', hits.bad >= 1);
ok('the good account was tried WITHIN the same request (no client-level retry needed)', hits.good === 1);
ok('the bad account was tried at most once — excluded from the rest of the round, not hammered', hits.bad === 1);

proxy.close();
upstream.close();

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
