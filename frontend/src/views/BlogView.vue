<script setup>
/**
 * Blog (More -> Blog, admins). Every post on the Workshop Blog -- the ones
 * made here and the ones from the old WordPress site -- mirrored from
 * Shopify (backend services/blog.js). "Needs copy" is the list of photo
 * posts still waiting for their write-up.
 */
import { ref, computed, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import api from '../api';

const route = useRoute();
const router = useRouter();

const data = ref(null);
const loading = ref(true);
const syncing = ref(false);
const error = ref('');
const q = ref('');
const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'drafts', label: 'Drafts' },
  { key: 'scheduled', label: 'Scheduled' },
  { key: 'needs_copy', label: 'Needs copy' },
  { key: 'video', label: 'Video to add' },
  { key: 'mc2', label: 'Made in MC2' },
  { key: 'hidden', label: 'Hidden' },
];
const filter = ref(FILTERS.some((f) => f.key === route.query.filter) ? route.query.filter : 'all');

async function load() {
  error.value = '';
  try {
    data.value = await api.get('/blog/posts');
  } catch (err) {
    error.value = err.message;
  } finally {
    loading.value = false;
  }
}

async function refresh() {
  syncing.value = true;
  error.value = '';
  try {
    await api.post('/blog/sync');
    await load();
  } catch (err) {
    error.value = err.message;
  } finally {
    syncing.value = false;
  }
}

function setFilter(key) {
  filter.value = key;
  router.replace({ query: key === 'all' ? {} : { filter: key } });
}

const posts = computed(() => data.value?.posts || []);
const counts = computed(() => ({
  all: posts.value.length,
  drafts: posts.value.filter((p) => p.is_draft).length,
  scheduled: posts.value.filter((p) => p.is_draft && p.scheduled_for).length,
  needs_copy: posts.value.filter((p) => p.needs_copy).length,
  video: posts.value.filter((p) => p.video_pending).length,
  mc2: posts.value.filter((p) => p.managed).length,
  hidden: posts.value.filter((p) => !p.is_draft && !p.is_published).length,
}));
const shown = computed(() => {
  const words = q.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return posts.value.filter((p) => {
    if (filter.value === 'drafts' && !p.is_draft) return false;
    if (filter.value === 'scheduled' && !(p.is_draft && p.scheduled_for)) return false;
    if (filter.value === 'needs_copy' && !p.needs_copy) return false;
    if (filter.value === 'video' && !p.video_pending) return false;
    if (filter.value === 'mc2' && !p.managed) return false;
    if (filter.value === 'hidden' && (p.is_draft || p.is_published)) return false;
    if (!words.length) return true;
    const hay = [p.title, ...(p.tags || []), p.author_name, p.instrument_nickname, p.instrument_model]
      .filter(Boolean).join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
});

const fmtDate = (d) => (d ? new Date(d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const fmtWhen = (d) => new Date(d).toLocaleString([], {
  weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});
const thumb = (url) => (url ? `${url}${url.includes('?') ? '&' : '?'}width=160` : null);

onMounted(load);
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1 style="margin-bottom: 4px">Blog</h1>
        <p class="muted small" style="margin: 0">
          {{ data?.blog_title || 'The Workshop Blog' }}
          <template v-if="data?.blog_url"> · <a :href="data.blog_url" target="_blank" rel="noopener">View on the site ↗</a></template>
          <template v-if="data?.synced_at"> · synced {{ new Date(data.synced_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) }}</template>
        </p>
      </div>
      <div class="row">
        <button class="small" :disabled="syncing" @click="refresh">{{ syncing ? 'Syncing…' : 'Refresh from Shopify' }}</button>
        <RouterLink to="/blog/instagram" class="btn small">From Instagram</RouterLink>
        <RouterLink to="/blog/new" class="btn primary small">New post</RouterLink>
      </div>
    </div>

    <div v-if="error" class="alert" style="margin-bottom: 12px">{{ error }}</div>
    <div v-if="data?.sync_error" class="alert" style="margin-bottom: 12px">
      Couldn't reach Shopify ({{ data.sync_error }}) — showing what MC2 had from the last sync.
    </div>

    <div class="row" style="margin-bottom: 12px; flex-wrap: wrap; gap: 8px">
      <button
        v-for="f in FILTERS" :key="f.key" type="button"
        :class="['small', { primary: filter === f.key }]" @click="setFilter(f.key)"
      >{{ f.label }} <span class="muted">{{ counts[f.key] }}</span></button>
      <input v-model="q" placeholder="Search titles, tags, instruments…" style="flex: 1; min-width: 200px" />
    </div>

    <div v-if="loading" class="empty">Loading…</div>
    <div v-else-if="!shown.length" class="empty">
      {{ filter === 'needs_copy' ? 'Nothing waiting on copy.' : filter === 'video' ? 'No Instagram video waiting.' : filter === 'drafts' ? 'No drafts.'
        : filter === 'scheduled' ? 'Nothing scheduled.' : 'No posts match.' }}
    </div>

    <div v-else class="card" style="padding: 0">
      <RouterLink v-for="p in shown" :key="p.id" :to="`/blog/${p.id}`" class="blog-row">
        <div class="blog-thumb">
          <img v-if="p.featured_image_url" :src="thumb(p.featured_image_url)" alt="" loading="lazy" />
        </div>
        <div class="blog-main">
          <div class="blog-title">
            {{ p.title }}
            <span v-if="p.is_draft && p.scheduled_for" class="pill violet">Scheduled · {{ fmtWhen(p.scheduled_for) }}</span>
            <span v-else-if="p.is_draft" class="pill blue">Draft</span>
            <span v-if="p.is_draft && p.schedule_error && p.schedule_error !== 'Publishing…'" class="pill red" :title="p.schedule_error">Didn't publish</span>
            <span v-if="p.needs_copy" class="pill amber">Needs copy</span>
            <span v-if="p.video_pending" class="pill orange" title="Its Instagram post had video that wasn't brought over">Video to add</span>
            <span v-if="!p.is_draft && !p.is_published" class="pill slate">Hidden</span>
          </div>
          <div class="muted small">
            <template v-if="p.is_draft">Draft · edited {{ fmtDate(p.updated_at) }}<template v-if="p.dated_as_of"> · will be dated {{ fmtDate(p.dated_as_of) }}</template></template>
            <template v-else>{{ p.is_published ? fmtDate(p.published_at) : 'Hidden from the site' }}</template>
            <template v-if="p.author_name"> · {{ p.author_name }}</template>
            <template v-if="p.managed"> · {{ p.photo_count }} photo{{ p.photo_count === 1 ? '' : 's' }}</template>
            <template v-else> · old site</template>
            <template v-if="p.instrument_id">
              · {{ [p.instrument_year, p.instrument_model].filter(Boolean).join(' ') }}<template v-if="p.instrument_nickname"> “{{ p.instrument_nickname }}”</template>
            </template>
          </div>
          <div v-if="p.tags?.length" class="blog-row-tags">
            <span v-for="t in p.tags" :key="t" class="blog-chip">{{ t }}</span>
          </div>
        </div>
      </RouterLink>
    </div>
  </div>
</template>

<style scoped>
.blog-row {
  display: flex; gap: 12px; padding: 10px 14px; border-bottom: 1px solid var(--border);
  color: inherit; text-decoration: none; align-items: flex-start;
}
.blog-row:last-child { border-bottom: none; }
.blog-row:hover { background: var(--surface-2); }
.blog-thumb { width: 72px; height: 54px; flex: none; border-radius: 6px; overflow: hidden; background: var(--surface-2); }
.blog-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.blog-main { min-width: 0; flex: 1; }
.blog-title { font-weight: 600; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.blog-row-tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
.blog-chip { font-size: 11px; border: 1px solid var(--border); border-radius: 999px; padding: 1px 8px; color: var(--text-dim); }
</style>
