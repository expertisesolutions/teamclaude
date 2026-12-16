import { AccountManager } from '../src/account-manager.js';
import { WEEK_MS, weeklyResetKey, firstWeeklyTier, selectionStrategyFrom } from '../src/core/weekly.js';

// Weekly pool view (capacity.weekly) + soonest-reset helpers (core/weekly.js).
// capacity.weekly mirrors the non-premium picker set (live OAuth, Fable reservation
// with empty-set fallback, weekly headroom). No network — in-memory accounts.
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log('  ok  ', name); } else { fail++; console.log('  FAIL', name); } };
const H = 3600 * 1000;
const oauth = (name) => ({ name, type: 'oauth', accessToken: 'x', refreshToken: 'r', expiresAt: Date.now() + 1e9 });
const mk = (accts, opts = {}) => new AccountManager(accts, 0.98, { backoffJitterSec: 0, ...opts });
// Set the weekly quota snapshot on one account.
const q = (am, i, { u7d = null, resetInMs = 24 * H, status = 'allowed' } = {}) => {
  const a = am.accounts[i];
  a.quota.unified7d = u7d;
  a.quota.unified7dReset = resetInMs == null ? null : Date.now() + resetInMs;
  a.quota.unifiedStatus = status;
};

// (a) two live OAuth accounts — the soonest reset is the soonestAccount
{ const am = mk([oauth('soon'), oauth('late')]);
  q(am, 0, { u7d: 0.5, resetInMs: 10 * H });
  q(am, 1, { u7d: 0.2, resetInMs: 50 * H });
  const w = am.computeCapacity().weekly;
  ok('(a) soonestAccount is the +10h account', w.soonestAccount === 'soon');
  ok('(a) eligible == 2', w.eligible === 2);
  ok('(a) state == ok', w.state === 'ok');
  ok('(a) soonestResetMs == the +10h reset', w.soonestResetMs === am.accounts[0].quota.unified7dReset);
  ok('(a) utilization is the soonest account util', w.utilization === 0.5);
  ok('(a) minHeadroom reported (default 0.05)', w.minHeadroom === 0.05); }

// (b) util .97 is past 1 - minHeadroom → not eligible
{ const am = mk([oauth('full'), oauth('ok')]);
  q(am, 0, { u7d: 0.97, resetInMs: 5 * H });
  q(am, 1, { u7d: 0.3, resetInMs: 30 * H });
  const w = am.computeCapacity().weekly;
  ok('(b) util .97 is not eligible', w.eligible === 1 && w.soonestAccount === 'ok');
  ok('(b) eligibleAll also excludes it', w.eligibleAll === 1); }

// (c) benched account is excluded and not counted for state
{ const am = mk([oauth('benched'), oauth('ok')]);
  q(am, 0, { u7d: 0.1, resetInMs: null });               // null reset would make state unknown if counted
  am.accounts[0].status = 'throttled';
  am.accounts[0].rateLimitedUntil = Date.now() + 300 * 1000;
  q(am, 1, { u7d: 0.3, resetInMs: 30 * H });
  const w = am.computeCapacity().weekly;
  ok('(c) benched account excluded from eligible', w.eligible === 1 && w.soonestAccount === 'ok');
  ok('(c) benched account not counted for state', w.state === 'ok'); }

// (d) unifiedStatus rejected → excluded
{ const am = mk([oauth('rej'), oauth('ok')]);
  q(am, 0, { u7d: 0.1, resetInMs: 2 * H, status: 'rejected' });
  q(am, 1, { u7d: 0.3, resetInMs: 30 * H });
  const w = am.computeCapacity().weekly;
  ok('(d) rejected account excluded', w.eligible === 1 && w.soonestAccount === 'ok'); }

// (e) live account with a null reset → state unknown
{ const am = mk([oauth('unseen'), oauth('ok')]);
  q(am, 0, { u7d: null, resetInMs: null });
  q(am, 1, { u7d: 0.3, resetInMs: 30 * H });
  const w = am.computeCapacity().weekly;
  ok('(e) null reset on a live account → state unknown', w.state === 'unknown'); }

// (f) apikey account ignored
{ const am = mk([{ name: 'backup', type: 'apikey', apiKey: 'sk-x' }, oauth('ok')]);
  q(am, 1, { u7d: 0.3, resetInMs: 30 * H });
  const w = am.computeCapacity().weekly;
  ok('(f) apikey ignored (eligible counts OAuth only)', w.eligible === 1 && w.eligibleAll === 1);
  ok('(f) apikey null reset does not make state unknown', w.state === 'ok');
  ok('(f) soonestAccount is the OAuth account', w.soonestAccount === 'ok'); }

// (g) weeklyResetKey with a past reset → now + WEEK_MS
{ const now = Date.now();
  ok('(g) WEEK_MS is 7 days', WEEK_MS === 7 * 24 * 3600 * 1000);
  ok('(g) past reset → now + WEEK_MS', weeklyResetKey({ quota: { unified7dReset: now - 1000 } }, now) === now + WEEK_MS);
  ok('(g) null reset → now + WEEK_MS', weeklyResetKey({ quota: { unified7dReset: null } }, now) === now + WEEK_MS);
  ok('(g) future reset → itself', weeklyResetKey({ quota: { unified7dReset: now + H } }, now) === now + H);
  const am = mk([oauth('x')]);
  ok('(g) mgr._weeklyResetKey delegates', am._weeklyResetKey({ quota: { unified7dReset: null } }, now) === now + WEEK_MS); }

// (h) firstWeeklyTier: keys 0h, 0.9h, 1.8h with tie 1h → first two, input order
{ const now = Date.now();
  const acc = (name, h) => ({ name, quota: { unified7dReset: now + 1 + h * H } });
  const a0 = acc('t0', 0), a1 = acc('t09', 0.9), a2 = acc('t18', 1.8);
  const tier = firstWeeklyTier([a1, a2, a0], now, H);
  ok('(h) tier holds the 0h and 0.9h accounts in input order',
     tier.length === 2 && tier[0] === a1 && tier[1] === a0);
  ok('(h) empty input → []', Array.isArray(firstWeeklyTier([], now, H)) && firstWeeklyTier([], now, H).length === 0);
  const am = mk([oauth('x')], { weeklyTieSec: 3600 });
  ok('(h) mgr._firstWeeklyTier uses weeklyTieMs', am._firstWeeklyTier([a1, a2, a0], now).length === 2); }

// (i) selectionStrategyFrom
{ const d = selectionStrategyFrom({});
  ok('(i) {} → soonest-reset, no warning', d.strategy === 'soonest-reset' && !d.warning);
  const p = selectionStrategyFrom({ selectionStrategy: 'pace' });
  ok('(i) pace → pace', p.strategy === 'pace' && !p.warning);
  const s = selectionStrategyFrom({ selectionStrategy: 'soonest-reset' });
  ok('(i) soonest-reset → soonest-reset', s.strategy === 'soonest-reset' && !s.warning);
  const b = selectionStrategyFrom({ selectionStrategy: 'bogus' });
  ok('(i) bogus → soonest-reset with a warning', b.strategy === 'soonest-reset' && typeof b.warning === 'string' && b.warning.length > 0); }

// (j) Fable-reserved soonest account is NOT soonestAccount while a non-reserved one has headroom
{ const am = mk([oauth('fable'), oauth('plain')], { reserveFableHeadroom: true });
  q(am, 0, { u7d: 0.2, resetInMs: 2 * H });
  am.accounts[0].quota.premiumUtil = 0.3;                // Fable headroom → reserved
  q(am, 1, { u7d: 0.4, resetInMs: 40 * H });
  const w = am.computeCapacity().weekly;
  ok('(j) Fable-reserved soonest is skipped', w.soonestAccount === 'plain');
  ok('(j) eligible counts the non-reserved set only', w.eligible === 1 && w.eligibleAll === 2); }

// (k) only reserved accounts have headroom while non-reserved live accounts exist → eligible 0
{ const am = mk([oauth('fable'), oauth('full')], { reserveFableHeadroom: true });
  q(am, 0, { u7d: 0.2, resetInMs: 2 * H });
  am.accounts[0].quota.premiumUtil = 0.3;                // reserved, with weekly headroom
  q(am, 1, { u7d: 0.99, resetInMs: 40 * H });            // non-reserved, live, no weekly headroom
  const w = am.computeCapacity().weekly;
  ok('(k) eligible == 0 (picker set has no headroom)', w.eligible === 0);
  ok('(k) eligibleAll >= 1', w.eligibleAll >= 1);
  ok('(k) soonestAccount null when nothing eligible', w.soonestAccount === null && w.soonestResetMs === null); }

// getStatus reports selectionStrategy (constructor default pace)
{ const am = mk([oauth('x')]);
  ok('getStatus().selectionStrategy defaults to pace', am.getStatus().selectionStrategy === 'pace');
  ok('getStatus().capacity.weekly present', !!am.getStatus().capacity.weekly);
  const am2 = mk([oauth('x')], { selectionStrategy: 'soonest-reset', weeklyMinHeadroom: 0.1 });
  ok('constructor honours selectionStrategy + weeklyMinHeadroom',
     am2.getStatus().selectionStrategy === 'soonest-reset' && am2.weeklyMinHeadroom === 0.1);
  am2.accounts[0].quota.unified7d = 0.92;
  ok('_weeklyHeadroom uses weeklyMinHeadroom (0.92 > 0.90 → none)', am2._weeklyHeadroom(am2.accounts[0]) === false);
  am2.accounts[0].quota.unified7d = 0.9;
  ok('_weeklyHeadroom boundary (0.90 <= 0.90 → headroom)', am2._weeklyHeadroom(am2.accounts[0]) === true); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
