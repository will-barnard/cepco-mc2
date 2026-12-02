<script setup>
/**
 * Parts / Supplies -- used two places:
 *   - The "+ New" page's Parts/Supplies tab (NewView.vue), full view:
 *     filter, add, edit any field, remove, and a "+ Add" button on each
 *     vendor box to add another item for that vendor in place. This
 *     replaced the old standalone /parts route (see NOTES.md).
 *   - DashboardView.vue's Parts/Supplies card, for whichever employees
 *     Settings -> Staff accounts has opted in (employees.show_parts_on_dashboard,
 *     migration 058) -- `compact` there: needed items only, no filter and
 *     no top "new order" form, but rows are editable and each vendor box
 *     keeps its "+ Add", same as the full view.
 *
 * Two states only: needed -> ordered, plus the day it was ordered
 * (migration 074, NOTES.md §2.102). Delivered/cancelled are gone from the
 * UI; old rows with those statuses are archived and never shown here.
 *
 * A ticket-linked order (Vendor Orders, TicketVendorOrders.vue) is just a
 * normal row here too -- its ticket tag shows alongside vendor/status. The
 * row editor is PartsOrderEditForm.vue, shared with that ticket box.
 *
 * Boxes (migration 102): one per vendor category, with a subheading per
 * vendor inside it ("Custom Shop Fabricators" -> "Peterson Plastics"), plus
 * a "Vendor TBD" subheading for orders filed under the category alone.
 * Vendors with no category, "Other…" names and unfiled orders keep a box of
 * their own, as before.
 */
import { ref, computed, nextTick, onMounted } from 'vue';
import { RouterLink } from 'vue-router';
import api from '../api';
import { formatYmd } from '../dates';
import PartsOrderEditForm from './PartsOrderEditForm.vue';
import VendorSelect from './VendorSelect.vue';
import { sourcePayload, isOther } from '../partsVendors';

const props = defineProps({
  // Dashboard card: drops the filter and the top "new order" form (the card
  // links to the full tab for that). Editing and per-vendor quick-add stay.
  compact: { type: Boolean, default: false },
});

const FILTERS = [
  { key: 'needed', label: 'Needed' },
  { key: 'ordered', label: 'Ordered' },
  { key: 'all', label: 'Needed & ordered' },
];
const pill = { needed: 'amber', ordered: 'blue' };

const orders = ref([]);
// Opens on what still needs ordering; ordered items are one click away.
const filter = ref('needed');
const error = ref('');

// --- grouping --------------------------------------------------------------
// Boxes and the subheadings inside them are keyed by *identity*, not display
// name, so a quick-add knows exactly where to file the new item. Each
// subgroup carries that as `payload` (vendor_id / vendor_other / category_id).
//
// Box order: categories (their Settings order), then uncategorized vendors
// (theirs), then "Other…" names A-Z, then unfiled. Within a category the
// Vendor TBD subgroup leads -- those still need a vendor picked.
const grouped = computed(() => {
  const boxes = new Map();
  const box = (key, init) => {
    if (!boxes.has(key)) boxes.set(key, { key, subs: new Map(), ...init });
    return boxes.get(key);
  };
  const sub = (b, key, init) => {
    const k = `${b.key}|${key}`;
    if (!b.subs.has(k)) b.subs.set(k, { key: k, items: [], ...init });
    return b.subs.get(k);
  };

  for (const o of orders.value) {
    let g;
    if (o.effective_category_id) {
      const b = box(`cat:${o.effective_category_id}`, {
        name: o.category_name, isCategory: true, rank: [0, o.category_sort_order ?? 0],
      });
      g = o.vendor_id
        ? sub(b, `id:${o.vendor_id}`, {
          name: o.vendor_name, rank: [1, o.vendor_sort_order ?? 0],
          payload: { vendor_id: o.vendor_id },
        })
        : sub(b, 'tbd', {
          name: 'Vendor TBD', tbd: true, rank: [0, 0],
          payload: { category_id: o.effective_category_id },
        });
    } else if (o.vendor_id) {
      const b = box(`id:${o.vendor_id}`, { name: o.vendor_name, rank: [1, o.vendor_sort_order ?? 0] });
      g = sub(b, 'all', { name: o.vendor_name, payload: { vendor_id: o.vendor_id } });
    } else if (o.vendor_other) {
      const b = box(`other:${o.vendor_other.trim().toLowerCase()}`, { name: o.vendor_name, rank: [2, 0] });
      g = sub(b, 'all', { name: o.vendor_name, payload: { vendor_other: o.vendor_other } });
    } else {
      const b = box('none', { name: 'No vendor', rank: [3, 0] });
      g = sub(b, 'all', { name: 'No vendor', payload: {} });
    }
    g.items.push(o);
  }

  const byRank = (a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1]
    || String(a.name).localeCompare(String(b.name));
  return [...boxes.values()]
    .sort(byRank)
    .map((b) => ({ ...b, subs: [...b.subs.values()].sort(byRank) }));
});

async function load() {
  // The compact (dashboard) card only ever shows what still needs ordering
  // -- ordered items no longer drop off on their own (no "delivered" step),
  // so without this they'd pile up on everyone's dashboard.
  const params = {};
  if (props.compact) params.status = 'needed';
  else if (filter.value !== 'all') params.status = filter.value;
  orders.value = await api.get('/parts', params);
}

async function run(fn) {
  error.value = '';
  try {
    await fn();
    return true;
  } catch (err) {
    error.value = err.message;
    return false;
  }
}

// --- top "new order" form ---------------------------------------------------
const form = ref({ vendor_id: '', vendor_other: '', item: '', quantity: '', notes: '' });

async function create() {
  const ok = await run(async () => {
    await api.post('/parts', {
      ...sourcePayload(form.value.vendor_id, form.value.vendor_other),
      item: form.value.item,
      quantity: form.value.quantity || null,
      notes: form.value.notes || null,
    });
    await load();
  });
  // Vendor stays picked -- adding several things from one supplier in a
  // row is the common case.
  if (ok) Object.assign(form.value, { item: '', quantity: '', notes: '' });
}

// --- per-vendor quick add ---------------------------------------------------
// One box at a time. Stays open after each add (and refocuses Item) so a
// run of items for one vendor is type, Enter, type, Enter.
const quickAddFor = ref(null);
const quick = ref({ item: '', quantity: '', notes: '' });
const quickItemInput = ref(null);

async function openQuickAdd(group) {
  quickAddFor.value = group.key;
  quick.value = { item: '', quantity: '', notes: '' };
  await nextTick();
  // A ref inside v-for comes back as an array.
  const el = Array.isArray(quickItemInput.value) ? quickItemInput.value[0] : quickItemInput.value;
  el?.focus();
}

async function submitQuickAdd(group) {
  const ok = await run(async () => {
    await api.post('/parts', {
      ...group.payload,
      item: quick.value.item,
      quantity: quick.value.quantity || null,
      notes: quick.value.notes || null,
    });
    await load();
  });
  if (ok) await openQuickAdd(group);
}

// --- inline edit (PartsOrderEditForm.vue) ----------------------------------
const editingId = ref(null);

function startEdit(o) {
  quickAddFor.value = null;
  editingId.value = o.id;
}

async function onEdited() {
  editingId.value = null;
  await run(load);
}

async function markOrdered(o) {
  await run(async () => {
    await api.patch(`/parts/${o.id}`, { status: 'ordered' });
    await load();
  });
}

onMounted(load);

defineExpose({ load });
</script>

<template>
  <div>
    <div v-if="!compact" class="row" style="margin-bottom: 16px">
      <div class="seg">
        <button
          v-for="f in FILTERS" :key="f.key" type="button"
          :class="['small', { primary: filter === f.key }]"
          @click="filter = f.key; load()"
        >{{ f.label }}</button>
      </div>
    </div>

    <div v-if="error" class="alert" style="margin-bottom: 16px">{{ error }}</div>

    <form v-if="!compact" class="card" style="margin-bottom: 16px" @submit.prevent="create">
      <div class="form-line">
        <div class="f">
          <label>Vendor</label>
          <VendorSelect v-model="form.vendor_id" />
        </div>
        <div v-if="isOther(form.vendor_id)" class="f">
          <label>Vendor name *</label>
          <input v-model="form.vendor_other" required placeholder="New supplier's name" />
        </div>
        <div class="f wide">
          <label>Item *</label>
          <input v-model="form.item" required placeholder="3 packs #5 reeds" />
        </div>
        <div class="f narrow">
          <label>Quantity</label>
          <input v-model="form.quantity" />
        </div>
        <div class="f full">
          <label>Notes</label>
          <textarea v-model="form.notes" rows="2" class="notes" />
        </div>
        <div class="f action"><button class="primary" type="submit">Add</button></div>
      </div>
    </form>

    <div v-if="!orders.length" class="empty">
      <template v-if="compact">Nothing needs ordering right now.</template>
      <template v-else-if="filter === 'all'">Nothing on the list.</template>
      <template v-else>Nothing {{ filter }} right now.</template>
    </div>

    <div v-else class="stack">
      <div v-for="b in grouped" :key="b.key" class="card tight">
        <div class="row" style="margin-bottom: 12px">
          <h2 style="margin: 0">{{ b.name }}</h2>
          <div class="spacer" />
          <!-- A single-vendor box keeps its + Add up here, as before. -->
          <button
            v-if="!b.isCategory" class="small" type="button"
            :title="`Add another item from ${b.name}`"
            @click="quickAddFor === b.subs[0].key ? (quickAddFor = null) : openQuickAdd(b.subs[0])"
          >{{ quickAddFor === b.subs[0].key ? 'Done' : '+ Add' }}</button>
        </div>

        <div v-for="g in b.subs" :key="g.key" :class="{ 'vendor-sub': b.isCategory }">
        <div v-if="b.isCategory" class="row sub-head">
          <h3 :class="{ tbd: g.tbd }">{{ g.name }}</h3>
          <div class="spacer" />
          <button
            class="small" type="button"
            :title="g.tbd ? `Add an item for ${b.name}, vendor TBD` : `Add another item from ${g.name}`"
            @click="quickAddFor === g.key ? (quickAddFor = null) : openQuickAdd(g)"
          >{{ quickAddFor === g.key ? 'Done' : '+ Add' }}</button>
        </div>

        <form
          v-if="quickAddFor === g.key" class="form-line quick-add"
          @submit.prevent="submitQuickAdd(g)" @keydown.esc="quickAddFor = null"
        >
          <div class="f wide">
            <label>Item *</label>
            <input ref="quickItemInput" v-model="quick.item" required />
          </div>
          <div class="f narrow">
            <label>Quantity</label>
            <input v-model="quick.quantity" />
          </div>
          <div class="f full">
            <label>Notes</label>
            <textarea v-model="quick.notes" rows="2" class="notes" />
          </div>
          <div class="f action"><button class="primary" type="submit">Add</button></div>
        </form>

        <div class="table-wrap vendor-table">
          <table>
            <thead>
              <tr><th>Item</th><th>Qty</th><th>Notes</th><th>Ticket</th><th>Status</th><th /></tr>
            </thead>
            <tbody>
              <template v-for="o in g.items" :key="o.id">
                <tr v-if="editingId !== o.id">
                  <td class="c-item">{{ o.item }}</td>
                  <td :class="['small c-qty', { 'is-empty': !o.quantity }]">{{ o.quantity || '—' }}</td>
                  <td :class="['small muted order-notes c-notes', { 'is-empty': !o.notes }]">{{ o.notes || '—' }}</td>
                  <td :class="['small c-ticket', { 'is-empty': !o.tickets?.length }]">
                    <template v-if="o.tickets?.length">
                      <RouterLink
                        v-for="t in o.tickets" :key="t.id"
                        :to="{ name: 'ticket', params: { id: t.id } }" class="tag"
                        style="margin-right: 4px"
                      >#{{ t.id }}</RouterLink>
                    </template>
                    <span v-else class="muted">—</span>
                  </td>
                  <td class="nowrap c-status">
                    <span :class="['pill', pill[o.status] || 'slate']">{{ o.status }}</span>
                    <span v-if="o.status === 'ordered' && o.ordered_at" class="small muted" style="margin-left: 6px">
                      {{ formatYmd(o.ordered_at) }}
                    </span>
                  </td>
                  <td class="right nowrap c-actions">
                    <button v-if="o.status === 'needed'" class="small" @click="markOrdered(o)">
                      Mark ordered
                    </button>
                    <button class="small" style="margin-left: 6px" @click="startEdit(o)">Edit</button>
                  </td>
                </tr>

                <tr v-else class="editing">
                  <td colspan="6">
                    <PartsOrderEditForm
                      :key="o.id" :order="o"
                      @saved="onEdited" @removed="onEdited" @cancel="editingId = null"
                    />
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.seg { display: inline-flex; gap: 4px; flex-wrap: wrap; }

/* Inline forms wrap with flex rather than the global .field-row grid. That
   grid's columns can shrink to 180px, and a field that needs more than its
   column (a wide Item box, a date picker) spills over its neighbour instead
   of wrapping. Flex items just move to the next line. */
.form-line { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-end; }
.form-line > .f { flex: 1 1 170px; min-width: 0; }
.form-line > .f.wide { flex: 2 1 240px; }
.form-line > .f.narrow { flex: 1 1 110px; }
.form-line > .f.full { flex: 1 1 100%; }
.form-line > .f.action { flex: 0 0 auto; }
textarea.notes { min-height: 52px; }
/* Notes are a textarea now -- keep their line breaks when displayed. */
.order-notes { white-space: pre-line; }

.quick-add {
  margin-bottom: 12px;
  padding: 10px;
  border: 1px dashed var(--border);
  border-radius: 8px;
}
tr.editing > td { background: var(--surface-2); }

/* On a narrow screen (or the dashboard card) the table is wider than its
   box and scrolls sideways. The wrapper is a size container so the edit
   form (PartsOrderEditForm.vue) can pin itself to its visible width. */
.vendor-table { container-type: inline-size; }

/* On a wide screen every vendor's table uses the same column widths, so a
   category box's subheadings line up instead of each table sizing itself to
   its own content. Below that the tables size naturally (and scroll). The
   status cell may wrap here: "ordered" + its date shouldn't spill into the
   buttons. */
@container (min-width: 860px) {
  .vendor-table table { table-layout: fixed; width: 100%; }
  /* The last (buttons) column gets the remaining ~20%. */
  .vendor-table th:nth-child(1) { width: 25%; }
  .vendor-table th:nth-child(2) { width: 6%; }
  .vendor-table th:nth-child(3) { width: 28%; }
  .vendor-table th:nth-child(4) { width: 8%; }
  .vendor-table th:nth-child(5) { width: 13%; }
  .vendor-table td:nth-child(5) { white-space: normal; }
  .vendor-table td { overflow-wrap: anywhere; }
}

/* Phone-width: each order is a stacked card instead of a table row that
   scrolls sideways (where item and notes got squeezed to a word a line).
     item ............ status
     notes
     Qty 2  #483 ..... buttons
   Empty qty / notes / ticket are dropped rather than shown as "—". Queried
   on the table's own box (.vendor-table), so the dashboard card gets it
   too whenever it's narrow. */
@container (max-width: 599px) {
  .vendor-table table, .vendor-table tbody { display: block; }
  .vendor-table thead { display: none; }
  .vendor-table tr {
    display: grid;
    /* The buttons span the 1fr column too, so they don't widen the
       status column and squeeze the item name. */
    grid-template-columns: auto auto 1fr auto;
    grid-template-areas:
      "item   item   item    status"
      "notes  notes  notes   notes"
      "qty    ticket actions actions";
    align-items: center;
    gap: 6px 12px;
    padding: 12px 2px;
    border-bottom: 1px solid var(--border);
  }
  .vendor-table td { display: block; padding: 0; border: 0; }
  .vendor-table .c-item { grid-area: item; font-weight: 600; }
  .vendor-table .c-status { grid-area: status; justify-self: end; text-align: right; white-space: normal; }
  .vendor-table .c-notes { grid-area: notes; }
  .vendor-table .c-qty { grid-area: qty; }
  .vendor-table .c-qty::before { content: 'Qty '; color: var(--text-dim); }
  .vendor-table .c-ticket { grid-area: ticket; }
  .vendor-table .c-actions { grid-area: actions; justify-self: end; }
  .vendor-table .is-empty { display: none; }
  /* The edit form's row stays a plain full-width block. */
  .vendor-table tr.editing { display: block; padding: 0; }
  .vendor-table tr.editing > td { padding: 12px 10px; }
}

/* Vendor subheadings inside a category box. */
.vendor-sub + .vendor-sub { margin-top: 16px; }
.sub-head { margin-bottom: 8px; }
.sub-head h3 { margin: 0; font-size: 0.95rem; }
.sub-head h3.tbd { font-style: italic; color: var(--text-dim); }
</style>
