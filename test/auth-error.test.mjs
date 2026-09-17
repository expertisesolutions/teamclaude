import { AccountManager } from '../src/account-manager.js';
import { DeckSnapshotSource } from '../src/deck-source.js';

// Deterministic tests for the authError observability contract.
// No network — in-memory accounts; authError is set/cleared by direct mutation
// (mirroring what ensureTokenFresh and updateAccountTokens do at runtime).
let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log('  ok  ', name); }
  else       { fail++; console.log('  FAIL', name); }
};

const mk = () => new AccountManager([
  { name: 'alice', type: 'oauth', accessToken: 'x', refreshToken: 'r', expiresAt: Date.now() + 1e9 },
  { name: 'bob',   type: 'oauth', accessToken: 'x', refreshToken: 'r', expiresAt: Date.now() + 1e9 },
  { name: 'carol', type: 'apikey', apiKey: 'sk-x' },
], 0.98, { backoffJitterSec: 0 });

// ── 1. getStatus() payload: authError defaults to false ───────────────────────
{
  const am = mk();
  const s = am.getStatus();
  ok('authError defaults false for all accounts',
    s.accounts.every(a => a.authError === false));
  ok('authError field is boolean (not undefined)',
    s.accounts.every(a => typeof a.authError === 'boolean'));
}

// ── 2. authError=true surfaces in getStatus() payload ─────────────────────────
{
  const am = mk();
  am.accounts[0].status = 'error';
  am.accounts[0].authError = true;
  const s = am.getStatus();
  ok('authError:true is exposed for the affected account',
    s.accounts[0].authError === true);
  ok('other accounts unaffected',
    s.accounts[1].authError === false && s.accounts[2].authError === false);
}

// ── 3. authError is distinct from a generic upstream error ────────────────────
{
  const am = mk();
  am.accounts[0].status = 'error';
  am.accounts[0].authError = true;   // invalid credential
  am.accounts[1].status = 'error';
  // accounts[1].authError remains false → generic upstream error

  const s = am.getStatus();
  ok('invalid-cred account has authError:true',  s.accounts[0].authError === true);
  ok('upstream-error account has authError:false', s.accounts[1].authError === false);
  ok('both have status:error', s.accounts[0].status === 'error' && s.accounts[1].status === 'error');
}

// ── 4. updateAccountTokens() clears authError ─────────────────────────────────
{
  const am = mk();
  am.accounts[0].status = 'error';
  am.accounts[0].authError = true;
  am.updateAccountTokens(0, { accessToken: 'new-token', expiresAt: Date.now() + 1e9 });
  const s = am.getStatus();
  ok('updateAccountTokens clears authError', s.accounts[0].authError === false);
  ok('updateAccountTokens restores status to active', s.accounts[0].status === 'active');
}

// ── 5. status payload contains no token or raw error fields ───────────────────
{
  const am = mk();
  am.accounts[0].authError = true;
  const s = am.getStatus();
  const a0 = s.accounts[0];
  ok('payload exposes no accessToken', !('credential' in a0) && !('accessToken' in a0));
  ok('payload exposes no refreshToken', !('refreshToken' in a0));
  ok('payload exposes no _lastError or error message field',
    !('_lastError' in a0) && !('errorMessage' in a0));
}

// ── 6. Deck snapshot round-trips authError through JSON ───────────────────────
{
  const am = mk();
  am.accounts[1].status = 'error';
  am.accounts[1].authError = true;
  const wire = JSON.parse(JSON.stringify(am.getDeckSnapshot()));
  ok('deck snapshot carries authError:true through JSON', wire.accounts[1].authError === true);
  ok('deck snapshot carries authError:false for clean accounts', wire.accounts[0].authError === false);

  const src = new DeckSnapshotSource(wire);
  ok('DeckSnapshotSource preserves authError on accounts', src.accounts[1].authError === true);
}

// ── 7. authError does NOT bleed from upstream-only error (forward.js path) ────
{
  const am = mk();
  // Simulate what forward.js does: sets status='error' but does NOT set authError
  am.accounts[0].status = 'error';
  // authError intentionally NOT set — forward.js only sets status
  const s = am.getStatus();
  ok('upstream error path: authError stays false', s.accounts[0].authError === false);
  ok('upstream error path: status is error',       s.accounts[0].status === 'error');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
