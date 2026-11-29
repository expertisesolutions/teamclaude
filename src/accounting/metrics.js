// accounting/metrics.js — Prometheus exposition for GET /teamclaude/metrics.
// Owns the per-(account, model, type) token counters and per-(account, model)
// response counters (in-memory, reset on restart; Prometheus handles the reset),
// and renders them plus per-account quota/state gauges in text format 0.0.4.
// Written by accounting/usage (recordTokens) and http/sse (recordResponse); read by
// http/admin. Reporting only: never consulted by admission or selection.
//   • covered by prometheus-metrics.test.

const PROCESS_START_SECONDS = Date.now() / 1000;

// Lowercase; strip a trailing [...] suffix and a trailing -YYYYMMDD; empty -> unknown.
export function normalizeModel(model) {
  if (!model) return 'unknown';
  const m = String(model).trim().toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');
  return m || 'unknown';
}

const TOKEN_TYPES = [
  ['input', 'input'],
  ['cacheCreate5m', 'cache_write_5m'],
  ['cacheCreate1h', 'cache_write_1h'],
  ['cacheRead', 'cache_read'],
  ['output', 'output'],
];

function bump(map, key, labels, n) {
  const cur = map.get(key);
  if (cur) cur.value += n;
  else map.set(key, { labels, value: n });
}

export function recordTokens(mgr, account, model, tokens) {
  if (!account) return;
  if (!mgr._tokenCounters) mgr._tokenCounters = new Map();
  const m = normalizeModel(model);
  for (const [field, type] of TOKEN_TYPES) {
    const n = tokens[field] || 0;
    if (n > 0) bump(mgr._tokenCounters, JSON.stringify([account.name, m, type]), { account: account.name, model: m, type }, n);
  }
}

export function recordResponse(mgr, account, model) {
  if (!account) return;
  if (!mgr._responseCounters) mgr._responseCounters = new Map();
  const m = normalizeModel(model);
  bump(mgr._responseCounters, JSON.stringify([account.name, m]), { account: account.name, model: m }, 1);
}

const escapeLabel = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

function sample(name, labels, value) {
  const keys = Object.keys(labels);
  const lbl = keys.length ? `{${keys.map(k => `${k}="${escapeLabel(labels[k])}"`).join(',')}}` : '';
  return `${name}${lbl} ${value}`;
}

const QUOTA_WINDOWS = [
  ['5h', 'unified5h', 'unified5hReset'],
  ['7d', 'unified7d', 'unified7dReset'],
  ['7d_oi', 'premiumUtil', 'premiumReset'],
];

export function renderPrometheus(mgr) {
  const cap = mgr.computeCapacity();
  const out = [];
  const family = (name, type, help, samples) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, value] of samples) out.push(sample(name, labels, value));
  };
  const counterSamples = (map) => [...(map?.values() || [])].map(c => [c.labels, c.value]);
  const perAccount = (fn) => mgr.accounts.map((a, i) => [{ account: a.name }, fn(a, cap.accounts[i])]);
  const quotaSamples = (pick) => {
    const s = [];
    for (const a of mgr.accounts) {
      for (const w of QUOTA_WINDOWS) {
        const v = pick(a.quota || {}, w);
        if (v != null) s.push([{ account: a.name, window: w[0] }, v]);
      }
    }
    return s;
  };

  family('teamclaude_tokens_total', 'counter', 'Tokens served per account, model and token type.',
    counterSamples(mgr._tokenCounters));
  family('teamclaude_responses_total', 'counter', 'Responses with usage per account and model.',
    counterSamples(mgr._responseCounters));
  family('teamclaude_account_utilization', 'gauge', 'Unified quota utilization 0..1 per window (absent when unknown).',
    quotaSamples((q, [, util]) => q[util] ?? null));
  family('teamclaude_account_reset_timestamp_seconds', 'gauge', 'Quota window reset time, unix seconds (absent when unknown).',
    quotaSamples((q, [, , reset]) => (q[reset] != null ? q[reset] / 1000 : null)));
  family('teamclaude_account_live', 'gauge', 'Account is live: not benched, not dead, not hard-capped.',
    perAccount((a, c) => (c.live ? 1 : 0)));
  family('teamclaude_account_benched', 'gauge', 'Account is benched by a rate limit.',
    perAccount((a, c) => (c.benched ? 1 : 0)));
  family('teamclaude_account_auth_error', 'gauge', 'Account OAuth refresh failed on an expired token.',
    perAccount((a) => (a.authError ? 1 : 0)));
  family('teamclaude_account_inflight', 'gauge', 'Requests in flight on the account.',
    perAccount((a, c) => c.inflight));
  family('teamclaude_account_unified_rejected', 'gauge', 'Unified status is rejected (base axis hard cap).',
    perAccount((a) => (mgr._atHardLimit(a) ? 1 : 0)));
  family('teamclaude_account_premium_capped', 'gauge', 'Premium (7d_oi) axis is capped.',
    perAccount((a, c) => (c.premium.capped ? 1 : 0)));
  family('teamclaude_account_status', 'gauge', 'Current account status (1 for the current status only).',
    mgr.accounts.map(a => [{ account: a.name, status: a.status ?? 'unknown' }, 1]));
  family('teamclaude_process_start_seconds', 'gauge', 'Proxy process start time, unix seconds.',
    [[{}, PROCESS_START_SECONDS]]);
  return out.join('\n') + '\n';
}
