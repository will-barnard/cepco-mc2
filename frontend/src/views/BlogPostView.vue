<script setup>
/**
 * One blog post: new (/blog/new) or existing (/blog/:id). Admins only.
 *
 * The quick path is title + photos + Publish: photos upload to Shopify as
 * soon as they're dropped in (each on its own, with progress), and a post
 * with no copy yet is marked "Needs copy" so it shows up on the Blog page
 * and the dashboard until someone writes it up.
 *
 * Posts made in MC2 are fully editable here (Shopify's copy of the body is
 * rebuilt on every save). Posts from the old WordPress site only get title,
 * tags, visibility and the instrument link -- their text and photos are
 * edited in Shopify admin, so MC2 never rewrites that hand-made HTML.
 */
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import { useRoute, useRouter, onBeforeRouteLeave } from 'vue-router';
import api from '../api';
import { useAuth } from '../stores';
import { prepareImage, isProbablyImage } from '../imagePipeline';
import BlogTagPicker from '../components/BlogTagPicker.vue';
import BlogInstrumentPhotos from '../components/BlogInstrumentPhotos.vue';
import BlogCopyEditor from '../components/BlogCopyEditor.vue';

const route = useRoute();
const router = useRouter();
const auth = useAuth();

const CLOSING_PRESETS = [
  { label: 'For sale', text: 'Interested in purchasing? Message us at info@chicagoelectricpiano.com for more details!' },
  { label: 'Custom build', text: 'Feeling inspired? Hit us up at info@chicagoelectricpiano.com to bring your custom piano vision to life!' },
  { label: 'General', text: 'Questions? Reach out at info@chicagoelectricpiano.com' },
];

// One route for both (/blog/new and /blog/:id), so saving a new post and
// landing on its page keeps this view (and its "Saved" notice).
const isNew = computed(() => route.params.id === 'new');
const post = ref(null);
const loading = ref(true);
const saving = ref(false);
const error = ref('');
const notice = ref('');
const tagOptions = ref([]);
const suggestedTags = ref([]);
const showInstrument = ref(false);
const dirty = ref(false);

const blank = () => ({
  title: '',
  tags: [],
  author_name: auth.user?.name || '',
  is_published: true,
  body_text: '',
  video_url: '',
  closing_line: '',
  summary: '',
  needs_copy: true,
  instrument_id: null,
});
const form = ref(blank());
// Needs copy follows the copy box (empty = needs copy) until someone ticks
// or unticks it themselves.
const needsCopyTouched = ref(false);
// While a post is being put into the form, the watchers below aren't edits.
let suppress = false;
function settle() {
  suppress = true;
  setTimeout(() => { suppress = false; dirty.value = false; }, 0);
}

const managed = computed(() => isNew.value || !!post.value?.managed);
// A draft lives only in MC2 until it's published (no Shopify article yet).
const isDraft = computed(() => isNew.value || !!post.value?.is_draft);
const DRAFT_TITLE = 'Untitled draft';

// Scheduling (migration 107): MC2 publishes the draft at that time.
const scheduleOpen = ref(false);
const scheduleAt = ref('');
const scheduledFor = computed(() => post.value?.is_draft && post.value?.scheduled_for);
const scheduleFailed = computed(() => post.value?.is_draft && post.value?.schedule_error
  && post.value.schedule_error !== 'Publishing…' ? post.value.schedule_error : '');
const fmtWhen = (d) => new Date(d).toLocaleString([], {
  weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});
const pad = (n) => String(n).padStart(2, '0');
const toLocalInput = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const minSchedule = computed(() => toLocalInput(new Date(Date.now() + 5 * 60 * 1000)));
// Past-dating: publish a draft as of an earlier day, or re-date a live post.
// Date only; the time of day is kept from the post's current date (or noon),
// so the day never slips across midnight.
const dateOpen = ref(false);
const dateValue = ref('');
const todayInput = computed(() => toLocalInput(new Date()).slice(0, 10));
// An Instagram draft (migration 108) starts from the day it was on Instagram.
const draftDate = () => (post.value?.is_draft && post.value?.dated_as_of ? new Date(post.value.dated_as_of) : null);
function openDate() {
  const base = post.value?.published_at && !post.value.is_draft ? new Date(post.value.published_at) : (draftDate() || new Date());
  dateValue.value = toLocalInput(base).slice(0, 10);
  scheduleOpen.value = false;
  dateOpen.value = true;
}
function pickedDateIso() {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateValue.value)) return null;
  const [y, m, d] = dateValue.value.split('-').map(Number);
  const base = post.value?.published_at && !post.value.is_draft ? new Date(post.value.published_at) : draftDate();
  const when = new Date(y, m - 1, d, base ? base.getHours() : 12, base ? base.getMinutes() : 0);
  // Today at noon may still be in the future this morning: cap it at now.
  return (when > new Date() ? new Date() : when).toISOString();
}
const fmtDay = (iso) => new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });

function openSchedule() {
  dateOpen.value = false;
  // Default: the existing time, else tomorrow at 9.
  let d;
  if (scheduledFor.value) d = new Date(scheduledFor.value);
  else { d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); }
  scheduleAt.value = toLocalInput(d);
  scheduleOpen.value = true;
}

// ---------------------------------------------------------------------------
// Photos: { key, status: 'preparing'|'uploading'|'done'|'error', preview,
//           url, shopify_file_id, source_kind, source_id, is_featured, alt,
//           error, retry }
// ---------------------------------------------------------------------------
const photos = ref([]);
let seq = 0;
const objectUrls = [];
const MAX_PARALLEL = 3;
const queue = [];
let running = 0;

const sized = (url, w) => (url ? `${url}${url.includes('?') ? '&' : '?'}width=${w}` : '');
const pending = computed(() => photos.value.filter((p) => p.status === 'preparing' || p.status === 'uploading').length);
const failed = computed(() => photos.value.filter((p) => p.status === 'error').length);
const usedSources = computed(() => photos.value
  .filter((p) => p.source_kind !== 'upload' && p.source_id).map((p) => `${p.source_kind}:${p.source_id}`));

function pump() {
  while (running < MAX_PARALLEL && queue.length) {
    const job = queue.shift();
    running += 1;
    job().finally(() => { running -= 1; pump(); });
  }
}

function find(key) { return photos.value.find((p) => p.key === key); }

function addFiles(fileList) {
  const files = [...fileList].filter((f) => isProbablyImage(f));
  if (!files.length) return;
  dirty.value = true;
  for (const file of files) {
    const key = `u${seq += 1}`;
    photos.value.push({ key, status: 'preparing', preview: '', source_kind: 'upload', source_id: null, is_featured: false, alt: '' });
    const run = async () => {
      const p = find(key);
      if (!p) return;
      try {
        p.status = 'preparing';
        p.error = '';
        const prepared = await prepareImage(file);
        if (!p.preview) {
          p.preview = URL.createObjectURL(prepared.blob);
          objectUrls.push(p.preview);
        }
        p.status = 'uploading';
        const fd = new FormData();
        fd.append('photo', prepared.blob, prepared.name);
        const r = await api.post('/blog/uploads', fd);
        Object.assign(p, { status: 'done', url: r.url, shopify_file_id: r.shopify_file_id });
      } catch (err) {
        Object.assign(p, { status: 'error', error: err.message });
      }
    };
    find(key).retry = () => { queue.push(run); pump(); };
    queue.push(run);
  }
  pump();
}

function addFromMc2(picks) {
  dirty.value = true;
  for (const pick of picks) {
    const key = `m${seq += 1}`;
    photos.value.push({
      key, status: 'uploading', preview: pick.view_url, source_kind: pick.kind, source_id: pick.id,
      is_featured: false, alt: pick.caption || '',
    });
    const run = async () => {
      const p = find(key);
      if (!p) return;
      try {
        p.status = 'uploading';
        p.error = '';
        const r = await api.post('/blog/uploads/from-mc2', { kind: pick.kind, id: pick.id });
        Object.assign(p, { status: 'done', url: r.url, shopify_file_id: r.shopify_file_id });
      } catch (err) {
        Object.assign(p, { status: 'error', error: err.message });
      }
    };
    find(key).retry = () => { queue.push(run); pump(); };
    queue.push(run);
  }
  pump();
}

function removePhoto(key) {
  photos.value = photos.value.filter((p) => p.key !== key);
  dirty.value = true;
}
function feature(key) {
  for (const p of photos.value) p.is_featured = p.key === key;
  dirty.value = true;
}
function move(i, delta) {
  const j = i + delta;
  if (j < 0 || j >= photos.value.length) return;
  const list = [...photos.value];
  [list[i], list[j]] = [list[j], list[i]];
  photos.value = list;
  dirty.value = true;
}
const featuredKey = computed(() => (photos.value.find((p) => p.is_featured) || photos.value[0])?.key);

// Drag to reorder (desktop); the arrows do the same on a phone.
const dragFrom = ref(null);
function onDrop(i) {
  if (dragFrom.value === null || dragFrom.value === i) return;
  const list = [...photos.value];
  const [item] = list.splice(dragFrom.value, 1);
  list.splice(i, 0, item);
  photos.value = list;
  dragFrom.value = null;
  dirty.value = true;
}

const dropping = ref(false);
function onDropFiles(e) {
  dropping.value = false;
  if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
}

// ---------------------------------------------------------------------------
// Load / save
// ---------------------------------------------------------------------------

function fromPost(p) {
  settle();
  form.value = {
    title: p.is_draft && p.title === DRAFT_TITLE ? '' : (p.title || ''),
    tags: [...(p.tags || [])],
    author_name: p.author_name || '',
    is_published: !!p.is_published,
    body_text: p.body_text || '',
    video_url: p.video_url || '',
    closing_line: p.closing_line || '',
    summary: p.summary || '',
    needs_copy: !!p.needs_copy,
    instrument_id: p.instrument_id || null,
  };
  photos.value = (p.photos || []).map((ph) => ({
    key: `s${ph.id}`, status: 'done', preview: sized(ph.url, 300), url: ph.url, shopify_file_id: ph.shopify_file_id,
    source_kind: ph.source_kind, source_id: ph.source_id, is_featured: ph.is_featured, alt: ph.alt || '',
  }));
  needsCopyTouched.value = true;
  showInstrument.value = !!p.instrument_id;
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    tagOptions.value = await api.get('/blog/tags');
    if (isNew.value) {
      settle();
      post.value = null;
      form.value = blank();
      photos.value = [];
      needsCopyTouched.value = false;
      if (route.query.instrument) {
        form.value.instrument_id = Number(route.query.instrument);
        showInstrument.value = true;
      }
    } else {
      post.value = await api.get(`/blog/posts/${route.params.id}`);
      fromPost(post.value);
    }
  } catch (err) {
    error.value = err.message;
  } finally {
    loading.value = false;
  }
}

watch(() => form.value.body_text, (v, old) => {
  if (suppress) return;
  if (!needsCopyTouched.value) form.value.needs_copy = !String(v || '').trim();
  // Writing the copy for a post marked "Needs copy" clears the mark.
  if (needsCopyTouched.value && !String(old || '').trim() && String(v || '').trim() && form.value.needs_copy) {
    form.value.needs_copy = false;
  }
});
watch(form, () => { if (!suppress) dirty.value = true; }, { deep: true });

// A draft can be saved half-done; going on the site needs a title and
// something to show.
const uploadsSettled = computed(() => !saving.value && !pending.value && !failed.value);
const hasContent = computed(() => !managed.value || photos.value.length || form.value.body_text.trim());
const canSaveDraft = computed(() => uploadsSettled.value);
const canPublish = computed(() => uploadsSettled.value && form.value.title.trim() && hasContent.value);
const canSave = computed(() => (isDraft.value ? canSaveDraft.value : canPublish.value));
const saveHint = computed(() => {
  if (pending.value) return `Waiting on ${pending.value} photo${pending.value === 1 ? '' : 's'}…`;
  if (failed.value) return `${failed.value} photo${failed.value === 1 ? '' : 's'} didn't upload — retry or remove ${failed.value === 1 ? 'it' : 'them'}`;
  const verb = isDraft.value ? 'To publish, give' : 'Give';
  if (!form.value.title.trim()) return `${verb} it a title`;
  if (!hasContent.value) return isDraft.value ? 'To publish, add some photos' : 'Add some photos';
  return '';
});

function photoPayload() {
  const featured = featuredKey.value;
  return photos.value.map((p) => ({
    url: p.url, shopify_file_id: p.shopify_file_id, alt: p.alt || null,
    source_kind: p.source_kind, source_id: p.source_id, is_featured: p.key === featured,
  }));
}

/**
 * mode: 'draft'      save, keep it in MC2 only (a schedule stays as it is)
 *       'publish'    put a draft on the site now
 *       'schedule'   save the draft and set its publish time (scheduleAt)
 *       'unschedule' save the draft and cancel its schedule
 *       'save'       an already-published post
 */
// Instagram source (migration 108): video that wasn't brought over.
const instagramVideos = computed(() => (post.value?.instagram || []).flatMap((ig) => ig.videos));
async function clearVideoPending() {
  error.value = '';
  try {
    await api.patch(`/blog/posts/${post.value.id}`, { video_pending: false });
    post.value = { ...post.value, video_pending: false };
  } catch (err) {
    error.value = err.message;
  }
}

async function save(mode = 'save', { publishDate = null } = {}) {
  const needsPublishable = mode === 'publish' || mode === 'schedule';
  if (needsPublishable ? !canPublish.value : !canSave.value) return;
  let extra = publishDate ? { publish_date: publishDate } : {};
  if (mode === 'schedule') {
    const when = new Date(scheduleAt.value);
    if (!scheduleAt.value || Number.isNaN(when.getTime())) { error.value = 'Pick a date and time'; return; }
    extra = { scheduled_for: when.toISOString() };
  } else if (mode === 'unschedule') {
    extra = { scheduled_for: null };
  }
  if (publishDate === '') { error.value = 'Pick a date'; return; }
  saving.value = true;
  error.value = '';
  notice.value = '';
  try {
    const f = form.value;
    let saved;
    if (isNew.value) {
      saved = await api.post('/blog/posts', {
        ...f, photos: photoPayload(), draft: mode !== 'publish', is_published: true, ...extra,
      });
    } else if (managed.value) {
      saved = await api.patch(`/blog/posts/${post.value.id}`, {
        ...f, photos: photoPayload(), ...extra, ...(mode === 'publish' ? { publish: true, is_published: true } : {}),
      });
    } else {
      saved = await api.patch(`/blog/posts/${post.value.id}`, {
        title: f.title, tags: f.tags, is_published: f.is_published, instrument_id: f.instrument_id, ...extra,
      });
    }
    const wasNew = isNew.value;
    post.value = saved;
    fromPost(saved);
    dirty.value = false;
    tagOptions.value = await api.get('/blog/tags').catch(() => tagOptions.value);
    if (wasNew) await router.replace(`/blog/${saved.id}`);
    scheduleOpen.value = false;
    dateOpen.value = false;
    if ((publishDate || saved.dated_as_of) && mode === 'publish') notice.value = `Published, dated ${fmtDay(saved.published_at)}.`;
    else if (publishDate) notice.value = `Date changed to ${fmtDay(saved.published_at)}.`;
    else if (mode === 'schedule') notice.value = `Scheduled — it goes on the site ${fmtWhen(saved.scheduled_for)}.`;
    else if (mode === 'unschedule') notice.value = 'Schedule cancelled — it’s just a draft again.';
    else if (saved.is_draft && saved.scheduled_for) notice.value = `Saved — still going out ${fmtWhen(saved.scheduled_for)}.`;
    else if (saved.is_draft) notice.value = 'Draft saved — only in MC2 until you publish it.';
    else if (mode === 'publish') notice.value = 'Published — it’s live on the site.';
    else notice.value = saved.is_published ? 'Saved — it’s live on the site.' : 'Saved (hidden from the site).';
  } catch (err) {
    error.value = err.message;
  } finally {
    saving.value = false;
  }
}

async function remove() {
  if (!post.value?.managed) return;
  // eslint-disable-next-line no-alert
  const msg = post.value.is_draft
    ? `Delete the draft “${post.value.title}”?`
    : `Delete “${post.value.title}” from the site? This can't be undone.`;
  if (!window.confirm(msg)) return;
  saving.value = true;
  try {
    await api.del(`/blog/posts/${post.value.id}`);
    dirty.value = false;
    router.push('/blog');
  } catch (err) {
    error.value = err.message;
    saving.value = false;
  }
}

function warnUnload(e) {
  if (dirty.value || pending.value) { e.preventDefault(); e.returnValue = ''; }
}
onBeforeRouteLeave(() => {
  // eslint-disable-next-line no-alert
  if ((dirty.value || pending.value) && !saving.value) return window.confirm('Leave without saving this post?');
  return true;
});

watch(() => route.params.id, (id) => {
  if (route.name !== 'blog-post') return;
  if (id === 'new' || String(post.value?.id) !== String(id)) load();
});
onMounted(() => { load(); window.addEventListener('beforeunload', warnUnload); });
onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', warnUnload);
  objectUrls.forEach((u) => URL.revokeObjectURL(u));
});
</script>

<template>
  <div class="page blog-edit">
    <div class="page-head">
      <div>
        <RouterLink to="/blog" class="small">← Blog</RouterLink>
        <h1 style="margin: 4px 0">{{ isNew ? 'New post' : (form.title || (isDraft ? DRAFT_TITLE : 'Post')) }}</h1>
        <div v-if="post" class="muted small">
          <span v-if="scheduledFor" class="pill violet" style="margin-right: 6px">Scheduled · {{ fmtWhen(scheduledFor) }}</span>
          <span v-else-if="post.is_draft" class="pill blue" style="margin-right: 6px">Draft</span>
          <span v-if="post.needs_copy" class="pill amber" style="margin-right: 6px">Needs copy</span>
          <span v-if="post.video_pending" class="pill orange" style="margin-right: 6px">Video to add</span>
          <span v-if="!post.is_draft && !post.is_published" class="pill slate" style="margin-right: 6px">Hidden</span>
          <template v-if="post.is_draft">Only in MC2 · last saved {{ new Date(post.updated_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) }}</template>
          <template v-if="post.published_at && post.is_published">
            Published {{ new Date(post.published_at).toLocaleDateString() }}
            <button type="button" class="link small" style="margin-left: 4px" @click="openDate">Change date</button>
          </template>
          <template v-if="post.url && post.is_published"> · <a :href="post.url" target="_blank" rel="noopener">View on site ↗</a></template>
          <template v-if="post.admin_url"> · <a :href="post.admin_url" target="_blank" rel="noopener">Shopify admin ↗</a></template>
        </div>
      </div>
    </div>

    <div v-if="loading" class="empty">Loading…</div>
    <template v-else>
      <div v-if="!managed" class="alert" style="margin-bottom: 16px">
        This post came from the old site. Its title, tags, visibility and instrument can be changed here;
        its text and photos are edited in <a v-if="post?.admin_url" :href="post.admin_url" target="_blank" rel="noopener">Shopify admin</a><template v-else>Shopify admin</template>.
      </div>

      <!-- Made from Instagram (migration 108) -->
      <div v-if="post?.instagram?.length" class="card">
        <div class="row" style="justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 6px">
          <strong>From Instagram</strong>
          <span class="muted small">
            Posted {{ post.instagram.map((ig) => fmtDay(ig.posted_at)).join(', ') }}<template v-if="post.is_draft && post.dated_as_of">
              · publishing dates it {{ fmtDay(post.dated_as_of) }} (Past-date… to pick another day)</template>
          </span>
        </div>
        <div v-if="post.video_pending" class="alert" style="margin: 8px 0 0">
          The Instagram post had video that wasn't brought over.
          <template v-for="(v, i) in instagramVideos" :key="v.uri">
            <a v-if="v.url" :href="v.url" target="_blank" rel="noopener">Open video{{ instagramVideos.length > 1 ? ` ${i + 1}` : '' }}</a><template v-if="i < instagramVideos.length - 1"> · </template>
          </template>
          — put it on YouTube and add the link under Video, or
          <button type="button" class="link small" @click="clearVideoPending">it's not needed</button>.
        </div>
        <details v-for="ig in post.instagram" :key="ig.id" class="small" style="margin-top: 8px">
          <summary class="muted">Original caption{{ post.instagram.length > 1 ? ` (${fmtDay(ig.posted_at)})` : '' }}</summary>
          <p style="white-space: pre-wrap; margin: 6px 0 0">{{ ig.caption || '(no caption)' }}</p>
        </details>
      </div>

      <!-- Title + tags -->
      <div class="card">
        <div class="field">
          <label>Title</label>
          <input v-model="form.title" maxlength="255" placeholder="1975 Disco Rhodes" />
        </div>
        <div class="field" style="margin-bottom: 0">
          <label>Tags</label>
          <BlogTagPicker v-model="form.tags" :options="tagOptions" :suggested="suggestedTags" />
        </div>
      </div>

      <!-- Photos (MC2 posts) / featured image (old-site posts) -->
      <div v-if="managed" class="card">
        <div class="row" style="justify-content: space-between; align-items: baseline">
          <h2 style="margin: 0">Photos <span class="muted small">{{ photos.length || '' }}</span></h2>
          <span class="muted small">★ = featured image · drag or use the arrows to reorder</span>
        </div>

        <label
          :class="['blog-drop', { over: dropping }]"
          @dragover.prevent="dropping = true" @dragleave.prevent="dropping = false" @drop.prevent="onDropFiles"
        >
          <input type="file" accept="image/*,.heic,.heif" multiple hidden @change="addFiles($event.target.files); $event.target.value = ''" />
          <strong>Drop photos here</strong> or click to choose — as many as you like
        </label>

        <div v-if="photos.length" class="blog-photos">
          <div
            v-for="(p, i) in photos" :key="p.key"
            :class="['blog-photo', { featured: p.key === featuredKey, err: p.status === 'error' }]"
            draggable="true" @dragstart="dragFrom = i" @dragover.prevent @drop.prevent.stop="onDrop(i)"
          >
            <img v-if="p.preview" :src="p.preview" alt="" />
            <div v-if="p.status === 'preparing' || p.status === 'uploading'" class="blog-photo-state">
              {{ p.status === 'preparing' ? 'Preparing…' : 'Uploading…' }}
            </div>
            <div v-else-if="p.status === 'error'" class="blog-photo-state err">
              <span class="small">{{ p.error }}</span>
              <button type="button" class="small" @click="p.retry && p.retry()">Retry</button>
            </div>
            <div class="blog-photo-tools">
              <button type="button" :title="p.key === featuredKey ? 'Featured image' : 'Make featured image'" @click="feature(p.key)">{{ p.key === featuredKey ? '★' : '☆' }}</button>
              <button type="button" title="Move left" :disabled="i === 0" @click="move(i, -1)">‹</button>
              <button type="button" title="Move right" :disabled="i === photos.length - 1" @click="move(i, 1)">›</button>
              <button type="button" title="Remove" @click="removePhoto(p.key)">×</button>
            </div>
          </div>
        </div>
      </div>
      <div v-else-if="post?.featured_image_url" class="card">
        <img :src="sized(post.featured_image_url, 600)" alt="" style="max-width: 100%; border-radius: 6px" />
      </div>

      <!-- Instrument -->
      <div class="card">
        <div class="row" style="justify-content: space-between; align-items: baseline">
          <h2 style="margin: 0">Instrument</h2>
          <button v-if="!showInstrument && !form.instrument_id" type="button" class="link small" @click="showInstrument = true">Link an instrument</button>
        </div>
        <p v-if="!showInstrument && !form.instrument_id" class="muted small" style="margin: 6px 0 0">
          Link the piece this post is about to pull in its MC2 photos and suggested tags.
        </p>
        <div v-else style="margin-top: 8px">
          <BlogInstrumentPhotos
            v-model="form.instrument_id" :used-sources="usedSources" :with-photos="managed"
            @add-photos="addFromMc2" @suggested="suggestedTags = $event"
          />
        </div>
      </div>

      <!-- Copy (MC2 posts) -->
      <div v-if="managed" class="card">
        <div class="row" style="justify-content: space-between; align-items: center">
          <h2 style="margin: 0">Copy</h2>
          <label class="checkbox" style="margin: 0">
            <input v-model="form.needs_copy" type="checkbox" @change="needsCopyTouched = true" />
            <span>Needs copy — write it later</span>
          </label>
        </div>
        <div class="field" style="margin-top: 10px">
          <BlogCopyEditor
            v-model="form.body_text" :rows="9"
            placeholder="Leave blank to publish the photos now and write this later."
          />
          <p class="muted small" style="margin: 4px 0 0">
            Blank line = new paragraph. Web addresses and emails become links on their own.
            Shows above the photos.
          </p>
        </div>
        <div class="field">
          <label>YouTube video <span class="muted">(optional, shows under the photos)</span></label>
          <input v-model="form.video_url" placeholder="https://youtu.be/…" />
        </div>
        <div class="field" style="margin-bottom: 0">
          <label>Closing line <span class="muted">(optional)</span></label>
          <input v-model="form.closing_line" placeholder="Interested? Message us at info@chicagoelectricpiano.com" />
          <div class="small" style="margin-top: 4px">
            <span class="muted">Use:</span>
            <button
              v-for="c in CLOSING_PRESETS" :key="c.label" type="button" class="link small" style="margin-left: 8px"
              @click="form.closing_line = c.text"
            >{{ c.label }}</button>
          </div>
        </div>
      </div>

      <!-- Publishing -->
      <div class="card">
        <div class="field-row">
          <div v-if="managed" class="field">
            <label>Author</label>
            <input v-model="form.author_name" maxlength="120" />
          </div>
          <div v-if="!isDraft" class="field">
            <label class="checkbox" style="margin-top: 22px">
              <input v-model="form.is_published" type="checkbox" />
              <span>Visible on the site</span>
            </label>
          </div>
        </div>
        <div v-if="managed" class="field" style="margin-bottom: 0">
          <label>Summary <span class="muted">(optional — the blurb on the blog list page)</span></label>
          <textarea v-model="form.summary" rows="2" maxlength="1000" />
        </div>
      </div>

      <div v-if="scheduleFailed" class="alert" style="margin-bottom: 10px">
        <strong>This was scheduled but didn't go out:</strong> {{ scheduleFailed }}
        <div class="small">Fix it, then publish now or schedule it again.</div>
      </div>
      <div v-else-if="scheduledFor" class="alert" style="margin-bottom: 10px; border-color: var(--violet)">
        Scheduled to go on the site <strong>{{ fmtWhen(scheduledFor) }}</strong>.
        Anything you save before then goes out with it.
        <button type="button" class="link small" style="margin-left: 8px" @click="openSchedule">Change time</button>
        <button type="button" class="link small" style="margin-left: 8px" :disabled="!canSaveDraft" @click="save('unschedule')">Unschedule</button>
      </div>
      <div v-if="scheduleOpen" class="card schedule-card">
        <label style="margin: 0">Go on the site at</label>
        <input v-model="scheduleAt" type="datetime-local" :min="minSchedule" />
        <button type="button" class="primary small" :disabled="!canPublish" @click="save('schedule')">
          {{ scheduledFor ? 'Change schedule' : 'Schedule' }}
        </button>
        <button type="button" class="small" @click="scheduleOpen = false">Cancel</button>
        <span class="muted small">Shop time ({{ Intl.DateTimeFormat().resolvedOptions().timeZone }}). Saves the draft too.</span>
      </div>
      <div v-if="dateOpen" class="card schedule-card">
        <label style="margin: 0">{{ isDraft ? 'Publish dated' : 'Post date' }}</label>
        <input v-model="dateValue" type="date" :max="todayInput" />
        <button
          type="button" class="primary small" :disabled="isDraft ? !canPublish : !canSave"
          @click="save(isDraft ? 'publish' : 'save', { publishDate: pickedDateIso() || '' })"
        >{{ isDraft ? 'Publish with this date' : 'Save date' }}</button>
        <button type="button" class="small" @click="dateOpen = false">Cancel</button>
        <span class="muted small">
          The blog shows this date and lists the post in date order<template v-if="!isDraft">, so it moves to that spot</template>.
          {{ isDraft ? 'Saves the draft too.' : 'Saves any other changes too.' }}
        </span>
      </div>
      <div v-if="error" class="alert" style="margin-bottom: 10px">{{ error }}</div>
      <div v-if="notice" class="alert ok" style="margin-bottom: 10px">{{ notice }}</div>

      <div class="blog-actions">
        <template v-if="isDraft">
          <button class="primary" :disabled="!canPublish" @click="save('publish')">{{ saving ? 'Saving…' : (scheduledFor ? 'Publish now' : 'Publish') }}</button>
          <button v-if="!scheduledFor" :disabled="!canPublish" @click="openSchedule">Schedule…</button>
          <button v-if="!scheduledFor" :disabled="!canPublish" title="Publish it with an earlier date" @click="openDate">Past-date…</button>
          <button :disabled="!canSaveDraft" @click="save('draft')">{{ scheduledFor ? 'Save' : 'Save draft' }}</button>
        </template>
        <button v-else class="primary" :disabled="!canSave" @click="save('save')">{{ saving ? 'Saving…' : 'Save' }}</button>
        <span v-if="saveHint" class="muted small">{{ saveHint }}</span>
        <span style="flex: 1" />
        <button v-if="post?.managed" type="button" class="danger small" :disabled="saving" @click="remove">
          {{ post.is_draft ? 'Delete draft' : 'Delete post' }}
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.blog-edit .card { margin-bottom: 16px; }
.blog-drop {
  display: block; margin-top: 12px; padding: 22px; text-align: center; cursor: pointer;
  border: 2px dashed var(--border); border-radius: var(--radius); color: var(--text-dim);
}
.blog-drop.over, .blog-drop:hover { border-color: var(--accent); color: var(--text); }
.blog-photos { display: grid; grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); gap: 8px; margin-top: 12px; }
.blog-photo {
  position: relative; aspect-ratio: 1; border-radius: 6px; overflow: hidden;
  background: var(--surface-2); border: 2px solid transparent; cursor: grab;
}
.blog-photo.featured { border-color: var(--accent); }
.blog-photo.err { border-color: var(--red); }
.blog-photo img { width: 100%; height: 100%; object-fit: cover; display: block; }
.blog-photo-state {
  position: absolute; inset: 0; display: flex; flex-direction: column; gap: 6px; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, .55); color: #fff; font-size: 13px; padding: 6px; text-align: center;
}
.blog-photo-tools { position: absolute; left: 0; right: 0; bottom: 0; display: flex; justify-content: space-between; background: rgba(0, 0, 0, .55); }
.blog-photo-tools button { background: none; border: none; color: #fff; min-height: 30px; padding: 2px 8px; font-size: 16px; }
.blog-photo-tools button:disabled { opacity: .3; }
.schedule-card { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.schedule-card input { width: auto; }
.blog-actions {
  position: sticky; bottom: 0; z-index: 5; display: flex; gap: 12px; align-items: center;
  padding: 12px 0; background: var(--bg); border-top: 1px solid var(--border);
}
</style>
