'use strict';

/**
 * dry-dock's second opinion on Instagram duplicates (migrations 108, 109).
 *
 * MC2's own scoring (services/instagramMatch.js) already throws out pairs
 * that contradict each other and only lets a pair through as "likely" when
 * something identifies the instrument on both sides. This asks a dry-dock
 * model to read each remaining pair -- and is built so that a wrong "same" is
 * hard to get, because a wrong "same" hides a post that should have been
 * written, while a wrong "different" only costs someone a second look:
 *
 *   - It runs on Pilot's Thoughtful model ("deep" mode), not the small
 *     always-on one the API picks by default.
 *   - The prompt says plainly what isn't evidence here: the shop builds many
 *     alike instruments (walnut cases, plexi lids, the same models), so only
 *     an identifier counts -- serial, nickname, owner, a one-off detail.
 *   - The model has to quote the identifiers it says both posts share, and
 *     MC2 checks each quote really is in both texts and is more than shop
 *     vocabulary. "same" with nothing that survives that check, or with a
 *     contradiction listed, becomes "unsure".
 *   - A "same" is asked a second time (workers run at temperature 0.7) and
 *     has to come back "same" again.
 *
 * Runs only when someone presses the button, one pair at a time, in the
 * background (the big model can take a minute or more a pair, longer cold).
 * Each call is submitted to dry-dock and polled rather than held open, so no
 * proxy timeout can cut it off mid-thought. Progress lives in memory; verdicts in
 * instagram_duplicate_candidates. Even "same" is advice: a person decides.
 */

const { query } = require('../db');
const config = require('../config');
const drydock = require('./drydock');
const ig = require('./instagramExport');
const match = require('./instagramMatch');

const JUDGE_VERSION = 2;
const MAX_CONSECUTIVE_FAILURES = 3;
const EXCERPT = 2500;
const DAY = 24 * 3600 * 1000;

const SYSTEM = `You check whether a blog post ALREADY COVERS an Instagram post, for The Chicago Electric Piano Co., a shop that builds, restores and sells vintage Rhodes, Wurlitzer and Hohner keyboards.

The shop makes many near-identical instruments: walnut cases, plexi lids, custom tolex, and the same models (Rhodes Stage 73, Wurlitzer 200A, Clavinet D6) over and over. So:
- A shared model, finish, wood, case, lid, colour, parts list or kind of work is NOT evidence. Two walnut-case Stage 73s are two different instruments unless something identifies them.
- Only an IDENTIFIER shows it is the same instrument: the same serial number, the same nickname, the same owner or customer name, or a genuinely one-off detail described the same way in both.
- Any contradiction means different: a different serial, model, key count, year of manufacture, owner, or a different colour or material for the same part.
- Posts months or years apart are almost always different instruments or different jobs.
- If you cannot point to an identifier that appears in BOTH texts, the answer is "different" or "unsure", never "same". A wrong "same" hides a post that should have been written; a wrong "different" only costs a second look.

Work it through inside the JSON: list the identifiers you find in A, then in B, then the ones in BOTH (copy the exact words from each text), then any contradictions, then decide.
Reply with JSON only, no other text:
{"a_identifiers": ["..."], "b_identifiers": ["..."], "shared": [{"a": "<exact words from A>", "b": "<exact words from B>"}], "contradictions": ["..."], "verdict": "same" | "different" | "unsure", "reason": "<one sentence>"}`;

const state = {
  running: false, total: 0, done: 0, same: 0, unsure: 0, failed: 0,
  last_worker: null, last_call_seconds: null, error: null, started_at: null, finished_at: null,
  // The call in progress: { since, worker, pool, model }.
  current: null,
};

const htmlToText = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : 'unknown');

function sides(row) {
  return {
    a: ig.cleanCaption(row.caption).slice(0, EXCERPT),
    b: `${row.blog_title}\n${htmlToText(row.blog_text).slice(0, EXCERPT)}`,
  };
}

function buildPrompt(row) {
  const { a, b } = sides(row);
  const days = row.posted_at && row.blog_date
    ? Math.round(Math.abs(new Date(row.posted_at) - new Date(row.blog_date)) / DAY) : null;
  const facts = [];
  if (days !== null) facts.push(`They were posted ${days} day${days === 1 ? '' : 's'} apart.`);
  if (row.anchors && row.anchors.length) facts.push(`MC2 found these identifiers in both: ${row.anchors.join('; ')}.`);
  else facts.push('MC2 found NO identifier (serial, nickname, owner, linked instrument) in both — only similar wording.');
  if (row.conflicts && row.conflicts.length) facts.push(`MC2 found these contradictions: ${row.conflicts.join('; ')}.`);
  return [
    'A) Instagram post',
    `Date: ${day(row.posted_at)}`,
    row.instrument_label ? `Instrument MC2 matched the caption to: ${row.instrument_label}` : null,
    `Caption:\n${a || '(no caption)'}`,
    '',
    'B) Blog post',
    `Date: ${day(row.blog_date)}`,
    row.blog_tags && row.blog_tags.length ? `Tags: ${row.blog_tags.join(', ')}` : null,
    row.blog_instrument_label ? `Instrument it's linked to in MC2: ${row.blog_instrument_label}` : null,
    `Title and text:\n${b}`,
    '',
    `What MC2 already knows: ${facts.join(' ')}`,
  ].filter((l) => l !== null).join('\n');
}

/** Every balanced {...} in a string, in order (strings and escapes respected). */
function jsonObjects(text) {
  const out = [];
  for (let i = text.indexOf('{'); i !== -1; i = text.indexOf('{', i + 1)) {
    let depth = 0;
    let inStr = false;
    for (let k = i; k < text.length; k += 1) {
      const c = text[k];
      if (inStr) {
        if (c === '\\') k += 1;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '{') depth += 1;
      else if (c === '}' && --depth === 0) { out.push(text.slice(i, k + 1)); break; }
    }
  }
  return out;
}

/**
 * The verdict JSON in a reply, read leniently: reasoning models (qwen3,
 * deepseek-r1) put their working in <think>...</think> first, and any model
 * may wrap the JSON in prose. The last object with a valid verdict wins.
 */
function parseVerdict(content) {
  const text = String(content || '').replace(/<think>[\s\S]*?(<\/think>|$)/gi, ' ');
  for (const raw of jsonObjects(text).reverse()) {
    try {
      const j = JSON.parse(raw);
      const v = String(j.verdict || '').toLowerCase();
      if (['same', 'different', 'unsure'].includes(v)) {
        return {
          verdict: v,
          reason: String(j.reason || '').slice(0, 300) || null,
          shared: Array.isArray(j.shared) ? j.shared : [],
          contradictions: Array.isArray(j.contradictions) ? j.contradictions.map(String).filter((c) => c.trim()) : [],
        };
      }
    } catch { /* try the next one */ }
  }
  const word = text.toLowerCase().match(/\b(same|different|unsure)\b/);
  // A bare word shows no working: it can't be a "same".
  if (word) return { verdict: word[1] === 'same' ? 'unsure' : word[1], reason: null, shared: [], contradictions: [] };
  return null;
}

/**
 * The quoted shared identifiers that hold up: each side's quote really is in
 * that text, and the two quotes share a word that isn't shop vocabulary
 * ("walnut case" proves nothing here) -- or the quote is one of the names MC2
 * itself found in both (a nickname like "Big Red" is made of ordinary words).
 */
function verifyShared(shared, aText, bText, knownNames = []) {
  const A = match.normText(aText);
  const B = match.normText(bText);
  const out = [];
  for (const s of shared || []) {
    if (!s || typeof s !== 'object') continue;
    const qa = match.normText(s.a);
    const qb = match.normText(s.b);
    if (qa.trim().length < 3 || qb.trim().length < 3 || !A.includes(qa) || !B.includes(qb)) continue;
    const ta = new Set(match.tokenize(s.a));
    const known = knownNames.some((n) => { const k = match.normText(n); return qa.includes(k) && qb.includes(k); });
    if (!known && !match.tokenize(s.b).some((t) => ta.has(t))) continue;
    out.push(String(s.a).trim() === String(s.b).trim() ? `“${String(s.a).trim()}”` : `“${String(s.a).trim()}” / “${String(s.b).trim()}”`);
  }
  return [...new Set(out)];
}

/** One read: the model's verdict, held to what MC2 can check. */
function decide(parsed, row) {
  const { a, b } = sides(row);
  // Names MC2 already matched on both sides: Both name “Big Red”.
  const names = (row.anchors || []).map((x) => (x.match(/“(.+)”/) || [])[1]).filter(Boolean);
  const evidence = verifyShared(parsed.shared, a, b, names);
  const anchored = !!(row.anchors && row.anchors.length);
  let { verdict, reason } = parsed;
  if (verdict === 'same' && parsed.contradictions.length) {
    verdict = 'unsure';
    reason = `Said same but also found contradictions: ${parsed.contradictions.join('; ')}`.slice(0, 300);
  } else if (verdict === 'same' && !evidence.length && !anchored) {
    verdict = 'unsure';
    reason = 'Said same, but couldn’t point to anything identifying that both posts share';
  }
  return { verdict, reason, evidence };
}

function target() {
  const j = config.drydock;
  return {
    mode: j.judgeMode && !['none', 'off', 'auto'].includes(j.judgeMode) ? j.judgeMode : null,
    pool: j.judgePool || null,
    model: j.judgeModel || null,
  };
}

async function ask(row) {
  // In the background (submit / poll): a cold big model takes minutes, and
  // holding a request open that long gets it cut off by a proxy.
  const out = await drydock.generate({
    system: SYSTEM,
    prompt: buildPrompt(row),
    timeout: 900,
    background: true,
    onSubmitted: (job) => {
      state.current = { since: new Date().toISOString(), worker: job.worker || null, pool: job.pool || null, model: job.model || null };
    },
    ...target(),
  });
  state.current = null;
  const parsed = parseVerdict(out.content);
  if (!parsed) throw new drydock.DrydockError('Couldn’t read the worker’s answer', { retry: 'once' });
  state.last_call_seconds = out.elapsed_ms ? Math.round(out.elapsed_ms / 1000) : null;
  return { ...decide(parsed, row), worker: [out.worker, out.pool, out.model].filter(Boolean).join(' / ') || null };
}

const INST_LABEL = (alias) => `NULLIF(concat_ws(' ', ${alias}.year, ${alias}.model,
  CASE WHEN ${alias}.nickname IS NOT NULL THEN '“' || ${alias}.nickname || '”' END), '')`;

const PENDING = `(c.verdict IS NULL OR c.judge_version IS DISTINCT FROM ${JUDGE_VERSION})
  AND NOT c.dismissed AND p.status IN ('new', 'error')`;

async function pendingPairs() {
  const { rows } = await query(
    `SELECT c.instagram_post_id, c.blog_post_id, c.score, c.anchors, c.conflicts,
            p.caption, p.posted_at, ${INST_LABEL('pi')} AS instrument_label,
            b.title AS blog_title, b.tags AS blog_tags,
            COALESCE(NULLIF(b.body_text, ''), b.body_plain) AS blog_text,
            COALESCE(b.published_at, b.dated_as_of, b.created_at) AS blog_date,
            ${INST_LABEL('bi')} AS blog_instrument_label
       FROM instagram_duplicate_candidates c
       JOIN instagram_posts p ON p.id = c.instagram_post_id
       JOIN blog_posts b ON b.id = c.blog_post_id
       LEFT JOIN instruments pi ON pi.id = p.suggested_instrument_id
       LEFT JOIN instruments bi ON bi.id = b.instrument_id
      WHERE ${PENDING}
      ORDER BY cardinality(c.anchors) DESC, c.score DESC`,
  );
  return rows;
}

async function judgeOne(row) {
  let result = await ask(row);
  if (result.verdict === 'same') {
    // Ask again: a "same" has to hold up twice.
    const second = await ask(row);
    if (second.verdict !== 'same') {
      result = {
        verdict: 'unsure',
        reason: `Gave different answers on two reads (${second.verdict} the second time)${second.reason ? `: ${second.reason}` : ''}`.slice(0, 300),
        evidence: result.evidence,
        worker: result.worker,
      };
    } else {
      result.evidence = [...new Set([...result.evidence, ...second.evidence])];
    }
  }
  await query(
    `UPDATE instagram_duplicate_candidates
        SET verdict = $3, verdict_reason = $4, verdict_worker = $5, evidence = $6, judge_version = $7, judged_at = now()
      WHERE instagram_post_id = $1 AND blog_post_id = $2`,
    [row.instagram_post_id, row.blog_post_id, result.verdict, result.reason, result.worker, result.evidence, JUDGE_VERSION],
  );
  return result;
}

async function run() {
  const pairs = await pendingPairs();
  state.total = pairs.length;
  let consecutive = 0;
  for (const row of pairs) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const r = await judgeOne(row);
      state.done += 1;
      if (r.verdict === 'same') state.same += 1;
      if (r.verdict === 'unsure') state.unsure += 1;
      state.last_worker = r.worker || state.last_worker;
      consecutive = 0;
    } catch (err) {
      state.current = null;
      state.failed += 1;
      consecutive += 1;
      console.warn(`[instagram] dry-dock check ${row.instagram_post_id}/${row.blog_post_id} failed:`, err.message);
      // A timed-out or dropped call is still running on the worker. Sending
      // the next pair would only queue behind it (and time out the same
      // way), so anything but an unreadable answer stops the run.
      if (err.retry !== 'once') { state.error = err.message; return; }
      if (consecutive >= MAX_CONSECUTIVE_FAILURES) { state.error = `Stopped after ${consecutive} failures in a row: ${err.message}`; return; }
    }
  }
}

/** Start a run unless one is going. Returns the status either way. */
function start() {
  if (state.running) return status();
  if (!config.drydock.judgeEnabled) {
    Object.assign(state, { error: 'The dry-dock check is switched off (INSTAGRAM_DRYDOCK_JUDGE=on turns it back on)' });
    return status();
  }
  if (!drydock.configured()) {
    Object.assign(state, { error: 'dry-dock isn’t connected on this server (DRYDOCK_BASE_URL / DRYDOCK_API_KEY)' });
    return status();
  }
  Object.assign(state, {
    running: true, total: 0, done: 0, same: 0, unsure: 0, failed: 0, error: null,
    started_at: new Date().toISOString(), finished_at: null,
  });
  run()
    .catch((err) => { state.error = err.message; console.error('[instagram] dry-dock run failed:', err); })
    .finally(() => { state.running = false; state.finished_at = new Date().toISOString(); });
  return status();
}

function targetLabel() {
  const t = target();
  if (t.pool || t.model) return [t.pool, t.model].filter(Boolean).join(' / ');
  if (t.mode === 'deep') return 'Thoughtful';
  if (t.mode === 'light') return 'Lightweight';
  return t.mode || 'auto';
}

async function status() {
  const { rows: [r] } = await query(
    `SELECT count(*)::int AS pending FROM instagram_duplicate_candidates c
       JOIN instagram_posts p ON p.id = c.instagram_post_id WHERE ${PENDING}`,
  );
  return {
    ...state, enabled: config.drydock.judgeEnabled, configured: drydock.configured(), pending: r.pending, target: targetLabel(),
  };
}

module.exports = {
  start, status, buildPrompt, parseVerdict, verifyShared, decide, SYSTEM, JUDGE_VERSION,
};
