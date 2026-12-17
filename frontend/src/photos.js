/**
 * Shared photo behaviour (Dec 2026) -- every photo grid in MC2 (inventory
 * photo sets, ticket photos, QC rounds, a piece's ticket photos, progress
 * updates) selects, downloads and shares the same way.
 *
 * A photo is named by a "ref": i<id> inventory photo, t<id> ticket photo,
 * q<id> QC photo (backend: services/photoRefs.js). Grids render PhotoTile
 * for each photo and PhotoSelectBar under the grid; PhotoLightbox takes the
 * same refs for its Download / Copy share link buttons.
 */
import { ref, computed, watch } from 'vue';
import api from './api';

export const photoRef = (kind, id) => `${kind}${id}`;

/** One photo, as a file. */
export const photoDownloadUrl = (r) => `/api/photos/${r}/download`;

/** Several photos: one -> the file, more -> a .zip named by `name`. */
export function photosDownloadUrl(refs, name) {
  if (refs.length === 1) return photoDownloadUrl(refs[0]);
  const q = new URLSearchParams({ refs: refs.join(',') });
  if (name) q.set('name', name);
  return `/api/photos/download?${q}`;
}

/**
 * Public, never-expiring links for `refs` (non-photos are skipped). Absolute
 * URLs on whatever address MC2 is open at.
 */
export async function photoShareLinks(refs) {
  const { links, skipped } = await api.post('/photos/share-links', { refs });
  return {
    urls: refs.filter((r) => links[r]).map((r) => new URL(links[r], window.location.origin).href),
    skipped: skipped || [],
  };
}

/**
 * Copy text that may still be on its way (a share link is fetched first).
 * Safari only lets a page write the clipboard inside the tap that asked for
 * it, and an await in between counts as leaving it -- so where the browser
 * has ClipboardItem, the *promise* goes on the clipboard straight away and
 * the text fills in when it arrives. Returns false if nothing worked, so
 * the caller can show the text to copy by hand.
 */
export async function copyText(textOrPromise) {
  const promise = Promise.resolve(textOrPromise);
  if (window.ClipboardItem && navigator.clipboard?.write) {
    try {
      const blob = promise.then((t) => new Blob([t], { type: 'text/plain' }));
      await navigator.clipboard.write([new window.ClipboardItem({ 'text/plain': blob })]);
      return true;
    } catch { /* fall through */ }
  }
  const text = await promise;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* fall through */ }
  // Older iPad Safari / non-HTTPS dev host: a selected hidden textarea.
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = !!(document.execCommand && document.execCommand('copy'));
  document.body.removeChild(ta);
  return ok;
}

/**
 * Tick-to-select for one grid. `allRefs` is a getter for the grid's refs in
 * page order; selectedRefs comes back in that order, so a zip numbers its
 * files the way they were laid out. A photo that disappears (deleted,
 * moved away) drops out of the selection.
 */
export function usePhotoSelection(allRefs) {
  const selected = ref(new Set());
  const isSelected = (r) => selected.value.has(r);
  function setMany(refs, on) {
    const next = new Set(selected.value);
    for (const r of refs) { if (on) next.add(r); else next.delete(r); }
    selected.value = next;
  }
  const toggle = (r) => setMany([r], !isSelected(r));
  const allSelected = (refs) => refs.length > 0 && refs.every(isSelected);
  const toggleAll = (refs) => setMany(refs, !allSelected(refs));
  const clear = () => { selected.value = new Set(); };
  const selectedRefs = computed(() => allRefs().filter(isSelected));
  watch(allRefs, (list) => {
    if (!selected.value.size) return;
    const present = new Set(list);
    const kept = [...selected.value].filter((r) => present.has(r));
    if (kept.length !== selected.value.size) selected.value = new Set(kept);
  });
  return {
    isSelected, toggle, toggleAll, allSelected, clear, selectedRefs,
  };
}
