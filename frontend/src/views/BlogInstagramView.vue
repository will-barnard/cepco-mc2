<script setup>
/**
 * Blog -> From Instagram (admins). Catching the Workshop Blog up on posts
 * that only ever went to Instagram (backend routes/blogInstagram.js).
 *
 *   1. Upload Instagram's "Export your information" zip (JSON). Big exports
 *      come in parts; upload each, in any order.
 *   2. MC2 guesses a title, instrument and tags for each post, and flags
 *      blog posts that may already cover it. "Check with dry-dock" asks
 *      Will's workers for a second opinion on those flags.
 *   3. Make drafts -- one per post, or several posts combined into one.
 *      Drafts appear in the Blog list (Needs copy when the caption was thin)
 *      and go on the site dated when they were on Instagram.
 *
 * Video isn't brought over: a post with video gets "Video to add" on its
 * draft, and the file can be opened here to download for YouTube.
 */
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import api from '../api';

const route = useRoute();
const router = useRouter();

const FILTERS = [
  { key: 'ready', label: 'Ready', empty: 'Nothing waiting — everything is drafted, skipped or flagged.' },
  { key: 'duplicates', label: 'Maybe on the blog', empty: 'No possible duplicates to look at.' },
  { key: 'video_only', label: 'Video only', empty: 'No video-only posts waiting.' },
  { key: 'working', label: 'Drafting', empty: 'Nothing being drafted right now.' },
  { key: 'problems', label: 'Problems', empty: 'No problems.' },
  { key: 'drafted', label: 'Drafted', empty: 'Nothing drafted yet.' },
  { key: 'skipped', label: 'Skipped', empty: 'Nothing skipped.' },
  { key: 'all', label: 'All', empty: 'No Instagram posts yet — upload an export above.' },
];
const filter = ref(FILTERS.some((f) => f.key === route.query.filter) ? route.query.filter : 'ready');
const q = ref('');
const sort = ref('newest');
const page = ref(1);

const status = ref(null);
const list = ref(null);
const loading = ref(true);
const error = ref('');
const notice = ref('');
const selected = ref(new Set());
const expanded = ref(new Set());
const busy = ref(false);

// ---------------------------------------------------------------------------
// Loading + polling
// ---------------------------------------------------------------------------
async function loadStatus() {
  status.value = await api.get('/blog/instagram/status');
}
async function loadList() {
  list.value = await api.get('/blog/instagram/posts', { filter: filter.value, q: q.value.trim(), sort: sort.value, page: page.value });
  // Keep only selections still on this page.
  const ids = new Set(list.value.posts.map((p) => p.id));
  selected.value = new Set([...selected.value].filter((id) => ids.has(id)));
}
async function load() {
  error.value = '';
  try { await Promise.all([loadStatus(), loadList()]); } catch (err) { error.value = err.message; } finally { loading.value = false; }
}

const activeWork = computed(() => {
  const s = status.value;
  if (!s) return false;
  return s.imports.some((i) => i.status === 'processing') || s.counts.working > 0 || s.judge?.running || s.photos?.running;
});
let pollTimer = null;
let wasActive = false;
function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    try {
      await loadStatus();
      // Refresh the list as work lands, and once more when it finishes.
      if (activeWork.value || wasActive) await loadList();
    } catch { /* keep polling */ }
    wasActive = activeWork.value;
    schedulePoll();
  }, activeWork.value ? 3000 : 15000);
}

function setFilter(key) {
  filter.value = key;
  page.value = 1;
  router.replace({ query: key === 'ready' ? {} : { filter: key } });
}
let searchTimer = null;
watch(q, () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { page.value = 1; loadList().catch((e) => { error.value = e.message; }); }, 300); });
watch([filter, sort, page], () => loadList().catch((e) => { error.value = e.message; }));

// ---------------------------------------------------------------------------
// Upload (XHR for progress: exports are big)
// ---------------------------------------------------------------------------
const uploadPct = ref(null);
const fileInput = ref(null);
function uploadZip(ev) {
  const file = ev.target.files?.[0];
  if (!file) return;
  error.value = '';
  notice.value = '';
  const form = new FormData();
  form.append('export', file);
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/blog/instagram/uploads');
  xhr.withCredentials = true;
  xhr.upload.onprogress = (e) => { if (e.lengthComputable) uploadPct.value = Math.round((e.loaded / e.total) * 100); };
  xhr.onload = async () => {
    uploadPct.value = null;
    if (fileInput.value) fileInput.value.value = '';
    if (xhr.status >= 200 && xhr.status < 300) {
      notice.value = `Uploaded ${file.name} — reading it now. This can take a few minutes for a big export.`;
      await loadStatus();
      schedulePoll();
    } else {
      let msg = `Upload failed (${xhr.status})`;
      try { msg = JSON.parse(xhr.responseText).error || msg; } catch { /* not JSON */ }
      if (xhr.status === 413) msg = 'That file is bigger than the server accepts. Ask Instagram for a shorter date range, or import it on the server (npm run instagram:import).';
      error.value = msg;
    }
  };
  xhr.onerror = () => { uploadPct.value = null; error.value = 'The upload was interrupted — try again.'; };
  uploadPct.value = 0;
  xhr.send(form);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
async function act(fn, okMsg) {
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    const out = await fn();
    notice.value = typeof okMsg === 'function' ? okMsg(out) : okMsg;
    selected.value = new Set();
    await Promise.all([loadStatus(), loadList()]);
    schedulePoll();
  } catch (err) {
    error.value = err.message;
  } finally {
    busy.value = false;
  }
}

const ids = (one) => (one ? [one.id] : [...selected.value]);
const draft = (one) => act(() => api.post('/blog/instagram/posts/draft', { ids: ids(one) }),
  (o) => `${o.drafts} draft${o.drafts === 1 ? '' : 's'} on the way — they'll show up in Blog as each one's photos finish uploading.`);
const combine = () => act(() => api.post('/blog/instagram/posts/draft', { ids: ids(), combine: true }),
  (o) => `Combining ${o.queued} posts into one draft.`);
const skip = (one) => act(() => api.post('/blog/instagram/posts/skip', { ids: ids(one), reason: 'not_needed' }),
  (o) => `Skipped ${o.skipped}.`);
const restore = (one) => act(() => api.post('/blog/instagram/posts/restore', { ids: ids(one) }),
  (o) => `${o.restored} back on the list.`);
const alreadyBlogged = (p, c) => act(() => api.post('/blog/instagram/posts/skip', { ids: [p.id], reason: 'already_blogged', blog_post_id: c.blog_post_id }),
  `Marked as already on the blog (“${c.title}”).`);
const dismiss = (p, c, dismissed = true) => act(() => api.post('/blog/instagram/candidates/dismiss', { instagram_post_id: p.id, blog_post_id: c.blog_post_id, dismissed }),
  dismissed ? 'Noted — not the same post.' : 'Match restored.');
const rematch = () => act(() => api.post('/blog/instagram/match'),
  (o) => `Checked ${o.checked} post${o.checked === 1 ? '' : 's'} against the blog; ${o.flagged} may already be on it. `
    + 'The photo check is running in the background and will update the list.');
const startJudge = () => act(() => api.post('/blog/instagram/judge'),
  (o) => (o.error && !o.running ? o.error : 'dry-dock is checking the flagged matches — this runs in the background.'));

async function patchPost(p, body) {
  try {
    await api.patch(`/blog/instagram/posts/${p.id}`, body);
    if (body.suggested_instrument_id === null) {
      // Clearing the piece a photo pointed to: the photo check won't bring it back.
      if (p.photo_instrument && p.suggested_instrument?.id === p.photo_instrument.id) p.photo_instrument.dismissed = true;
      p.suggested_instrument = null;
    }
  } catch (err) { error.value = err.message; }
}
// The photo check found this post's photo among a piece's inventory photos.
async function usePhotoInstrument(p) {
  await patchPost(p, { suggested_instrument_id: p.photo_instrument.id });
  p.suggested_instrument = { id: p.photo_instrument.id, label: p.photo_instrument.label };
  p.photo_instrument.dismissed = false;
}
const photoHint = (p) => p.photo_instrument && !p.photo_instrument.dismissed
  && p.suggested_instrument?.id !== p.photo_instrument.id;
const photoBacked = (p) => p.photo_instrument && !p.photo_instrument.dismissed
  && p.suggested_instrument?.id === p.photo_instrument.id;
function saveTitle(p, ev) {
  const v = ev.target.value.trim();
  if (v === (p.suggested_title || '')) return;
  p.suggested_title = v;
  patchPost(p, { suggested_title: v });
}
function removeTag(p, t) {
  p.suggested_tags = p.suggested_tags.filter((x) => x !== t);
  patchPost(p, { suggested_tags: p.suggested_tags });
}

function toggle(id) {
  const s = new Set(selected.value);
  if (s.has(id)) s.delete(id); else s.add(id);
  selected.value = s;
}
function toggleExpanded(id) {
  const s = new Set(expanded.value);
  if (s.has(id)) s.delete(id); else s.add(id);
  expanded.value = s;
}
const posts = computed(() => list.value?.posts || []);
const selectable = computed(() => posts.value.filter((p) => ['new', 'error', 'skipped'].includes(p.status)));
const allSelected = computed(() => selectable.value.length && selectable.value.every((p) => selected.value.has(p.id)));
function toggleAll() { selected.value = allSelected.value ? new Set() : new Set(selectable.value.map((p) => p.id)); }
const selectedPosts = computed(() => posts.value.filter((p) => selected.value.has(p.id)));
const canDraftSel = computed(() => selectedPosts.value.length && selectedPosts.value.every((p) => ['new', 'error'].includes(p.status)));
const canRestoreSel = computed(() => selectedPosts.value.length && selectedPosts.value.every((p) => ['skipped', 'error'].includes(p.status)));
const pages = computed(() => (list.value ? Math.max(1, Math.ceil(list.value.total / list.value.page_size)) : 1));

const openCandidates = (p) => p.candidates.filter((c) => !c.dismissed && c.verdict !== 'different');
const ruledOut = (p) => p.candidates.filter((c) => c.dismissed || c.verdict === 'different');

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const fmtTime = (d) => (d ? new Date(d).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const shopifyThumb = (url, w = 120) => {
  if (!url) return null;
  // Only Shopify's image server understands width=; old-site images load as they are.
  if (!/shopify|\/cdn\/shop\//i.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}width=${w}`;
};
const STATUS_PILL = {
  queued: ['violet', 'Queued'], working: ['violet', 'Drafting…'], drafted: ['green', 'Drafted'],
  skipped: ['slate', 'Skipped'], error: ['red', 'Problem'],
};
const verdictPill = { same: ['red', 'dry-dock: same'], different: ['green', 'dry-dock: different'], unsure: ['amber', 'dry-dock: unsure'] };
const judge = computed(() => status.value?.judge || null);
const photos = computed(() => status.value?.photos || null);
// Re-rendered by each status poll (every 3s while the check runs).
const secondsSince = (iso) => Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
const counts = computed(() => status.value?.counts || {});
const latestImports = computed(() => (status.value?.imports || []).slice(0, 4));

onMounted(async () => { await load(); schedulePoll(); });
onBeforeUnmount(() => { clearTimeout(pollTimer); clearTimeout(searchTimer); });
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1 style="margin-bottom: 4px">From Instagram</h1>
        <p class="muted small" style="margin: 0">
          <RouterLink to="/blog">← Blog</RouterLink>
          · Turn posts that only went to Instagram into blog drafts.
        </p>
      </div>
    </div>

    <div v-if="error" class="alert" style="margin-bottom: 12px">{{ error }}</div>
    <div v-if="notice" class="alert ok" style="margin-bottom: 12px">{{ notice }}</div>

    <!-- Upload -->
    <div class="card">
      <div class="row" style="justify-content: space-between; flex-wrap: wrap; gap: 8px">
        <div>
          <strong>Instagram export</strong>
          <span class="muted small">
            · {{ status?.files_stored ?? 0 }} photos/videos in MC2 · {{ counts.all ?? 0 }} posts
          </span>
        </div>
        <label class="btn small" :class="{ disabled: uploadPct !== null }">
          {{ uploadPct !== null ? `Uploading… ${uploadPct}%` : 'Upload export zip' }}
          <input ref="fileInput" type="file" accept=".zip,application/zip" hidden :disabled="uploadPct !== null" @change="uploadZip" />
        </label>
      </div>
      <details class="small" style="margin-top: 8px">
        <summary class="muted">How to get the export</summary>
        <ol style="margin: 6px 0 0 18px; padding: 0">
          <li>On Instagram, logged in as the shop: Accounts Center → Your information and permissions → Export your information.</li>
          <li>Export to device, pick the shop's account, and customize: just <strong>Content</strong> (posts and reels) is enough.</li>
          <li>Date range <strong>All time</strong>, format <strong>JSON</strong> (not HTML), media quality <strong>High</strong>.</li>
          <li>Instagram emails when it's ready. Upload the zip here as it came — if it's in parts, upload every part (any order).
            Uploading the same one twice is harmless.</li>
        </ol>
      </details>
      <div v-for="imp in latestImports" :key="imp.id" class="small" style="margin-top: 6px">
        <span v-if="imp.status === 'processing'" class="pill violet">Reading…</span>
        <span v-else-if="imp.status === 'done'" class="pill green">Imported</span>
        <span v-else class="pill red">Failed</span>
        {{ imp.file_name }}
        <span class="muted">
          · {{ imp.posts_found }} posts ({{ imp.posts_new }} new) · {{ imp.files_stored }} files
          · {{ fmtTime(imp.created_at) }}<template v-if="imp.created_by_name"> by {{ imp.created_by_name }}</template>
        </span>
        <div v-if="imp.error" class="muted" style="color: var(--red)">{{ imp.error }}</div>
      </div>
    </div>

    <!-- Duplicate check -->
    <div class="card dd-card">
      <div>
        <strong>Already on the blog?</strong>
        <span class="muted small">
          The strongest sign is the <strong>same photo</strong> on Instagram and in a blog post — MC2 fingerprints
          every photo and shows matching pairs side by side. Otherwise a post is only flagged “likely” when
          something identifies the same instrument on both sides — the instrument in MC2, a serial, a nickname or owner.
          Shared wording (walnut case, plexi lid, Stage 73) doesn't count. An Instagram photo that's one of a piece's
          inventory photos also suggests that piece.
          <template v-if="judge?.enabled"> dry-dock<template v-if="judge?.target"> ({{ judge.target }})</template> can then read each flagged pair.</template>
        </span>
        <div v-if="photos" class="small" style="margin-top: 4px">
          <template v-if="photos.running">
            <span class="pill violet">Photo check…</span> {{ photos.phase }}
            <template v-if="photos.total"> · {{ photos.done }} of {{ photos.total }}</template>
            <template v-if="photos.failed"> · {{ photos.failed }} couldn't be read</template>
          </template>
          <template v-else>
            <span class="muted">{{ photos.fingerprinted }} photo{{ photos.fingerprinted === 1 ? '' : 's' }} fingerprinted<template v-if="photos.unreadable"> ({{ photos.unreadable }} couldn't be read)</template>.</span>
            <template v-if="photos.finished_at"> <span class="muted">Last check {{ fmtTime(photos.finished_at) }}: {{ photos.matched_posts ?? 0 }} post{{ photos.matched_posts === 1 ? '' : 's' }} share a photo with the blog, {{ photos.instrument_hints ?? 0 }} match inventory photos.</span></template>
          </template>
          <div v-if="photos.error" style="color: var(--red)">Photo check: {{ photos.error }}</div>
        </div>
        <div v-if="judge?.enabled" class="small" style="margin-top: 4px">
          <template v-if="judge.running">
            <span class="pill violet">Checking…</span> {{ judge.done }} of {{ judge.total }} checked
            <template v-if="judge.current"> · thinking on pair {{ judge.done + judge.failed + 1 }} for {{ secondsSince(judge.current.since) }}s<template v-if="judge.current.model"> ({{ judge.current.model }})</template></template>
            <template v-if="judge.same"> · {{ judge.same }} look the same</template>
            <template v-if="judge.unsure"> · {{ judge.unsure }} unsure</template>
            <template v-if="judge.last_worker"> · on {{ judge.last_worker }}</template>
            <template v-if="judge.last_call_seconds"> · {{ judge.last_call_seconds }}s a call</template>
          </template>
          <template v-else>
            <span class="muted">{{ judge.pending }} flagged pair{{ judge.pending === 1 ? '' : 's' }} not checked by dry-dock yet.</span>
            <template v-if="judge.finished_at"> <span class="muted">Last run {{ fmtTime(judge.finished_at) }}: {{ judge.done }} checked, {{ judge.same }} same<template v-if="judge.failed">, {{ judge.failed }} failed</template>.</span></template>
          </template>
          <div v-if="judge.error" style="color: var(--red)">{{ judge.error }}</div>
        </div>
      </div>
      <div class="row" style="gap: 6px; flex: none">
        <button
          class="small primary" :disabled="busy || photos?.running"
          title="Re-compare waiting posts with the blog, fingerprinting any new photos (blog, Instagram, inventory)" @click="rematch"
        >Re-check</button>
        <button
          v-if="judge?.enabled" class="small" :disabled="busy || judge?.running || !judge?.pending || !judge?.configured"
          :title="judge && !judge.configured ? 'dry-dock isn’t connected on this server (DRYDOCK_BASE_URL / DRYDOCK_API_KEY)' : ''"
          @click="startJudge"
        >Check with dry-dock</button>
      </div>
    </div>

    <!-- Filters -->
    <div class="row" style="margin: 12px 0; flex-wrap: wrap; gap: 8px">
      <button
        v-for="f in FILTERS" :key="f.key" type="button"
        :class="['small', { primary: filter === f.key }]" @click="setFilter(f.key)"
      >{{ f.label }} <span class="muted">{{ counts[f.key] ?? '' }}</span></button>
      <input v-model="q" placeholder="Search captions…" style="flex: 1; min-width: 160px" />
      <select v-model="sort" style="width: auto">
        <option value="newest">Newest first</option>
        <option value="oldest">Oldest first</option>
      </select>
    </div>

    <p v-if="filter === 'video_only'" class="muted small">
      These have no photos, so a draft would be the caption alone. Open the video to download it (for YouTube),
      make a draft if the caption's worth a post, or skip.
    </p>
    <p v-if="filter === 'duplicates'" class="muted small">
      A blog post may already cover these. “Already on the blog” links them and takes them off the list;
      “Not the same” clears the flag so the post moves to Ready.
    </p>

    <!-- Bulk bar -->
    <div v-if="selected.size" class="card bulk-bar">
      <strong>{{ selected.size }} selected</strong>
      <button class="small primary" :disabled="busy || !canDraftSel" @click="draft()">Make {{ selected.size }} draft{{ selected.size === 1 ? '' : 's' }}</button>
      <button v-if="selected.size > 1" class="small" :disabled="busy || !canDraftSel" title="One blog post with every selected post's photos and captions" @click="combine">Combine into one draft</button>
      <button class="small" :disabled="busy || !canDraftSel" @click="skip()">Skip</button>
      <button v-if="canRestoreSel" class="small" :disabled="busy" @click="restore()">Put back</button>
      <button class="link small" @click="selected = new Set()">Clear</button>
    </div>

    <div v-if="loading" class="empty">Loading…</div>
    <div v-else-if="!posts.length" class="empty">{{ FILTERS.find((f) => f.key === filter)?.empty }}</div>

    <template v-else>
      <div class="row small muted" style="margin-bottom: 6px; gap: 8px">
        <label v-if="selectable.length" class="checkbox"><input type="checkbox" :checked="allSelected" @change="toggleAll" /> Select page</label>
        <span>{{ list.total }} post{{ list.total === 1 ? '' : 's' }}</span>
      </div>

      <div v-for="p in posts" :key="p.id" class="card ig-row" :class="{ sel: selected.has(p.id) }">
        <div class="ig-check">
          <input
            v-if="['new', 'error', 'skipped'].includes(p.status)" type="checkbox"
            :checked="selected.has(p.id)" @change="toggle(p.id)"
          />
        </div>
        <div class="ig-main">
          <div class="ig-media">
            <template v-for="(m, i) in p.media.slice(0, 6)" :key="m.uri">
              <a v-if="m.url && m.kind === 'image'" :href="m.url" target="_blank" rel="noopener" class="ig-thumb">
                <img :src="m.url" alt="" loading="lazy" />
                <span v-if="i === 5 && p.media.length > 6" class="ig-more">+{{ p.media.length - 6 }}</span>
              </a>
              <a v-else-if="m.url" :href="m.url" target="_blank" rel="noopener" class="ig-thumb ig-video" title="Open the video">▶</a>
              <span v-else class="ig-thumb ig-missing" title="This file is in a part of the export that hasn't been uploaded">?</span>
            </template>
          </div>

          <div class="ig-meta small">
            <strong>{{ fmtDate(p.posted_at) }}</strong>
            <span v-if="p.kind === 'reel'" class="pill pink">Reel</span>
            <span class="muted">· {{ p.image_count }} photo{{ p.image_count === 1 ? '' : 's' }}</span>
            <span v-if="p.video_count" class="pill amber">{{ p.video_count }} video{{ p.video_count === 1 ? '' : 's' }} — not brought over</span>
            <span v-if="p.missing_files" class="pill red">{{ p.missing_files }} file{{ p.missing_files === 1 ? '' : 's' }} missing</span>
            <span v-if="STATUS_PILL[p.status]" :class="['pill', STATUS_PILL[p.status][0]]">{{ STATUS_PILL[p.status][1] }}</span>
            <template v-if="p.blog_post">
              <span v-if="p.skip_reason === 'already_blogged'" class="muted">· covered by</span>
              <RouterLink :to="`/blog/${p.blog_post.id}`">{{ p.blog_post.title }}</RouterLink>
              <span v-if="p.blog_post.is_draft" class="pill blue">Draft</span>
            </template>
          </div>
          <div v-if="p.status_error" class="small" style="color: var(--red)">{{ p.status_error }}</div>

          <div
            class="ig-caption small" :class="{ open: expanded.has(p.id) }"
            :title="expanded.has(p.id) ? '' : 'Show the whole caption'" @click="toggleExpanded(p.id)"
          >{{ p.caption || '(no caption)' }}</div>

          <template v-if="['new', 'error'].includes(p.status)">
            <div class="ig-fields">
              <input
                :value="p.suggested_title" placeholder="Title" maxlength="255" class="ig-title"
                @blur="saveTitle(p, $event)" @keydown.enter="$event.target.blur()"
              />
              <span v-if="p.suggested_instrument" class="blog-chip" :title="photoBacked(p) ? 'A photo in this post is one of this piece’s inventory photos' : null">
                <template v-if="photoBacked(p)">📷 </template>{{ p.suggested_instrument.label }}
                <button class="link" title="Not this instrument" @click="patchPost(p, { suggested_instrument_id: null })">×</button>
              </span>
              <span v-for="t in p.suggested_tags" :key="t" class="blog-chip">
                {{ t }} <button class="link" title="Remove tag" @click="removeTag(p, t)">×</button>
              </span>
            </div>

            <div v-if="photoHint(p)" class="ig-photo-hint">
              <img :src="p.photo_instrument.ig_url" alt="Instagram photo" loading="lazy" />
              <span class="muted">=</span>
              <img :src="p.photo_instrument.inventory_url" alt="Inventory photo" loading="lazy" />
              <span>Same photo as an inventory photo of <strong>{{ p.photo_instrument.label }}</strong>.</span>
              <button class="small" :disabled="busy" @click="usePhotoInstrument(p)">Use this instrument</button>
            </div>

            <div v-if="openCandidates(p).length" class="ig-dupes">
              <div v-for="c in openCandidates(p)" :key="c.blog_post_id" class="ig-dupe">
                <img v-if="c.thumb" :src="shopifyThumb(c.thumb)" alt="" class="ig-dupe-thumb" loading="lazy" />
                <div style="min-width: 0; flex: 1">
                  <div>
                    <span :class="['pill', c.verdict === 'same' || c.likely ? 'red' : 'amber']">
                      {{ c.verdict === 'same' || c.likely ? 'Likely on the blog' : 'Maybe on the blog' }}
                    </span>
                    <RouterLink :to="`/blog/${c.blog_post_id}`" target="_blank">{{ c.title }}</RouterLink>
                    <span class="muted"> · {{ c.is_draft ? 'draft' : fmtDate(c.date) }}<template v-if="c.from_old_site"> · old site</template></span>
                  </div>
                  <div v-if="c.anchors.length" class="ig-evidence">Identifies it: {{ c.anchors.join(' · ') }}</div>
                  <!-- The same photo on both sides: Instagram left, blog right. -->
                  <div v-if="c.photo_pairs?.length" class="ig-photo-pairs">
                    <div v-for="(x, i) in c.photo_pairs" :key="i" class="ig-photo-pair" :title="`Match ${Math.round(x.score * 100)}%`">
                      <img :src="x.ig_url" alt="Instagram photo" loading="lazy" />
                      <img :src="shopifyThumb(x.blog_url, 240)" alt="Blog photo" loading="lazy" />
                    </div>
                  </div>
                  <div v-if="c.conflicts.length" class="ig-conflict">Against it: {{ c.conflicts.join(' · ') }}</div>
                  <div class="muted">{{ c.reasons.join(' · ') }}</div>
                  <div v-if="c.verdict">
                    <span :class="['pill', verdictPill[c.verdict][0]]">{{ verdictPill[c.verdict][1] }}</span>
                    <span class="muted"> {{ c.verdict_reason }}</span>
                    <div v-if="c.evidence?.length" class="ig-evidence">dry-dock pointed to: {{ c.evidence.join(' · ') }}</div>
                    <div v-if="c.verdict_worker" class="muted" style="font-size: 11px">{{ c.verdict_worker }}</div>
                  </div>
                </div>
                <div class="ig-dupe-actions">
                  <button class="small" :disabled="busy" @click="alreadyBlogged(p, c)">Already on the blog</button>
                  <button class="small" :disabled="busy" @click="dismiss(p, c)">Not the same</button>
                </div>
              </div>
            </div>
            <div v-if="ruledOut(p).length" class="small muted">
              Ruled out:
              <template v-for="(c, i) in ruledOut(p)" :key="c.blog_post_id">
                {{ i ? ', ' : '' }}“{{ c.title }}”
                <template v-if="c.dismissed"><button class="link small" @click="dismiss(p, c, false)">undo</button></template>
                <template v-else> (dry-dock)</template>
              </template>
            </div>
          </template>

          <div class="ig-actions">
            <template v-if="['new', 'error'].includes(p.status)">
              <button class="small primary" :disabled="busy" @click="draft(p)">{{ p.status === 'error' ? 'Try again' : 'Make draft' }}</button>
              <button class="small" :disabled="busy" @click="skip(p)">Skip</button>
            </template>
            <button v-if="p.status === 'skipped'" class="small" :disabled="busy" @click="restore(p)">Put back</button>
          </div>
        </div>
      </div>

      <div v-if="pages > 1" class="row" style="justify-content: center; gap: 8px; margin: 12px 0">
        <button class="small" :disabled="page <= 1" @click="page -= 1">← Newer</button>
        <span class="muted small">Page {{ page }} of {{ pages }}</span>
        <button class="small" :disabled="page >= pages" @click="page += 1">Older →</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.dd-card { display: flex; gap: 12px; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; }
.bulk-bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; position: sticky; top: 8px; z-index: 5; }
.ig-row { display: flex; gap: 10px; padding: 12px; }
.ig-row.sel { outline: 2px solid var(--accent); }
.ig-check { flex: none; width: 22px; padding-top: 2px; }
.ig-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.ig-media { display: flex; gap: 6px; flex-wrap: wrap; }
.ig-thumb {
  width: 84px; height: 84px; border-radius: 6px; overflow: hidden; background: var(--surface-2);
  display: flex; align-items: center; justify-content: center; position: relative; color: var(--text-dim);
  text-decoration: none; font-size: 22px;
}
.ig-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.ig-more { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, 0.5); color: #fff; font-size: 16px; }
.ig-missing { border: 1px dashed var(--border); }
.ig-meta { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.ig-caption {
  white-space: pre-wrap; cursor: pointer; color: var(--text-dim);
  display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
}
.ig-caption.open { display: block; cursor: default; }
.ig-fields { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.ig-title { flex: 1 1 260px; min-width: 200px; font-weight: 600; }
.blog-chip { font-size: 11px; border: 1px solid var(--border); border-radius: 999px; padding: 1px 8px; color: var(--text-dim); display: inline-flex; gap: 4px; align-items: center; }
.blog-chip button { font-size: 13px; line-height: 1; color: var(--text-dim); }
.ig-dupes { display: flex; flex-direction: column; gap: 6px; }
.ig-dupe { display: flex; gap: 8px; align-items: flex-start; font-size: 13px; border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px; flex-wrap: wrap; }
.ig-dupe-thumb { width: 48px; height: 48px; object-fit: cover; border-radius: 4px; flex: none; }
.ig-dupe-actions { display: flex; gap: 6px; flex: none; }
.ig-actions { display: flex; gap: 6px; }
.ig-evidence { color: var(--green); }
.ig-photo-pairs { display: flex; gap: 10px; flex-wrap: wrap; margin: 6px 0 4px; }
.ig-photo-pair { display: flex; gap: 2px; padding: 2px; border: 1px solid var(--green); border-radius: 6px; }
.ig-photo-pair img { width: 72px; height: 72px; object-fit: cover; border-radius: 4px; display: block; }
.ig-photo-hint {
  display: flex; gap: 8px; align-items: center; flex-wrap: wrap; font-size: 13px;
  margin: 6px 0; padding: 6px 8px; border: 1px solid var(--green); border-radius: 6px;
}
.ig-photo-hint img { width: 48px; height: 48px; object-fit: cover; border-radius: 4px; }
.ig-conflict { color: var(--amber); }
.btn.disabled { opacity: 0.5; pointer-events: none; }
</style>
