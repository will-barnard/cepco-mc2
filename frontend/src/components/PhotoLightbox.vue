<script setup>
/**
 * Popup photo gallery shared by every photo grid in the app (ticket photos,
 * QC rounds, instrument photo sets, ticket photos on the instrument page,
 * progress updates). Replaces the old "click a thumbnail, get a new tab on a
 * raw bucket URL" behavior.
 *
 * Usage:
 *   <PhotoLightbox v-model:index="viewing" :photos="photos" />
 *   ...  <img @click="viewing = i">
 *
 * photos: [{ key, src, caption?, meta?, ref?, shareUrl? }]
 *   - src should be a *stable* URL (the /api/.../view routes, which redirect
 *     to a freshly signed GCS URL) rather than a pre-signed one: signed URLs
 *     expire after GCS_SIGNED_URL_TTL_SECONDS (15 min), and a ticket page left
 *     open on the shop iPad outlives that easily.
 *   - shareUrl defaults to src. "Copy link" makes it absolute. Those /view
 *     routes sit behind requireAuth, so a copied link opens for anyone signed
 *     in to mc2 and for nobody else -- the public progress-update page passes
 *     its own token-scoped URL instead.
 *   - ref (photos.js: "i12", "t40", "q7"): every grid inside MC2 passes
 *     one. It adds Download, and turns Copy link into "Copy share link" --
 *     a public link that never expires, rather than one that needs a
 *     sign-in. Without a ref (the customer's progress-update page) the old
 *     shareUrl behaviour stands.
 *
 * index: the open photo's position in `photos`, or null when closed.
 *
 * Keyboard: Left/Right to move, Escape to close. Touch: swipe left/right.
 * Clicking the dark backdrop closes it.
 */
import {
  computed, nextTick, onBeforeUnmount, ref, watch,
} from 'vue';
import { photoDownloadUrl, photoShareLinks, copyText } from '../photos';

const props = defineProps({
  photos: { type: Array, required: true },
  index: { type: Number, default: null },
});
const emit = defineEmits(['update:index']);

const open = computed(() => props.index !== null && props.index >= 0 && props.index < props.photos.length);
const current = computed(() => (open.value ? props.photos[props.index] : null));
const count = computed(() => props.photos.length);

const loading = ref(true);
const failed = ref(false);
const copied = ref(false);
const copyError = ref('');
const closeButton = ref(null);
const filmstrip = ref(null);
let copiedTimer = null;
let returnFocusTo = null;

function go(i) {
  if (!count.value) return;
  emit('update:index', (i + count.value) % count.value);
}
const next = () => go(props.index + 1);
const prev = () => go(props.index - 1);
const close = () => emit('update:index', null);

function absolute(url) {
  try { return new URL(url, window.location.origin).href; } catch { return url; }
}

async function copyLink() {
  if (!current.value) return;
  copyError.value = '';
  const r = current.value.ref;
  const text = r
    ? photoShareLinks([r]).then(({ urls }) => {
      if (!urls.length) throw new Error('Only photos can be shared by link');
      return urls[0];
    })
    : absolute(current.value.shareUrl || current.value.src);
  let ok = false;
  try {
    ok = await copyText(text);
  } catch (err) {
    copyError.value = err.message;
    return;
  }
  if (!ok) {
    copyError.value = `Couldn't copy automatically -- here's the link: ${await text}`;
    return;
  }
  copied.value = true;
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => { copied.value = false; }, 2000);
}

function onKey(e) {
  if (!open.value) return;
  if (e.key === 'Escape') { e.preventDefault(); close(); } else if (e.key === 'ArrowRight') { e.preventDefault(); next(); } else if (e.key === 'ArrowLeft') { e.preventDefault(); prev(); }
}

// Swipe: a mostly-horizontal drag of 50px+ moves; anything else is ignored
// so pinch-zoom and vertical scrolls of a tall caption still work.
let touchStart = null;
function onTouchStart(e) {
  if (e.touches.length !== 1) { touchStart = null; return; }
  touchStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
}
function onTouchEnd(e) {
  if (!touchStart || count.value < 2) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - touchStart.x;
  const dy = t.clientY - touchStart.y;
  touchStart = null;
  if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
    if (dx < 0) next(); else prev();
  }
}

// Warm the neighbours so arrowing through a set doesn't flash a spinner on
// every photo.
function preloadNeighbours() {
  if (count.value < 2) return;
  [props.index + 1, props.index - 1].forEach((i) => {
    const p = props.photos[(i + count.value) % count.value];
    if (p?.src) { const img = new Image(); img.src = p.src; }
  });
}

watch(() => [open.value, current.value?.src], ([isOpen], [wasOpen] = []) => {
  if (!isOpen) return;
  loading.value = true;
  failed.value = false;
  copied.value = false;
  copyError.value = '';
  if (!wasOpen) {
    returnFocusTo = document.activeElement;
    document.documentElement.classList.add('lightbox-open');
    window.addEventListener('keydown', onKey);
    nextTick(() => closeButton.value?.focus());
  }
  preloadNeighbours();
  nextTick(() => {
    filmstrip.value?.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  });
}, { immediate: true });

function teardown() {
  document.documentElement.classList.remove('lightbox-open');
  window.removeEventListener('keydown', onKey);
}

watch(open, (isOpen, wasOpen) => {
  if (isOpen || !wasOpen) return;
  teardown();
  if (returnFocusTo && typeof returnFocusTo.focus === 'function') returnFocusTo.focus();
  returnFocusTo = null;
});

onBeforeUnmount(() => {
  teardown();
  clearTimeout(copiedTimer);
});
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open" class="lightbox" role="dialog" aria-modal="true"
      :aria-label="current.caption || 'Photo viewer'"
      @click.self="close"
    >
      <header class="lb-bar">
        <span v-if="count > 1" class="lb-count">{{ index + 1 }} / {{ count }}</span>
        <div class="lb-spacer" />
        <a v-if="current.ref" class="lb-btn" :href="photoDownloadUrl(current.ref)" download>Download</a>
        <button
          type="button" class="lb-btn" :title="current.ref ? 'A public link — anyone with it can view this photo' : null"
          @click="copyLink"
        >
          {{ copied ? 'Link copied' : current.ref ? 'Copy share link' : 'Copy link' }}
        </button>
        <button ref="closeButton" type="button" class="lb-btn lb-close" aria-label="Close" @click="close">×</button>
      </header>

      <div class="lb-stage" @click.self="close" @touchstart.passive="onTouchStart" @touchend="onTouchEnd">
        <button v-if="count > 1" type="button" class="lb-nav lb-prev" aria-label="Previous photo" @click="prev">‹</button>
        <div v-if="loading && !failed" class="lb-status">Loading…</div>
        <div v-if="failed" class="lb-status">Couldn't load this photo.</div>
        <img
          v-show="!failed" :key="current.src" :src="current.src" :alt="current.caption || 'Photo'"
          :class="['lb-img', { loading }]"
          @load="loading = false" @error="loading = false; failed = true"
        />
        <button v-if="count > 1" type="button" class="lb-nav lb-next" aria-label="Next photo" @click="next">›</button>
      </div>

      <footer class="lb-foot">
        <div v-if="copyError" class="lb-error">{{ copyError }}</div>
        <div v-if="current.caption || current.meta" class="lb-caption">
          <div v-if="current.caption">{{ current.caption }}</div>
          <div v-if="current.meta" class="lb-meta">{{ current.meta }}</div>
        </div>
        <div v-if="count > 1" ref="filmstrip" class="lb-strip">
          <button
            v-for="(p, i) in photos" :key="p.key ?? i" type="button"
            :class="['lb-thumb', { active: i === index }]" :aria-label="`Photo ${i + 1}`"
            @click="go(i)"
          >
            <img :src="p.src" alt="" loading="lazy" />
          </button>
        </div>
      </footer>
    </div>
  </Teleport>
</template>

<style scoped>
.lightbox {
  position: fixed; inset: 0; z-index: 1000;
  display: flex; flex-direction: column;
  background: rgba(10, 10, 12, 0.94);
  color: #f2f2f2;
  /* iPad / iPhone notch + home indicator */
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
}

.lb-bar { display: flex; align-items: center; gap: 8px; padding: 10px 12px; }
.lb-spacer { flex: 1; }
.lb-count { font-size: 13px; opacity: 0.8; font-variant-numeric: tabular-nums; }
.lb-btn {
  background: rgba(255, 255, 255, 0.12); color: inherit; border: 0;
  border-radius: 8px; padding: 8px 12px; min-height: 40px; font-size: 14px; cursor: pointer;
}
.lb-btn:hover { background: rgba(255, 255, 255, 0.2); text-decoration: none; }
a.lb-btn { display: inline-flex; align-items: center; color: inherit; }
.lb-close { font-size: 24px; line-height: 1; width: 40px; padding: 0; }

.lb-stage {
  position: relative; flex: 1; min-height: 0;
  display: flex; align-items: center; justify-content: center;
  padding: 0 56px;
}
.lb-img {
  max-width: 100%; max-height: 100%; object-fit: contain;
  border-radius: 4px; user-select: none; transition: opacity 0.15s;
}
.lb-img.loading { opacity: 0; }
.lb-status { position: absolute; font-size: 14px; opacity: 0.7; }

.lb-nav {
  position: absolute; top: 50%; transform: translateY(-50%);
  width: 44px; height: 64px; border: 0; border-radius: 8px;
  background: rgba(255, 255, 255, 0.1); color: inherit;
  font-size: 34px; line-height: 1; cursor: pointer;
}
.lb-nav:hover { background: rgba(255, 255, 255, 0.2); }
.lb-prev { left: 6px; }
.lb-next { right: 6px; }

.lb-foot { padding: 8px 12px 12px; display: flex; flex-direction: column; gap: 8px; }
.lb-caption { text-align: center; font-size: 14px; }
.lb-meta { font-size: 12px; opacity: 0.65; margin-top: 2px; }
.lb-error { text-align: center; font-size: 13px; color: #ffb4a8; word-break: break-all; user-select: text; }

.lb-strip {
  display: flex; gap: 6px; overflow-x: auto; justify-content: safe center;
  padding-bottom: 2px; scrollbar-width: thin;
}
.lb-thumb {
  flex: 0 0 auto; width: 56px; height: 56px; padding: 0; border: 2px solid transparent;
  border-radius: 6px; overflow: hidden; background: none; cursor: pointer; opacity: 0.55;
}
.lb-thumb.active { border-color: #fff; opacity: 1; }
.lb-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }

@media (max-width: 600px) {
  .lb-stage { padding: 0 4px; }
  .lb-nav { display: none; } /* swipe instead */
  .lb-thumb { width: 46px; height: 46px; }
}
</style>
