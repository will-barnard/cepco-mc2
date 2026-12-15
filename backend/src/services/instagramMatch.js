'use strict';

/**
 * MC2's own guesses for the Instagram catch-up (migration 108), all cheap
 * and local -- no AI here; dry-dock's second opinion on duplicates is in
 * services/instagramJudge.js.
 *
 *   suggestInstrument()  the piece a caption is about, only when the caption
 *                        names it unmistakably: its nickname ("Big Red"),
 *                        its serial, or its owner's full name. Model + year
 *                        alone fit dozens of pieces, so they only break ties.
 *   suggestTags()        existing blog tags the caption or its hashtags name
 *                        (never a new tag), plus the instrument's own.
 *   suggestTitle()       "1974 Rhodes Mark I Stage 73 “Big Red”" when the
 *                        instrument is known, else the caption's first line.
 *   scoreDuplicates()    for each Instagram post, the blog posts most likely
 *                        to already cover it: TF-IDF similarity of the text
 *                        (rare words like a nickname or a serial count far
 *                        more than "Rhodes"), plus the same linked instrument,
 *                        plus being posted around the same time.
 *
 * The DB halves (refreshSuggestions, refreshDuplicates) store the results;
 * the scoring itself is pure and exported for test/instagram.mjs.
 */

const { query, withTransaction } = require('../db');
const blog = require('./blog');
const ig = require('./instagramExport');

// instrumentSearch's normalisation (lower case, accents and apostrophes
// folded, padded with spaces for whole-word matching). Inlined rather than
// required so the pure functions here load without a database.
function normText(s) {
  const t = String(s ?? '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return t ? ` ${t} ` : ' ';
}

const FAMILY_LABELS = { rhodes: 'Rhodes', wurlitzer: 'Wurlitzer', hohner: 'Hohner' };

// Nicknames that are really just a word any caption might use.
const GENERIC_NAMES = new Set([
  'rhodes', 'wurlitzer', 'wurli', 'wurly', 'clavinet', 'clav', 'piano', 'stage', 'suitcase', 'red', 'black',
  'white', 'blue', 'green', 'silver', 'gold', 'the', 'shop', 'custom', 'stock', 'demo', 'rental', 'mk1', 'mk2',
]);
// Tags a caption shouldn't put on an old post by itself ("for sale" then
// isn't for sale now).
const CAPTION_TAG_EXCLUDE = new Set(['for sale']);

// ---------------------------------------------------------------------------
// Instrument / tags / title
// ---------------------------------------------------------------------------

/**
 * The instrument a caption names, or null. `instruments` rows carry
 * id, family, nickname, model, year, serial_no, customer_name.
 */
function suggestInstrument(caption, instruments) {
  const hay = normText(`${caption} ${ig.hashtags(caption).join(' ')}`);
  let best = null;
  let bestScore = 0;
  let tie = false;
  for (const inst of instruments) {
    let score = 0;
    const nick = normText(inst.nickname);
    const nickWords = nick.trim().split(' ').filter(Boolean);
    if (nick.trim().length >= 4 && !(nickWords.length === 1 && GENERIC_NAMES.has(nickWords[0])) && hay.includes(nick)) {
      score += nickWords.length > 1 ? 8 : 6;
    }
    const serial = normText(inst.serial_no);
    if (serial.trim().length >= 4 && /\d/.test(serial) && hay.includes(serial)) score += 8;
    const owner = normText(inst.customer_name);
    if (owner.trim().split(' ').length >= 2 && hay.includes(owner)) score += 4;
    if (score) {
      const model = normText(inst.model);
      if (model.trim().length >= 4 && hay.includes(model)) score += 1;
      const year = String(inst.year || '').match(/\b(19|20)\d\d\b/);
      if (year && hay.includes(` ${year[0]} `)) score += 1;
    }
    if (score > bestScore) { best = inst; bestScore = score; tie = false; } else if (score && score === bestScore) tie = true;
  }
  return bestScore >= 5 && !tie ? best : null;
}

/** Existing tags the caption names, then the instrument's; never a new one. */
function suggestTags(caption, knownTags, instrumentTags = []) {
  const tags = ig.hashtags(caption);
  const compactTags = new Set(tags.map((t) => t.replace(/[^\p{L}\p{N}]/gu, '')));
  const hay = normText(`${ig.cleanCaption(caption)} ${tags.join(' ')}`);
  const out = [];
  for (const tag of knownTags || []) {
    const lower = String(tag).toLowerCase();
    if (lower.length < 3 || CAPTION_TAG_EXCLUDE.has(lower)) continue;
    const compact = lower.replace(/[^\p{L}\p{N}]/gu, '');
    if (compactTags.has(compact) || hay.includes(normText(tag))) out.push(tag);
  }
  return blog.cleanTags([...instrumentTags, ...out]);
}

function suggestTitle(caption, inst, postedAt) {
  if (inst) {
    const fam = FAMILY_LABELS[inst.family];
    const model = String(inst.model || '').trim();
    const year = (String(inst.year || '').match(/\b(19|20)\d\d\b/) || [])[0];
    const what = model && fam && !normText(model).includes(normText(fam)) ? `${fam} ${model}` : (model || fam || '');
    let t = [year, what].filter(Boolean).join(' ');
    if (inst.nickname) t = `${t} “${inst.nickname}”`.trim();
    if (t) return t.slice(0, 255);
  }
  const fromCaption = ig.titleFromCaption(ig.cleanCaption(caption));
  if (fromCaption) return fromCaption;
  const d = new Date(postedAt);
  return `From the shop — ${d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/Chicago' })}`;
}

// ---------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------

const STOP = new Set(`the and for with this that from have has had was were are our you your its it's just
  out all new now one two get got can will what when who how here there they them their more some very
  about into over back also been than then only off but not any each much many most such even well
  still made make making work worked working shop today week day year great good love loved thanks
  thank check come came available instagram link bio post photo photos pic pics video more info dm`.split(/\s+/));

function tokenize(text) {
  return normText(text).trim().split(' ')
    .filter((w) => w && !STOP.has(w) && (w.length >= 3 || /\d/.test(w)));
}

function vector(tokens, idf) {
  const tf = new Map();
  for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
  const v = new Map();
  let norm = 0;
  for (const [t, n] of tf) {
    const w = (1 + Math.log(n)) * (idf.get(t) || 0);
    if (!w) continue;
    v.set(t, w);
    norm += w * w;
  }
  return { v, norm: Math.sqrt(norm) || 1 };
}

function cosine(a, b) {
  let dot = 0;
  const [small, big] = a.v.size < b.v.size ? [a, b] : [b, a];
  for (const [t, w] of small.v) { const o = big.v.get(t); if (o) dot += w * o; }
  return dot / (a.norm * b.norm);
}

const DAY = 24 * 3600 * 1000;
const MIN_SCORE = 0.2;    // below this it isn't worth anyone's look
const LIKELY = 0.5;       // shown as "Likely already on the blog"
const MAX_CANDIDATES = 3;

/**
 * igPosts:   [{ id, caption, posted_at, suggested_instrument_id, instrument_nickname }]
 * blogPosts: [{ id, title, tags, text, date, instrument_id, instrument_nickname }]
 * -> Map(instagram post id -> [{ blog_post_id, score (0-1), reasons }]), best first.
 */
function scoreDuplicates(igPosts, blogPosts) {
  const igDocs = igPosts.map((p) => tokenize(
    `${ig.cleanCaption(p.caption)} ${ig.hashtags(p.caption).join(' ')} ${p.instrument_nickname || ''}`,
  ));
  // Title twice: it's the densest description a blog post has.
  const blogDocs = blogPosts.map((b) => tokenize(
    `${b.title} ${b.title} ${(b.tags || []).join(' ')} ${b.instrument_nickname || ''} ${String(b.text || '').slice(0, 4000)}`,
  ));
  const all = [...igDocs, ...blogDocs];
  const df = new Map();
  for (const d of all) for (const t of new Set(d)) df.set(t, (df.get(t) || 0) + 1);
  const idf = new Map();
  for (const [t, n] of df) idf.set(t, Math.log((all.length + 1) / (n + 0.5)));
  const blogVecs = blogDocs.map((d) => vector(d, idf));

  const out = new Map();
  igPosts.forEach((p, i) => {
    const pv = vector(igDocs[i], idf);
    const posted = new Date(p.posted_at).getTime();
    const found = [];
    blogPosts.forEach((b, j) => {
      const reasons = [];
      let score = cosine(pv, blogVecs[j]);
      if (p.suggested_instrument_id && p.suggested_instrument_id === b.instrument_id) {
        score += 0.4;
        reasons.push('Same instrument');
      }
      if (b.date) {
        const days = Math.abs(posted - new Date(b.date).getTime()) / DAY;
        if (days <= 14) {
          score += 0.15;
          const d = Math.round(days);
          reasons.push(d < 1 ? 'Posted the same day' : `Posted ${d} day${d === 1 ? '' : 's'} apart`);
        } else if (days <= 60) score += 0.05;
      }
      if (score < MIN_SCORE) return;
      const shared = [...pv.v.keys()].filter((t) => blogVecs[j].v.has(t))
        .sort((x, y) => idf.get(y) - idf.get(x)).slice(0, 4);
      if (shared.length) reasons.push(`Both mention ${shared.map((t) => `“${t}”`).join(', ')}`);
      found.push({ blog_post_id: b.id, score: Math.min(1, Math.round(score * 100) / 100), reasons });
    });
    found.sort((x, y) => y.score - x.score);
    out.set(p.id, found.slice(0, MAX_CANDIDATES));
  });
  return out;
}

// ---------------------------------------------------------------------------
// Storing it
// ---------------------------------------------------------------------------

/** Pull the blog from Shopify (tags, migrated posts' text); a hiccup just means using what MC2 has. */
async function syncBlog() {
  try { await blog.sync(); } catch (err) { console.warn('[instagram] blog sync before matching failed:', err.message); }
}

async function loadInstruments() {
  const { rows } = await query(
    `SELECT i.id, i.family, i.nickname, i.model, i.year, i.serial_no, c.name AS customer_name
       FROM instruments i LEFT JOIN customers c ON c.id = i.customer_id`,
  );
  return rows;
}

async function knownTags() {
  const state = await blog.syncState();
  const { rows } = await query('SELECT DISTINCT unnest(tags) AS tag FROM blog_posts');
  return blog.cleanTags([...(state.tags || []), ...rows.map((r) => r.tag)]);
}

/**
 * Title / instrument / tags for posts that have never had them (or for
 * `ids`, which starts them over). Done once, so a person's edits stick.
 */
async function refreshSuggestions(ids = null) {
  const { rows } = ids
    ? await query('SELECT id, caption, posted_at FROM instagram_posts WHERE id = ANY($1)', [ids])
    : await query('SELECT id, caption, posted_at FROM instagram_posts WHERE matched_at IS NULL');
  if (!rows.length) return 0;
  const [instruments, tags] = await Promise.all([loadInstruments(), knownTags()]);
  const instTags = new Map();
  for (const r of rows) {
    const inst = suggestInstrument(r.caption || '', instruments);
    if (inst && !instTags.has(inst.id)) {
      // eslint-disable-next-line no-await-in-loop
      instTags.set(inst.id, await blog.suggestTagsForInstrument(inst.id));
    }
    // eslint-disable-next-line no-await-in-loop
    await query(
      `UPDATE instagram_posts SET suggested_instrument_id = $2, suggested_tags = $3, suggested_title = $4,
              matched_at = now(), updated_at = now() WHERE id = $1`,
      [r.id, inst ? inst.id : null, suggestTags(r.caption || '', tags, inst ? instTags.get(inst.id) : []),
        suggestTitle(r.caption || '', inst, r.posted_at)],
    );
  }
  return rows.length;
}

/**
 * Re-score every post still waiting (new or errored) against the whole
 * blog. Pulls from Shopify first so migrated posts' text is current; a
 * Shopify hiccup just means scoring against what MC2 already has. Keeps
 * every candidate a person or dry-dock has ruled on.
 */
async function refreshDuplicates({ sync = true } = {}) {
  if (sync) await syncBlog();
  const { rows: igRows } = await query(
    `SELECT p.id, p.caption, p.posted_at, p.suggested_instrument_id, i.nickname AS instrument_nickname
       FROM instagram_posts p LEFT JOIN instruments i ON i.id = p.suggested_instrument_id
      WHERE p.status IN ('new', 'error')`,
  );
  if (!igRows.length) return { checked: 0, flagged: 0 };
  const { rows: blogRows } = await query(
    `SELECT b.id, b.title, b.tags, COALESCE(NULLIF(b.body_text, ''), b.body_plain) AS text,
            COALESCE(b.published_at, b.dated_as_of, b.created_at) AS date,
            b.instrument_id, i.nickname AS instrument_nickname
       FROM blog_posts b LEFT JOIN instruments i ON i.id = b.instrument_id`,
  );
  const scored = scoreDuplicates(igRows, blogRows);
  let flagged = 0;
  await withTransaction(async (client) => {
    for (const p of igRows) {
      const list = scored.get(p.id) || [];
      if (list.length) flagged += 1;
      // eslint-disable-next-line no-await-in-loop
      await client.query(
        `DELETE FROM instagram_duplicate_candidates
          WHERE instagram_post_id = $1 AND verdict IS NULL AND NOT dismissed AND NOT (blog_post_id = ANY($2))`,
        [p.id, list.map((c) => c.blog_post_id)],
      );
      for (const c of list) {
        // eslint-disable-next-line no-await-in-loop
        await client.query(
          `INSERT INTO instagram_duplicate_candidates (instagram_post_id, blog_post_id, score, reasons)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (instagram_post_id, blog_post_id) DO UPDATE SET score = EXCLUDED.score, reasons = EXCLUDED.reasons`,
          [p.id, c.blog_post_id, c.score, c.reasons],
        );
      }
    }
  });
  return { checked: igRows.length, flagged };
}

module.exports = {
  LIKELY,
  normText,
  suggestInstrument,
  suggestTags,
  suggestTitle,
  scoreDuplicates,
  refreshSuggestions,
  refreshDuplicates,
  syncBlog,
};
