// core/weekly.js — soonest-weekly-reset helpers (pure): weekly headroom, the reset
// key used to order accounts, the first reset tier (G2 tiering) and the
// selectionStrategy config parser. Imports no other module. Only the manager
// (account-manager.js) imports it and exposes mgr._weekly* to the core modules;
// cli/commands/server.js imports selectionStrategyFrom directly.
//   • covered by weekly-capacity.test.

export const WEEK_MS = 7 * 24 * 3600 * 1000;

const STRATEGIES = new Set(['soonest-reset', 'pace']);

// Does this account still hold weekly headroom? apikey accounts have no weekly
// line → never. Unknown utilization (not yet observed) counts as headroom.
export function weeklyHeadroom(account, minHeadroom) {
  if (!account || account.type === 'apikey') return false;
  const used = account.quota?.unified7d;
  return used == null || used <= 1 - minHeadroom;
}

// Ordering key: the account's 7d reset when it is known and still ahead; else a
// fresh window (now + one week).
export function weeklyResetKey(account, now) {
  const reset = account?.quota?.unified7dReset;
  return reset != null && reset > now ? reset : now + WEEK_MS;
}

// The first tier: R = the earliest reset key; every account whose key is within
// R + tieMs, in input order. [] for empty input.
export function firstWeeklyTier(accounts, now, tieMs) {
  if (!accounts || accounts.length === 0) return [];
  const keys = accounts.map(a => weeklyResetKey(a, now));
  const r = Math.min(...keys);
  return accounts.filter((_, i) => keys[i] <= r + tieMs);
}

// Parse config.selectionStrategy. Missing → 'soonest-reset'. An unknown value also
// falls back to 'soonest-reset' and returns a warning for the caller to log.
export function selectionStrategyFrom(config) {
  const v = config?.selectionStrategy;
  if (v == null) return { strategy: 'soonest-reset', warning: null };
  if (STRATEGIES.has(v)) return { strategy: v, warning: null };
  return {
    strategy: 'soonest-reset',
    warning: `unknown selectionStrategy ${JSON.stringify(v)}; using "soonest-reset" (valid: "soonest-reset", "pace")`,
  };
}
