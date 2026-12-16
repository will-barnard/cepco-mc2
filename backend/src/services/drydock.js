'use strict';

/**
 * Client for Will's dry-dock personal API (POST /api/v1/generate): text
 * generation on his own machines. Used by the Instagram catch-up's
 * duplicate check (services/instagramJudge.js).
 *
 * Treat every call as a call to a machine that may be asleep:
 *   - It blocks until a worker answers -- seconds to tens of seconds, capped
 *     at the server's GENERATE_TIMEOUT_SECONDS (120 by default) whatever
 *     `timeout` asks for. Never call it in a request a person is waiting on.
 *   - Unpinned (no mode/pool), dry-dock auto-picks starting with the
 *     `researcher` pool -- the always-on Mac mini and its small model. Good
 *     for availability, not for judgment: careful work asks for
 *     `mode: 'deep'` (Pilot's Thoughtful model), which waits for that
 *     machine instead.
 *   - Every call runs at the worker's chat temperature (0.7), so answers
 *     vary from run to run -- worth asking twice when it matters.
 *   - The response's `model` echoes what was asked for; `worker` and `pool`
 *     say where it actually ran, so those are what get recorded.
 *
 * Errors come back as DrydockError with `retry` saying what to do:
 *   'never'  401/422 -- a config or caller bug
 *   'later'  503 (no worker online / API off), network failure
 *   'once'   502/504 -- the worker failed or ran out of time on this one
 */

const config = require('../config');

class DrydockError extends Error {
  constructor(message, { status = 0, retry = 'later', elapsedMs = null } = {}) {
    super(message);
    this.status = status;
    this.retry = retry;
    // How long the call ran before it failed: a cut-off at a round number
    // (60s) is a proxy's timeout, not dry-dock's.
    this.elapsedMs = elapsedMs;
  }
}

const configured = () => !!(config.drydock.baseUrl && config.drydock.apiKey);

async function generate({ system, prompt, timeout = 120, mode = null, pool = null, model = null }) {
  if (!configured()) {
    throw new DrydockError('dry-dock isn’t connected on this server (DRYDOCK_BASE_URL / DRYDOCK_API_KEY)', { retry: 'never' });
  }
  let res;
  const started = Date.now();
  const elapsedMs = () => Date.now() - started;
  try {
    res = await fetch(`${config.drydock.baseUrl}/api/v1/generate`, {
      method: 'POST',
      headers: { 'X-API-Key': config.drydock.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system, prompt, timeout, ...(mode ? { mode } : {}), ...(pool ? { pool } : {}), ...(model ? { model } : {}),
      }),
      // A little past the server's own cap, so its 504 arrives first.
      signal: AbortSignal.timeout((timeout + 30) * 1000),
    });
  } catch (err) {
    throw new DrydockError(`Couldn’t reach dry-dock (${err.name === 'TimeoutError' ? 'timed out' : err.message})`, { elapsedMs: elapsedMs() });
  }
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (res.ok) {
    if (!body || typeof body.content !== 'string') throw new DrydockError('dry-dock sent back something unexpected', { status: res.status, retry: 'once' });
    // An older dry-dock ignores `mode` and quietly answers from whatever it
    // auto-picks -- exactly what asking for 'deep' is meant to avoid.
    if (mode && body.mode !== mode) {
      throw new DrydockError(`dry-dock didn’t honour mode “${mode}” — it needs the update that adds mode to /api/v1/generate`, { status: res.status, retry: 'never', elapsedMs: elapsedMs() });
    }
    return {
      content: body.content, worker: body.worker || null, pool: body.pool || null, model: body.model || null,
      mode: body.mode || null, elapsed_ms: body.elapsed_ms ?? elapsedMs(),
    };
  }
  const detail = body && (body.detail || body.error);
  const msg = typeof detail === 'string' ? detail : null;
  const e = { status: res.status, elapsedMs: elapsedMs() };
  if (res.status === 401) throw new DrydockError('dry-dock rejected MC2’s API key', { ...e, retry: 'never' });
  if (res.status === 422) throw new DrydockError(`dry-dock refused the request${msg ? `: ${msg}` : ''}`, { ...e, retry: 'never' });
  if (res.status === 503) throw new DrydockError(`No dry-dock worker is online right now${msg ? ` (${msg})` : ''}`, { ...e, retry: 'later' });
  // A 504 that isn't dry-dock's own ("Generation timed out…") is a proxy in
  // between giving up -- and the worker is still busy with the request.
  if (res.status === 504) {
    const secs = Math.round(e.elapsedMs / 1000);
    throw new DrydockError(msg && /timed out/i.test(msg)
      ? `dry-dock gave up after ${secs}s (raise GENERATE_TIMEOUT_SECONDS on dry-dock)`
      : `Cut off after ${secs}s by a proxy between MC2 and dry-dock — raise its read timeout (dry-dock’s nginx, or Beachhead’s proxy)`, { ...e, retry: 'later' });
  }
  throw new DrydockError(`dry-dock error (HTTP ${res.status})${msg ? `: ${msg}` : ''}`, { ...e, retry: 'later' });
}

module.exports = { generate, configured, DrydockError };
