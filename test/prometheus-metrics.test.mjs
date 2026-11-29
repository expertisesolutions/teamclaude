import { AccountManager } from '../src/account-manager.js';
import { parseSSEUsage, extractUsageFromBody } from '../src/http/sse.js';
import { handleAdminRoute } from '../src/http/admin.js';
import { renderPrometheus, normalizeModel } from '../src/accounting/metrics.js';
import { CACHE_WRITE_5M_MULT, CACHE_WRITE_1H_MULT, CACHE_READ_MULT } from '../src/accounting/pricing.js';

// GET /teamclaude/metrics: per-model token counters (model kept per request) and
// per-account quota gauges in Prometheus text format 0.0.4. No network; in-memory
// accounts; a fake provider whose parseUsage mirrors providers/anthropic.js.

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log('  ok  ', name); } else { fail++; console.log('  FAIL', name); } };

const mk = (names = ['kiwi', 'apple']) => new AccountManager(
  names.map(name => ({ name, type: 'oauth', accessToken: 'x', refreshToken: 'r', expiresAt: Date.now() + 1e9 })),
  0.98, { backoffJitterSec: 0 });

const fakeProvider = {
  parseUsage(usage) {
    if (!usage) return null;
    const cc = usage.cache_creation || {};
    let c5 = cc.ephemeral_5m_input_tokens;
    let c1 = cc.ephemeral_1h_input_tokens;
    if (c5 == null && c1 == null) { c5 = usage.cache_creation_input_tokens || 0; c1 = 0; }
    else { c5 = c5 || 0; c1 = c1 || 0; }
    return {
      inputTokens: usage.input_tokens || 0,
      outputTokens: usage.output_tokens || 0,
      cacheCreate5m: c5, cacheCreate1h: c1,
      cacheRead: usage.cache_read_input_tokens || 0,
    };
  },
};

const sse = (obj) => `event: ${obj.type}\ndata: ${JSON.stringify(obj)}`;
const startEvt = sse({
  type: 'message_start',
  message: {
    model: 'claude-opus-5-5-20261001',
    usage: { input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 0 }, cache_read_input_tokens: 50, output_tokens: 1 },
  },
});
const deltaEvt = sse({ type: 'message_delta', usage: { output_tokens: 40 } });

// ── a. streamed message_start + message_delta share one per-request state ──────
{
  console.log('case a: streamed usage attributed to the message_start model');
  const am = mk();
  const reqState = { model: null };
  parseSSEUsage(startEvt, 0, am, null, fakeProvider, reqState);
  parseSSEUsage(deltaEvt, 0, am, null, fakeProvider, reqState);
  const body = renderPrometheus(am);
  ok('a input 100', body.includes('teamclaude_tokens_total{account="kiwi",model="claude-opus-5-5",type="input"} 100\n'));
  ok('a cache_write_5m 10', body.includes('teamclaude_tokens_total{account="kiwi",model="claude-opus-5-5",type="cache_write_5m"} 10\n'));
  ok('a cache_read 50', body.includes('teamclaude_tokens_total{account="kiwi",model="claude-opus-5-5",type="cache_read"} 50\n'));
  ok('a output 40 under the message_start model', body.includes('teamclaude_tokens_total{account="kiwi",model="claude-opus-5-5",type="output"} 40\n'));
  ok('a responses 1', body.includes('teamclaude_responses_total{account="kiwi",model="claude-opus-5-5"} 1\n'));
  ok('a no unknown-model series', !body.includes('model="unknown"'));
}

// ── b. message_delta without message_start -> model unknown ─────────────────────
{
  console.log('case b: output with no known model');
  const am = mk();
  parseSSEUsage(deltaEvt, 0, am, null, fakeProvider, { model: null });
  const body = renderPrometheus(am);
  ok('b output 40 under model="unknown"', body.includes('teamclaude_tokens_total{account="kiwi",model="unknown",type="output"} 40\n'));
  ok('b no response counted', !/^teamclaude_responses_total\{/m.test(body));
}

// ── c. buffered body ────────────────────────────────────────────────────────────
{
  console.log('case c: buffered body');
  const am = mk();
  const buf = Buffer.from(JSON.stringify({
    model: 'claude-sonnet-5-20261001',
    usage: { input_tokens: 7, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 3 }, cache_read_input_tokens: 2, output_tokens: 9 },
  }));
  extractUsageFromBody(buf, 1, am, null, fakeProvider);
  const body = renderPrometheus(am);
  const m = (t, v) => body.includes(`teamclaude_tokens_total{account="apple",model="claude-sonnet-5",type="${t}"} ${v}\n`);
  ok('c input', m('input', 7));
  ok('c cache_write_1h', m('cache_write_1h', 3));
  ok('c cache_read', m('cache_read', 2));
  ok('c output', m('output', 9));
  ok('c responses 1', body.includes('teamclaude_responses_total{account="apple",model="claude-sonnet-5"} 1\n'));
}

// ── normalizeModel ──────────────────────────────────────────────────────────────
{
  console.log('normalizeModel');
  ok('norm date suffix', normalizeModel('Claude-Haiku-4-5-20251001') === 'claude-haiku-4-5');
  ok('norm bracket suffix', normalizeModel('claude-opus-4-6[1m]') === 'claude-opus-4-6');
  ok('norm null', normalizeModel(null) === 'unknown');
  ok('norm empty', normalizeModel('') === 'unknown');
}

// ── d. quota gauges ─────────────────────────────────────────────────────────────
{
  console.log('case d: quota gauges');
  const realNow = Date.now;
  Date.now = () => 1789990000000; // before the fixture reset, so the sweep keeps it
  try {
    const am = mk();
    am.accounts[0].quota.unified5h = 0.42;
    am.accounts[0].quota.unified5hReset = 1790000000000;
    const body = renderPrometheus(am);
    ok('d utilization 5h 0.42', body.includes('teamclaude_account_utilization{account="kiwi",window="5h"} 0.42\n'));
    ok('d reset 5h seconds', body.includes('teamclaude_account_reset_timestamp_seconds{account="kiwi",window="5h"} 1790000000\n'));
    ok('d null quota -> no 7d series for kiwi', !body.includes('{account="kiwi",window="7d"}'));
    ok('d null quota -> no series for apple', !body.includes('teamclaude_account_utilization{account="apple"'));
  } finally {
    Date.now = realNow;
  }
}

// ── e. live matches computeCapacity; one status series per account ──────────────
{
  console.log('case e: live and status');
  const am = mk();
  am.accounts[1].status = 'throttled';
  am.accounts[1].rateLimitedUntil = Date.now() + 600000;
  const cap = am.computeCapacity();
  const body = renderPrometheus(am);
  for (const a of cap.accounts) {
    ok(`e live ${a.name} == capacity`, body.includes(`teamclaude_account_live{account="${a.name}"} ${a.live ? 1 : 0}\n`));
    const statusLines = body.split('\n').filter(l => l.startsWith(`teamclaude_account_status{account="${a.name}",`));
    ok(`e one status series for ${a.name}`, statusLines.length === 1 && statusLines[0].endsWith(`status="${a.status}"} 1`));
  }
  ok('e benched apple 1', body.includes('teamclaude_account_benched{account="apple"} 1\n'));
}

// ── f. escaping and family layout ───────────────────────────────────────────────
{
  console.log('case f: escaping and family layout');
  const am = mk(['a\\b"c\nd', 'kiwi']);
  parseSSEUsage(startEvt, 0, am, null, fakeProvider, { model: null });
  const body = renderPrometheus(am);
  ok('f label value escaped', body.includes('teamclaude_account_live{account="a\\\\b\\"c\\nd"}'));
  const lines = body.split('\n').filter(Boolean);
  ok('f every line is HELP, TYPE or a sample', lines.every(l => l.startsWith('# HELP ') || l.startsWith('# TYPE ') || /^[a-z_]+(\{.*\})? \S+$/.test(l)));
  const help = new Map(), type = new Map(), seen = [];
  for (const l of lines) {
    if (l.startsWith('# HELP ')) { const n = l.split(' ')[2]; help.set(n, (help.get(n) || 0) + 1); continue; }
    if (l.startsWith('# TYPE ')) { const n = l.split(' ')[2]; type.set(n, (type.get(n) || 0) + 1); continue; }
    const n = l.match(/^[a-z_]+/)[0];
    if (seen[seen.length - 1] !== n) seen.push(n);
  }
  ok('f one HELP per family', [...help.values()].every(v => v === 1) && help.size === 12);
  ok('f one TYPE per family', [...type.values()].every(v => v === 1) && type.size === 12);
  ok('f samples contiguous per family', new Set(seen).size === seen.length);
  ok('f every sampled family has HELP+TYPE', seen.every(n => help.has(n) && type.has(n)));
  ok('f process start gauge', /^teamclaude_process_start_seconds \d+(\.\d+)?$/m.test(body));
}

// ── g. admin route ──────────────────────────────────────────────────────────────
{
  console.log('case g: admin route');
  const am = mk();
  const res = { status: null, headers: null, body: null,
    writeHead(s, h) { this.status = s; this.headers = h; }, end(b) { this.body = b; } };
  const handled = await handleAdminRoute({ method: 'GET', url: '/teamclaude/metrics' }, res, { accountManager: am, config: {}, upstream: null });
  ok('g GET handled', handled === true);
  ok('g GET 200', res.status === 200);
  ok('g GET content type', res.headers?.['Content-Type'] === 'text/plain; version=0.0.4; charset=utf-8');
  ok('g GET body has families', typeof res.body === 'string' && res.body.includes('# TYPE teamclaude_tokens_total counter'));
  const res2 = { called: false, writeHead() { this.called = true; }, end() { this.called = true; } };
  const handled2 = await handleAdminRoute({ method: 'POST', url: '/teamclaude/metrics' }, res2, { accountManager: am, config: {}, upstream: null });
  ok('g POST /teamclaude/metrics returns false', handled2 === false && res2.called === false);
}

// ── h. regression: usage totals and cost unchanged ──────────────────────────────
{
  console.log('case h: usage totals unchanged');
  const am = mk();
  const reqState = { model: null };
  parseSSEUsage(startEvt, 0, am, null, fakeProvider, reqState);
  parseSSEUsage(deltaEvt, 0, am, null, fakeProvider, reqState);
  // Pre-change formula: message_start priced with its model; message_delta with no
  // session binding resolves model null (the default price).
  const p1 = am._priceFor('claude-opus-5-5-20261001', am.accounts[0].provider);
  const p0 = am._priceFor(null, am.accounts[0].provider);
  const expCost = (100 * p1.in + 10 * p1.in * CACHE_WRITE_5M_MULT + 0 * p1.in * CACHE_WRITE_1H_MULT + 50 * p1.in * CACHE_READ_MULT) / 1e6
    + (40 * p0.out) / 1e6;
  const u = am.accounts[0].usage;
  ok('h totalInputTokens 100', u.totalInputTokens === 100);
  ok('h totalOutputTokens 40', u.totalOutputTokens === 40);
  ok('h totalCost matches pre-change formula', Math.abs(u.totalCost - expCost) < 1e-12);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
