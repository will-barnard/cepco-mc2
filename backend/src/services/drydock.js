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

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// How often to ask about a background job. Exported so tests can shorten it.
const polling = { intervalMs: 3000, maxNetworkMisses: 5 };

/** The DrydockError for a failed HTTP response (submit or blocking call). */
function httpError(status, msg, elapsedMs) {
  const e = { status, elapsedMs };
  if (status === 401) return new DrydockError('dry-dock rejected MC2’s API key', { ...e, retry: 'never' });
  if (status === 422) return new DrydockError(`dry-dock refused the request${msg ? `: ${msg}` : ''}`, { ...e, retry: 'never' });
  if (status === 503) return new DrydockError(`No dry-dock worker is online right now${msg ? ` (${msg})` : ''}`, { ...e, retry: 'later' });
  // A 504 that isn't dry-dock's own ("Generation timed out…") is a proxy in
  // between giving up -- and the worker is still busy with the request.
  if (status === 504) {
    const secs = Math.round(elapsedMs / 1000);
    return new DrydockError(msg && /timed out/i.test(msg)
      ? `dry-dock gave up after ${secs}s (raise GENERATE_TIMEOUT_SECONDS on dry-dock)`
      : `Cut off after ${secs}s by a proxy between MC2 and dry-dock — raise its read timeout (dry-dock’s nginx, or Beachhead’s proxy)`, { ...e, retry: 'later' });
  }
  return new DrydockError(`dry-dock error (HTTP ${status})${msg ? `: ${msg}` : ''}`, { ...e, retry: 'later' });
}

async function readJson(res) {
  try { return await res.json(); } catch { return null; }
}
const detailOf = (body) => {
  const d = body && (body.detail || body.error);
  return typeof d === 'string' ? d : null;
};

/** A finished job / blocking response -> the result object (checks mode). */
function result(body, mode, elapsedMs) {
  if (!body || typeof body.content !== 'string') throw new DrydockError('dry-dock sent back something unexpected', { retry: 'once', elapsedMs });
  // An older dry-dock ignores `mode` and quietly answers from whatever it
  // auto-picks -- exactly what asking for 'deep' is meant to avoid.
  if (mode && body.mode !== mode) {
    throw new DrydockError(`dry-dock didn’t honour mode “${mode}” — it needs the update that adds mode to /api/v1/generate`, { retry: 'never', elapsedMs });
  }
  return {
    content: body.content, worker: body.worker || null, pool: body.pool || null, model: body.model || null,
    mode: body.mode || null, elapsed_ms: body.elapsed_ms ?? elapsedMs,
  };
}

/** Poll a background job until it's done, failed, or `deadline` passes. */
async function waitForJob(jobId, { mode, deadline, started }) {
  const elapsedMs = () => Date.now() - started;
  let misses = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    await sleep(polling.intervalMs);
    if (Date.now() > deadline) {
      throw new DrydockError(`dry-dock is still working on it after ${Math.round(elapsedMs() / 1000)}s — giving up waiting`, { retry: 'later', elapsedMs: elapsedMs() });
    }
    let res;
    try {
      // eslint-disable-next-line no-await-in-loop
      res = await fetch(`${config.drydock.baseUrl}/api/v1/generate/${jobId}`, {
        headers: { 'X-API-Key': config.drydock.apiKey }, signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      // A blip on the way to a long job isn't worth losing the job over.
      misses += 1;
      if (misses >= polling.maxNetworkMisses) {
        throw new DrydockError(`Lost contact with dry-dock while it worked (${err.message})`, { retry: 'later', elapsedMs: elapsedMs() });
      }
      continue; // eslint-disable-line no-continue
    }
    misses = 0;
    // eslint-disable-next-line no-await-in-loop
    const body = await readJson(res);
    if (res.status === 404) {
      throw new DrydockError('dry-dock lost track of the job (it restarted?) — run the check again', { status: 404, retry: 'later', elapsedMs: elapsedMs() });
    }
    if (!res.ok) throw httpError(res.status, detailOf(body), elapsedMs());
    if (body && body.status === 'done') return result(body, mode, elapsedMs());
    if (body && body.status === 'error') {
      const secs = Math.round(elapsedMs() / 1000);
      const why = body.error_status === 504 ? `dry-dock gave up after ${secs}s (raise GENERATE_ASYNC_TIMEOUT_SECONDS on dry-dock)`
        : body.error_status === 503 ? `The dry-dock worker went away mid-job${body.error ? ` (${body.error})` : ''}`
          : `The dry-dock worker failed${body.error ? `: ${body.error}` : ''}`;
      throw new DrydockError(why, { status: body.error_status || 502, retry: 'later', elapsedMs: elapsedMs() });
    }
    // 'running': keep waiting.
  }
}

/**
 * One generation. `background: true` submits it and polls (dry-dock's
 * `"async": true`) instead of holding the request open -- the only safe way
 * to wait on the big model, which can take minutes cold and would be cut off
 * by any proxy's 60s read timeout. `onSubmitted(job)` is called once the job
 * is on a worker. An older dry-dock that ignores `async` just answers inline.
 */
async function generate({
  system, prompt, timeout = 120, mode = null, pool = null, model = null, background = false, onSubmitted = null,
}) {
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
        system, prompt, timeout,
        ...(mode ? { mode } : {}), ...(pool ? { pool } : {}), ...(model ? { model } : {}), ...(background ? { async: true } : {}),
      }),
      // Blocking: a little past the server's own cap, so its 504 arrives
      // first. Background: the submit itself returns at once.
      signal: AbortSignal.timeout(background ? 60_000 : (timeout + 30) * 1000),
    });
  } catch (err) {
    throw new DrydockError(`Couldn’t reach dry-dock (${err.name === 'TimeoutError' ? 'timed out' : err.message})`, { elapsedMs: elapsedMs() });
  }
  const body = await readJson(res);
  if (res.status === 202 && background) {
    if (!body || !body.job_id) throw new DrydockError('dry-dock accepted the job but sent no job id', { retry: 'later', elapsedMs: elapsedMs() });
    if (mode && body.mode !== mode) {
      throw new DrydockError(`dry-dock didn’t honour mode “${mode}” — it needs the update that adds mode to /api/v1/generate`, { retry: 'never', elapsedMs: elapsedMs() });
    }
    if (onSubmitted) onSubmitted(body);
    return waitForJob(body.job_id, { mode, started, deadline: started + (timeout + 120) * 1000 });
  }
  if (res.ok) return result(body, mode, elapsedMs());
  throw httpError(res.status, detailOf(body), elapsedMs());
}

module.exports = { generate, configured, DrydockError, polling };
