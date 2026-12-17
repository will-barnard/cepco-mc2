'use strict';

/**
 * Blog (migration 106): CEPCo's Workshop Blog on Shopify, written from MC2.
 *
 * Shopify is where posts live and are published; blog_posts mirrors them.
 *
 *   sync()          pulls every post (and the blog's tag list) from Shopify.
 *                   MC2-only fields -- needs_copy, the instrument link, a
 *                   managed post's copy/photos -- are never touched by it.
 *   uploadImage()   one photo -> Shopify Files (staged upload, fileCreate,
 *                   wait until it's processed) -> { file id, CDN url }.
 *   renderBody()    a managed post's Shopify body: copy, then the photo grid
 *                   (the same <div class="wp-gallery"> the migrated posts use,
 *                   so the theme's grid + lightbox apply), video, closing line.
 *   publish()       create / update the Shopify article from a post row.
 *
 * Posts made in MC2 are `managed`: their Shopify body is rebuilt from MC2 on
 * every save, so edits to their body in Shopify admin get overwritten. The
 * migrated WordPress posts aren't: MC2 only changes their title, tags,
 * visibility and instrument link.
 */

const { query } = require('../db');
const config = require('../config');
const shopify = require('../shopify');
const { badRequest } = require('../middleware/errors');
const catalog = require('./instrumentCatalog');

const STALE_MS = 5 * 60 * 1000;
const GALLERY_WIDTH = 600;     // what the migrated posts use; the lightbox swaps in 1800
const FILE_READY_TIMEOUT_MS = 30 * 1000;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const escapeHtml = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

function withWidth(url, width) {
  const u = String(url).replace(/([?&])width=\d+&?/, '$1').replace(/[?&]$/, '');
  return `${u}${u.includes('?') ? '&' : '?'}width=${width}`;
}

/** Tags: trimmed, de-duplicated (case-insensitively, first spelling wins). */
function cleanTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of tags) {
    const t = String(raw ?? '').trim().replace(/\s+/g, ' ').replace(/,/g, '').slice(0, 80);
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out;
}

function userErrors(payload, field = 'userErrors') {
  const errs = (payload && payload[field]) || [];
  if (errs.length) {
    const err = badRequest(`Shopify: ${errs.map((e) => e.message).join('; ')}`);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Copy -> HTML
//
// The editor is plain text: a blank line starts a new paragraph, a single
// line break stays a line break, and **bold**. Links, any of:
//   [link text](https://...)   the editor's Link button writes this; the
//                              address can also be site-relative
//                              (/products/...) or skip the https://
//   https://... / www....      a bare address becomes a link to itself
//   name@example.com           a bare email becomes a mailto link
// Everything is escaped first, so nothing typed can inject markup into the
// storefront.
// ---------------------------------------------------------------------------

/** A typed address as an href, or null if it isn't one we'll link. */
function normalizeHref(raw) {
  const u = String(raw || '').trim();
  if (/^(https?:\/\/|mailto:)\S+$/i.test(u)) return u;
  if (/^\/[^\s/]\S*$/.test(u)) return u;                       // /products/... on the site
  if (/^www\.\S+\.\S+$/i.test(u) || /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(u)) return `https://${u}`;
  if (/^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(u)) return `mailto:${u}`;
  return null;
}

/** Trailing punctuation belongs to the sentence, not the address. */
function trimUrl(url) {
  let u = url;
  for (;;) {
    const last = u.slice(-1);
    if (/[.,!?;:'"]/.test(last)) { u = u.slice(0, -1); continue; }
    if (last === ')' && (u.match(/\(/g) || []).length < (u.match(/\)/g) || []).length) { u = u.slice(0, -1); continue; }
    return u;
  }
}

const bold = (s) => s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

function inlineHtml(text) {
  // Links are swapped for placeholders while the rest is worked on, so a
  // link's address never gets linked (or bolded) a second time.
  const held = [];
  const hold = (html) => `\u0000${held.push(html) - 1}\u0000`;

  let s = String(text ?? '');
  // [label](address) -- read before escaping so the address is intact.
  s = s.replace(/\[([^\]\n]+)\]\(\s*([^)\s]+)\s*\)/g, (m, label, addr) => {
    const href = normalizeHref(addr);
    return href ? hold(`<a href="${escapeHtml(href)}">${bold(escapeHtml(label))}</a>`) : m;
  });
  // Bare addresses.
  s = s.replace(/\b(?:https?:\/\/|www\.)[^\s<>\u0000]+/gi, (m) => {
    const url = trimUrl(m);
    const rest = m.slice(url.length);
    return hold(`<a href="${escapeHtml(normalizeHref(url) || url)}">${escapeHtml(url)}</a>`) + rest;
  });
  // Bare emails.
  s = s.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, (m) => {
    const email = trimUrl(m);
    return hold(`<a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>`) + m.slice(email.length);
  });

  s = bold(escapeHtml(s));
  return s.replace(/\u0000(\d+)\u0000/g, (m, i) => held[Number(i)]);
}

function textToHtml(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${p.split('\n').map(inlineHtml).join('<br>')}</p>`)
    .join('\n');
}

/** YouTube id from any of the usual URL shapes, or null. */
function youtubeId(url) {
  const s = String(url || '').trim();
  const m = s.match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([\w-]{11})/);
  return m ? m[1] : null;
}

function renderBody(post, photos) {
  const parts = [];
  const copy = textToHtml(post.body_text);
  if (copy) parts.push(copy);
  if (photos.length) {
    const imgs = photos.map((p) => `<img src="${escapeHtml(withWidth(p.url, GALLERY_WIDTH))}" alt="${escapeHtml(p.alt || '')}" loading="lazy">`);
    parts.push(`<div class="wp-gallery">\n${imgs.join('')}\n</div>`);
  }
  const vid = youtubeId(post.video_url);
  if (vid) {
    parts.push('<p style="text-align: center;"><iframe title="YouTube video player" '
      + `src="https://www.youtube.com/embed/${vid}" width="560" height="315" frameborder="0" `
      + 'allowfullscreen="allowfullscreen"></iframe></p>');
  }
  if (post.closing_line && post.closing_line.trim()) {
    parts.push(`<h4>${inlineHtml(post.closing_line.trim())}</h4>`);
  }
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------
// Sync from Shopify
// ---------------------------------------------------------------------------

const ARTICLE_FIELDS = `id title handle tags isPublished publishedAt updatedAt
  author { name } image { url }`;

async function findBlog() {
  const data = await shopify.graphql(`{ blogs(first: 25) { nodes { id title handle tags } } }`);
  const blogs = data.blogs.nodes;
  const blog = blogs.find((b) => b.handle === config.shopify.blogHandle) || blogs[0];
  if (!blog) throw badRequest('The Shopify store has no blog to post to');
  return blog;
}

let syncing = null;

async function doSync() {
  const blog = await findBlog();
  const seen = [];
  let after = null;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const data = await shopify.graphql(
      `query($id: ID!, $after: String) {
         blog(id: $id) { articles(first: 100, after: $after) {
           nodes { ${ARTICLE_FIELDS} body } pageInfo { hasNextPage endCursor } } } }`,
      { id: blog.id, after },
    );
    const conn = data.blog.articles;
    for (const a of conn.nodes) {
      seen.push(a.id);
      // eslint-disable-next-line no-await-in-loop
      await upsertFromShopify(a);
    }
    if (!conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  // Gone from Shopify (deleted in admin): gone here too.
  if (seen.length) {
    await query(
      'DELETE FROM blog_posts WHERE shopify_article_id IS NOT NULL AND NOT (shopify_article_id = ANY($1))',
      [seen],
    );
  }
  await query(
    `UPDATE blog_sync_state SET shopify_blog_id = $1, blog_title = $2, blog_handle = $3,
            tags = $4, synced_at = now() WHERE id = 1`,
    [blog.id, blog.title, blog.handle, blog.tags || []],
  );
}

/** An article body's text, for comparing posts (the Instagram duplicate check). */
function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|h\d|li)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&rsquo;|&lsquo;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"').replace(/&[a-z]+;|&#\d+;/gi, ' ')
    .replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim()
    .slice(0, 20000);
}

/**
 * The <img> URLs in an article body (migration 110) -- the migrated
 * WordPress posts only have their photos in there, and the Instagram photo
 * check needs them. Absolute https URLs, no duplicates, no tracking pixels.
 */
function bodyImageUrls(html) {
  const out = new Set();
  const re = /<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(String(html || ''))) && out.size < 60) {
    let url = m[1].trim().replace(/&amp;/g, '&');
    if (url.startsWith('//')) url = `https:${url}`;
    if (!/^https?:\/\//i.test(url) || /\.(svg|gif)(\?|$)/i.test(url)) continue;
    out.add(url);
  }
  return [...out];
}

// $11 is cast: inside COALESCE with a bare '{}' Postgres would otherwise
// type the parameter as text and refuse it for a text[] column.
async function upsertFromShopify(a) {
  const hasBody = a.body !== undefined;
  await query(
    `INSERT INTO blog_posts (shopify_article_id, title, handle, tags, author_name, is_published,
                             published_at, featured_image_url, shopify_updated_at, body_plain, body_image_urls)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::text[], '{}'))
     ON CONFLICT (shopify_article_id) DO UPDATE SET
       title = EXCLUDED.title, handle = EXCLUDED.handle, tags = EXCLUDED.tags,
       author_name = EXCLUDED.author_name, is_published = EXCLUDED.is_published,
       published_at = EXCLUDED.published_at, featured_image_url = EXCLUDED.featured_image_url,
       shopify_updated_at = EXCLUDED.shopify_updated_at, body_plain = EXCLUDED.body_plain,
       body_image_urls = COALESCE($11::text[], blog_posts.body_image_urls)`,
    [a.id, a.title, a.handle, a.tags || [], a.author ? a.author.name : null, a.isPublished,
      a.publishedAt, a.image ? a.image.url : null, a.updatedAt, hasBody ? htmlToText(a.body) : null,
      hasBody ? bodyImageUrls(a.body) : null],
  );
}

/** Pull from Shopify. One at a time: a second caller waits on the first. */
function sync() {
  if (!syncing) syncing = doSync().finally(() => { syncing = null; });
  return syncing;
}

async function syncState() {
  const { rows: [s] } = await query('SELECT * FROM blog_sync_state WHERE id = 1');
  return s;
}

/** Sync only if the mirror is older than a few minutes. */
async function syncIfStale() {
  const s = await syncState();
  if (!s.synced_at || Date.now() - new Date(s.synced_at).getTime() > STALE_MS) await sync();
}

async function blogId() {
  let s = await syncState();
  if (!s.shopify_blog_id) { await sync(); s = await syncState(); }
  return s.shopify_blog_id;
}

// ---------------------------------------------------------------------------
// Photos -> Shopify Files
// ---------------------------------------------------------------------------

async function uploadImage({ buffer, filename, mimeType, alt }) {
  const name = String(filename || 'photo.jpg').replace(/[^\w.\-]+/g, '-').slice(-80) || 'photo.jpg';
  const mime = mimeType && /^image\//.test(mimeType) ? mimeType : 'image/jpeg';

  const staged = await shopify.graphql(
    `mutation($input: [StagedUploadInput!]!) {
       stagedUploadsCreate(input: $input) {
         stagedTargets { url resourceUrl parameters { name value } }
         userErrors { field message } } }`,
    { input: [{ filename: name, mimeType: mime, resource: 'IMAGE', httpMethod: 'POST', fileSize: String(buffer.length) }] },
  );
  userErrors(staged.stagedUploadsCreate);
  const target = staged.stagedUploadsCreate.stagedTargets[0];

  const form = new FormData();
  for (const p of target.parameters) form.append(p.name, p.value);
  form.append('file', new Blob([buffer], { type: mime }), name);
  const up = await fetch(target.url, { method: 'POST', body: form });
  if (!up.ok) throw new Error(`Shopify upload failed (HTTP ${up.status})`);

  const created = await shopify.graphql(
    `mutation($files: [FileCreateInput!]!) {
       fileCreate(files: $files) {
         files { id fileStatus ... on MediaImage { image { url } } }
         userErrors { field message } } }`,
    { files: [{ originalSource: target.resourceUrl, contentType: 'IMAGE', alt: alt || null, duplicateResolutionMode: 'APPEND_UUID' }] },
  );
  userErrors(created.fileCreate);
  let file = created.fileCreate.files[0];

  // Files are processed asynchronously: the CDN url appears once it's READY.
  const deadline = Date.now() + FILE_READY_TIMEOUT_MS;
  while (!(file.image && file.image.url) && file.fileStatus !== 'FAILED' && Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await sleep(1000);
    // eslint-disable-next-line no-await-in-loop
    const data = await shopify.graphql(
      `query($id: ID!) { node(id: $id) { ... on MediaImage { id fileStatus image { url } } } }`,
      { id: file.id },
    );
    file = data.node || file;
  }
  if (file.fileStatus === 'FAILED') throw new Error('Shopify could not process that photo');
  if (!(file.image && file.image.url)) throw new Error('Shopify is still processing that photo — try again in a moment');
  return { shopify_file_id: file.id, url: file.image.url };
}

// ---------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------

const DRAFT_TITLE = 'Untitled draft';

/** What a post needs before it can go on the site. */
function assertPublishable(post, photos) {
  if (!post.title || post.title === DRAFT_TITLE) throw badRequest('Give the post a title before publishing');
  if (!photos.length && !(post.body_text && post.body_text.trim())) throw badRequest('Add some photos (or some copy) before publishing');
}

async function loadPhotos(postId) {
  const { rows } = await query(
    'SELECT * FROM blog_post_photos WHERE post_id = $1 ORDER BY sort_order, id', [postId],
  );
  return rows;
}

function articleImage(post, photos) {
  const featured = photos.find((p) => p.is_featured) || photos[0];
  return featured ? { url: featured.url, altText: featured.alt || post.title } : null;
}

const ARTICLE_RESULT = `article { ${ARTICLE_FIELDS} } userErrors { field message }`;

/**
 * Create or update the post's Shopify article and return it. A managed post
 * sends its rebuilt body, summary, author and featured image; a migrated one
 * only what MC2 edits (title, tags, visibility, date). Touches no MC2 rows -- the
 * caller saves once Shopify has taken the change, so a rejected save leaves
 * MC2 as it was.
 */
async function pushToShopify(post, photos = []) {
  const input = {
    title: post.title,
    tags: post.tags || [],
    isPublished: !!post.is_published,
  };
  if (post.managed) {
    input.body = renderBody(post, photos);
    input.summary = post.summary && post.summary.trim() ? `<p>${escapeHtml(post.summary.trim())}</p>` : '';
    const image = articleImage(post, photos);
    if (image) input.image = image;
    if (post.author_name) input.author = { name: post.author_name };
  }
  // Past-dating: post.publish_date is only set when someone picked a date
  // (a draft published "as of" an earlier day, or a live post re-dated).
  if (post.publish_date) input.publishDate = post.publish_date;

  if (post.shopify_article_id) {
    const data = await shopify.graphql(
      `mutation($id: ID!, $article: ArticleUpdateInput!) { articleUpdate(id: $id, article: $article) { ${ARTICLE_RESULT} } }`,
      { id: post.shopify_article_id, article: input },
    );
    userErrors(data.articleUpdate);
    return data.articleUpdate.article;
  }
  const data = await shopify.graphql(
    `mutation($article: ArticleCreateInput!) { articleCreate(article: $article) { ${ARTICLE_RESULT} } }`,
    { article: { ...input, blogId: await blogId(), author: { name: post.author_name || 'The Chicago Electric Piano Co.' } } },
  );
  userErrors(data.articleCreate);
  return data.articleCreate.article;
}

/** The mirror columns a Shopify article fills. */
function articleColumns(article) {
  return {
    shopify_article_id: article.id,
    handle: article.handle,
    tags: article.tags || [],
    is_published: article.isPublished,
    published_at: article.publishedAt,
    featured_image_url: article.image ? article.image.url : null,
    shopify_updated_at: article.updatedAt,
  };
}

async function deleteArticle(shopifyArticleId) {
  const data = await shopify.graphql(
    'mutation($id: ID!) { articleDelete(id: $id) { deletedArticleId userErrors { field message } } }',
    { id: shopifyArticleId },
  );
  userErrors(data.articleDelete);
}

/** Public URL of a post on the storefront. */
async function storefrontUrl(handle) {
  if (!handle) return null;
  const s = await syncState();
  return `https://chicagoelectricpiano.com/blogs/${s.blog_handle || config.shopify.blogHandle}/${handle}`;
}

// ---------------------------------------------------------------------------
// Tags suggested by an instrument
// ---------------------------------------------------------------------------

const MARK_TAGS = { mk1: 'Mark I', mk2: 'Mark II', mk5: 'Mark V', mk7: 'MK7', mk8: 'MK8' };
const FAMILY_TAGS = { rhodes: 'Rhodes', wurlitzer: 'Wurlitzer', hohner: 'Hohner' };
const CUSTOM_TAGS = { rhodes: 'Custom Rhodes', wurlitzer: 'Custom Wurlitzer', hohner: 'Custom Clavinet' };

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Existing blog tags that fit the piece: its family, its Mark, any tag named
 * in its model ("Clavinet D6", "200A", "Piano Bass"), Custom Shop when it's
 * had Custom Shop work, For Sale when it's in stock. Only tags the blog
 * already uses, so a suggestion never invents a new category.
 */
async function suggestTagsForInstrument(instrumentId) {
  // Mark isn't a column of its own (migration 089): it's the piece's
  // override over its catalog model's, read the same way as everywhere else.
  const { rows: [inst] } = await query(
    `SELECT i.family, i.model, i.year, i.ownership, i.sale_status, mf.chain AS model_chain,
            (COALESCE(mf.attrs, '{}'::jsonb) || i.attr_overrides)->>'mark' AS mark,
            EXISTS (SELECT 1 FROM tickets t WHERE t.instrument_id = i.id
                     AND (t.category_key = 'custom_shop' OR t.subcategory_key = 'custom_shop')) AS custom_shop
       FROM instruments i ${catalog.FACTS_JOIN} WHERE i.id = $1`,
    [instrumentId],
  );
  if (!inst) return [];
  const s = await syncState();
  const known = new Map((s.tags || []).map((t) => [t.toLowerCase(), t]));
  const want = [];
  const add = (t) => { const k = known.get(String(t).toLowerCase()); if (k) want.push(k); };

  if (FAMILY_TAGS[inst.family]) add(FAMILY_TAGS[inst.family]);
  if (inst.mark && MARK_TAGS[inst.mark]) add(MARK_TAGS[inst.mark]);
  const text = ` ${inst.model || ''} ${inst.model_chain || ''} `;
  for (const tag of known.values()) {
    if (tag.length < 3) continue;
    if (new RegExp(`(^|[^\\w])${escapeRe(tag)}([^\\w]|$)`, 'i').test(text)) want.push(tag);
  }
  if (inst.year) add(String(inst.year));
  if (inst.custom_shop) {
    add('Custom Shop');
    if (CUSTOM_TAGS[inst.family]) add(CUSTOM_TAGS[inst.family]);
  }
  if (inst.ownership !== 'customer' && inst.sale_status === 'available') add('For Sale');
  return cleanTags(want);
}

module.exports = {
  bodyImageUrls,
  upsertFromShopify,
  sync,
  syncIfStale,
  syncState,
  uploadImage,
  DRAFT_TITLE,
  assertPublishable,
  pushToShopify,
  articleColumns,
  deleteArticle,
  loadPhotos,
  renderBody,
  textToHtml,
  youtubeId,
  cleanTags,
  storefrontUrl,
  suggestTagsForInstrument,
  htmlToText,
};
