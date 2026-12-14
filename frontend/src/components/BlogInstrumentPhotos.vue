<script setup>
/**
 * Link a blog post to an instrument, and pull photos MC2 already has of it
 * (its photo sets, and photos on its tickets) into the post -- no
 * re-uploading from a phone. Picking an instrument also hands back tags the
 * blog already uses that fit it (family, Mark, model, Custom Shop, For Sale).
 *
 * v-model: the instrument id (or null). Emits
 *   add-photos  [{ kind, id, view_url, caption }]
 *   suggested   [tag, ...]
 */
import { ref, computed, watch } from 'vue';
import api from '../api';

const props = defineProps({
  modelValue: { type: [Number, null], default: null },
  usedSources: { type: Array, default: () => [] }, // ['instrument_photo:12', ...] already in the post
  // false: just the link (a post from the old site can't take MC2 photos).
  withPhotos: { type: Boolean, default: true },
});
const emit = defineEmits(['update:modelValue', 'add-photos', 'suggested']);

const q = ref('');
const results = ref([]);
const searching = ref(false);
const detail = ref(null);
const loadingPhotos = ref(false);
const selected = ref(new Set());
const error = ref('');
let timer;

const label = (i) => [i.year, i.family_label || i.family, i.model].filter(Boolean).join(' ')
  + (i.nickname ? ` “${i.nickname}”` : '');

watch(q, (v) => {
  clearTimeout(timer);
  if (!v.trim()) { results.value = []; return; }
  timer = setTimeout(async () => {
    searching.value = true;
    try {
      const r = await api.get('/instruments/search', { q: v.trim() });
      results.value = (r.results || []).slice(0, 8);
    } catch (err) { error.value = err.message; } finally { searching.value = false; }
  }, 250);
});

async function loadPhotos(id) {
  if (!id) { detail.value = null; return; }
  loadingPhotos.value = true;
  error.value = '';
  try {
    detail.value = await api.get(`/blog/instruments/${id}/photos`);
    emit('suggested', detail.value.suggested_tags || []);
  } catch (err) { error.value = err.message; } finally { loadingPhotos.value = false; }
}
watch(() => props.modelValue, (id) => { if (!detail.value || detail.value.instrument.id !== id) loadPhotos(id); }, { immediate: true });

function pick(i) {
  q.value = '';
  results.value = [];
  selected.value = new Set();
  emit('update:modelValue', i.id);
}
function unlink() {
  detail.value = null;
  selected.value = new Set();
  emit('update:modelValue', null);
  emit('suggested', []);
}

const used = computed(() => new Set(props.usedSources));
const keyOf = (kind, id) => `${kind}:${id}`;
function toggle(kind, p) {
  const k = keyOf(kind, p.id);
  if (used.value.has(k)) return;
  const s = new Set(selected.value);
  if (s.has(k)) s.delete(k); else s.add(k);
  selected.value = s;
}
const allPhotos = computed(() => {
  if (!detail.value) return [];
  return [
    ...detail.value.photo_sets.flatMap((s) => s.photos.map((p) => ({ kind: 'instrument_photo', ...p }))),
    ...detail.value.ticket_photos.map((p) => ({ kind: 'ticket_photo', ...p })),
  ];
});
function selectAll(list, kind) {
  const s = new Set(selected.value);
  for (const p of list) if (!used.value.has(keyOf(kind, p.id))) s.add(keyOf(kind, p.id));
  selected.value = s;
}
function addSelected() {
  const picks = allPhotos.value.filter((p) => selected.value.has(keyOf(p.kind, p.id)))
    .map((p) => ({ kind: p.kind, id: p.id, view_url: p.view_url, caption: p.caption || null }));
  emit('add-photos', picks);
  selected.value = new Set();
}
</script>

<template>
  <div>
    <template v-if="!modelValue">
      <input v-model="q" placeholder="Search instruments — nickname, model, owner, tag…" />
      <div v-if="searching" class="muted small" style="margin-top: 6px">Searching…</div>
      <ul v-else-if="results.length" class="blog-inst-results">
        <li v-for="i in results" :key="i.id">
          <button type="button" class="link" @click="pick(i)">{{ label(i) }}</button>
          <span v-if="i.customer_name" class="muted small"> · {{ i.customer_name }}</span>
          <span v-else-if="i.ownership !== 'customer'" class="muted small"> · shop stock</span>
        </li>
      </ul>
    </template>

    <template v-else>
      <div class="row" style="justify-content: space-between; align-items: center">
        <div>
          <strong v-if="detail">{{ label({ ...detail.instrument, family_label: null }) }}</strong>
          <span v-else class="muted">Instrument #{{ modelValue }}</span>
          <RouterLink :to="`/instruments/${modelValue}`" class="small" style="margin-left: 8px" target="_blank">Open ↗</RouterLink>
        </div>
        <button type="button" class="small" @click="unlink">Unlink</button>
      </div>

      <div v-if="loadingPhotos" class="muted small" style="margin-top: 8px">Loading its photos…</div>
      <template v-else-if="detail && withPhotos">
        <p v-if="!allPhotos.length" class="muted small" style="margin: 8px 0 0">No photos of this piece in MC2 yet.</p>

        <div v-for="s in detail.photo_sets" :key="`set${s.id}`" class="blog-inst-set">
          <div class="small row" style="justify-content: space-between">
            <span><strong>{{ s.name }}</strong> <span class="muted">{{ s.taken_on }} · {{ s.photos.length }}</span></span>
            <button type="button" class="link small" @click="selectAll(s.photos, 'instrument_photo')">Select all</button>
          </div>
          <div class="blog-inst-grid">
            <button
              v-for="p in s.photos" :key="p.id" type="button"
              :class="['blog-inst-thumb', { on: selected.has(`instrument_photo:${p.id}`), used: used.has(`instrument_photo:${p.id}`) }]"
              :title="used.has(`instrument_photo:${p.id}`) ? 'Already in the post' : (p.caption || '')"
              @click="toggle('instrument_photo', p)"
            ><img :src="p.view_url" alt="" loading="lazy" /></button>
          </div>
        </div>

        <div v-if="detail.ticket_photos.length" class="blog-inst-set">
          <div class="small row" style="justify-content: space-between">
            <span><strong>Ticket photos</strong> <span class="muted">{{ detail.ticket_photos.length }}</span></span>
            <button type="button" class="link small" @click="selectAll(detail.ticket_photos, 'ticket_photo')">Select all</button>
          </div>
          <div class="blog-inst-grid">
            <button
              v-for="p in detail.ticket_photos" :key="p.id" type="button"
              :class="['blog-inst-thumb', { on: selected.has(`ticket_photo:${p.id}`), used: used.has(`ticket_photo:${p.id}`) }]"
              :title="used.has(`ticket_photo:${p.id}`) ? 'Already in the post' : `#${p.ticket_id} ${p.ticket_title || ''}`"
              @click="toggle('ticket_photo', p)"
            ><img :src="p.view_url" alt="" loading="lazy" /></button>
          </div>
        </div>

        <button v-if="selected.size" type="button" class="primary small" style="margin-top: 10px" @click="addSelected">
          Add {{ selected.size }} photo{{ selected.size === 1 ? '' : 's' }} to the post
        </button>
      </template>
    </template>
    <div v-if="error" class="alert" style="margin-top: 8px">{{ error }}</div>
  </div>
</template>

<style scoped>
.blog-inst-results { list-style: none; padding: 0; margin: 8px 0 0; }
.blog-inst-results li { padding: 4px 0; }
.blog-inst-set { margin-top: 12px; }
.blog-inst-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(84px, 1fr)); gap: 6px; margin-top: 6px; }
.blog-inst-thumb { padding: 0; border: 3px solid transparent; border-radius: 6px; overflow: hidden; aspect-ratio: 1; cursor: pointer; background: none; }
.blog-inst-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.blog-inst-thumb.on { border-color: var(--blue); }
.blog-inst-thumb.used { opacity: .35; cursor: default; }
</style>
