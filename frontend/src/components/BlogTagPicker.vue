<script setup>
/**
 * Tags for a blog post (the blog's categories -- /blogs/news/tagged/...).
 * Pick from the tags the blog already uses (with how many posts use each),
 * or type a new one and press Enter. A new tag is marked so it's a
 * deliberate choice, not a typo of an existing one.
 *
 * v-model: array of tag strings. `suggested`: tags to offer as one-click
 * chips (e.g. from the linked instrument).
 */
import { ref, computed } from 'vue';

const props = defineProps({
  modelValue: { type: Array, default: () => [] },
  options: { type: Array, default: () => [] }, // [{ tag, count }]
  suggested: { type: Array, default: () => [] },
});
const emit = defineEmits(['update:modelValue']);

const input = ref('');
const open = ref(false);
const lower = (s) => String(s).toLowerCase();
const chosen = computed(() => new Set(props.modelValue.map(lower)));
const known = computed(() => new Map(props.options.map((o) => [lower(o.tag), o.tag])));

const matches = computed(() => {
  const q = lower(input.value.trim());
  return props.options
    .filter((o) => !chosen.value.has(lower(o.tag)) && (!q || lower(o.tag).includes(q)))
    .slice(0, 12);
});
const isNew = computed(() => {
  const q = input.value.trim();
  return q && !known.value.has(lower(q)) && !chosen.value.has(lower(q));
});
const openSuggestions = computed(() => props.suggested.filter((t) => !chosen.value.has(lower(t))));

function add(tag) {
  const t = String(tag).trim().replace(/\s+/g, ' ').replace(/,/g, '');
  if (!t || chosen.value.has(lower(t))) { input.value = ''; return; }
  // Use the existing spelling when it's an existing tag.
  emit('update:modelValue', [...props.modelValue, known.value.get(lower(t)) || t]);
  input.value = '';
}
function remove(tag) {
  emit('update:modelValue', props.modelValue.filter((t) => t !== tag));
}
function onKey(e) {
  if (e.key === 'Enter' || e.key === ',') {
    e.preventDefault();
    if (matches.value.length && !isNew.value && input.value.trim()) add(matches.value[0].tag);
    else add(input.value);
  } else if (e.key === 'Backspace' && !input.value && props.modelValue.length) {
    remove(props.modelValue[props.modelValue.length - 1]);
  } else if (e.key === 'Escape') {
    open.value = false;
  }
}
// Closing on blur waits a beat so a click on the menu still lands.
function onBlur() { window.setTimeout(() => { open.value = false; }, 150); }
const countFor = (tag) => props.options.find((o) => lower(o.tag) === lower(tag))?.count;
</script>

<template>
  <div class="blog-tags">
    <div class="blog-tags-box" @click="$refs.inp.focus()">
      <span v-for="t in modelValue" :key="t" class="blog-tag chosen">
        {{ t }}<span v-if="!known.has(t.toLowerCase())" class="muted"> (new)</span>
        <button type="button" class="blog-tag-x" :aria-label="`Remove ${t}`" @click.stop="remove(t)">×</button>
      </span>
      <input
        ref="inp" v-model="input" class="blog-tags-input"
        :placeholder="modelValue.length ? '' : 'Add tags…'"
        @keydown="onKey" @focus="open = true" @blur="onBlur"
      />
    </div>
    <div v-if="open && (matches.length || isNew)" class="blog-tags-menu">
      <button v-if="isNew" type="button" class="blog-tags-option" @mousedown.prevent="add(input)">
        New tag: <strong>{{ input.trim() }}</strong>
      </button>
      <button
        v-for="o in matches" :key="o.tag" type="button" class="blog-tags-option"
        @mousedown.prevent="add(o.tag)"
      >
        {{ o.tag }} <span class="muted small">{{ o.count }}</span>
      </button>
    </div>
    <div v-if="openSuggestions.length" class="small" style="margin-top: 6px">
      <span class="muted">Suggested:</span>
      <button
        v-for="t in openSuggestions" :key="t" type="button" class="blog-tag suggestion"
        @click="add(t)"
      >+ {{ t }}<span v-if="countFor(t)" class="muted"> {{ countFor(t) }}</span></button>
    </div>
  </div>
</template>

<style scoped>
.blog-tags { position: relative; }
.blog-tags-box {
  display: flex; flex-wrap: wrap; gap: 6px; align-items: center;
  border: 1px solid var(--border); border-radius: 6px; padding: 6px; background: var(--surface); cursor: text;
}
.blog-tags-input { border: none; outline: none; flex: 1; min-width: 120px; padding: 4px; background: transparent; }
.blog-tag {
  display: inline-flex; align-items: center; gap: 4px; border: 1px solid var(--border);
  border-radius: 999px; padding: 2px 10px; font-size: 0.85em; background: var(--surface-2);
}
.blog-tag.suggestion { cursor: pointer; margin-left: 6px; }
.blog-tag-x { border: none; background: none; padding: 0 2px; cursor: pointer; font-size: 1.1em; line-height: 1; }
.blog-tags-menu {
  position: absolute; z-index: 20; left: 0; right: 0; top: 100%; margin-top: 4px; max-height: 280px; overflow: auto;
  background: var(--surface); border: 1px solid var(--border); border-radius: 6px; box-shadow: 0 6px 18px rgba(0,0,0,.12);
}
.blog-tags-option {
  display: flex; justify-content: space-between; width: 100%; text-align: left;
  border: none; background: none; padding: 8px 10px; cursor: pointer;
}
.blog-tags-option:hover { background: var(--surface-2); }
</style>
