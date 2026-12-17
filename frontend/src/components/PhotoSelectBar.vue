<script setup>
/**
 * The bar under any photo grid once something is ticked (photos.js):
 * download the selection (one photo as itself, more as a .zip) or copy
 * public share links for it. Sticks to the bottom of the screen so you
 * can keep scrolling and ticking.
 */
import { ref, computed, watch } from 'vue';
import {
  photosDownloadUrl, photoShareLinks, copyText,
} from '../photos';

const props = defineProps({
  refs: { type: Array, required: true },
  // Zip name; without one the server uses what the photos have in common
  // ("R-0012-Blitzen", "ticket-482").
  name: { type: String, default: '' },
});
const emit = defineEmits(['clear']);

const n = computed(() => props.refs.length);
const href = computed(() => (n.value ? photosDownloadUrl(props.refs, props.name) : null));

const status = ref('');
const manual = ref(''); // links to copy by hand when the clipboard refuses
const busy = ref(false);
watch(() => props.refs.join(','), () => { status.value = ''; manual.value = ''; });

async function share() {
  busy.value = true;
  status.value = '';
  manual.value = '';
  const linksPromise = photoShareLinks(props.refs);
  try {
    const ok = await copyText(linksPromise.then((r) => r.urls.join('\n')));
    const { urls, skipped } = await linksPromise;
    const what = `${urls.length} link${urls.length === 1 ? '' : 's'}`;
    const skip = skipped.length ? ` (${skipped.length} non-photo file${skipped.length === 1 ? '' : 's'} skipped)` : '';
    if (ok) status.value = `Copied ${what}${skip} — anyone with a link can view the photo.`;
    else {
      status.value = `Couldn't copy automatically — copy the ${what} below.${skip}`;
      manual.value = urls.join('\n');
    }
  } catch (err) {
    status.value = err.message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div v-if="n" class="select-bar" role="region" aria-label="Selected photos">
    <div class="row bar-row">
      <strong>{{ n }} selected</strong>
      <span class="spacer" />
      <a class="btn small primary" :href="href" download>{{ n === 1 ? 'Download' : 'Download (.zip)' }}</a>
      <button type="button" class="small" :disabled="busy" @click="share">
        {{ n === 1 ? 'Copy share link' : 'Copy share links' }}
      </button>
      <button type="button" class="small" @click="emit('clear')">Clear</button>
    </div>
    <div v-if="status" class="small muted bar-status">{{ status }}</div>
    <textarea v-if="manual" class="manual" readonly :value="manual" :rows="Math.min(6, n)" @focus="$event.target.select()" />
  </div>
</template>

<style scoped>
.select-bar {
  position: sticky; bottom: 12px; z-index: 5;
  padding: 10px 12px; margin-top: 10px;
  background: var(--surface-2); border: 1px solid var(--accent); border-radius: var(--radius);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
}
.bar-row { gap: 8px; flex-wrap: wrap; }
.bar-status { margin-top: 6px; }
.manual { margin-top: 6px; width: 100%; min-height: 0; font-size: 12px; font-family: ui-monospace, monospace; }
</style>
