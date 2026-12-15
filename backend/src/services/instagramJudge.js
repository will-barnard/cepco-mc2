'use strict';

/**
 * dry-dock's second opinion on Instagram duplicates (migration 108).
 *
 * MC2's own score (services/instagramMatch.js) finds blog posts that *might*
 * already cover an Instagram post: similar words, same instrument, posted
 * around the same time. What it can't tell is the common trap -- two
 * different Mark I Stage 73s written up a month apart read almost the same.
 * So each open candidate pair goes to a dry-dock text worker with one
 * question: same physical instrument and same job, or not?
 *
 * Runs only when someone presses the button (never on its own), one pair at
 * a time, in the background -- each call can take tens of seconds and the
 * worker may have to wake. Progress lives in memory; the verdicts in
 * instagram_duplicate_candidates. A verdict is advice: "same" just floats
 * the pair to the top and labels it; a person still decides.
 *
 * Stops early when dry-dock can't take work (no worker online, bad key) and
 * says so; a single pair that fails is skipped and left for the next run.
 */

const { query } = require('../db');
const drydock = require('./drydock');
const ig = require('./instagramExport');

const MAX_CONSECUTIVE_FAILURES = 3;
const EXCERPT = 1500;

const SYSTEM = `You compare two short write-ups from The Chicago Electric Piano Co., a shop that restores and sells vintage Rhodes, Wurlitzer and Hohner keyboards.
Decide whether they are about the SAME physical instrument and the same piece of work (so one already covers the other).
Two different instruments of the same model are NOT the same, even if the wording is similar. Serial numbers, nicknames, owner names, colours, unusual details and dates are the strongest evidence.
Reply with JSON only, no other text: {"verdict": "same" | "different" | "unsure", "reason": "<one short sentence>"}`;

const state = {
  running: false,
  total: 0,
  done: 0,
  same: 0,
  failed: 0,
  last_worker: null,
  error: null,
  started_at: null,
  finished_at: null,
};

const htmlToText = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : 'unknown');

function buildPrompt(row) {
  const blogText = htmlToText(row.blog_text).slice(0, EXCERPT);
  return [
    'A) Instagram post',
    `Date: ${day(row.posted_at)}`,
    row.instrument_label ? `Instrument MC2 thinks it is: ${row.instrument_label}` : null,
    `Caption: ${ig.cleanCaption(row.caption).slice(0, EXCERPT) || '(no caption)'}`,
    '',
    'B) Blog post',
    `Date: ${day(row.blog_date)}`,
    `Title: ${row.blog_title}`,
    row.blog_tags && row.blog_tags.length ? `Tags: ${row.blog_tags.join(', ')}` : null,
    row.blog_instrument_label ? `Linked instrument: ${row.blog_instrument_label}` : null,
    `Text: ${blogText || '(photos only, no text)'}`,
  ].filter((l) => l !== null).join('\n');
}

/** The first {...} in a reply, read leniently (models like to add prose). */
function parseVerdict(content) {
  const m = String(content || '').match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const j = JSON.parse(m[0]);
      const v = String(j.verdict || '').toLowerCase();
      if (['same', 'different', 'unsure'].includes(v)) return { verdict: v, reason: String(j.reason || '').slice(0, 300) || null };
    } catch { /* fall through */ }
  }
  const word = String(content || '').toLowerCase().match(/\b(same|different|unsure)\b/);
  return word ? { verdict: word[1], reason: null } : null;
}

const INST_LABEL = (alias) => `NULLIF(concat_ws(' ', ${alias}.year, ${alias}.model,
  CASE WHEN ${alias}.nickname IS NOT NULL THEN '“' || ${alias}.nickname || '”' END), '')`;

async function pendingPairs() {
  const { rows } = await query(
    `SELECT c.instagram_post_id, c.blog_post_id, c.score,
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
      WHERE c.verdict IS NULL AND NOT c.dismissed AND p.status IN ('new', 'error')
      ORDER BY c.score DESC`,
  );
  return rows;
}

async function run() {
  const pairs = await pendingPairs();
  state.total = pairs.length;
  let consecutive = 0;
  for (const row of pairs) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const out = await drydock.generate({ system: SYSTEM, prompt: buildPrompt(row), timeout: 120 });
      const v = parseVerdict(out.content);
      if (!v) throw new drydock.DrydockError('Couldn’t read the worker’s answer', { retry: 'once' });
      // eslint-disable-next-line no-await-in-loop
      await query(
        `UPDATE instagram_duplicate_candidates
            SET verdict = $3, verdict_reason = $4, verdict_worker = $5, judged_at = now()
          WHERE instagram_post_id = $1 AND blog_post_id = $2`,
        [row.instagram_post_id, row.blog_post_id, v.verdict, v.reason,
          [out.worker, out.pool].filter(Boolean).join(' / ') || null],
      );
      state.done += 1;
      if (v.verdict === 'same') state.same += 1;
      state.last_worker = out.worker || out.pool || state.last_worker;
      consecutive = 0;
    } catch (err) {
      state.failed += 1;
      consecutive += 1;
      console.warn(`[instagram] dry-dock check ${row.instagram_post_id}/${row.blog_post_id} failed:`, err.message);
      if (err.retry === 'never' || err.retry === 'later') { state.error = err.message; return; }
      if (consecutive >= MAX_CONSECUTIVE_FAILURES) { state.error = `Stopped after ${consecutive} failures in a row: ${err.message}`; return; }
    }
  }
}

/** Start a run unless one is going. Returns the status either way. */
function start() {
  if (state.running) return status();
  if (!drydock.configured()) {
    Object.assign(state, { error: 'dry-dock isn’t connected on this server (DRYDOCK_BASE_URL / DRYDOCK_API_KEY)' });
    return status();
  }
  Object.assign(state, {
    running: true, total: 0, done: 0, same: 0, failed: 0, error: null, started_at: new Date().toISOString(), finished_at: null,
  });
  run()
    .catch((err) => { state.error = err.message; console.error('[instagram] dry-dock run failed:', err); })
    .finally(() => { state.running = false; state.finished_at = new Date().toISOString(); });
  return status();
}

async function status() {
  const { rows: [r] } = await query(
    `SELECT count(*)::int AS pending FROM instagram_duplicate_candidates c
       JOIN instagram_posts p ON p.id = c.instagram_post_id
      WHERE c.verdict IS NULL AND NOT c.dismissed AND p.status IN ('new', 'error')`,
  );
  return { ...state, configured: drydock.configured(), pending: r.pending };
}

module.exports = { start, status, buildPrompt, parseVerdict, SYSTEM };
