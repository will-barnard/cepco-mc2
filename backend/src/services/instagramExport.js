'use strict';

/**
 * Reading Instagram's "Export your information" download (JSON format).
 * Pure functions -- no database, no storage -- so test/instagram.mjs can
 * check them against sample export JSON. services/instagramImport.js does
 * the IO.
 *
 * What an export looks like (2024-2026 layouts; older ones differ only in
 * folder names, which is why files are found by name, not path):
 *
 *   your_instagram_activity/media/posts_1.json   (posts_2.json, ... when big)
 *   your_instagram_activity/media/reels.json     { ig_reels_media: [...] }
 *   media/posts/202301/1234_n.jpg                the files themselves
 *
 * Each post is { media: [{ uri, creation_timestamp, title }], title?,
 * creation_timestamp? }. A single photo carries its caption in media[0].title;
 * a carousel carries it at the top level and its children have empty titles.
 * There's no post id and no link back to Instagram.
 *
 * Text comes double-encoded: the UTF-8 bytes of an emoji or an accent are
 * written as separate \u00xx escapes ("Ã©" for "é"), so every string is
 * re-read as UTF-8 before anything else looks at it.
 */

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'm4v']);
const CONTENT_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic',
  mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/mp4',
};

const ext = (uri) => (String(uri || '').toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';

/** 'image' | 'video' | null for a file path. */
function mediaKind(uri) {
  const e = ext(uri);
  if (IMAGE_EXT.has(e)) return 'image';
  if (VIDEO_EXT.has(e)) return 'video';
  return null;
}

const contentTypeFor = (uri) => CONTENT_TYPES[ext(uri)] || 'application/octet-stream';

/**
 * A file's path as the JSON names it, whatever folder the zip wraps it in:
 * everything from 'media/' on ("instagram-cepco-2026-12-15/media/posts/..."
 * and "media/posts/..." are the same file).
 */
function normUri(uri) {
  const s = String(uri || '').replace(/\\/g, '/').replace(/^\.?\//, '');
  const i = s.indexOf('media/');
  return i >= 0 ? s.slice(i) : s;
}

/** Undo the export's latin-1-escaped UTF-8 ("Ã©" -> "é"). Leaves real text alone. */
function fixText(s) {
  if (typeof s !== 'string' || !/[\u0080-ÿ]/.test(s) || /[^\u0000-ÿ]/.test(s)) return s;
  const out = Buffer.from(s, 'latin1').toString('utf8');
  return out.includes('�') ? s : out;
}

function fixDeep(v) {
  if (typeof v === 'string') return fixText(v);
  if (Array.isArray(v)) return v.map(fixDeep);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, val] of Object.entries(v)) o[k] = fixDeep(val);
    return o;
  }
  return v;
}

/** Which posts file a zip entry is, or null: 'post' | 'reel'. */
function postsFileKind(name) {
  const n = String(name).replace(/\\/g, '/');
  if (/(^|\/)posts_\d+\.json$/i.test(n)) return 'post';
  if (/(^|\/)reels\.json$/i.test(n)) return 'reel';
  return null;
}

/**
 * One posts file's JSON -> [{ source_key, kind, caption, posted_at, media }].
 * Posts with no usable file or no date are dropped.
 */
function parsePostsFile(raw, kind = 'post') {
  const json = fixDeep(raw);
  const list = Array.isArray(json) ? json
    : (json && (json.ig_reels_media || json.ig_posts_media || json.ig_posts || json.posts)) || [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const media = Array.isArray(item.media) ? item.media : [];
    const files = media
      .map((m) => ({ uri: normUri(m && m.uri), kind: mediaKind(m && m.uri) }))
      .filter((f) => f.uri && f.kind);
    if (!files.length) continue;
    const caption = (typeof item.title === 'string' && item.title.trim())
      || (media.find((m) => m && typeof m.title === 'string' && m.title.trim()) || {}).title
      || '';
    const ts = Number(item.creation_timestamp || (media[0] && media[0].creation_timestamp));
    if (!ts) continue;
    out.push({
      source_key: files[0].uri,
      kind,
      caption: String(caption).trim(),
      posted_at: new Date(ts * 1000).toISOString(),
      media: files,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Caption -> blog copy
// ---------------------------------------------------------------------------

const HASHTAG = /#([\p{L}\p{N}_]+)/gu;
const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}️‍⃣]/gu;

/** Every hashtag in a caption, lower case, without the '#'. */
function hashtags(caption) {
  return [...String(caption || '').matchAll(HASHTAG)].map((m) => m[1].toLowerCase());
}

/** "#FenderRhodes" -> "Fender Rhodes" when a hashtag sits inside a sentence. */
const hashtagAsWords = (tag) => tag.replace(/_/g, ' ').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2');

/**
 * A caption as the start of a blog post's copy: the hashtag block and
 * trailing hashtags dropped, hashtags inside sentences kept as words,
 * "link in bio" lines gone, blank lines tidied. Emoji are left for a
 * person to judge.
 */
function cleanCaption(caption) {
  const lines = String(caption || '').replace(/\r\n?/g, '\n').split('\n')
    // Trailing run of hashtags on a line ("Ready to ship! #rhodes #vintage").
    .map((l) => l.replace(/(?:\s*#[\p{L}\p{N}_]+[\s.,·•]*)+$/u, (m, off, whole) => (off === 0 ? m : '')).trimEnd())
    // A line that's only hashtags / spacer dots (the block under a caption).
    .filter((l) => !/^[\s.·•\-_]*(?:#[\p{L}\p{N}_]+[\s.,·•]*)+$/u.test(l))
    .filter((l) => !/\blink\s+(?:is\s+)?in\s+(?:our\s+|the\s+)?bio\b/i.test(l))
    .filter((l) => !/^[\s.·•\-_]+$/.test(l) || !l.trim());
  return lines.join('\n')
    .replace(HASHTAG, (m, tag) => hashtagAsWords(tag))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The first sentence of a caption, emoji-free, as a title -- or null. */
function titleFromCaption(cleaned, max = 90) {
  const plain = String(cleaned || '').replace(EMOJI, '').replace(/[ \t]{2,}/g, ' ');
  const first = plain.split(/\n|(?<=[.!?])\s+/).map((s) => s.trim()).find((s) => s.replace(/[^\p{L}\p{N}]/gu, '').length >= 3);
  if (!first) return null;
  const t = first.replace(/[.!:;,\s]+$/, '');
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 40 ? cut.lastIndexOf(' ') : cut.length)}…`;
}

module.exports = {
  mediaKind,
  contentTypeFor,
  normUri,
  fixText,
  postsFileKind,
  parsePostsFile,
  hashtags,
  cleanCaption,
  titleFromCaption,
};
