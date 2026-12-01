// test/prompt-cache.test.mjs
// Opt-in prompt-caching breakpoints (promptCacheTtl '5m' | '1h'). No network:
// the e2e block uses a local fake upstream on an ephemeral port.
//
// Vendor v3.0.1 precedence (opencode-claude-auth): transformBody marks
// prompt caching itself in the first-party Claude Code 2.1.330 shape (last
// custom tool, relocated-system boundary, previous-message boundary, plus a
// top-level cache_control field, all 5m ephemeral) whenever the input carries
// no marks. The gateway's applyPromptCache is client-managed (skips any body
// with pre-existing marks), so on shaped OAuth requests the vendor's marks win
// and promptCacheTtl only applies to unshaped requests (apikey accounts, or
// OAuth with shapeClaudeCodeRequest off).
import http from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { applyPromptCache, parsePromptCacheTtl } from '../src/providers/prompt-cache.js';
import { AnthropicProvider } from '../src/providers/anthropic.js';
import { createProxyServer } from '../src/http/server.js';
import { createDefaultConfig } from '../src/config.js';

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log('  ok  ', name); }
  else       { fail++; console.log('  FAIL', name); }
};

const E5 = { type: 'ephemeral' };
const E1 = { type: 'ephemeral', ttl: '1h' };
const clone = (o) => JSON.parse(JSON.stringify(o));

function collectMarks(p) {
  const out = [];
  const walk = (where, blocks) => (blocks || []).forEach((b, i) => {
    if (b && b.cache_control) out.push({ where: `${where}[${i}]`, cc: b.cache_control });
    if (b && Array.isArray(b.content)) walk(`${where}[${i}].content`, b.content);
  });
  if (Array.isArray(p.tools)) walk('tools', p.tools);
  if (Array.isArray(p.system)) walk('system', p.system);
  (p.messages || []).forEach((m, i) => { if (Array.isArray(m.content)) walk(`messages[${i}]`, m.content); });
  return out;
}

function stripMarks(v) {
  if (Array.isArray(v)) return v.map(stripMarks);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) if (k !== 'cache_control') o[k] = stripMarks(x);
    return o;
  }
  return v;
}

// Undo the string→block conversion so the semantic comparison sees the same shape.
function normalizeStrings(p) {
  const n = clone(p);
  const toStr = (c) => (Array.isArray(c) && c.length === 1 && c[0].type === 'text' && Object.keys(c[0]).length === 2) ? c[0].text : c;
  if (n.system !== undefined) n.system = toStr(n.system);
  for (const m of n.messages || []) m.content = toStr(m.content);
  return n;
}

function body() {
  return {
    model: 'claude-sonnet-4-5',
    max_tokens: 64,
    system: [{ type: 'text', text: 'sys one' }, { type: 'text', text: 'sys two' }],
    tools: [
      { name: 'read', description: 'r', input_schema: { type: 'object' } },
      { name: 'bash', description: 'b', input_schema: { type: 'object' } },
    ],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'answer' }, { type: 'tool_use', id: 't1', name: 'bash', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'out' }, { type: 'text', text: 'next' }] },
    ],
  };
}

// ── config ────────────────────────────────────────────────────────────────
{
  console.log('\n--- config ---');
  ok('default config: promptCacheTtl disabled', parsePromptCacheTtl(createDefaultConfig().promptCacheTtl) === null);
  ok('parse: 5m / 1h accepted', parsePromptCacheTtl('5m') === '5m' && parsePromptCacheTtl('1h') === '1h');
  ok('parse: false / 0 / undefined / junk → disabled',
    [false, 0, undefined, null, '10m', true].every(v => parsePromptCacheTtl(v) === null));
}

// ── disabled ──────────────────────────────────────────────────────────────
{
  console.log('\n--- disabled ---');
  const b = body();
  ok('ttl null → same object returned', applyPromptCache(b, null) === b);
  ok('ttl null → no marks', collectMarks(b).length === 0);
}

// ── 5m: positions + shape ─────────────────────────────────────────────────
{
  console.log('\n--- enabled 5m ---');
  const input = body();
  const snapshot = clone(input);
  const out = applyPromptCache(input, '5m');
  const marks = collectMarks(out);
  ok('exactly 3 marks', marks.length === 3);
  ok('mark on last tool', isDeepStrictEqual(out.tools[1].cache_control, E5) && !out.tools[0].cache_control);
  ok('mark on last system block', isDeepStrictEqual(out.system[1].cache_control, E5) && !out.system[0].cache_control);
  ok('mark on last block of last message', isDeepStrictEqual(out.messages[2].content[1].cache_control, E5));
  ok('no mark on earlier messages', marks.every(m => !m.where.startsWith('messages[0]') && !m.where.startsWith('messages[1]')));
  ok('input not mutated (pure)', isDeepStrictEqual(input, snapshot));
  ok('semantic content unchanged (strip cache_control → deep equal)', isDeepStrictEqual(stripMarks(out), snapshot));
  ok('key order preserved', JSON.stringify(stripMarks(out)) === JSON.stringify(snapshot));
}

// ── 1h ────────────────────────────────────────────────────────────────────
{
  console.log('\n--- enabled 1h ---');
  const out = applyPromptCache(body(), '1h');
  const marks = collectMarks(out);
  ok('3 marks, all {ephemeral, ttl:1h}', marks.length === 3 && marks.every(m => isDeepStrictEqual(m.cc, E1)));
}

// ── string conversions ────────────────────────────────────────────────────
{
  console.log('\n--- string system / content ---');
  const input = { model: 'm', system: 'plain system', messages: [{ role: 'user', content: 'plain user' }] };
  const out = applyPromptCache(input, '5m');
  ok('system string → one marked text block, same text',
    isDeepStrictEqual(out.system, [{ type: 'text', text: 'plain system', cache_control: E5 }]));
  ok('message string → one marked text block, same text',
    isDeepStrictEqual(out.messages[0].content, [{ type: 'text', text: 'plain user', cache_control: E5 }]));
  ok('semantic content unchanged after string conversion', isDeepStrictEqual(normalizeStrings(stripMarks(out)), input));
  const empty = applyPromptCache({ model: 'm', system: '', messages: [{ role: 'user', content: '' }] }, '5m');
  ok('empty strings left as strings, unmarked', empty.system === '' && empty.messages[0].content === '');
}

// ── thinking / empty text ─────────────────────────────────────────────────
{
  console.log('\n--- unmarkable blocks ---');
  const t = applyPromptCache({ model: 'm', messages: [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: [{ type: 'text', text: 'visible' }, { type: 'thinking', thinking: 'x', signature: 's' }, { type: 'redacted_thinking', data: 'd' }] },
  ] }, '5m');
  const c = t.messages[1].content;
  ok('trailing thinking → previous markable block marked', isDeepStrictEqual(c[0].cache_control, E5));
  ok('thinking / redacted_thinking never marked', !c[1].cache_control && !c[2].cache_control);
  const only = { model: 'm', messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 's' }] }] };
  ok('only thinking blocks → (c) skipped, body unchanged', applyPromptCache(only, '5m') === only);
  const e = applyPromptCache({ model: 'm', system: [{ type: 'text', text: 'a' }, { type: 'text', text: '' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }, { type: 'text', text: '' }] }] }, '5m');
  ok('empty system text never marked (previous one is)', !e.system[1].cache_control && isDeepStrictEqual(e.system[0].cache_control, E5));
  ok('empty message text never marked (previous one is)', !e.messages[0].content[1].cache_control && isDeepStrictEqual(e.messages[0].content[0].cache_control, E5));
}

// ── client-managed / limit / idempotence ──────────────────────────────────
{
  console.log('\n--- client-managed + idempotence ---');
  const sites = [
    (b) => { b.tools[0].cache_control = E1; },
    (b) => { b.system[0].cache_control = E1; },
    (b) => { b.messages[0].content[0].cache_control = E1; },
    (b) => { b.messages[2].content[0].content = [{ type: 'text', text: 'o', cache_control: E1 }]; },
    (b) => { b.cache_control = E1; },
  ];
  sites.forEach((set, i) => {
    const b = body(); set(b);
    ok(`client cache_control at site ${i} → nothing added (same object)`, applyPromptCache(b, '5m') === b);
  });
  const three = body();
  three.tools[1].cache_control = E5; three.system[1].cache_control = E5; three.messages[2].content[1].cache_control = E5;
  const r = applyPromptCache(three, '5m');
  ok('body with 3 marks already → still 3 (never > 4)', collectMarks(r).length === 3);
  const once = applyPromptCache(body(), '5m');
  const twice = applyPromptCache(once, '5m');
  ok('applying twice: same object, identical output', twice === once && JSON.stringify(twice) === JSON.stringify(once));
  ok('second pass with other TTL adds nothing (no TTL mix)', applyPromptCache(once, '1h') === once);
}

// ── AnthropicProvider.prepareRequestBody integration ──────────────────────
const MSG = { reqMethod: 'POST', reqPath: '/v1/messages?beta=true' };
{
  console.log('\n--- prepareRequestBody ---');
  const OAUTH = { type: 'oauth', credential: 'tok' };
  const APIKEY = { type: 'apikey', credential: 'k' };

  const off = new AnthropicProvider();
  off.configure({ shapeClaudeCodeRequest: true });
  const raw = Buffer.from(JSON.stringify(body()));
  const offOut = off.prepareRequestBody(raw, APIKEY, { ...MSG });
  ok('disabled: body bytes identical (same Buffer)', offOut === raw);

  const p = new AnthropicProvider();
  p.configure({ shapeClaudeCodeRequest: true, promptCacheTtl: '5m' });

  const shaped = p.prepareRequestBody(Buffer.from(JSON.stringify(body())), OAUTH, { ...MSG });
  const sp = JSON.parse(shaped.toString());
  ok('reshaped path: returns Buffer', Buffer.isBuffer(shaped));
  ok('reshaped path: billing header present', sp.system.some(e => e.text?.startsWith('x-anthropic-billing-header')));
  // Vendor v3.0.1 marks the cache boundaries itself (first-party shape): last
  // custom tool, the relocated-system boundary in the first user message, and
  // the previous-message boundary; system (billing + identity) stays unmarked.
  ok('reshaped path: 3 vendor marks (last tool, relocated-system boundary, previous-message boundary)',
    collectMarks(sp).length === 3 &&
    !!sp.tools.at(-1).cache_control &&
    !!sp.messages[0].content[1].cache_control &&
    !!sp.messages[1].content.at(-1).cache_control);
  ok('reshaped path: top-level cache_control {ephemeral}', isDeepStrictEqual(sp.cache_control, E5));
  ok('reshaped path: billing block (system[0]) unmarked', !sp.system[0].cache_control);

  // Canonical early-return path: shape WITHOUT cache first, then feed the canonical body.
  const shapeOnly = new AnthropicProvider();
  shapeOnly.configure({ shapeClaudeCodeRequest: true });
  const canonical = shapeOnly.prepareRequestBody(JSON.stringify(body()), OAUTH, { ...MSG });
  ok('fixture: shape-only pass is canonical (2nd pass ===)', shapeOnly.prepareRequestBody(canonical, OAUTH, { ...MSG }) === canonical);
  const early = JSON.parse(p.prepareRequestBody(canonical, OAUTH, { ...MSG }));
  ok('canonical early-return path: 3 marks', collectMarks(early).length === 3);
  // Strip marks on BOTH sides: the vendor v3.0.1 shape already carries marks in
  // `canonical`, and the semantic content (everything except cache_control)
  // must be unchanged by the early return.
  ok('canonical early-return path: semantic content unchanged', isDeepStrictEqual(stripMarks(early), stripMarks(JSON.parse(canonical))));

  const again = p.prepareRequestBody(shaped, OAUTH, { ...MSG });
  ok('retry re-run on prepared body is a no-op (same Buffer)', again === shaped);

  const ak = JSON.parse(p.prepareRequestBody(JSON.stringify(body()), APIKEY, { ...MSG }));
  ok('api-key account (Anthropic upstream): 3 marks, no shaping', collectMarks(ak).length === 3 && !ak.system[0].text.startsWith('x-anthropic'));

  const alt = JSON.stringify(body());
  ok('account with own upstream (third-party API): untouched',
    p.prepareRequestBody(alt, { type: 'apikey', credential: 'k', upstream: 'http://127.0.0.1:1' }, { ...MSG }) === alt);
  ok('count_tokens path: untouched', p.prepareRequestBody(alt, APIKEY, { reqMethod: 'POST', reqPath: '/v1/messages/count_tokens' }) === alt);
  ok('GET method: untouched', p.prepareRequestBody(alt, APIKEY, { reqMethod: 'GET', reqPath: '/v1/messages' }) === alt);
  ok('no ctx path (warmer): untouched', p.prepareRequestBody(alt, APIKEY) === alt);
  const nonJson = Buffer.from('not json');
  ok('non-JSON body: untouched', p.prepareRequestBody(nonJson, APIKEY, { ...MSG }) === nonJson);
}

// ── e2e through createProxyServer (local fake upstream) ───────────────────
function startUpstream() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seen.push({ url: req.url, body: Buffer.concat(chunks).toString(), headers: { ...req.headers } });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, seen, port: srv.address().port })));
}
function makeAM(account) {
  return {
    accounts: [account], switchThreshold: 0.98,
    getAccountForSession: () => account, tryReserveInflight: () => true,
    ensureTokenFresh: async () => {}, updateQuota: () => {}, markRateLimited: () => {},
    noteSuccess: () => {}, noteAccountSuccess: () => {}, updateUsage: () => {}, getStatus: () => ({}),
    noteInflightStart: () => {}, noteInflightEnd: () => {}, allThrottledBackoff: () => 1,
    allHardCapped: () => false, hasUsableApikey: () => false,
  };
}
function post(port, path, payload) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json' } },
      res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', reject);
    r.end(JSON.stringify(payload));
  });
}
{
  console.log('\n--- e2e proxy ---');
  const up = await startUpstream();
  const account = { index: 0, name: 'pc-oauth', type: 'oauth', status: 'active', quota: {}, credential: 'pc-token' };
  const server = createProxyServer(makeAM(account), {
    upstream: `http://127.0.0.1:${up.port}`, proxy: {}, shapeClaudeCodeRequest: true, promptCacheTtl: '1h',
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const s1 = await post(port, '/v1/messages', body());
  const s2 = await post(port, '/v1/messages/count_tokens', body());
  const [m, ct] = up.seen;
  const mp = JSON.parse(m.body);
  ok('e2e: both reached upstream', s1 === 200 && s2 === 200 && up.seen.length === 2);
  // Shaped OAuth request: the vendor's first-party marks (5m ephemeral, 3 block
  // boundaries + top-level field) are what reaches upstream; promptCacheTtl
  // '1h' is deferred to the vendor (see header).
  ok('e2e /v1/messages: 3 vendor marks, 5m, + top-level field',
    collectMarks(mp).length === 3 &&
    collectMarks(mp).every(x => isDeepStrictEqual(x.cc, E5)) &&
    isDeepStrictEqual(mp.cache_control, E5));
  ok('e2e /v1/messages: content-length matches marked body', Number(m.headers['content-length'] ?? Buffer.byteLength(m.body)) === Buffer.byteLength(m.body));
  // count_tokens is shaped by the gateway like any OAuth request (pre-existing
  // behavior), so since vendor v3.0.1 it carries the vendor's marks too.
  ok('e2e count_tokens: vendor marks present (shaped like /v1/messages)', collectMarks(JSON.parse(ct.body)).length === 3);
  server.close();
  up.srv.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
