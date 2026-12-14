<script setup>
/**
 * The blog copy box: a plain textarea with a small toolbar, so links don't
 * mean typing [text](url) by hand.
 *
 *   Link button   select words (or not), click Link, paste the address.
 *                 Writes [words](address); with nothing selected the
 *                 address's text is the link.
 *   Paste a URL   over selected words: those words become the link.
 *                 Pasted on its own: stays a bare address, which the site
 *                 shows as a link anyway (services/blog.js).
 *   Bold          wraps the selection in **…**.
 *   Ctrl/⌘+K      same as Link; Ctrl/⌘+B same as Bold.
 *
 * v-model: the text.
 */
import { ref, nextTick } from 'vue';

const props = defineProps({
  modelValue: { type: String, default: '' },
  rows: { type: Number, default: 9 },
  placeholder: { type: String, default: '' },
});
const emit = defineEmits(['update:modelValue']);

const ta = ref(null);
const linking = ref(false);
const linkText = ref('');
const linkUrl = ref('');
const urlInput = ref(null);
let sel = { start: 0, end: 0 };

const URL_RE = /^(https?:\/\/|mailto:|www\.)\S+$|^\/[^\s/]\S*$|^[\w-]+(\.[\w-]+)+(\/\S*)?$/i;
const EMAIL_RE = /^[\w.+-]+@[\w-]+(\.[\w-]+)+$/;
const looksLikeUrl = (s) => URL_RE.test(s.trim()) || EMAIL_RE.test(s.trim());

function replaceSelection(text, { start = sel.start, end = sel.end, selectFrom = null, selectTo = null } = {}) {
  const v = props.modelValue || '';
  emit('update:modelValue', v.slice(0, start) + text + v.slice(end));
  nextTick(() => {
    const el = ta.value;
    if (!el) return;
    el.focus();
    const a = selectFrom ?? start + text.length;
    el.setSelectionRange(a, selectTo ?? a);
  });
}

function grabSelection() {
  const el = ta.value;
  sel = { start: el ? el.selectionStart : 0, end: el ? el.selectionEnd : 0 };
  return (props.modelValue || '').slice(sel.start, sel.end);
}

function openLink() {
  const picked = grabSelection();
  // Selected an address itself: it's the URL, ask for the words.
  if (looksLikeUrl(picked)) { linkUrl.value = picked.trim(); linkText.value = ''; } else { linkText.value = picked; linkUrl.value = ''; }
  linking.value = true;
  nextTick(() => urlInput.value?.focus());
}

function addLink() {
  const url = linkUrl.value.trim();
  if (!url) { linking.value = false; return; }
  const words = linkText.value.trim().replace(/[[\]]/g, '');
  replaceSelection(words ? `[${words}](${url})` : url);
  linking.value = false;
}

function makeBold() {
  const picked = grabSelection();
  if (!picked) {
    replaceSelection('****', { selectFrom: sel.start + 2, selectTo: sel.start + 2 });
    return;
  }
  replaceSelection(`**${picked}**`);
}

function onPaste(e) {
  const pasted = e.clipboardData?.getData('text/plain') || '';
  const el = ta.value;
  if (!el || el.selectionStart === el.selectionEnd || !looksLikeUrl(pasted)) return;
  const picked = grabSelection();
  if (looksLikeUrl(picked) || picked.includes('\n')) return;
  e.preventDefault();
  replaceSelection(`[${picked.replace(/[[\]]/g, '')}](${pasted.trim()})`);
}

function onKeydown(e) {
  if (!(e.metaKey || e.ctrlKey)) return;
  if (e.key === 'k') { e.preventDefault(); openLink(); }
  if (e.key === 'b') { e.preventDefault(); makeBold(); }
}
</script>

<template>
  <div class="copy-editor">
    <div class="copy-toolbar">
      <button type="button" class="small" title="Bold (Ctrl/⌘+B)" @mousedown.prevent @click="makeBold"><strong>B</strong></button>
      <button type="button" class="small" title="Link (Ctrl/⌘+K)" @mousedown.prevent @click="openLink">🔗 Link</button>
      <span class="muted small">Tip: select words and paste a link over them.</span>
    </div>
    <div v-if="linking" class="copy-link">
      <input v-model="linkText" placeholder="Link text (optional)" @keydown.enter.prevent="addLink" @keydown.esc="linking = false" />
      <input
        ref="urlInput" v-model="linkUrl" placeholder="Paste the link — https://…, /products/…, or an email"
        @keydown.enter.prevent="addLink" @keydown.esc="linking = false"
      />
      <button type="button" class="small primary" @click="addLink">Add link</button>
      <button type="button" class="small" @click="linking = false">Cancel</button>
    </div>
    <textarea
      ref="ta" :value="modelValue" :rows="rows" :placeholder="placeholder"
      @input="emit('update:modelValue', $event.target.value)" @paste="onPaste" @keydown="onKeydown"
    />
  </div>
</template>

<style scoped>
.copy-toolbar { display: flex; gap: 6px; align-items: center; margin-bottom: 6px; flex-wrap: wrap; }
.copy-link {
  display: grid; grid-template-columns: 1fr 2fr auto auto; gap: 6px; margin-bottom: 6px;
  padding: 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface-2);
}
@media (max-width: 640px) { .copy-link { grid-template-columns: 1fr; } }
.copy-editor textarea { width: 100%; }
</style>
