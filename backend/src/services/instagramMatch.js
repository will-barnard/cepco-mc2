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
 *   + "Same photo"       refreshDuplicates folds in services/photoMatch.js:
 *                        a blog post sharing a photo with the Instagram post
 *                        is a candidate whatever the text says.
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
//
// The shop builds a lot of alike instruments -- walnut cases, plexi lids, the
// same Stage 73 again and again -- so shared wording proves nothing. A blog
// post is only a real candidate when something IDENTIFIES the instrument on
// both sides (an "anchor"):
//   - the same instrument in MC2 (the caption's guess = the post's link)
//   - the same serial number
//   - the same nickname or owner name from MC2
// and an anchor only counts when it's rare (a word in half the posts, like
// the shop's own zip code, identifies nothing).
//
// Without an anchor a pair is flagged only when it was posted within a few
// weeks AND reads closely alike once shop vocabulary is set aside (the same
// job announced twice) -- and then only as "maybe", never "likely".
//
// Anything that contradicts rules the pair out: different serials,
// different linked instruments, a Rhodes vs a Wurlitzer. Different years
// mentioned (a 1974 vs a 1979; a build from 2026 vs a post from 2023) count
// heavily against it.
// ---------------------------------------------------------------------------

const DUP_VERSION = 3;              // bump to re-score everything waiting at startup (3: photo check)
const TEXT_ONLY_WINDOW_DAYS = 45;   // no anchor: only "the same job announced twice"
const TEXT_ONLY_MIN_SIMILARITY = 0.45;
const MAX_ANCHOR_DOCS = 5;          // an "identifier" in more posts than this identifies nothing
const MIN_SCORE = 0.2;
const LIKELY = 0.6;                 // only reachable with an anchor
const MAX_CANDIDATES = 3;
const DAY = 24 * 3600 * 1000;

const STOP = new Set(`the and for with this that from have has had was were are our you your its it's just
  out all new now one two get got can will what when who how here there they them their more some very
  about into over back also been than then only off but not any each much many most such even well
  still made make making work worked working shop today week day year years great good love loved thanks
  thank check come came available instagram link bio post photo photos pic pics video more info dm
  full fresh another first last little nice cool awesome amazing perfect lovely right left side inside`.split(/\s+/));

// What the shop builds and says again and again: never evidence of anything.
const SHOP_VOCAB = new Set(`walnut oak maple cherry mahogany birch ash ebony rosewood teak veneer wood wooden hardwood
  plexi plexiglass acrylic lucite lid lids top tops case cases cabinet cabinets tolex vinyl leather naugahyde
  finish finished refinish refinished lacquer oil oiled stain stained paint painted color colour colors colours
  black white red blue green cream orange yellow purple pink brown grey gray silver gold chrome sparkle tan
  custom shop build built builds building restored restoration restorations restore restoring refurb refurbished
  rebuilt rebuild overhaul overhauled serviced service setup regulated regulation voiced voicing tuned tuning
  rhodes fender wurlitzer wurli wurly hohner clavinet clav pianet mellotron piano pianos keyboard keyboards
  electric vintage classic original mark mk1 mk2 mk5 mk7 mk8 stage suitcase student bass seventy eighty
  54 61 64 66 73 88 112 200a 200 140 140b 120 145 206 207 214 270 d6 e7 clavinet
  harp tines tine hammer hammers tips grommets dampers damper keys key keybed action pickups pickup preamp
  amp amps speaker speakers legs leg stand stands pedal pedals sustain bench lamp nameplate rail bars bar tonebar
  tonebars reeds reed cover covers handles latches casters tremolo vibrato knobs
  sounds sound sounding playing play plays tone tones gig gigs studio ready ship shipping shipped sale sold order
  orders customer customers client clients home headed heading going went beautiful gorgeous stunning killer sweet`.split(/\s+/));

const FAMILY_WORDS = {
  rhodes: 'rhodes', fender: 'rhodes', wurlitzer: 'wurlitzer', wurli: 'wurlitzer', wurly: 'wurlitzer',
  clavinet: 'hohner', clav: 'hohner', pianet: 'hohner', hohner: 'hohner', mellotron: 'mellotron', yamaha: 'yamaha',
};
const YEAR_RE = /\b(19[5-9]\d|20[0-3]\d)\b/g;
// Serial-shaped: five or more digits, maybe a letter or two in front/behind.
const SERIAL_RE = /\b[a-z]{0,2}\d{5,}[a-z]?\b/gi;

/** Words that could say something specific: no stopwords, shop vocabulary or bare years. */
function tokenize(text) {
  return normText(text).trim().split(' ')
    .filter((w) => w && !STOP.has(w) && !SHOP_VOCAB.has(w) && !/^(19|20)\d\d$/.test(w)
      && (w.length >= 3 || /\d/.test(w)));
}

/**
 * What identifies the instrument in a piece of text. `names` are MC2's
 * nicknames and owner names, normalised ({ phrase: ' big red ', label }).
 */
function identity(text, names) {
  const raw = String(text || '');
  const hay = normText(raw);
  const families = new Set();
  for (const w of hay.trim().split(' ')) if (FAMILY_WORDS[w]) families.add(FAMILY_WORDS[w]);
  return {
    serials: new Set((raw.match(SERIAL_RE) || []).map((s) => s.toLowerCase())),
    years: new Set(raw.match(YEAR_RE) || []),
    families,
    names: new Set(names.filter((n) => hay.includes(n.phrase)).map((n) => n.label)),
  };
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

const intersect = (a, b) => [...a].filter((x) => b.has(x));

function gapText(days) {
  if (days < 1) return 'Posted the same day';
  if (days < 60) { const d = Math.round(days); return `Posted ${d} day${d === 1 ? '' : 's'} apart`; }
  if (days < 365) return `Posted ${Math.round(days / 30)} months apart`;
  const y = Math.round((days / 365) * 10) / 10;
  return `Posted ${y} years apart`;
}

/**
 * igPosts:   [{ id, caption, posted_at, suggested_instrument_id }]
 * blogPosts: [{ id, title, tags, text, date, instrument_id }]
 * names:     MC2 nicknames / owner names ({ phrase, label }), see identityNames()
 * -> Map(instagram post id -> [{ blog_post_id, score, reasons, anchors, conflicts }]), best first.
 */
function scoreDuplicates(igPosts, blogPosts, { names = [] } = {}) {
  const igText = igPosts.map((p) => `${p.caption || ''} ${ig.hashtags(p.caption).join(' ')}`);
  const blogText = blogPosts.map((b) => `${b.title || ''}\n${(b.tags || []).join(' ')}\n${String(b.text || '').slice(0, 6000)}`);
  const igIds = igText.map((t) => identity(t, names));
  const blogIds = blogText.map((t) => identity(t, names));

  // How many posts each would-be identifier turns up in.
  const seen = new Map();
  for (const id of [...igIds, ...blogIds]) {
    for (const k of [...id.serials].map((s) => `s:${s}`).concat([...id.names].map((n) => `n:${n}`))) {
      seen.set(k, (seen.get(k) || 0) + 1);
    }
  }
  const rare = (k) => (seen.get(k) || 0) <= MAX_ANCHOR_DOCS;

  const igDocs = igText.map((t) => tokenize(ig.cleanCaption(t)));
  const blogDocs = blogText.map((t) => tokenize(t));
  const all = [...igDocs, ...blogDocs];
  const df = new Map();
  for (const d of all) for (const t of new Set(d)) df.set(t, (df.get(t) || 0) + 1);
  const idf = new Map();
  for (const [t, n] of df) idf.set(t, Math.log((all.length + 1) / (n + 0.5)));
  const blogVecs = blogDocs.map((d) => vector(d, idf));

  const out = new Map();
  igPosts.forEach((p, i) => {
    const pv = vector(igDocs[i], idf);
    const pid = igIds[i];
    const posted = new Date(p.posted_at).getTime();
    const found = [];
    blogPosts.forEach((b, j) => {
      const bid = blogIds[j];
      // Ruled out outright.
      if (p.suggested_instrument_id && b.instrument_id && p.suggested_instrument_id !== b.instrument_id) return;
      if (pid.serials.size && bid.serials.size && !intersect(pid.serials, bid.serials).length) return;
      if (pid.families.size && bid.families.size && !intersect(pid.families, bid.families).length) return;

      const anchors = [];
      if (p.suggested_instrument_id && p.suggested_instrument_id === b.instrument_id) anchors.push('Same instrument in MC2');
      for (const s of intersect(pid.serials, bid.serials)) if (rare(`s:${s}`)) anchors.push(`Same serial ${s.toUpperCase()}`);
      for (const n of intersect(pid.names, bid.names)) if (rare(`n:${n}`)) anchors.push(`Both name “${n}”`);

      const conflicts = [];
      if (pid.years.size && bid.years.size && !intersect(pid.years, bid.years).length) {
        conflicts.push(`Different years mentioned (${[...pid.years].join('/')} vs ${[...bid.years].join('/')})`);
      }
      const days = b.date ? Math.abs(posted - new Date(b.date).getTime()) / DAY : Infinity;
      const sim = cosine(pv, blogVecs[j]);
      const reasons = [];

      let score;
      if (anchors.length) {
        score = 0.6 + 0.3 * sim + (days <= 30 ? 0.1 : 0);
        if (conflicts.length) score -= 0.25;
        if (days > 365) { score -= 0.2; reasons.push('Far apart — may be a later job on the same instrument'); }
      } else {
        // Nothing identifies it: only the same job announced twice, close together.
        if (conflicts.length || days > TEXT_ONLY_WINDOW_DAYS || sim < TEXT_ONLY_MIN_SIMILARITY) return;
        score = Math.min(LIKELY - 0.15, sim * 0.8);
        reasons.push('Nothing identifies the same instrument — similar wording, posted close together');
      }
      if (score < MIN_SCORE) return;
      if (Number.isFinite(days)) reasons.push(gapText(days));
      const shared = [...pv.v.keys()].filter((t) => blogVecs[j].v.has(t))
        .sort((x, y) => idf.get(y) - idf.get(x)).slice(0, 4);
      if (shared.length) reasons.push(`Both mention ${shared.map((t) => `“${t}”`).join(', ')}`);
      found.push({
        blog_post_id: b.id, score: Math.max(0, Math.min(1, Math.round(score * 100) / 100)), reasons, anchors, conflicts,
      });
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

/** MC2's nicknames and owner names, as identifiers to look for in text. */
async function identityNames() {
  const { rows } = await query(
    `SELECT nickname AS name, 'nickname' AS kind FROM instruments WHERE nickname IS NOT NULL
     UNION SELECT name, 'customer' FROM customers WHERE name IS NOT NULL`,
  );
  const out = new Map();
  for (const { name, kind } of rows) {
    const phrase = normText(name);
    const words = phrase.trim().split(' ').filter(Boolean);
    if (phrase.trim().length < 4) continue;
    if (words.length === 1) {
      // A one-word owner name ("Dave") identifies no one; a one-word nickname
      // ("Bertha") does, unless it's a word captions use anyway ("Red").
      if (kind === 'customer') continue;
      if (GENERIC_NAMES.has(words[0]) || SHOP_VOCAB.has(words[0]) || STOP.has(words[0])) continue;
    }
    if (!out.has(phrase)) out.set(phrase, { phrase, label: String(name).trim() });
  }
  return [...out.values()];
}

/**
 * Re-score every post still waiting (new or errored) against the whole
 * blog. Pulls from Shopify first so migrated posts' text is current; a
 * Shopify hiccup just means scoring against what MC2 already has. Keeps
 * every candidate a person has ruled on; a candidate whose evidence changed
 * loses dry-dock's old verdict so it gets checked again.
 */
async function refreshDuplicates({ sync = true, photoMatches = null } = {}) {
  if (sync) await syncBlog();
  // The photo check (services/photoMatch.js, migration 110): the same photo
  // on both sides is the strongest anchor there is. From stored
  // fingerprints only -- fingerprinting new photos is photoMatch.start()'s job.
  let photos = photoMatches;
  if (!photos) {
    try {
      // eslint-disable-next-line global-require
      photos = (await require('./photoMatch').compare()).blog;
    } catch (err) {
      console.warn('[instagram] photo comparison failed, text only:', err.message);
      photos = new Map();
    }
  }
  const { rows: igRows } = await query(
    `SELECT p.id, p.caption, p.posted_at, p.suggested_instrument_id
       FROM instagram_posts p WHERE p.status IN ('new', 'error')`,
  );
  if (!igRows.length) return { checked: 0, flagged: 0 };
  const { rows: blogRows } = await query(
    `SELECT b.id, b.title, b.tags, COALESCE(NULLIF(b.body_text, ''), b.body_plain) AS text,
            COALESCE(b.published_at, b.dated_as_of, b.created_at) AS date, b.instrument_id
       FROM blog_posts b`,
  );
  const scored = scoreDuplicates(igRows, blogRows, { names: await identityNames() });
  let flagged = 0;
  await withTransaction(async (client) => {
    for (const p of igRows) {
      const list = (scored.get(p.id) || []).map((c) => ({ ...c, photo_pairs: [] }));
      for (const [blogPostId, pairs] of photos.get(p.id) || []) {
        const label = pairs.length > 1 ? `Same photo ×${pairs.length}` : 'Same photo';
        const had = list.find((c) => c.blog_post_id === blogPostId);
        if (had) {
          had.anchors = [label, ...had.anchors];
          had.score = 1;
          had.photo_pairs = pairs;
        } else {
          list.push({
            blog_post_id: blogPostId, score: 1, reasons: [], anchors: [label], conflicts: [], photo_pairs: pairs,
          });
        }
      }
      list.sort((x, y) => y.score - x.score);
      if (list.length) flagged += 1;
      // eslint-disable-next-line no-await-in-loop
      await client.query(
        `DELETE FROM instagram_duplicate_candidates
          WHERE instagram_post_id = $1 AND NOT dismissed AND NOT (blog_post_id = ANY($2))`,
        [p.id, list.map((c) => c.blog_post_id)],
      );
      for (const c of list) {
        // eslint-disable-next-line no-await-in-loop
        await client.query(
          `INSERT INTO instagram_duplicate_candidates (instagram_post_id, blog_post_id, score, reasons, anchors, conflicts, photo_pairs)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (instagram_post_id, blog_post_id) DO UPDATE SET
             score = EXCLUDED.score, reasons = EXCLUDED.reasons, anchors = EXCLUDED.anchors, conflicts = EXCLUDED.conflicts,
             photo_pairs = EXCLUDED.photo_pairs,
             verdict = CASE WHEN instagram_duplicate_candidates.anchors IS DISTINCT FROM EXCLUDED.anchors
                              OR instagram_duplicate_candidates.conflicts IS DISTINCT FROM EXCLUDED.conflicts
                            THEN NULL ELSE instagram_duplicate_candidates.verdict END`,
          [p.id, c.blog_post_id, c.score, c.reasons, c.anchors, c.conflicts, JSON.stringify(c.photo_pairs || [])],
        );
      }
    }
    await client.query('UPDATE instagram_posts SET dup_version = $2 WHERE id = ANY($1)', [igRows.map((r) => r.id), DUP_VERSION]);
  });
  return { checked: igRows.length, flagged };
}

/** At startup: re-score in the background if the rules changed since the last scoring. */
async function recheckIfStale() {
  const { rows: [r] } = await query(
    "SELECT count(*)::int AS n FROM instagram_posts WHERE status IN ('new', 'error') AND dup_version < $1",
    [DUP_VERSION],
  );
  if (r.n) {
    const out = await refreshDuplicates();
    console.log(`[instagram] re-scored ${out.checked} posts against the blog (rules v${DUP_VERSION}); ${out.flagged} flagged`);
  }
}

module.exports = {
  LIKELY,
  normText,
  tokenize,
  identity,
  suggestInstrument,
  suggestTags,
  suggestTitle,
  scoreDuplicates,
  refreshSuggestions,
  refreshDuplicates,
  recheckIfStale,
  syncBlog,
};
