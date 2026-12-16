import { AccountManager } from '../src/account-manager.js';
import { buildManagerOpts } from '../src/cli/commands/server.js';

// Soonest-weekly-reset selection (selectionStrategy 'soonest-reset'): the picker,
// the sticky no-session path (getActiveAccount) and the warm-session rebind prefer
// the account whose 7d window resets first, among accounts with weekly headroom.
// Pace stays the fallback and the AccountManager constructor default. No network.
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log('  ok  ', name); } else { fail++; console.log('  FAIL', name); } };
const H = 3600 * 1000;
const acct = (name) => ({ name, type: 'oauth', accessToken: 'x', refreshToken: 'r', expiresAt: Date.now() + 1e9 });
const mk = (opts = { selectionStrategy: 'soonest-reset' }) =>
  new AccountManager([acct('A'), acct('B'), acct('C')], 0.98, opts);
// Quota snapshot on one account; resetH null = reset not observed yet.
const q = (am, i, { u7d = null, resetH = null } = {}) => {
  const a = am.accounts[i];
  a.quota.unified7d = u7d;
  a.quota.unified5h = 0.1;
  a.quota.unified7dReset = resetH == null ? null : Date.now() + resetH * H;
  a.quota.unifiedStatus = 'allowed';
};
const bind = (am, sid, i, idleMs = 0) => {
  const now = Date.now() - idleMs;
  am.sessionBindings.set(sid, { index: i, lastUsedAt: now, boundAt: now, firstSeenAt: now, requests: 0, inputTokens: 0, outputTokens: 0 });
};
// Capture console.log lines while fn runs.
const captureLog = (fn) => {
  const lines = []; const orig = console.log;
  console.log = (...a) => { lines.push(a.join(' ')); };
  try { return { result: fn(), lines }; } finally { console.log = orig; }
};
// Fixture for (1): A +100h util .3, B +150h util 0; C has no headroom.
const fx1 = (am, aUtil = 0.3) => { q(am, 0, { u7d: aUtil, resetH: 100 }); q(am, 1, { u7d: 0, resetH: 150 }); q(am, 2, { u7d: 0.99, resetH: 50 }); };

// ── (1) soonest reset wins; pace keeps its old result ─────────────────────────
{ const am = mk(); fx1(am);
  ok('(1) soonest-reset picks A (resets first, has headroom)', am._pickAccountForBinding().name === 'A');
  const pace = mk({ selectionStrategy: 'pace' }); fx1(pace);
  const dflt = mk({}); fx1(dflt);
  ok('(1) pace returns the same as a manager with no strategy opt',
     pace._pickAccountForBinding().name === dflt._pickAccountForBinding().name);
  ok('(1) constructor default stays pace', dflt.selectionStrategy === 'pace'); }
// Variant where pace and soonest-reset disagree (A far over its line).
{ const am = mk(); fx1(am, 0.5);
  ok('(1b) soonest-reset picks A even when A is ahead of its weekly line', am._pickAccountForBinding().name === 'A');
  const pace = mk({ selectionStrategy: 'pace' }); fx1(pace, 0.5);
  const dflt = mk({}); fx1(dflt, 0.5);
  const p = pace._pickAccountForBinding().name;
  ok('(1b) pace picks B (behind its line) and equals the no-opt manager', p === 'B' && p === dflt._pickAccountForBinding().name); }

// ── (2) soonest account without headroom is skipped ───────────────────────────
{ const am = mk();
  q(am, 0, { u7d: 0.97, resetH: 100 }); q(am, 1, { u7d: 0.3, resetH: 150 }); q(am, 2, { u7d: 0.99, resetH: 50 });
  ok('(2) A soonest but util .97 (no headroom) → B', am._pickAccountForBinding().name === 'B'); }

// ── (3) tier + load tie-break ─────────────────────────────────────────────────
{ const am = mk();
  q(am, 0, { u7d: 0.2, resetH: 10 }); q(am, 1, { u7d: 0.2, resetH: 10.5 }); q(am, 2, { u7d: 0.1, resetH: 150 });
  bind(am, 's1', 0); bind(am, 's2', 0);
  ok('(3) A +10h and B +10.5h share a tier; B has fewer warm sessions → B', am._pickAccountForBinding().name === 'B'); }
{ const am = mk();
  q(am, 0, { u7d: 0.2, resetH: 10 }); q(am, 1, { u7d: 0.2, resetH: 10.5 }); q(am, 2, { u7d: 0.1, resetH: 150 });
  bind(am, 's1', 2); bind(am, 's2', 2); bind(am, 's3', 2);
  am.accounts[0]._inflight = 3; am.accounts[1]._inflight = 1;
  ok('(3) same warm load → fewest in-flight inside the tier (B); C outside the tier', am._pickAccountForBinding().name === 'B'); }

// ── (4) no headroom anywhere → pace fallback, never null ──────────────────────
{ const am = mk();
  q(am, 0, { u7d: 0.99, resetH: 10 }); q(am, 1, { u7d: 0.99, resetH: 50 }); q(am, 2, { u7d: 0.99, resetH: 150 });
  const pace = mk({}); q(pace, 0, { u7d: 0.99, resetH: 10 }); q(pace, 1, { u7d: 0.99, resetH: 50 }); q(pace, 2, { u7d: 0.99, resetH: 150 });
  const pick = am._pickAccountForBinding();
  ok('(4) every account util .99 → non-null', !!pick);
  ok('(4) fallback equals the pace pick', pick && pick.name === pace._pickAccountForBinding().name); }

// ── (5) unknown reset sorts as a fresh week ───────────────────────────────────
{ const am = mk();
  q(am, 0, { u7d: 0.3, resetH: 100 }); q(am, 1, { u7d: 0.99, resetH: 10 }); q(am, 2, { u7d: 0.1, resetH: null });
  ok('(5) C with null reset vs A +100h → A', am._pickAccountForBinding().name === 'A'); }

// ── (6) premium filter applies before the tier ────────────────────────────────
{ const am = mk();
  q(am, 0, { u7d: 0.2, resetH: 20 }); q(am, 1, { u7d: 0.2, resetH: 100 }); q(am, 2, { u7d: 0.2, resetH: 150 });
  am.accounts[0]._premiumRejectedUntil = Date.now() + H;
  ok('(6) premium request skips premium-capped A (soonest) → B', am._pickAccountForBinding({ model: 'claude-fable-x' }).name === 'B');
  ok('(6) non-premium request still gets A', am._pickAccountForBinding({ model: 'claude-opus-4-8' }).name === 'A'); }

// ── (7) sticky no-session path ────────────────────────────────────────────────
const sticky = (am, aResetH, { bUtil = 0.3 } = {}) => {
  q(am, 0, { u7d: 0.2, resetH: aResetH }); q(am, 1, { u7d: bUtil, resetH: 150 }); q(am, 2, { u7d: 0.99, resetH: 5 });
  am.currentIndex = 1; am._didBootSelect = true;
};
{ const am = mk(); sticky(am, 20);
  const { result, lines } = captureLog(() => am.getActiveAccount());
  ok('(7) current B +150h, A usable +20h → getActiveAccount switches to A', result.name === 'A' && am.currentIndex === 0);
  ok('(7) switch log reads "(soonest weekly reset)"', lines.some(l => l.includes('account "A" (soonest weekly reset)'))); }
{ const am = mk(); sticky(am, 149.5);
  ok('(7) A +149.5h is inside the tie → stays on B', am.getActiveAccount().name === 'B'); }
{ const am = mk(); sticky(am, 149.5, { bUtil: 0.97 });
  ok('(7) current B lost headroom → switches to A even inside the tie', am.getActiveAccount().name === 'A'); }
{ const am = mk(); sticky(am, 20, { bUtil: 0.97 });
  q(am, 0, { u7d: 0.99, resetH: 20 });
  ok('(7) B lost headroom but nobody has headroom → stays on B', am.getActiveAccount().name === 'B'); }
{ const am = mk({}); sticky(am, 20);
  ok('(7) pace path keeps the sticky account (B)', am.getActiveAccount().name === 'B'); }
{ const am = mk(); q(am, 0, { u7d: 0.2, resetH: 150 }); q(am, 1, { u7d: 0.2, resetH: 100 }); q(am, 2, { u7d: 0.2, resetH: 20 });
  const { result, lines } = captureLog(() => am.getActiveAccount());
  ok('(7) first pick under soonest-reset → C with the soonest log',
     result.name === 'C' && lines.some(l => l.includes('account "C" (soonest weekly reset)'))); }

// ── (8) warm session rebind ───────────────────────────────────────────────────
const warmFx = (am, bUtil) => { q(am, 0, { u7d: 0.1, resetH: 20 }); q(am, 1, { u7d: bUtil, resetH: 150 }); q(am, 2, { u7d: 0.99, resetH: 5 }); bind(am, 'S1', 1); };
{ const am = mk(); warmFx(am, 0.5);
  ok('(8) warm session on B util .5 stays even when A resets sooner', am.getAccountForSession('S1').name === 'B'); }
{ const am = mk(); warmFx(am, 0.97);
  ok('(8) warm session on B util .97 (lost headroom) → rebinds to A', am.getAccountForSession('S1').name === 'A'
     && am.sessionBindings.get('S1').index === 0); }
{ const am = mk(); q(am, 0, { u7d: 0.99, resetH: 20 }); q(am, 1, { u7d: 0.99, resetH: 150 }); q(am, 2, { u7d: 0.99, resetH: 5 }); bind(am, 'S1', 1);
  ok('(8) every account util .99 → warm binding stays', am.getAccountForSession('S1').name === 'B'); }
{ const am = mk(); warmFx(am, 0.97);
  am.accounts[0].quota.premiumUtil = 0.3; am.accounts[2].quota.unified7d = 0.1; am.accounts[2].quota.premiumUtil = 0.3;
  ok('(8) only Fable-reserved accounts have headroom, non-premium request → warm binding stays',
     am.getAccountForSession('S1', { model: 'claude-opus-4-8' }).name === 'B'); }
{ const am = mk(); warmFx(am, 0.5);
  let calls = 0; const orig = am._pickAccountForBinding.bind(am);
  am._pickAccountForBinding = (o) => { calls++; return orig(o); };
  am.getAccountForSession('S1');
  ok('(8) bound account with headroom → the picker is not probed', calls === 0); }
{ const am = mk(); warmFx(am, 0.97);
  let calls = 0; const orig = am._pickAccountForBinding.bind(am);
  am._pickAccountForBinding = (o) => { calls++; return orig(o); };
  am.getAccountForSession('S1', { excludeIndexes: new Set([1]) });
  ok('(8) excluded bound account → the picker runs once (the rebind only)', calls === 1); }

// ── (9) server opts mapping wires selectionStrategy ───────────────────────────
{ const { opts, warning } = buildManagerOpts({});
  const am = new AccountManager([acct('A')], 0.98, opts);
  ok('(9) server opts for {} → selectionStrategy soonest-reset', am.selectionStrategy === 'soonest-reset' && warning === null); }
{ const { opts } = buildManagerOpts({ selectionStrategy: 'pace' });
  ok('(9) config selectionStrategy pace → pace', new AccountManager([acct('A')], 0.98, opts).selectionStrategy === 'pace'); }
{ const { opts, warning } = buildManagerOpts({ selectionStrategy: 'bogus' });
  ok('(9) unknown strategy → soonest-reset plus a warning', opts.selectionStrategy === 'soonest-reset' && typeof warning === 'string'); }
{ const { opts } = buildManagerOpts({});
  ok('(9) other opts keep their defaults', opts.weeklyTieSec === 3600 && opts.weeklyMinHeadroom === 0.05 && opts.paceTieBand === 0.10); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
