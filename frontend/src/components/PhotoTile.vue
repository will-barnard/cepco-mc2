<script setup>
/**
 * One photo in a grid, the same everywhere (photos.js): a thumbnail that
 * opens the lightbox, and a tick box in the corner to select it for
 * download / sharing. The tick is its own label over the corner, not a tap
 * on the photo, so tapping the photo still opens the viewer.
 *
 * Whatever goes in the default slot is the caption area (caption input,
 * Delete, Make cover...) -- that part differs per grid.
 */
defineProps({
  src: { type: String, default: '' },
  alt: { type: String, default: '' },
  selected: { type: Boolean, default: false },
  selectable: { type: Boolean, default: true },
});
const emit = defineEmits(['open', 'toggle']);
</script>

<template>
  <figure :class="['photo-tile', { picked: selected }]">
    <button type="button" class="photo-open" title="View photo" @click="emit('open')">
      <img :src="src" :alt="alt" loading="lazy" />
    </button>
    <label v-if="selectable" class="pick" :title="selected ? 'Selected — tap to untick' : 'Select'">
      <input type="checkbox" :checked="selected" :aria-label="`Select ${alt || 'photo'}`" @change="emit('toggle')" />
    </label>
    <figcaption v-if="$slots.default"><slot /></figcaption>
  </figure>
</template>

<style scoped>
.photo-tile { position: relative; }
.photo-tile.picked .photo-open img { outline: 3px solid var(--accent); outline-offset: -3px; }
.pick {
  position: absolute; top: 6px; left: 6px; z-index: 1;
  display: flex; align-items: center; justify-content: center;
  width: 32px; height: 32px; border-radius: 6px; cursor: pointer;
  background: rgba(0, 0, 0, 0.45);
}
.pick input { width: 20px; height: 20px; min-height: 20px; margin: 0; cursor: pointer; accent-color: var(--accent); }
</style>
