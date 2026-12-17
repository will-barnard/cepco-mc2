<script setup>
/**
 * Inventory — everything the shop holds, in one place (migration 072).
 *
 * The old Fleet page is this page filtered to "Not for sale". Stock
 * restorations used to have their own queue tab here; since migration 101
 * they're in the one Repairs & Restoration queue, tagged "Inventory". Layout follows the CEPCo
 * Inventory Log sheets the bosses already use: grouped by family and sheet
 * section, condition grades in columns, price / serial / web at a glance.
 * Editing happens on the detail page (InventoryDetailView.vue) — this page
 * is for scanning.
 *
 * Layout (Dec 2026 shop feedback): rows are split into bands -- For sale,
 * then Organ donors & Franks, then Not for sale at the very bottom -- and
 * inside a band each sheet section (Rhodes Stage, Clavinet...) is its own
 * card with its own table, collapsible like the queue's status boxes.
 * Once a family is picked, a second row of chips filters to one section.
 *
 * Tab, family, section, status and search all live in the URL so a link (or the
 * back button) lands on the same view. Family and search filter
 * client-side; status re-fetches, since "Sold" is a few hundred rows of
 * history nobody needs loaded by default.
 */
import { ref, computed, watch, onMounted } from 'vue';
import { useRoute, useRouter, RouterLink } from 'vue-router';
import api from '../api';
import {
  useAuth, useRefData, useSettings, canonicalFamily,
} from '../stores';
import InventoryParts from '../components/InventoryParts.vue';
import ReservedParts from '../components/ReservedParts.vue';
import InstrumentModelPicker from '../components/InstrumentModelPicker.vue';
import AttributeFields from '../components/AttributeFields.vue';
import { attrsSummary, keepForFamily, valueLabel } from '../instrumentAttrs';
import {
  formatPrice, statusPill, gradeClass, gradeLabel, ownershipLabel,
} from '../inventory';

const route = useRoute();
const router = useRouter();
const auth = useAuth();
const settings = useSettings();
const refData = useRefData();

const TABS = [
  { key: 'instruments', label: 'Instruments' },
  { key: 'parts', label: 'Parts & Accessories' },
  // Parts set aside for a piece, not installed yet (migration 078).
  { key: 'reserved', label: 'Reserved parts' },
];
const STATUS_OPTIONS = [
  { key: 'active', label: 'In stock' },
  { key: 'for_sale', label: 'For sale' },
  { key: 'not_for_sale', label: 'Not for sale' },
  { key: 'sold', label: 'Sold' },
  // Every consignment, sold or not, grouped by where the deal stands —
  // "Payout due" first, since that's money the shop owes (migration 075).
  { key: 'consignments', label: 'Consignments' },
  // Everything, sold included — mostly for the inventory audit, which
  // covers sold pieces too (Settings -> Inventory audit links here).
  { key: 'all', label: 'All' },
];

const tab = computed(() => (TABS.some((t) => t.key === route.query.tab) ? route.query.tab : 'instruments'));
const status = computed(() => (STATUS_OPTIONS.some((s) => s.key === route.query.status) ? route.query.status : 'active'));
// canonicalFamily: an old ?family=organ / other link opens Kombo+ (migration 083).
const family = computed(() => canonicalFamily(String(route.query.family || '')));
// Sheet section (model_group) within the picked family, or null for all.
// '-' stands for "no section", since setQuery drops empty values.
const section = computed(() => (family.value && route.query.section ? String(route.query.section) : null));
const sectionKeyOf = (i) => i.model_group || '-';
const search = ref(String(route.query.q || ''));
// Inventory audit (migration 077): checkboxes and the unaudited highlight
// only exist while the audit is running (Settings -> Inventory audit).
// A family can be retired from the audit on its own (Dec 2026) -- its rows
// lose the checkbox and highlight. The column stays while any listed
// family is still being audited, so the section tables keep lining up.
const auditFor = (i) => settings.auditingFamily(i.family);
const auditOn = computed(() => settings.inventoryAuditActive && (family.value
  ? settings.auditingFamily(family.value)
  : (meta.value?.families || []).some((f) => settings.auditingFamily(f))));
const auditTodoOnly = computed(() => auditOn.value && route.query.audit === 'todo');
// "Not on website" (Nov 2026): pieces that are for sale -- available or on
// hold -- but not listed on the website, i.e. what still needs listing.
// Not-for-sale and sold pieces are never meant to be on the site, so the
// toggle leaves them out (and isn't offered on those two tabs at all).
// Combines with family and search; lives in the URL like the rest (?web=missing).
const webFilterOffered = computed(() => !['sold', 'not_for_sale'].includes(status.value));
const webMissingOnly = computed(() => webFilterOffered.value && route.query.web === 'missing');
const missingFromWebsite = (i) => !i.on_website && ['available', 'on_hold'].includes(i.sale_status);

function setQuery(patch) {
  const query = { ...route.query, ...patch };
  for (const k of Object.keys(query)) if (query[k] === '' || query[k] === undefined) delete query[k];
  router.replace({ path: '/inventory', query });
}

const meta = ref(null);
const items = ref([]);
const loading = ref(true);
const error = ref('');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    items.value = await api.get('/inventory', { status: status.value });
  } catch (err) {
    error.value = err.message;
  } finally {
    loading.value = false;
  }
}

// --- filtering ------------------------------------------------------------
const needle = computed(() => search.value.trim().toLowerCase());
// "O-0123" / "x123" / "K-0123": stock numbers are a family letter plus the
// row id, and Kombo+ pieces were O- or X- before migration 083 -- so a
// stock-number-shaped search also matches on the id alone, whatever letter
// was on the old tag.
const stockSearchId = computed(() => {
  const m = /^[a-z]-?0*(\d+)$/.exec(needle.value);
  return m ? Number(m[1]) : null;
});
// Every word has to match somewhere (any field), so "henderson wurli" or
// "stage 73 1974" narrow instead of finding nothing (Nov 2026, §2.112).
// A possessive is dropped first -- a tag says "Dave's", the record "Dave".
// One word matches what it always did, plus the family and catalog model.
const needleWords = computed(() => needle.value.replace(/['’]s\b/g, '').split(/\s+/).filter(Boolean));
const matchesSearch = (i) => {
  if (!needle.value) return true;
  if (stockSearchId.value !== null && i.id === stockSearchId.value) return true;
  const hay = [i.nickname, i.model, i.model_chain, refData.familyLabel(i.family), i.serial_no,
    i.identifying_notes, i.stock_number,
    i.consignor_name, i.customer_name, i.sold_to_name, i.model_group, i.year,
    ...attrsSummary(refData.attributes, i)]
    .filter(Boolean).join(' \n ').toLowerCase();
  return needleWords.value.every((w) => hay.includes(w));
};
const searched = computed(() => items.value.filter(
  (i) => matchesSearch(i) && (!auditTodoOnly.value || (auditFor(i) && !i.audited_at))
    && (!webMissingOnly.value || missingFromWebsite(i)),
));
// Progress for the current status/family/search, ignoring the
// "not audited only" toggle itself (or it would always read 0 of N).
const auditProgress = computed(() => {
  const pool = items.value.filter((i) => auditFor(i) && matchesSearch(i) && (!family.value || i.family === family.value));
  return { total: pool.length, done: pool.filter((i) => i.audited_at).length };
});

async function toggleAudit(i, audited) {
  const before = { audited_at: i.audited_at, audited_by_name: i.audited_by_name };
  // Optimistic: auditing is a long run of clicks down the list.
  i.audited_at = audited ? new Date().toISOString() : null;
  i.audited_by_name = audited ? auth.user?.name : null;
  try {
    const row = await api.put(`/inventory/${i.id}/audit`, { audited });
    i.audited_at = row.audited_at;
    i.audited_by_name = row.audited_by_name;
  } catch (err) {
    Object.assign(i, before);
    error.value = err.message;
  }
}
const auditTitle = (i) => (i.audited_at
  ? `Audited${i.audited_by_name ? ` by ${i.audited_by_name}` : ''} ${new Date(i.audited_at).toLocaleDateString()}`
  : 'Not audited yet — tick once checked');
const familyFiltered = computed(() => (family.value
  ? searched.value.filter((i) => i.family === family.value)
  : searched.value));
// Sold and Consignments group by family / deal stage, not sheet section.
const sectionsOffered = computed(() => !!family.value && !isSold.value && !isConsign.value);
const filtered = computed(() => (sectionsOffered.value && section.value !== null
  ? familyFiltered.value.filter((i) => sectionKeyOf(i) === section.value)
  : familyFiltered.value));

const familyCounts = computed(() => {
  const counts = {};
  for (const i of searched.value) counts[i.family] = (counts[i.family] || 0) + 1;
  return counts;
});
const familiesShown = computed(() => (meta.value?.families || []).filter((f) => familyCounts.value[f]));

let searchTimer;
watch(search, (v) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => setQuery({ q: v.trim() }), 300);
});

// --- columns --------------------------------------------------------------
// One family selected: its own condition columns, like that sheet tab.
// All families: a compact "grades" summary instead, since the columns
// differ per family.
const conditionFields = computed(() => (family.value && meta.value
  ? meta.value.condition_fields[family.value] || [] : []));

function conditionSummary(i) {
  const fields = meta.value?.condition_fields[i.family] || [];
  return fields
    .filter((f) => i.condition?.[f.key])
    .map((f) => ({
      label: f.label.split('/')[0],
      value: i.condition[f.key],
      text: gradeLabel(i.condition[f.key], meta.value?.condition_grades),
    }));
}

const grades = computed(() => meta.value?.condition_grades || []);
const isGrade = (v) => grades.value.some((g) => g.key === v);
const condNote = (i, key) => i.condition_notes?.[key] || '';

// Editable condition cells (Nov 2026): pick a grade straight from the list,
// saved on change. Optimistic like the audit ticks -- grading runs down a
// column. The API stores condition as one object, so the whole map is sent
// with this one field changed.
async function setGrade(i, key, value) {
  const before = { ...(i.condition || {}) };
  const next = { ...before };
  if (value) next[key] = value; else delete next[key];
  i.condition = next;
  try {
    const row = await api.patch(`/inventory/${i.id}`, { condition: next });
    i.condition = row.condition;
  } catch (err) {
    i.condition = before;
    error.value = err.message;
  }
}

const isSold = computed(() => status.value === 'sold');
const isConsign = computed(() => status.value === 'consignments');
const consignLabel = (cs) => (cs ? meta.value?.consignment_status_labels[cs] || cs : 'Not recorded');
const consignorOf = (i) => i.customer_name || i.consignor_name || '';

// --- bands -> sections ---------------------------------------------------
// Shop feedback (Dec 2026): what's for sale first, then the organ donors and
// Franks, NFS last. There's no Franks section yet -- frankensteined pieces
// mostly sit in "Parts Donor" with a "Parts donor" NFS reason -- so a piece
// joins the middle band by its section OR its NFS reason saying donor /
// Frank. A donor-reason piece filed under, say, Wurlitzer 200 Series shows
// there under the donor band rather than among the 200s for sale.
const BANDS = {
  sale: 'For sale', donor: 'Organ donors & Franks', nfs: 'Not for sale', sold: 'Sold',
};
const BAND_ORDER = Object.keys(BANDS);
const DONOR_RE = /donor|franken|\bfranks?\b/i;
function bandOf(i) {
  if (i.sale_status === 'sold') return 'sold';
  if (DONOR_RE.test(i.model_group || '')) return 'donor';
  if (i.sale_status === 'not_for_sale') return DONOR_RE.test(i.nfs_reason || '') ? 'donor' : 'nfs';
  return 'sale'; // available and on hold
}
const sectionLabel = (i) => i.model_group || `Other ${refData.familyLabel(i.family)}`;
const showBands = computed(() => !isSold.value && !isConsign.value);

// Bands in BAND_ORDER; sections inside a band keep the API's order (family,
// then sheet order). A section split across bands (a donor in Rhodes Stage)
// shows up once per band.
const bands = computed(() => {
  const sections = new Map();
  for (const i of filtered.value) {
    const band = showBands.value ? bandOf(i) : 'all';
    let key;
    let label;
    if (isConsign.value) {
      key = `c|${i.consignment_status || ''}`;
      label = consignLabel(i.consignment_status);
    } else if (isSold.value || band === 'sold') {
      key = `${band}|${i.family}`;
      label = refData.familyLabel(i.family);
    } else {
      key = `${band}|${i.family}|${i.model_group || ''}`;
      label = sectionLabel(i);
    }
    if (!sections.has(key)) {
      sections.set(key, {
        key, band, family: i.family, label, rows: [],
      });
    }
    sections.get(key).rows.push(i);
  }
  const out = [];
  for (const g of sections.values()) {
    let b = out.find((x) => x.key === g.band);
    if (!b) {
      b = {
        key: g.band, label: BANDS[g.band] || '', groups: [], count: 0,
      };
      out.push(b);
    }
    b.groups.push(g);
    b.count += g.rows.length;
  }
  return out.sort((a, b) => BAND_ORDER.indexOf(a.key) - BAND_ORDER.indexOf(b.key));
});
const groupCount = computed(() => bands.value.reduce((n, b) => n + b.groups.length, 0));

// Secondary chips: only the picked family's *big* sections -- the ones with
// at least SECTION_CHIP_MIN pieces for sale (Rhodes Stage / Suitcase,
// Clavinet / Pianets...), not every sub-brand. Small sections, donors and
// Private Collection are still in the list, just without a chip. Counted
// before search, so chips don't come and go as you type.
const SECTION_CHIP_MIN = 5;
const sectionChips = computed(() => {
  if (!sectionsOffered.value) return [];
  const chips = new Map();
  for (const i of items.value) {
    if (i.family !== family.value || bandOf(i) !== 'sale') continue;
    const key = sectionKeyOf(i);
    if (!chips.has(key)) chips.set(key, { key, label: sectionLabel(i), count: 0 });
    chips.get(key).count += 1;
  }
  // The open section keeps its chip even if it's small (a shared link).
  return [...chips.values()].filter((c) => c.count >= SECTION_CHIP_MIN || c.key === section.value);
});

// Collapsed sections / bands, remembered per browser (the shop iPad keeps
// its own). Search or a section filter opens everything, so a match is
// never hidden inside a collapsed box.
const COLLAPSE_KEY = 'mc2.inventory.collapsed';
function readCollapsed() {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '[]'));
  } catch {
    return new Set();
  }
}
const collapsed = ref(readCollapsed());
function saveCollapsed() {
  try {
    localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsed.value]));
  } catch { /* storage blocked -- collapse just won't stick */ }
}
const forceOpen = computed(() => !!needle.value || section.value !== null);
const isCollapsed = (key) => !forceOpen.value && collapsed.value.has(key);
function toggleCollapsed(key) {
  const next = new Set(collapsed.value);
  if (next.has(key)) next.delete(key); else next.add(key);
  collapsed.value = next;
  saveCollapsed();
}
function setAllCollapsed(shut) {
  const next = new Set(collapsed.value);
  for (const b of bands.value) {
    for (const k of [`band:${b.key}`, ...b.groups.map((g) => g.key)]) {
      if (shut) next.add(k); else next.delete(k);
    }
  }
  collapsed.value = next;
  saveCollapsed();
}

// Every section is its own table, so the columns are fixed widths -- the
// tables line up down the page instead of each sizing to its own rows.
// Notes takes whatever is left.
const COL_W = {
  audit: 36, thumb: 54, name: 190, year: 70, model: 170, price: 96, status: 140, cond: 104,
  condSummary: 280, serial: 96, web: 48, paid: 84, notes: 200, soldTo: 170, date: 104,
  consignor: 170, terms: 120, consignStatus: 110,
};
const columns = computed(() => {
  const c = [];
  if (auditOn.value) c.push(COL_W.audit);
  c.push(COL_W.thumb, COL_W.name, COL_W.year, COL_W.model);
  if (isSold.value) c.push(COL_W.price, COL_W.soldTo, COL_W.date, COL_W.serial);
  else if (isConsign.value) {
    c.push(COL_W.consignor, COL_W.terms, COL_W.price, COL_W.consignStatus, COL_W.soldTo, COL_W.date);
  } else {
    c.push(COL_W.price, COL_W.status, ...conditionFields.value.map(() => COL_W.cond));
    if (!family.value) c.push(COL_W.condSummary);
    c.push(COL_W.serial, COL_W.web);
  }
  if (auth.isAdmin) c.push(COL_W.paid);
  return c; // notes is the last <col>, left unsized
});
const tableMinWidth = computed(() => columns.value.reduce((s, w) => s + w, COL_W.notes));

const totals = computed(() => {
  const forSale = filtered.value.filter((i) => ['available', 'on_hold'].includes(i.sale_status));
  return {
    count: filtered.value.length,
    forSale: forSale.length,
    payoutDue: filtered.value.filter((i) => i.ownership === 'consignment' && i.consignment_status === 'payout_due').length,
    askingTotal: forSale.reduce((sum, i) => sum + (Number(i.asking_price) || 0), 0),
  };
});

function open(i) {
  router.push({ name: 'instrument', params: { id: i.id } });
}

// A piece's attributes (Mark, suitcase amp...) beside its model, minus any
// the model text already says ("Mark I / Stage 73" from the picker).
// Word-bounded so "Mark I" isn't found inside "Mark II".
function attrTags(i) {
  return attrsSummary(refData.attributes, i).filter((label) => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return !new RegExp(`\\b${escaped}\\b`, 'i').test(i.model || '');
  });
}

// --- add a piece ----------------------------------------------------------
const adding = ref(false);
const addBusy = ref(false);
const addError = ref('');
const blankNew = () => ({
  family: family.value || 'rhodes', nickname: '', attrs: {}, model: '', model_id: null, year: '', serial_no: '',
  ownership: 'shop', sale_status: 'available', asking_price: '',
});
const newPiece = ref(blankNew());
// Model picked from the catalog + attribute overrides (migrations 086 /
// 089). A family change drops attributes the new family doesn't have.
const newPieceFacts = ref(null);
watch(() => newPiece.value.family, (fam) => {
  newPiece.value.attrs = keepForFamily(refData.attributes, fam, newPiece.value.attrs);
});
function startAdd() {
  newPiece.value = blankNew();
  addError.value = '';
  adding.value = !adding.value;
}
async function submitAdd() {
  addBusy.value = true;
  addError.value = '';
  try {
    const created = await api.post('/inventory', newPiece.value);
    router.push({ name: 'instrument', params: { id: created.id } });
  } catch (err) {
    addError.value = err.message;
  } finally {
    addBusy.value = false;
  }
}

// --- CSV of the current view (what the bosses would otherwise copy out
// of the sheet) ------------------------------------------------------------
function downloadCsv() {
  const condKeys = family.value
    ? conditionFields.value
    : [...new Map(Object.values(meta.value?.condition_fields || {}).flat().map((f) => [f.key, f])).values()];
  // One column per attribute (Mark, Suitcase amp...) any listed family has.
  const csvAttrs = (refData.attributes || []).filter((a) => (family.value
    ? (a.families[family.value] || []).length : Object.keys(a.families).length));
  const header = ['Stock #', 'Name', 'Family', 'Section', 'Year', ...csvAttrs.map((a) => a.label), 'Model', ...condKeys.map((f) => f.label),
    'Notes', 'Status', 'Reason / hold', 'Price', 'Price note', 'Serial', 'On website', 'Ownership', 'Consignor',
    'Consignment status', 'Consignment terms',
    ...(isSold.value ? ['Sold price', 'Sold to', 'Sold on'] : []),
    ...(auth.isAdmin ? ['Paid', 'Paid note'] : [])];
  const rows = filtered.value.map((i) => [
    i.stock_number, i.nickname, refData.familyLabel(i.family), i.model_group, i.year,
    ...csvAttrs.map((a) => valueLabel(refData.attributes, a.key, i.family, (i.attrs || {})[a.key])), i.model,
    // Grade label plus its note, e.g. "Very Good (light scratches)".
    ...condKeys.map((f) => {
      const grade = gradeLabel(i.condition?.[f.key], meta.value?.condition_grades);
      const note = condNote(i, f.key);
      if (grade && note) return `${grade} (${note})`;
      return grade || note;
    }),
    i.identifying_notes, meta.value?.sale_status_labels[i.sale_status], i.nfs_reason || i.hold_for,
    i.asking_price, i.price_note, i.serial_no, i.on_website ? 'yes' : '', ownershipLabel(i.ownership),
    i.customer_name || i.consignor_name,
    i.ownership === 'consignment' ? consignLabel(i.consignment_status) : '', i.consignment_terms,
    ...(isSold.value ? [i.sold_price, i.sold_to_name, i.sold_at] : []),
    ...(auth.isAdmin ? [i.cost_paid, i.cost_note] : []),
  ]);
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [header, ...rows].map((r) => r.map(esc).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = `inventory-${family.value || 'all'}-${status.value}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

watch(status, () => { if (tab.value === 'instruments') load(); });
watch(tab, (t) => {
  if (t === 'instruments' && !items.value.length) load();
});

onMounted(async () => {
  refData.load();
  meta.value = await api.get('/inventory/meta');
  if (tab.value === 'instruments') load();
});
</script>

<template>
  <!-- Wider than the default page: this is a spreadsheet-style table. -->
  <div class="page" style="max-width: 1760px">
    <div class="page-head">
      <div>
        <h1 style="margin-bottom: 4px">Inventory</h1>
        <p class="muted small" style="margin: 0">
          Shop stock, floor &amp; rental pieces, and consignments.
        </p>
      </div>
      <div class="row nowrap">
        <RouterLink :to="{ name: 'fleet-calendar' }" class="btn small">Rental calendar</RouterLink>
        <RouterLink :to="{ name: 'inventory-purchase-new' }" class="btn small">+ Record a purchase</RouterLink>
        <button class="small primary" type="button" @click="startAdd">
          {{ adding ? 'Cancel' : '+ Add piece' }}
        </button>
      </div>
    </div>

    <form v-if="adding" class="card" style="margin-bottom: 16px" @submit.prevent="submitAdd">
      <p class="muted small" style="margin-top: 0">
        For something bought from a person, use <RouterLink :to="{ name: 'inventory-purchase-new' }">Record a
        purchase</RouterLink> instead — it also logs the seller (and can open a restoration ticket).
      </p>
      <div class="field-row">
        <div class="field">
          <label>Family *</label>
          <select v-model="newPiece.family" required>
            <option v-for="f in meta?.families || []" :key="f" :value="f">{{ refData.familyLabel(f) }}</option>
          </select>
        </div>
        <div class="field"><label>Name</label><input v-model="newPiece.nickname" placeholder="Blitzen" /></div>
        <AttributeFields
          v-model="newPiece.attrs" :family="newPiece.family" :catalog-attrs="newPieceFacts?.attrs || {}"
          :suitcase="newPieceFacts ? newPieceFacts.is_suitcase : null"
          :console="newPieceFacts ? newPieceFacts.is_console : null"
        />
        <div class="field">
          <label>Model</label>
          <InstrumentModelPicker
            v-model="newPiece.model" v-model:model-id="newPiece.model_id" :family="newPiece.family"
            @facts="newPieceFacts = $event"
          />
        </div>
        <div class="field"><label>Year</label><input v-model="newPiece.year" /></div>
      </div>
      <div class="field-row">
        <div class="field"><label>Serial</label><input v-model="newPiece.serial_no" /></div>
        <div class="field">
          <label>Ownership</label>
          <select v-model="newPiece.ownership">
            <option value="shop">Shop-owned</option>
            <option value="consignment">Consignment</option>
          </select>
        </div>
        <div class="field">
          <label>Status</label>
          <select v-model="newPiece.sale_status">
            <option v-for="s in meta?.sale_statuses.filter((x) => x !== 'sold') || []" :key="s" :value="s">
              {{ meta.sale_status_labels[s] }}
            </option>
          </select>
        </div>
        <div class="field"><label>Asking price</label><input v-model="newPiece.asking_price" inputmode="decimal" /></div>
      </div>
      <div v-if="addError" class="alert" style="margin-bottom: 12px">{{ addError }}</div>
      <button class="primary" type="submit" :disabled="addBusy">{{ addBusy ? 'Adding…' : 'Add and open' }}</button>
    </form>

    <div class="folder-tabs">
      <button
        v-for="t in TABS" :key="t.key" type="button"
        class="folder-tab" :class="{ active: tab === t.key }"
        @click="setQuery({ tab: t.key === 'instruments' ? '' : t.key })"
      >{{ t.label }}</button>
    </div>

    <div class="folder-tab-panel">
      <!-- Instruments ---------------------------------------------------- -->
      <template v-if="tab === 'instruments'">
        <div class="row inv-filters">
          <div class="segmented">
            <button
              v-for="s in STATUS_OPTIONS" :key="s.key" type="button" class="small"
              :class="{ active: status === s.key }" @click="setQuery({ status: s.key === 'active' ? '' : s.key })"
            >{{ s.label }}</button>
          </div>
          <input v-model="search" type="search" placeholder="Search name, model, serial, notes…" class="inv-search" />
          <!-- Inventory is shop-held pieces only; a tag with a customer's
               name is often on their piece in for service, or one the shop
               bought from them. Find searches all of it. -->
          <RouterLink
            :to="{ path: '/find', query: search.trim() ? { q: search.trim() } : {} }" class="small"
            title="Search every instrument — customers' pieces, sold ones, previous owners"
          >Search all instruments →</RouterLink>
          <button
            v-if="webFilterOffered" type="button" class="small" :class="{ primary: webMissingOnly }"
            :aria-pressed="webMissingOnly" title="For sale or on hold, but not listed on the website"
            @click="setQuery({ web: webMissingOnly ? '' : 'missing' })"
          >Not on website</button>
          <template v-if="auditOn">
            <span class="small audit-progress" :class="{ done: auditProgress.done === auditProgress.total }">
              Audit: {{ auditProgress.done }} / {{ auditProgress.total }}
            </span>
            <button
              type="button" class="small" :class="{ primary: auditTodoOnly }"
              @click="setQuery({ audit: auditTodoOnly ? '' : 'todo' })"
            >Not audited only</button>
          </template>
          <span class="spacer" />
          <button type="button" class="small" :disabled="!filtered.length" @click="downloadCsv">Download CSV</button>
        </div>

        <div class="row inv-families">
          <button
            type="button" class="chip" :class="{ active: !family }" @click="setQuery({ family: '', section: '' })"
          >All <span class="muted">{{ searched.length }}</span></button>
          <button
            v-for="f in familiesShown" :key="f" type="button" class="chip" :class="{ active: family === f }"
            @click="setQuery({ family: f, section: '' })"
          >{{ refData.familyLabel(f) }} <span class="muted">{{ familyCounts[f] }}</span></button>
        </div>

        <!-- Second row (Dec 2026): the picked family's sheet sections. -->
        <div v-if="sectionChips.length > 1 || section !== null" class="row inv-sections">
          <button
            type="button" class="chip small-chip" :class="{ active: section === null }"
            @click="setQuery({ section: '' })"
          >All sections</button>
          <button
            v-for="c in sectionChips" :key="c.key" type="button" class="chip small-chip"
            :class="{ active: section === c.key }" @click="setQuery({ section: c.key })"
          >{{ c.label }} <span class="muted">{{ c.count }}</span></button>
        </div>

        <div v-if="error" class="alert" style="margin-bottom: 12px">{{ error }}</div>
        <div v-if="loading" class="empty">Loading…</div>
        <div v-else-if="!filtered.length" class="empty">
          Nothing matches.
          <div v-if="search.trim()" class="small" style="margin-top: 8px">
            Could be a customer's piece or one that's been sold —
            <RouterLink :to="{ path: '/find', query: { q: search.trim() } }">search all instruments</RouterLink>.
          </div>
        </div>

        <template v-else>
          <div class="row inv-summary">
            <p class="muted small" style="margin: 0">
              {{ totals.count }} piece{{ totals.count === 1 ? '' : 's' }}
              <template v-if="!isSold && totals.forSale">
                · {{ totals.forSale }} for sale, {{ formatPrice(totals.askingTotal) }} asking
              </template>
              <template v-if="isConsign && totals.payoutDue">
                · <strong>{{ totals.payoutDue }} payout{{ totals.payoutDue === 1 ? '' : 's' }} due</strong>
              </template>
            </p>
            <span class="spacer" />
            <template v-if="!forceOpen && groupCount > 1">
              <button type="button" class="link small" @click="setAllCollapsed(false)">Expand all</button>
              <button type="button" class="link small" @click="setAllCollapsed(true)">Collapse all</button>
            </template>
          </div>

          <template v-for="b in bands" :key="b.key">
            <button
              v-if="showBands" type="button" :class="['band-head', `band-${b.key}`]"
              :aria-expanded="!isCollapsed(`band:${b.key}`)" @click="toggleCollapsed(`band:${b.key}`)"
            >
              <span class="caret" aria-hidden="true">▸</span>{{ b.label }}
              <span class="muted band-count">{{ b.count }}</span>
            </button>
            <template v-if="!showBands || !isCollapsed(`band:${b.key}`)">
              <section v-for="g in b.groups" :key="g.key" class="card tight inv-section">
                <button
                  type="button" class="inv-section-head" :aria-expanded="!isCollapsed(g.key)"
                  @click="toggleCollapsed(g.key)"
                >
                  <span class="caret" aria-hidden="true">▸</span>
                  <strong>{{ g.label }}</strong>
                  <span v-if="!family && !isSold && !isConsign" class="muted small">{{ refData.familyLabel(g.family) }}</span>
                  <span class="count-badge">{{ g.rows.length }}</span>
                </button>
                <div v-if="!isCollapsed(g.key)" class="table-wrap">
                  <table class="inv-table" :style="{ minWidth: `${tableMinWidth}px` }">
                    <colgroup>
                      <col v-for="(w, n) in columns" :key="n" :style="{ width: `${w}px` }" />
                      <col />
                    </colgroup>
                    <thead>
                      <!-- Order: what you scan for first (price, status) right after
                           the name; the sheet's condition columns next; free-text
                           notes last, where they can run long without pushing
                           anything important off-screen. -->
                      <tr>
                        <th v-if="auditOn" class="audit-col" title="Audited">✓</th>
                        <th class="thumb-col" />
                        <th>Name</th>
                        <th>Year</th>
                        <th>Model</th>
                        <template v-if="isSold">
                          <th class="right">Sold for</th>
                          <th>Sold to</th>
                          <th>Date</th>
                          <th>Serial</th>
                        </template>
                        <template v-else-if="isConsign">
                          <th>Consignor</th>
                          <th>Terms</th>
                          <th class="right">Price</th>
                          <th>Status</th>
                          <th>Sold to</th>
                          <th>Date</th>
                        </template>
                        <template v-else>
                          <th class="right">Price</th>
                          <th>Status</th>
                          <th v-for="f in conditionFields" :key="f.key">{{ f.label }}</th>
                          <th v-if="!family">Condition</th>
                          <th>Serial</th>
                          <th title="Listed on the website">Web</th>
                        </template>
                        <th v-if="auth.isAdmin" class="right">Paid</th>
                        <th>Notes</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr
                        v-for="i in g.rows" :key="i.row_key || i.id" class="clickable"
                        :class="{ unaudited: auditFor(i) && !i.audited_at }" @click="open(i)"
                      >
                        <td v-if="auditOn" class="audit-col" :title="auditFor(i) ? auditTitle(i) : null" @click.stop>
                          <input
                            v-if="auditFor(i)" type="checkbox" :checked="!!i.audited_at" :aria-label="`Audited: ${i.nickname || i.model}`"
                            @change="toggleAudit(i, $event.target.checked)"
                          />
                        </td>
                        <td class="thumb-col">
                          <img
                            v-if="i.cover_photo_id" :src="`/api/inventory/photos/${i.cover_photo_id}/view`"
                            alt="" loading="lazy" class="thumb"
                          />
                        </td>
                        <td class="name-col">
                          <RouterLink :to="{ name: 'instrument', params: { id: i.id } }" @click.stop>
                            {{ i.nickname || i.model || 'Unnamed' }}
                          </RouterLink>
                          <span
                            v-if="i.ownership === 'consignment'" class="pill violet tiny"
                            :title="`Consignment${i.customer_name || i.consignor_name ? ` — ${i.customer_name || i.consignor_name}` : ''}`"
                          >C</span>
                          <div class="muted tiny-text">{{ i.stock_number }}</div>
                        </td>
                        <td class="nowrap">{{ i.year }}</td>
                        <td class="model-col">
                          <span v-for="t in attrTags(i)" :key="t" class="mark-tag">{{ t }}</span>{{ i.model }}
                        </td>
                        <template v-if="isSold">
                          <td class="right nowrap">{{ formatPrice(i.sold_price) }}</td>
                          <td>{{ i.sold_to_name }}</td>
                          <td class="nowrap small">{{ i.sold_at }}</td>
                          <td class="nowrap small">{{ i.serial_no }}</td>
                        </template>
                        <template v-else-if="isConsign">
                          <td>
                            {{ consignorOf(i) }}
                            <span
                              v-if="i.consignor_name && !i.customer_id" class="muted tiny-text"
                              title="Not linked to a customer record yet"
                            > (unlinked)</span>
                          </td>
                          <td class="small">
                            {{ i.consignment_terms || (i.consignment_rate !== null && i.consignment_rate !== undefined ? `${Number(i.consignment_rate)}%` : '') }}
                          </td>
                          <td class="right nowrap">
                            {{ formatPrice(i.sale_status === 'sold' ? i.sold_price : i.asking_price) }}
                          </td>
                          <td class="status-col">
                            <span :class="['pill', statusPill(i).color]" :title="statusPill(i).title">
                              {{ i.sale_status === 'not_for_sale' ? 'NFS' : statusPill(i).label }}
                            </span>
                          </td>
                          <td>
                            {{ i.sold_to_name }}
                            <!-- Migration 090: the ticket paying this consignor -->
                            <RouterLink
                              v-if="i.payout_ticket_id" :to="{ name: 'ticket', params: { id: i.payout_ticket_id } }"
                              class="tiny-text nowrap" @click.stop
                            >Payout #{{ i.payout_ticket_id }}</RouterLink>
                          </td>
                          <td class="nowrap small">{{ i.sold_at }}</td>
                        </template>
                        <template v-else>
                          <td class="right nowrap">
                            <span v-if="i.asking_price !== null">{{ formatPrice(i.asking_price) }}</span>
                            <span v-if="i.price_note" class="muted price-note" :title="i.price_note">
                              {{ i.asking_price !== null ? '*' : i.price_note }}
                            </span>
                          </td>
                          <td class="status-col">
                            <span :class="['pill', statusPill(i).color]" :title="statusPill(i).title">
                              {{ i.sale_status === 'not_for_sale' ? 'NFS' : statusPill(i).label }}
                            </span>
                            <div v-if="i.nfs_reason || i.hold_for" class="muted tiny-text reason">{{ i.nfs_reason || i.hold_for }}</div>
                          </td>
                          <!-- Editable straight from the list (Nov 2026). A note is
                               shown under the grade; edit notes on the piece's page. -->
                          <td
                            v-for="f in conditionFields" :key="f.key"
                            class="cond-cell" :title="condNote(i, f.key) || null" @click.stop
                          >
                            <select
                              :value="i.condition?.[f.key] || ''" :class="['cond-select', gradeClass(i.condition?.[f.key])]"
                              :aria-label="`${f.label}: ${i.nickname || i.model}`"
                              @change="setGrade(i, f.key, $event.target.value)"
                            >
                              <option value="">—</option>
                              <option v-for="g in grades" :key="g.key" :value="g.key">{{ g.label }}</option>
                              <option v-if="i.condition?.[f.key] && !isGrade(i.condition[f.key])" :value="i.condition[f.key]">
                                {{ i.condition[f.key] }}
                              </option>
                            </select>
                            <div v-if="condNote(i, f.key)" class="muted tiny-text cond-note">{{ condNote(i, f.key) }}</div>
                          </td>
                          <td v-if="!family" class="small cond-col">
                            <span v-for="c in conditionSummary(i).slice(0, 4)" :key="c.label" class="grade-chip">
                              <span class="muted">{{ c.label }}</span> <span :class="gradeClass(c.value)">{{ c.text }}</span>
                            </span>
                          </td>
                          <td class="nowrap small">{{ i.serial_no }}</td>
                          <td>{{ i.on_website ? '✓' : '' }}</td>
                        </template>
                        <td v-if="auth.isAdmin" class="right nowrap small" :title="i.cost_note">
                          {{ i.cost_paid !== null && i.cost_paid !== undefined ? formatPrice(i.cost_paid) : (i.cost_note || '') }}
                        </td>
                        <td class="notes-col small" :title="i.identifying_notes">{{ i.identifying_notes }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </section>
            </template>
          </template>
        </template>
      </template>

      <!-- Parts & accessories ------------------------------------------- -->
      <InventoryParts v-else-if="tab === 'parts'" :families="meta?.families || []" />

      <!-- Reserved parts -------------------------------------------------- -->
      <ReservedParts v-else-if="tab === 'reserved'" />
    </div>
  </div>
</template>

<style scoped>
.inv-filters { margin-bottom: 10px; }
.inv-search { max-width: 320px; min-height: 34px; padding: 6px 10px; font-size: 14px; }
.inv-families { margin-bottom: 8px; gap: 6px; }
.inv-sections { margin-bottom: 12px; gap: 6px; padding-left: 10px; border-left: 2px solid var(--border); }
.chip.small-chip { min-height: 26px; padding: 2px 10px; font-size: 12px; }
.inv-summary { margin-bottom: 8px; gap: 12px; }

/* Bands and section cards (Dec 2026). */
.band-head {
  display: flex; align-items: center; gap: 8px; width: 100%;
  margin: 20px 0 8px; padding: 6px 2px; border: none; border-bottom: 2px solid var(--border);
  border-radius: 0; background: transparent; color: var(--text);
  font-size: 15px; font-weight: 700; letter-spacing: 0.02em; text-align: left; cursor: pointer;
  min-height: 0;
}
.band-head:hover, .inv-section-head:hover { background: transparent; }
.band-head:hover .caret, .inv-section-head:hover .caret { color: var(--text); }
.band-head:first-of-type { margin-top: 4px; }
.band-sale { border-bottom-color: var(--green); }
.band-donor { border-bottom-color: var(--amber); }
.band-nfs { border-bottom-color: var(--text-dim); }
.band-count { font-weight: 400; font-size: 13px; }
.inv-section { margin-bottom: 10px; padding-bottom: 4px; }
.inv-section-head {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 2px 0 8px; border: none; background: transparent; color: var(--text);
  font-size: 14px; text-align: left; cursor: pointer; min-height: 0;
}
.inv-section-head[aria-expanded="false"] { padding-bottom: 2px; }
.count-badge {
  margin-left: auto; min-width: 24px; padding: 0 8px; border-radius: 999px;
  background: var(--surface-2); color: var(--text-dim); font-size: 12px; text-align: center;
}
.caret { display: inline-block; width: 12px; color: var(--text-dim); transition: transform 0.15s; }
[aria-expanded="true"] > .caret { transform: rotate(90deg); }
.segmented { display: inline-flex; border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; }
.segmented button { border: none; border-radius: 0; background: transparent; color: var(--text-dim); }
.segmented button + button { border-left: 1px solid var(--border); }
.segmented button.active { background: var(--surface-2); color: var(--text); font-weight: 600; }
.chip {
  min-height: 30px; padding: 4px 12px; border-radius: 999px; font-size: 13px;
  background: transparent; color: var(--text-dim);
}
.chip.active { border-color: var(--accent); color: var(--text); background: rgba(212, 129, 63, 0.12); }
.inv-table { font-size: 13px; table-layout: fixed; }
.inv-table th, .inv-table td { padding: 6px 8px; }
.thumb-col { width: 48px; padding-right: 0 !important; }

/* Inventory audit: anything not yet checked gets an amber edge and a faint
   wash, so the unaudited rows stand out down a long list. */
.audit-col { width: 34px; text-align: center; }
.audit-col input { width: 18px; height: 18px; min-height: 18px; margin: 0; cursor: pointer; vertical-align: middle; }
.inv-table tr.unaudited > td { background: color-mix(in srgb, var(--amber) 7%, transparent); }
.inv-table tr.unaudited > td:first-child { box-shadow: inset 3px 0 0 var(--amber); }
.audit-progress { color: var(--amber); font-weight: 600; }
.audit-progress.done { color: var(--green); }
.thumb { width: 44px; height: 33px; object-fit: cover; border-radius: 4px; display: block; }
.name-col { white-space: nowrap; max-width: 200px; overflow: hidden; text-overflow: ellipsis; }
.status-col { white-space: nowrap; }
.status-col .reason { max-width: 120px; overflow: hidden; text-overflow: ellipsis; margin-top: 2px; }
.name-col a { font-weight: 600; color: var(--text); }
.tiny-text { font-size: 11px; }
.pill.tiny { padding: 0 5px; font-size: 10px; margin-left: 4px; vertical-align: middle; }
.notes-col { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-dim); }
.price-note { margin-left: 3px; cursor: help; }
.cond-col { min-width: 200px; max-width: 300px; }
.cond-cell { min-width: 96px; max-width: 120px; }
/* A grade picker that reads like the old cell text until you use it: no
   arrow (seven columns of arrows cost the width "Very Good" / "Near Mint"
   need), a border on hover/focus to show it's clickable. */
.cond-select {
  width: 100%; padding: 3px 4px; font-size: 13px; background-color: transparent; background-image: none;
  border-color: transparent; cursor: pointer;
  appearance: none; -webkit-appearance: none;
}
.cond-select:hover, .cond-select:focus { border-color: var(--border); background-color: var(--surface-2); }
.cond-note { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.model-col { max-width: 150px; }
.mark-tag { font-weight: 600; margin-right: 6px; white-space: nowrap; }
.grade-chip { margin-right: 8px; white-space: nowrap; display: inline-block; }
</style>
