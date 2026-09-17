// test/config-validate.test.mjs
// Proves serverErrorRetryBudgetSec and upstreamRequestTimeoutSec are read from
// config and applied.  FAILS before the fix (hardcoded values / no signal).
import http from 'node:http';
import { createProxyServer } from '../src/http/server.js';

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log('  ok  ', name); }
  else       { fail++; console.log('  FAIL', name); }
};

// Upstream that always returns 503 (server overload)
function start503Upstream() {
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    req.resume();
    req.on('end', () => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded' } }));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1',
    () => r({ srv, port: srv.address().port, hits: () => hits })));
}

// Upstream that hangs — never responds
function startHangingUpstream() {
  const conns = [];
  const srv = http.createServer((req, res) => {
    conns.push(res);
    // intentionally never respond
  });
  return new Promise(r => srv.listen(0, '127.0.0.1',
    () => r({ srv, port: srv.address().port, destroy: () => conns.forEach(r => r.destroy()) })));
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

function postReq(port, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('test timeout')), timeoutMs);
    const r = http.request({
      host: '127.0.0.1', port, path: '/v1/messages', method: 'POST',
      headers: { 'content-type': 'application/json' },
    }, res => {
      clearTimeout(deadline);
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode }));
    });
    r.on('error', err => { clearTimeout(deadline); reject(err); });
    r.end(JSON.stringify({ model: 'x', messages: [] }));
  });
}

// ── serverErrorRetryBudgetSec=0 → fast-fail on 503, no backoff loop ─────
{
  console.log('\n--- serverErrorRetryBudgetSec=0 → immediate fast-fail ---');
  const up = await start503Upstream();
  const account = { index: 0, name: 'a', type: 'oauth', status: 'active', quota: {}, credential: 't' };
  const am = makeAM(account);
  const proxy = await startProxy(am, up.port, { serverErrorRetryBudgetSec: 0 });

  const t0 = Date.now();
  const { status } = await postReq(proxy.address().port);
  const elapsed = Date.now() - t0;

  ok('serverErrorRetryBudgetSec=0: returns 503 (not 200)', status === 503);
  ok('serverErrorRetryBudgetSec=0: fast-fail under 1 s (no exponential backoff)', elapsed < 1000);

  proxy.close();
  up.srv.close();
}

// ── upstreamRequestTimeoutSec: hanging upstream is aborted within timeout ─
{
  console.log('\n--- upstreamRequestTimeoutSec=1 → fetch aborted ---');
  const up = await startHangingUpstream();
  const account = { index: 0, name: 'b', type: 'oauth', status: 'active', quota: {}, credential: 't' };
  const am = makeAM(account);
  const proxy = await startProxy(am, up.port, { upstreamRequestTimeoutSec: 1 });

  const t0 = Date.now();
  let status = null;
  try {
    const result = await postReq(proxy.address().port, 6000);
    status = result.status;
  } catch {
    // connection reset is acceptable
    status = -1;
  }
  const elapsed = Date.now() - t0;

  ok('upstreamRequestTimeoutSec=1: resolves within 3 s (not hung)', elapsed < 3000);
  ok('upstreamRequestTimeoutSec=1: does not return 200 (upstream never responded)',
    status !== 200);

  proxy.close();
  up.srv.close();
  up.destroy();
}

// ── shutdownDrainTimeoutSec default exists (smoke-check via configureForward) ─
{
  console.log('\n--- shutdownDrainTimeoutSec default ---');
  const { configureForward } = await import('../src/http/forward.js');
  // No throw on valid config including the new key
  let threw = false;
  try {
    configureForward({ shutdownDrainTimeoutSec: 30, serverErrorRetryBudgetSec: 3600, upstreamRequestTimeoutSec: 600 });
  } catch {
    threw = true;
  }
  ok('configureForward accepts shutdownDrainTimeoutSec without throwing', !threw);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
