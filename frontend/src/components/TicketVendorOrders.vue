<script setup>
/**
 * Vendor Orders -- supplies orders named after this ticket, e.g. "Ordered
 * from Stewart-MacDonald for #482 — Dolly Jones - Rhodes Stage 73". Same
 * parts_orders/parts_order_tickets link (migration 001) the general
 * Parts/Supplies view (PartsOrdersPanel.vue, the "+ New" page's
 * Parts/Supplies tab) already reads and writes -- an order created here
 * shows up there too, and vice versa; this is just a ticket-scoped window
 * onto the same table, not a separate concept. "Category" turned out to
 * just mean vendor (parts_orders already had vendor_id/vendor_other), so
 * no schema changed to add this.
 *
 * Fetches with no `archived` param (see routes/parts.js's GET /) so a
 * delivered order's history stays visible here even though it drops out
 * of the general view's default (non-archived) list -- a ticket's own box
 * is a small, bounded thing, not an operational board that needs pruning.
 *
 * Same "only renders once there's something to show" shape as
 * TicketSubTickets.vue: empty and no form open means no card at all,
 * rather than an empty "No orders yet" card on every ticket.
 * One can also start open already -- NewTicketForm.vue's own Vendor Orders
 * disclosure creates the first order (if any) at ticket-creation time, so
 * this card shows up already populated the first time the ticket loads,
 * same as it would for one added later via openForm() below.
 *
 * Also the home of what used to be the separate Vendor work box (migration
 * 064 -> folded in by 081): Painting / Woodshop / Key Tops ... are ordinary
 * vendors now, and their old rows are ordinary orders here. The CSV
 * import's unmappable vendor text (tickets.vendor_tracks, e.g. "Woodshop:
 * TBD") moved with it, shown read-only under "From the old sheet".
 *
 * Rows are editable in place with the same PartsOrderEditForm.vue the
 * Parts / Supplies board uses (item hidden -- it's the ticket's name).
 * Archived rows (old delivered/cancelled history) stay read-only: their
 * statuses aren't ones the edit form or the API can set any more.
 */
import { ref, computed, onMounted } from 'vue';
import api from '../api';
import { formatYmd } from '../dates';
import PartsOrderEditForm from './PartsOrderEditForm.vue';

const props = defineProps({ ticket: { type: Object, required: true } });

const orders = ref([]);
const legacy = computed(() => Object.entries(props.ticket.vendor_tracks || {}));
const loading = ref(true);
const error = ref('');
const showForm = ref(false);
const creating = ref(false);

const OTHER_VENDOR = '__other__';
const vendors = ref([]);
const form = ref({ vendor_id: '', vendor_other: '', quantity: '', notes: '' });

// Two states now (migration 074) -- delivered/cancelled stay in the pill
// map only because this box shows a ticket's full history, old rows included.
const pill = {
  needed: 'amber', ordered: 'blue', delivered: 'green', cancelled: 'slate',
};

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    orders.value = await api.get('/parts', { ticket_id: props.ticket.id });
  } finally {
    if (!silent) loading.value = false;
  }
}

onMounted(async () => {
  vendors.value = await api.get('/parts/vendors');
  await load();
});

function openForm() {
  form.value = { vendor_id: '', vendor_other: '', quantity: '', notes: '' };
  showForm.value = true;
}

async function createOrder() {
  error.value = '';
  creating.value = true;
  try {
    const usingOther = form.value.vendor_id === OTHER_VENDOR;
    await api.post('/parts', {
      vendor_id: usingOther ? null : (form.value.vendor_id || null),
      vendor_other: usingOther ? form.value.vendor_other.trim() : null,
      // Named after the ticket, always -- not user-editable here, same
      // "named after the ticket" rule NewTicketForm.vue's own Vendor Orders
      // section follows for the first order.
      item: props.ticket.title,
      quantity: form.value.quantity || null,
      notes: form.value.notes || null,
      ticket_ids: [props.ticket.id],
    });
    showForm.value = false;
    await load(true);
  } catch (err) {
    error.value = err.message;
  } finally {
    creating.value = false;
  }
}

async function setStatus(order, status) {
  error.value = '';
  try {
    await api.patch(`/parts/${order.id}`, { status });
    await load(true);
  } catch (err) {
    error.value = err.message;
  }
}

// --- inline edit ------------------------------------------------------------
const editingId = ref(null);

async function onEdited() {
  editingId.value = null;
  error.value = '';
  try {
    await load(true);
  } catch (err) {
    error.value = err.message;
  }
}

defineExpose({ openForm });
</script>

<template>
  <div v-if="!loading && (orders.length || legacy.length || showForm || error)" class="card">
    <div class="row" style="margin-bottom: 12px">
      <h2 style="margin: 0">Vendor Orders</h2>
      <div class="spacer" />
      <button class="small" @click="showForm ? (showForm = false) : openForm()">
        {{ showForm ? 'Cancel' : '+ Add order' }}
      </button>
    </div>

    <div v-if="error" class="alert" style="margin-bottom: 12px">{{ error }}</div>

    <div v-if="showForm" class="field-row" style="align-items: end; margin-bottom: 12px">
      <div class="field" style="margin-bottom: 0">
        <label>Vendor</label>
        <select v-model="form.vendor_id">
          <option value="">— none —</option>
          <option v-for="v in vendors" :key="v.id" :value="v.id">{{ v.name }}</option>
          <option :value="OTHER_VENDOR">Other…</option>
        </select>
      </div>
      <div v-if="form.vendor_id === OTHER_VENDOR" class="field" style="margin-bottom: 0">
        <label>Vendor name</label>
        <input v-model="form.vendor_other" placeholder="New supplier's name" />
      </div>
      <div class="field" style="margin-bottom: 0">
        <label>Quantity</label>
        <input v-model="form.quantity" />
      </div>
    </div>
    <div v-if="showForm" style="margin-bottom: 16px">
      <div class="field">
        <label>Notes</label>
        <textarea v-model="form.notes" rows="3" class="notes" />
      </div>
      <button class="primary" :disabled="creating" @click="createOrder">
        {{ creating ? 'Creating…' : 'Create' }}
      </button>
    </div>

    <div v-if="!orders.length && !legacy.length" class="empty">No orders yet.</div>
    <div v-else-if="orders.length" class="table-wrap vendor-table">
      <table>
        <thead>
          <tr><th>Vendor</th><th>Qty</th><th>Notes</th><th>Status</th><th /></tr>
        </thead>
        <tbody>
          <template v-for="o in orders" :key="o.id">
          <tr v-if="editingId !== o.id">
            <td>{{ o.vendor_name || '—' }}</td>
            <td class="small">{{ o.quantity || '—' }}</td>
            <td class="small muted order-notes">{{ o.notes || '—' }}</td>
            <td class="nowrap">
              <span :class="['pill', pill[o.status] || 'slate']">{{ o.status }}</span>
              <span v-if="o.status === 'ordered' && o.ordered_at" class="small muted" style="margin-left: 6px">
                {{ formatYmd(o.ordered_at) }}
              </span>
            </td>
            <td class="right nowrap">
              <button v-if="o.status === 'needed'" class="small" @click="setStatus(o, 'ordered')">
                Mark ordered
              </button>
              <button
                v-if="!o.archived" class="small" style="margin-left: 6px"
                @click="editingId = o.id; showForm = false"
              >Edit</button>
            </td>
          </tr>
          <tr v-else class="editing">
            <td colspan="5">
              <PartsOrderEditForm
                :key="o.id" :order="o" :vendors="vendors" :show-item="false"
                @saved="onEdited" @removed="onEdited" @cancel="editingId = null"
              />
            </td>
          </tr>
          </template>
        </tbody>
      </table>
    </div>

    <div v-if="legacy.length" class="field" style="margin: 12px 0 0">
      <label class="small muted">From the old sheet</label>
      <div class="row">
        <span v-for="[k, v] in legacy" :key="k" class="tag">{{ k }}: {{ v }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Notes are multi-line (textarea), and migrated Vendor work notes carry
   their old status on a second line. */
.order-notes { white-space: pre-line; }
textarea.notes { min-height: 64px; }
tr.editing > td { background: var(--surface-2); }
/* Lets PartsOrderEditForm.vue pin itself to the visible width (100cqw). */
.vendor-table { container-type: inline-size; }
</style>
