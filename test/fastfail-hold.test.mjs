import http from 'node:http';
import { createProxyServer } from '../src/http/server.js';

// model-fallback-gateway Todo 7 (B7): fast-fail HOLD for the dedicated GATEWAY
// TeamClaude instance (port 3466). The gateway runs with allThrottledHoldBudgetSec=0
// and NO apikey account, so when every OAuth account is throttled it returns a
// PROMPT 429 (never holds, never fires a paid key) and LiteLLM falls over to the
// next model group instead of stalling.
//
// Test 1 proves the gateway shape: all-OAuth-throttled + no-apikey + zero-hold →
//   an immediate reset-aware 429, and the paid upstream is NEVER touched.
// Test 2 is a REGRESSION GUARD: with an apikey account in the pool, the same
//   all-throttled state fires the paid key (upstream receives a request) once the
//   deadline elapses. That is exactly the behavior the gateway config forbids by
//   carrying ONLY OAuth accounts — this test documents the risk so a stray apikey
//   in teamclaude-gateway.json is caught, not shipped.
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log('  ok  ', name); } else { fail++; console.log('  FAIL', name); } };

// Stub AccountManager: OAuth accounts ALL throttled (getAccountForSession → null),
// NO apikey fallback. Exposes only what forwardRequest/holdForThrottle touch.
function makeAMallThrottled() {
  return {
    accounts: [{ index: 0, name: 'oa', type: 'oauth', credential: 'tok', status: 'active', quota: {} }],
    switchThreshold: 0.98,
    getAccountForSession() { return null; },        // every OAuth account throttled
    hasUsableApikey() { return false; },            // NO paid last-resort in the pool
    allHardCapped() { return false; },              // throttled, not genuinely hard-capped
    allThrottledBackoff() { return 42; },           // reset-aware retry-after (stubbed)
    ensureTokenFresh() {}, updateQuota() {}, markRateLimited() {},
    noteSuccess() {}, noteAccountSuccess() {}, updateUsage() {}, getStatus() { return {}; },
    noteInflightStart() {}, noteInflightEnd() {},
    atInflightCap() { return false; }, tryReserveInflight() { return true; },
  };
}

// Stub AccountManager WITH an apikey fallback (the regression case). OAuth is never
// usable; the apikey is admitted ONLY when the hold loop passes allowApikey:true
// (i.e. after the deadline elapses). Tracks whether the paid key was fired.
function makeAMwithApikey() {
  const oauth  = { index: 0, name: 'oa', type: 'oauth',  credential: 'tok', status: 'active', quota: {} };
  const apikey = { index: 1, name: 'bk', type: 'apikey', credential: 'k',   status: 'active', quota: {} };
  return {
    accounts: [oauth, apikey],
    switchThreshold: 0.98,
    firedApikey: false,
    getAccountForSession(_sid, opts = {}) {
      if (opts.allowApikey) { this.firedApikey = true; return apikey; } // last-resort admit
      return null;                                                       // OAuth gated → HOLD
    },
    hasUsableApikey() { return true; },             // the paid key is a usable fallback
    allHardCapped() { return false; },
    allThrottledBackoff() { return 1; },
    ensureTokenFresh() {}, updateQuota() {}, markRateLimited() {},
    noteSuccess() {}, noteAccountSuccess() {}, updateUsage() {}, getStatus() { return {}; },
    noteInflightStart() {}, noteInflightEnd() {},
    atInflightCap() { return false; }, tryReserveInflight() { return true; },
  };
}

// Mock upstream = the PAID Anthropic endpoint. Counts every request so a test can
// assert the key was NEVER fired (hits === 0) or WAS fired (hits >= 1).
function startUpstream() {
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    let b = ''; req.on('data', c => b += c); req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, type: 'message' }));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port, hits: () => hits })));
}

function startProxy(am, upstreamPort, cfg = {}) {
  const server = createProxyServer(am, {
    upstream: `http://127.0.0.1:${upstreamPort}`,
    proxy: {},
    ...cfg,
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

// Fire one request; resolve { status, ms, headers }.
function req(port, path, method = 'POST') {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path, method,
      headers: { 'content-type': 'application/json' } }, res => {
      res.on('data', () => {});
      res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - start, headers: res.headers }));
    });
    r.on('error', reject);
    r.end(method === 'GET' ? undefined : JSON.stringify({ model: 'x', messages: [] }));
  });
}

// ── Test 1: all OAuth throttled + NO apikey + allThrottledHoldBudgetSec=0 →
//    PROMPT 429 (retry-after set), and the paid upstream is NEVER touched ───────
{
  const up = await startUpstream();
  const am = makeAMallThrottled();
  const proxy = await startProxy(am, up.port, { allThrottledHoldBudgetSec: 0, holdPollSec: 0.2 });
  const { status, ms, headers } = await req(proxy.address().port, '/v1/messages');
  ok('1a all-throttled + no-apikey + zero-hold → 429', status === 429);
  ok('1b 429 carries a retry-after header (client backs off)',
     headers['retry-after'] != null && Number(headers['retry-after']) > 0);
  ok('1c 429 is PROMPT — no hold (returns within one poll)', ms < 150);
  ok('1d paid Anthropic key NEVER fired (upstream hits === 0)', up.hits() === 0);
  proxy.close();
  up.srv.close();
}

// ── Test 2 (regression guard): apikey IN the pool, OAuth all throttled, deadline
//    elapses → the paid key FIRES (upstream receives a request). This is the WRONG
//    behavior the gateway config prevents by carrying NO apikey account. The short
//    apikeyFallbackDeadlineSec stands in for the 290s default so the test is fast. ─
{
  const up = await startUpstream();
  const am = makeAMwithApikey();
  const proxy = await startProxy(am, up.port, {
    allThrottledHoldBudgetSec: 10, holdPollSec: 0.2,
    apikeyFallbackDeadlineSec: 0.6, apikeyLastResortLeadSec: 0.1, // fires ~0.5s
  });
  const { status } = await req(proxy.address().port, '/v1/messages');
  ok('2a apikey present → served 200 via the paid key', status === 200);
  ok('2b the paid key WAS admitted (firedApikey)', am.firedApikey === true);
  ok('2c RISK DOCUMENTED: upstream (paid key) received a request', up.hits() >= 1);
  proxy.close();
  up.srv.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
