// http/forward.js — the request-forwarding path: account selection → dispatch →
// upstream, the 429/5xx failover loop, and the all-throttled HOLD loop.
// Owns:
//   • forwardRequest — select (session cache-affinity), atomic in-flight reserve,
//     build the upstream request, relay the response, and fail over on 429 /
//     retry on 5xx / hold when the whole pool is throttled.
//   • relayRaw — header-rewriting-free passthrough (the /v1/oauth/token relay).
//   • holdForThrottle + sendAllThrottled429 — the all-throttled HOLD LOOP. The
//     DECISION is pure in core/hold-policy.js; the loop lives HERE because it
//     reads/writes the live req/res and recurses into forwardRequest — the
//     forward↔hold cycle must stay inside one module for the core-imports-nothing-
//     from-http rule to hold.
//   • configureForward — resolve the HOLD knobs from config once at startup.
//   covered by: test/all-throttled-hold.test.mjs (HOLD loop, failover, apikey gate),
//   test/session-routing.test.mjs + test/selection.test.mjs (selection the forward
//   path drives via the AccountManager facade).

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decideHold } from '../core/hold-policy.js';
import { streamResponse, extractUsageFromBody } from './sse.js';
import { parseRequestModel, parseAdvisorModel, parseRequestEffort } from '../model.js';
import { resolveProvider } from '../providers/provider.js';
import '../providers/anthropic.js'; // self-registers the default 'anthropic' adapter

const HOP_BY_HOP_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding',
  'te', 'trailer', 'upgrade', 'proxy-authorization', 'proxy-authenticate',
]);

// D1DX patch (D-1741): all-throttled HOLD-and-wait config. Set once by
// configureForward (called from createProxyServer) from config; defaults cover
// configs predating the keys.
// D1DX (D-2420): apikeyDeadlineSec/apikeyLeadSec gate the paid-key last resort.
let HOLD = { budgetSec: 1800, pollSec: 5, apikeyDeadlineSec: 300, apikeyLeadSec: 1 };

// Gateway config knobs — set once by configureForward at startup.
// serverErrorRetryBudgetSec: total time budget for 5xx exponential backoff (0 = immediate fast-fail).
// upstreamRequestTimeoutSec: per-fetch timeout via AbortSignal (0 = disabled).
// shutdownDrainTimeoutSec: maximum time shutdown waits for in-flight requests to complete.
let OVERLOAD_BUDGET_MS     = 60 * 60 * 1000; // default 1 hour
let UPSTREAM_TIMEOUT_MS    = 0;              // default: no per-request timeout
let SHUTDOWN_DRAIN_MS      = 30_000;         // default 30 s

// Shutdown signal: aborted by signalShutdown() when the process is shutting down.
// The Set tracks per-request controllers so signalShutdown() can abort them all.
let _shutdownController    = new AbortController();
const _activeControllers   = new Set();

export function signalShutdown() {
  _shutdownController.abort();
  for (const c of _activeControllers) c.abort();
  _activeControllers.clear();
}

export function resetShutdownSignal() {
  _shutdownController = new AbortController();
  _activeControllers.clear();
}

export { SHUTDOWN_DRAIN_MS };

function sleepWithAbort(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

// D1DX patch (D-1741): resolve the all-throttled hold knobs once, at server
// construction. createProxyServer calls this before the listener is created.
export function configureForward(config) {
  HOLD = {
    budgetSec: Number.isFinite(config.allThrottledHoldBudgetSec) ? config.allThrottledHoldBudgetSec : 1800,
    pollSec:   Number.isFinite(config.holdPollSec) ? config.holdPollSec : 5,
    // D1DX (D-2420): paid-key last resort. Hold/poll for an OAuth account up to
    // apikeyDeadlineSec, then fire the apikey apikeyLeadSec before that.
    // IMPORTANT — a held request sends NO response headers, so Claude Code's
    // CLAUDE_CODE_CONNECT_TIMEOUT_MS (default 60s) aborts+retries it well before
    // 290s. This 290s default ASSUMES the box raised CLAUDE_CODE_CONNECT_TIMEOUT_MS
    // (box-env.sh sets 660000) so the hold can run that long AND the key's own
    // response still arrives inside the window. On a deploy WITHOUT that raise, set
    // apikeyFallbackDeadlineSec ≤ ~45 so the key fires before the 60s client abort.
    apikeyDeadlineSec: Number.isFinite(config.apikeyFallbackDeadlineSec) ? config.apikeyFallbackDeadlineSec : 290,
    apikeyLeadSec:     Number.isFinite(config.apikeyLastResortLeadSec) ? config.apikeyLastResortLeadSec : 1,
  };
  OVERLOAD_BUDGET_MS  = (Number.isFinite(config.serverErrorRetryBudgetSec) && config.serverErrorRetryBudgetSec >= 0)
    ? config.serverErrorRetryBudgetSec * 1000 : 60 * 60 * 1000;
  UPSTREAM_TIMEOUT_MS = (Number.isFinite(config.upstreamRequestTimeoutSec) && config.upstreamRequestTimeoutSec > 0)
    ? config.upstreamRequestTimeoutSec * 1000 : 0;
  SHUTDOWN_DRAIN_MS   = (Number.isFinite(config.shutdownDrainTimeoutSec) && config.shutdownDrainTimeoutSec >= 0)
    ? config.shutdownDrainTimeoutSec * 1000 : 30_000;
}

// #83 (d723417): paths bound to the CLIENT's own claude.ai identity, not a pooled
// account. forwardRequest rewrites Authorization to the rotated account token,
// which 403s these — so relay them with the client's OWN credential instead:
//   • /v1/code/*            Remote Control (teleoperated Claude Code) worker stream
//   • /api/oauth/files/*    attachment DOWNLOAD (images on a message → 403 = the
//                           image is silently dropped, message arrives text-only)
//   • /api/oauth/file_upload attachment UPLOAD
const CLIENT_CREDENTIAL_PATHS = ['/v1/code/', '/api/oauth/files/', '/api/oauth/file_upload'];

export function isClientCredentialPath(url) {
  return typeof url === 'string' && CLIENT_CREDENTIAL_PATHS.some(p => url.startsWith(p));
}

/**
 * #83 (d723417): client-credential passthrough. Forward the request with the
 * client's OWN Authorization untouched — no account selection, no auth rewrite.
 * STREAMED, never buffered/.text(): the Remote Control channel is a long-lived
 * event stream and attachment bodies are binary (.text() would corrupt them).
 */
export async function relayStream(req, res, upstream) {
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lk = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lk)) continue;
    if (lk === 'x-api-key') continue;        // the PROXY key — not an upstream credential
    // Strip accept-encoding: Node fetch auto-decompresses, which would mismatch
    // the Content-Encoding we'd otherwise forward to the client.
    if (lk === 'accept-encoding') continue;
    headers[key] = value;                     // the client's own Authorization is preserved
  }

  const bodyChunks = [];
  for await (const chunk of req) bodyChunks.push(chunk);
  const body = Buffer.concat(bodyChunks);

  try {
    const upstreamRes = await fetch(`${upstream}${req.url}`, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : (body.length ? body : undefined),
      redirect: 'manual',
    });

    const responseHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (key === 'transfer-encoding' || key === 'connection') continue;
      // fetch may auto-decompress — drop the now-inaccurate length/encoding.
      if (key === 'content-encoding' || key === 'content-length') continue;
      responseHeaders[key] = value;
    }
    res.writeHead(upstreamRes.status, responseHeaders);

    if (!upstreamRes.body) { res.end(); return; }

    // Stream the body through chunk-by-chunk (backpressure-aware, client-disconnect
    // safe). Binary-preserving — no text decode.
    const reader = upstreamRes.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (res.destroyed) break;
        const ok = res.write(Buffer.from(value));
        if (!ok) {
          await new Promise(resolve => { res.once('drain', resolve); res.once('close', resolve); });
          if (res.destroyed) break;
        }
      }
    } finally {
      reader.cancel().catch(() => {});
      if (!res.writableEnded) res.end();
    }
  } catch (err) {
    console.error('[TeamClaude] Client-credential relay error:', err.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Upstream unreachable' } }));
    }
  }
}

/**
 * Relay a request to upstream with no header rewriting — pure passthrough.
 */
export async function relayRaw(req, res, upstream) {
  const bodyChunks = [];
  for await (const chunk of req) bodyChunks.push(chunk);
  const body = Buffer.concat(bodyChunks);

  try {
    const upstreamRes = await fetch(`${upstream}${req.url}`, {
      method: req.method,
      headers: {
        'content-type': req.headers['content-type'] || 'application/json',
        'accept': req.headers['accept'] || 'application/json',
        'user-agent': req.headers['user-agent'] || 'node',
      },
      body: body.length > 0 ? body : undefined,
    });

    const responseBody = await upstreamRes.text();
    const responseHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (key === 'transfer-encoding' || key === 'connection') continue;
      responseHeaders[key] = value;
    }
    res.writeHead(upstreamRes.status, responseHeaders);
    res.end(responseBody);
  } catch (err) {
    console.error('[TeamClaude] Raw relay error:', err.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Upstream unreachable' } }));
    }
  }
}


function logTimestamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

async function writeRequestLog(logDir, reqId, sections) {
  if (!logDir) return;
  const ts = logTimestamp();
  const filename = `${ts}_${String(reqId).padStart(5, '0')}.log`;
  try {
    await writeFile(join(logDir, filename), sections.join('\n\n'), 'utf-8');
  } catch (err) {
    console.error(`[TeamClaude] Failed to write log: ${err.message}`);
  }
}

function formatHeaders(headers) {
  if (headers.entries) {
    return [...headers.entries()].map(([k, v]) => `  ${k}: ${v}`).join('\n');
  }
  return Object.entries(headers).map(([k, v]) => `  ${k}: ${v}`).join('\n');
}

function nonRetryableResponse(upstreamRes, body) {
  const headers = {};
  for (const [key, value] of upstreamRes.headers.entries()) {
    if (HOP_BY_HOP_HEADERS.has(key)) continue;
    if (key === 'content-encoding' || key === 'content-length') continue;
    headers[key] = value;
  }
  return { status: upstreamRes.status, headers, body };
}

function isOAuthOrgNotAllowed(body) {
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    return parsed?.error?.details?.error_code === 'oauth_not_allowed_for_organization';
  } catch {
    return false;
  }
}

function sendNonRetryableResponse(res, response) {
  if (res.destroyed || res.headersSent || res.writableEnded) return;
  res.writeHead(response.status, response.headers);
  res.end(response.body);
}

export async function forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir) {
  const maxRetries = accountManager.accounts.length;

  // Per-round exclusion set: which accounts already failed IN THIS failover
  // chain (retryCount 0 → maxRetries), so a same-round retry never re-picks an
  // account that just 429'd us — a header-less 429 doesn't bench the account
  // (core/bench.js is reactive-only), so without this the session's warm
  // binding would keep re-selecting it every retry, burning all maxRetries
  // attempts on the one bad account while the rest of the pool sits idle.
  // Reset at the start of every fresh round (retryCount === 0): both the very
  // first attempt and each holdForThrottle re-entry, so a wait genuinely gives
  // a previously-excluded account another chance.
  if (retryCount === 0) {
    ctx.excludedAccountIndexes = new Set();
    ctx.nonRetryable429 = null;
    ctx.oauthOrgForbidden = null;
    ctx.retryable429Seen = false;
    // Per-request AbortController: disconnect OR upstreamRequestTimeoutSec OR shutdown.
    // Shared across the retry chain (ctx persists retries); only created once.
    ctx._abortController = new AbortController();
    _activeControllers.add(ctx._abortController);
    req.once('close', () => ctx._abortController.abort());
    // http/server.js fully buffers the request body (`for await ... of req`)
    // BEFORE calling forwardRequest, so by the time the `req.once('close')` above
    // is registered the IncomingMessage has already ended and been destroyed —
    // its 'close' fired at body-end and the listener never catches a LATER client
    // disconnect. `res` 'close' is the reliable "client went away before we
    // answered" signal (verified on Node 22: on an abortive disconnect only res/
    // socket 'close' fire, never a second req 'close'). Guard on writableEnded so
    // a normal completion is a no-op; a premature close aborts the upstream fetch,
    // backoff/hold sleeps and SSE reads and releases the in-flight slot at once.
    res.once('close', () => { if (!res.writableEnded) ctx._abortController.abort(); });
    ctx._abortController.signal.addEventListener('abort',
      () => _activeControllers.delete(ctx._abortController), { once: true });
    if (UPSTREAM_TIMEOUT_MS > 0) {
      const timer = setTimeout(() => ctx._abortController.abort(), UPSTREAM_TIMEOUT_MS);
      ctx._abortController.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    }
  }

  // Select account — per-session cache-affinity routing (D-1728). The
  // x-claude-code-session-id header is stable per Claude Code session; a warm
  // session sticks to its bound account, switching only on a blocker, after
  // the cache window lapses, or when excluded for this round (see above). No
  // header (warmer / health / non-CC) → global getActiveAccount() fallback
  // (unchanged behavior).
  const sessionId = req.headers['x-claude-code-session-id'] || null;
  ctx.inboundSessionId = sessionId; // forwarded via prepareRequestHeaders so the shape hook can read it
  // DL-3105: streaming, byte-exact parse of the outbound body (model.js) — replaces
  // the whole-body JSON.parse. reqModel = the executor (top-level `model`); advisorModel
  // = a model nested in the advisor tool (Claude Code's advisor tool, DL-2841), which
  // spends its own quota tier and so must steer selection too. Effort is data-only for
  // the Deck tag (DL-2785). Never mistakes a `"model"` in conversation text for the
  // real field; an unparseable body → all null → treated non-premium.
  let reqModel = null, advisorModel = null, reqEffort = null;
  if (body && body.length) {
    reqModel = parseRequestModel(body);
    advisorModel = parseAdvisorModel(body);
    reqEffort = parseRequestEffort(body);
  }
  ctx.reqModel = reqModel;         // Q1: the hold loop consults allHardCapped(model, advisor)
  ctx.advisorModel = advisorModel; // DL-2841: premium skip must see the advisor model too
  ctx.reqEffort = reqEffort;       // DL-2785: data only (Activity tag), never admission
  // D1DX (D-2420): the apikey is admitted only once the hold loop has set
  // ctx.allowApikey (max wait elapsed, or pool hard-capped). Normal binds keep it
  // gated so an all-OAuth-throttled pool returns null → HOLD, not the paid key.
  const account = accountManager.getAccountForSession(sessionId, { allowApikey: ctx.allowApikey === true, model: reqModel, advisorModel, excludeIndexes: ctx.excludedAccountIndexes });
  if (!account) {
    // Header-less non-retryable 429s do not bench accounts, but the same-round
    // exclusion set still makes selection return null after each account was
    // tried once. Return the last explicit upstream error before entering HOLD.
    if (ctx.nonRetryable429 && !ctx.retryable429Seen) {
      return sendNonRetryableResponse(res, ctx.nonRetryable429);
    }
    if (ctx.oauthOrgForbidden) {
      return sendNonRetryableResponse(res, ctx.oauthOrgForbidden);
    }
    // D1DX patch (D-1741): all accounts throttled at selection time — HOLD the
    // inference request and poll for one to free up, instead of returning a 429
    // that aborts the agent. (Was: immediate 429 with a real-reset-aware
    // retry-after — that path still fires as the last-resort give-up below.)
    return holdForThrottle(req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir);
  }

  // DL-2226: atomic in-flight reserve. tryReserveInflight checks maxInflightPerAccount
  // AND reserves the slot in one synchronous step, so a concurrent burst can't all
  // clear the cap while _inflight is still 0 — the rest HOLD here for a slot
  // (cache-affinity preserved, no rebind). _pickAccountForBinding pre-filters at-cap
  // accounts from NEW binds; this is the dispatch-time gate the bind-time filter's
  // TOCTOU would otherwise let a recovery herd slip through.
  let reserved = accountManager.tryReserveInflight(account.index);
  if (!reserved) {
    const SLOT_POLL_MS = 200, SLOT_BUDGET_MS = 5000;
    let waited = 0;
    while (!reserved && waited < SLOT_BUDGET_MS && !res.destroyed) {
      const step = SLOT_POLL_MS + Math.floor(Math.random() * SLOT_POLL_MS); // anti-herd jitter
      await new Promise(r => setTimeout(r, step));
      waited += step;
      reserved = accountManager.tryReserveInflight(account.index);
    }
    if (res.destroyed) { if (reserved) accountManager.noteInflightEnd(account.index); return; }
    if (!reserved) {
      // Budget exhausted and still no slot — never refuse. Reserve unconditionally and
      // dispatch; a resulting header-less 429 just fails over (reactive-only, no bench),
      // and by 5s an in-flight slot has almost certainly freed anyway.
      accountManager.noteInflightStart(account.index);
      reserved = true;
    }
  }

  // Track which account handles this request
  ctx.account = account.name;
  hooks.onRequestRouted?.(reqId, { account: account.name, model: reqModel, effort: reqEffort });

  // In-flight slot already reserved above (atomically via tryReserveInflight, or the
  // never-refuse fallback). Released by the dispatch try/finally below, or explicitly
  // on each early exit between here and it (token-refresh throw / token-error failover).

  // Refresh OAuth token if needed
  try {
    await accountManager.ensureTokenFresh(account.index);
  } catch (err) {
    accountManager.noteInflightEnd(account.index); // release on a refresh failure, then propagate
    throw err;
  }
  if (account.status === 'error' && retryCount < maxRetries) {
    accountManager.noteInflightEnd(account.index); // release before the failover re-selects + re-reserves
    ctx.excludedAccountIndexes.add(account.index);
    return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
  }

  // Build upstream request headers. Strip the inbound proxy `x-api-key` and the
  // hop-by-hop / accept-encoding headers (Node fetch auto-decompresses, which
  // would mismatch the Content-Encoding we forward). The provider adapter sets the
  // UPSTREAM credential below.
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lk = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lk)) continue;
    if (lk === 'x-api-key') continue;
    if (lk === 'accept-encoding') continue;
    headers[key] = value;
  }

  // Provider seam (architecture-v3 §7): the adapter owns ALL upstream SHAPE — the
  // credential + OAuth-beta injection, the base URL (honoring the D-2655 per-account
  // override), and the outbound model map. Policy (selection/failover/hold) already
  // ran in core; an adapter only describes its upstream, it never softens a gate.
  const provider = resolveProvider(account);
  provider.prepareRequestHeaders(headers, account, ctx); // §7b: first-party header fingerprint; MUST run before applyAuth
  provider.applyAuth(account, headers);                  // always runs LAST — pooled OAuth Bearer wins

  // mapModel: resolve the outbound model for this account. null = this account is
  // NOT a route for reqModel — the no-alternative signal (§5 / DL-2536). Unreachable
  // today (no live account declares a modelMap); when a future modelMap omits a
  // family the client gets an honest 429, never a silent cross-model substitution.
  let outBody = body;
  const mapped = provider.mapModel(reqModel, account);
  if (mapped === null) {
    accountManager.noteInflightEnd(account.index); // release the reserved slot
    return sendNoRoute429(res, accountManager, ctx, reqModel);
  }
  // Rewrite the outbound body only when the mapping changes the model or pins a
  // provider — a no-op on the default path, byte-for-byte the D-2655 rewrite on the
  // apikey leg (parsed.model + optional provider pin; drop the stale content-length).
  if (body.length > 0 && (mapped.model !== reqModel || mapped.provider != null)) {
    try {
      const parsed = JSON.parse(body.toString());
      parsed.model = mapped.model;
      if (mapped.provider != null) parsed.provider = mapped.provider;
      outBody = Buffer.from(JSON.stringify(parsed));
      for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === 'content-length') delete headers[k];
      }
    } catch { /* non-JSON body — forward unchanged */ }
  }
  ctx.reqMethod = req.method; // prompt-cache gate: POST /v1/messages only
  ctx.reqPath = req.url;
  outBody = provider.prepareRequestBody(outBody, account, ctx); // §7b: billing entry + mcp_ prefix after mapModel rewrite
  if (outBody !== body) {
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === 'content-length') delete headers[k];
    }
  }

  const upstreamUrl = `${provider.baseUrl(account)}${req.url}`;
  const method = req.method;

  // Build log sections
  const logSections = [];
  if (logDir) {
    const safeHeaders = { ...headers };
    // Mask credentials in logs
    if (safeHeaders['x-api-key']) {
      safeHeaders['x-api-key'] = safeHeaders['x-api-key'].slice(0, 15) + '...';
    }
    if (safeHeaders['authorization']) {
      safeHeaders['authorization'] = safeHeaders['authorization'].slice(0, 20) + '...';
    }
    logSections.push(
      `=== REQUEST (account: ${account.name}, retry: ${retryCount}) ===\n${method} ${upstreamUrl}\n${formatHeaders(safeHeaders)}`,
    );
    if (body.length > 0) {
      try {
        logSections.push(`=== REQUEST BODY ===\n${JSON.stringify(JSON.parse(body.toString()), null, 2)}`);
      } catch {
        logSections.push(`=== REQUEST BODY (${body.length} bytes) ===\n${body.toString().slice(0, 4096)}`);
      }
    }
  }

  // D1DX patch (D-1903 + D-2226): the in-flight slot was reserved synchronously
  // at selection above (D-2226). This try/finally is its release scope for the
  // dispatch path — the finally below releases on every exit (success, terminal
  // error, or a failover/hold/retry recursion). Recursion stays balanced: a
  // recursive forwardRequest() reserves its OWN slot synchronously, and this
  // invocation's finally fires the moment that recursive call yields at its first
  // `await`, so the count never accumulates across the retry chain.
  try {
    let upstreamRes = await fetch(upstreamUrl, {
      method,
      headers,
      body: ['GET', 'HEAD'].includes(method) ? undefined : outBody,
      signal: ctx._abortController?.signal,
      redirect: 'manual',
    });

    // Extract this upstream's rate-limit headers via the adapter (§7 parseQuota).
    accountManager.updateQuota(account.index, provider.parseQuota(upstreamRes.headers));

    // --- D1DX patch (D-1642): 429 → immediate failover (upstream PR #13).
    // A 429 means this account is rate-limited or out of quota. Mark it
    // unavailable for the retry-after window and immediately fail over to the
    // next available account, rather than holding the client connection open
    // waiting on a dead account (for quota exhaustion retry-after can be hours).
    // Once every account is throttled, getActiveAccount() returns null on the
    // next pass and the client gets a 429 with a proper retry-after to back off.
    if (upstreamRes.status === 429) {
      // D1DX patch (D-1705 S1): the adapter classifies the explicit signal — the
      // server retry-after as-is (null when absent) so markRateLimited derives the
      // real window from the unified resets instead of a blind 60s (§7 reactive-only).
      const { retryAfterSec: headerRetryAfter } = provider.classifyRateLimit(upstreamRes);
      const shouldRetry = upstreamRes.headers.get('x-should-retry') !== 'false';
      if (shouldRetry) {
        ctx.retryable429Seen = true;
        await upstreamRes.body?.cancel();
      } else {
        const responseBody = Buffer.from(await upstreamRes.arrayBuffer());
        // The most recently attempted account is the best error to surface: it
        // reflects the final route tried after session-affinity failover.
        ctx.nonRetryable429 = nonRetryableResponse(upstreamRes, responseBody);
      }
      accountManager.markRateLimited(account.index, headerRetryAfter);

      if (logDir) {
        logSections.push(`=== RESPONSE 429 — "${account.name}" rate-limited (retry-after header: ${headerRetryAfter ?? 'none'}), failing over ===\n${formatHeaders(upstreamRes.headers)}`);
      }
      console.log(`[TeamClaude] 429 on "${account.name}" — rate-limited (header: ${headerRetryAfter ?? 'none'}, retryable: ${shouldRetry}), failing over`);
      ctx.excludedAccountIndexes.add(account.index);

      if (retryCount < maxRetries && !res.headersSent) {
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
      }

      // D1DX patch (D-1741): every account 429'd this failover pass — HOLD the
      // inference request and poll, instead of returning a 429 that aborts the
      // agent. Under heavy parallel load this is almost always a cluster of
      // transient header-less 429s that clear in ~60-140s.
      if (logDir) writeRequestLog(logDir, reqId, logSections);
      return holdForThrottle(req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir);
    }
    // --- end D1DX 429 patch ---

    if (upstreamRes.status === 403) {
      const responseBody = Buffer.from(await upstreamRes.clone().arrayBuffer());
      if (isOAuthOrgNotAllowed(responseBody)) {
        account.status = 'error';
        ctx.oauthOrgForbidden = nonRetryableResponse(upstreamRes, responseBody);
        ctx.excludedAccountIndexes.add(account.index);
        await upstreamRes.body?.cancel();
        console.log(`[TeamClaude] OAuth organization denied for "${account.name}" — marking error and failing over`);
        if (logDir) {
          logSections.push(`=== RESPONSE 403 — "${account.name}" OAuth organization denied, failing over ===\n${formatHeaders(upstreamRes.headers)}`);
        }
        if (retryCount < maxRetries && !res.headersSent) {
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
        }
        if (logDir) writeRequestLog(logDir, reqId, logSections);
        return sendNonRetryableResponse(res, ctx.oauthOrgForbidden);
      }
    }

    // --- D1DX patch (D-1642 + D-1647): server-side 5xx → hold-and-backoff.
    // 529/500/502/503 are transient, (mostly) global Anthropic server-side
    // errors, NOT account-specific — switching accounts does not help. Hold the
    // client connection and retry the SAME account with exponential backoff
    // (capped 60s/wait) for up to ~1h cumulative, then return the upstream
    // status so the client can give up cleanly. retryCount is left untouched —
    // these retries must not consume the account-failover budget used by the
    // 429 path above. D-1647: 500/502/503 folded in alongside 529 per operator
    // decision (uniform server-error handling; volume is low — §3). Client
    // disconnect / headersSent ends the loop early.
    if ([500, 502, 503, 529].includes(upstreamRes.status)) {
      const serverStatus = upstreamRes.status;
      await upstreamRes.body?.cancel();
      if (ctx.overloadStart == null) ctx.overloadStart = Date.now();
      ctx.overloadAttempts = (ctx.overloadAttempts || 0) + 1;
      const elapsed = Date.now() - ctx.overloadStart;
      // exponential backoff: 1s, 2s, 4s, ... capped at 60s/wait
      const backoff = Math.min(60000, 1000 * 2 ** Math.min(ctx.overloadAttempts - 1, 6));

      if (elapsed + backoff < OVERLOAD_BUDGET_MS && !res.headersSent && !res.destroyed) {
        if (logDir) {
          logSections.push(`=== RESPONSE ${serverStatus} — server error, retry ${ctx.overloadAttempts} after ${backoff}ms (elapsed ${Math.round(elapsed / 1000)}s) ===\n${formatHeaders(upstreamRes.headers)}`);
        }
        const budgetSec = Math.round(OVERLOAD_BUDGET_MS / 1000);
        console.log(`[TeamClaude] ${serverStatus} server error on "${account.name}" — retry ${ctx.overloadAttempts} in ${Math.round(backoff / 1000)}s (elapsed ${Math.round(elapsed / 1000)}s/${budgetSec}s)`);
        await sleepWithAbort(backoff, ctx._abortController?.signal);
        if (ctx._abortController?.signal?.aborted || res.destroyed) return;
        return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir);
      }

      // Budget exhausted (or client gone) — return the upstream status to the client.
      ctx.status = serverStatus;
      console.log(`[TeamClaude] ${serverStatus} server error on "${account.name}" — giving up after ${Math.round(elapsed / 1000)}s, returning ${serverStatus}`);
      if (logDir) {
        logSections.push(`=== RESPONSE ${serverStatus} — server-error budget exhausted after ${Math.round(elapsed / 1000)}s ===\n${formatHeaders(upstreamRes.headers)}`);
        writeRequestLog(logDir, reqId, logSections);
      }
      if (!res.headersSent) {
        res.writeHead(serverStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: {
            type: 'overloaded_error',
            message: `Upstream server error (${serverStatus}) — retried with backoff for ~1h before giving up.`,
          },
        }));
      }
      return;
    }
    // --- end D1DX 5xx backoff patch ---

    // A genuine success marks the account proven (opens its in-flight cap) and
    // recalibrates its success-taught 5h cap (reporting only).
    if (upstreamRes.status < 400) {
      accountManager.noteSuccess();
      accountManager.noteAccountSuccess(account.index);
    }
    // §7b: wrap the response body to strip mcp_ tool-name prefixes from the SSE stream.
    // Called AFTER 429/5xx branches (error responses are never re-shaped) and BEFORE
    // the streaming/buffered consumption below. No-op unless shapeClaudeCodeRequest + oauth.
    upstreamRes = provider.transformResponse(upstreamRes, account, ctx) || upstreamRes;

    // Log response headers
    if (logDir) {
      logSections.push(`=== RESPONSE ${upstreamRes.status} ===\n${formatHeaders(upstreamRes.headers)}`);
    }

    ctx.status = upstreamRes.status;

    // Build response headers (skip hop-by-hop and encoding headers)
    const responseHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (key === 'transfer-encoding' || key === 'connection') continue;
      // Strip content-encoding/content-length since fetch may auto-decompress
      if (key === 'content-encoding' || key === 'content-length') continue;
      responseHeaders[key] = value;
    }

    res.writeHead(upstreamRes.status, responseHeaders);

    if (!upstreamRes.body) {
      if (logDir) {
        logSections.push(`=== RESPONSE BODY ===\n(empty)`);
        writeRequestLog(logDir, reqId, logSections);
      }
      res.end();
      return;
    }

    const isStreaming = (upstreamRes.headers.get('content-type') || '').includes('text/event-stream');

    if (isStreaming) {
      const streamLog = logDir ? [] : null;
      await streamResponse(upstreamRes.body, res, account.index, accountManager, streamLog, sessionId, provider);
      if (logDir) {
        logSections.push(`=== RESPONSE BODY (streamed) ===\n${streamLog.join('')}`);
        writeRequestLog(logDir, reqId, logSections);
      }
    } else {
      const buf = Buffer.from(await upstreamRes.arrayBuffer());
      extractUsageFromBody(buf, account.index, accountManager, sessionId, provider);
      if (logDir) {
        try {
          logSections.push(`=== RESPONSE BODY ===\n${JSON.stringify(JSON.parse(buf.toString()), null, 2)}`);
        } catch {
          logSections.push(`=== RESPONSE BODY (${buf.length} bytes) ===\n${buf.toString().slice(0, 8192)}`);
        }
        writeRequestLog(logDir, reqId, logSections);
      }
      res.end(buf);
    }
  } catch (err) {
    // Signal-driven abort (client disconnect, upstream timeout, shutdown): close quietly.
    if (err.name === 'AbortError' || err.code === 'ABORT_ERR') {
      if (!res.headersSent) res.destroy();
      return;
    }

    console.error(`[TeamClaude] Upstream error (account "${account.name}"):`, err.message);

    if (logDir) {
      logSections.push(`=== ERROR ===\n${err.stack || err.message}`);
      writeRequestLog(logDir, reqId, logSections);
    }

    const isTransient = err instanceof Error &&
      (err.message.includes('fetch failed') ||
        err.code === 'ECONNRESET' || err.code === 'ECONNREFUSED' ||
        err.code === 'ETIMEDOUT' || err.code === 'UND_ERR_CONNECT_TIMEOUT');

    // Transient network errors: just close the connection and let the client retry
    if (isTransient) {
      res.destroy();
      return;
    }

    if (retryCount < maxRetries && !res.headersSent) {
      account.status = 'error';
      ctx.excludedAccountIndexes.add(account.index);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
    }
    ctx.status = 502;

    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'proxy_error', message: `Upstream error: ${err.message}` },
      }));
    }
  } finally {
    // D1DX patch (D-1903): release this account's in-flight slot on every exit
    // path (success, terminal error, or a failover/hold/retry recursion).
    accountManager.noteInflightEnd(account.index);
  }
}

/**
 * D1DX patch (D-1741): all accounts throttled → HOLD the client and poll for an
 * account to free up, instead of returning a 429 that aborts the agent. Under
 * heavy parallel load the all-throttled state is almost always a cluster of
 * transient header-less 429s that clear in ~60-140s (D-1728 bounded per-account
 * backoff), so a held request becomes slower-but-successful. Mirrors the 5xx
 * hold-and-backoff already in forwardRequest.
 *
 *  - Only inference (/v1/messages) is held; health / warmer / non-Claude-Code
 *    traffic keeps the original immediate 429.
 *  - Last-resort 429 is returned when the hold budget is spent, the client
 *    disconnects, or EVERY account is genuinely hard-capped (real weekly/5h
 *    exhaustion — holding would be pointless; resets are hours out).
 *  - The hold budget (ctx.throttleHoldStart) is cumulative across both
 *    all-throttled sites and across failover recursions for one client request.
 */
async function holdForThrottle(req, res, body, accountManager, upstream, hooks, reqId, ctx, logDir) {
  ctx.account = ctx.account || '(none available)';

  // Only hold inference. Health probes / warmer / non-CC clients get the fast 429.
  const isInference = typeof req.url === 'string' && req.url.startsWith('/v1/messages');
  if (!isInference) return sendAllThrottled429(res, accountManager, ctx);

  if (ctx.throttleHoldStart == null) ctx.throttleHoldStart = Date.now();
  const elapsedMs = Date.now() - ctx.throttleHoldStart;
  if (res.destroyed) return;

  // The DECISION is pure (core/hold-policy.js); this loop owns the req/res + the
  // forwardRequest recursion. hasUsableApikey is called once (it sweeps expired
  // throttles as a side effect); allHardCapped is a side-effect-free read.
  const hasApikey = accountManager.hasUsableApikey?.() === true;
  const hardCapped = accountManager.allHardCapped(ctx.reqModel, ctx.advisorModel);
  const decision = decideHold({
    elapsedMs, hasApikey, hardCapped,
    budgetSec: HOLD.budgetSec,
    apikeyDeadlineSec: HOLD.apikeyDeadlineSec,
    apikeyLeadSec: HOLD.apikeyLeadSec,
    pollSec: HOLD.pollSec,
  });

  // Paid-key last resort (DL-2420): open the gate + re-attempt. ctx.allowApikey
  // widens _pickAccountForBinding's fallback — OAuth is still preferred if one
  // recovered in the same tick. Subscriptions are always tried first, to the max.
  if (decision.action === 'open-apikey') {
    ctx.allowApikey = true;
    console.log(`[TeamClaude] apikey last-resort for ${reqId} after ${Math.round(elapsedMs / 1000)}s (${hardCapped ? 'OAuth hard-capped' : `deadline ${HOLD.apikeyDeadlineSec}s`})`);
    return forwardRequest(req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir);
  }

  // Hold budget spent, or a genuinely hard-capped pool with no apikey (holding
  // can't recover it): an honest reset-aware 429.
  if (decision.action === 'give-up') {
    return sendAllThrottled429(res, accountManager, ctx);
  }

  // Poll: short, anti-herd jitter within the ceiling the decision computed (never
  // past the OAuth-recovery budget, nor — with an apikey — past the fire point).
  const waitMs = Math.min(decision.ceilMs, decision.baseMs + Math.floor(Math.random() * decision.baseMs));

  ctx.throttleHolds = (ctx.throttleHolds || 0) + 1;
  if (ctx.throttleHolds === 1 || ctx.throttleHolds % 6 === 0) {
    const cap = hasApikey ? `${HOLD.apikeyDeadlineSec}s→apikey` : `${HOLD.budgetSec}s`;
    console.log(`[TeamClaude] all OAuth throttled — holding request ${reqId} (waited ${Math.round(elapsedMs / 1000)}s/${cap})`);
  }
  await sleepWithAbort(waitMs, ctx._abortController?.signal);
  if (ctx._abortController?.signal?.aborted || res.destroyed) return;

  // Re-attempt from a clean failover budget — pool state changed during the wait.
  return forwardRequest(req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir);
}

// D1DX (D-2179): allHardCapped folded into AccountManager.allHardCapped() — the
// D-1741 local copy is gone now the sibling work has landed.

// The last-resort all-throttled 429 (unchanged behavior — real-reset-aware
// retry-after via AccountManager.allThrottledBackoff()).
function sendAllThrottled429(res, accountManager, ctx) {
  ctx.status = 429;
  if (res.headersSent) return;
  const retryAfter = accountManager.allThrottledBackoff();
  res.writeHead(429, {
    'Content-Type': 'application/json',
    'retry-after': String(retryAfter),
  });
  res.end(JSON.stringify({
    type: 'error',
    error: {
      type: 'rate_limit_error',
      message: `All ${accountManager.accounts.length} accounts throttled. Retry in ${retryAfter}s.`,
    },
  }));
}

// The no-alternative 429 (§5 / DL-2536): the account picked for this session has
// no route for the requested model (its modelMap omits that family). Return an
// honest, reset-aware 429 the client retries/reroutes, never a silent cross-model
// substitution. Extends the envelope Claude Code already handles natively. This is
// the mechanism only — unreachable today (no live account declares a modelMap); the
// route choices (which models map where) stay UNANSWERED operator menus (DL-2536).
function sendNoRoute429(res, accountManager, ctx, model) {
  ctx.status = 429;
  if (res.headersSent) return;
  const retryAfter = accountManager.allThrottledBackoff();
  res.writeHead(429, {
    'Content-Type': 'application/json',
    'retry-after': String(retryAfter),
  });
  res.end(JSON.stringify({
    type: 'error',
    error: {
      type: 'rate_limit_error',
      message: `No fallback route for ${model ?? 'the requested model'}. Retry in ${retryAfter}s.`,
    },
  }));
}

// D1DX patch (D-1705): the free `computeRetryAfter(accounts)` helper was removed.
// Its job (the client retry-after when all accounts are throttled) now lives in
// AccountManager.allThrottledBackoff() — real-reset-aware, escalating, jittered.
