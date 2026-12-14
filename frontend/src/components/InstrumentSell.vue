<script setup>
/**
 * "Mark sold" for a shop piece or consignment (migration 087). The sale
 * makes the piece its buyer's instrument: linked to their customer record,
 * it's on their page from now on. The buyer's customer record is required
 * -- pick one, or add them as a new customer right here -- because every
 * sale leaves the buyer with a ticket for the piece's work
 * (backend/src/services/saleTickets.js). Emits `done` with the whole
 * instrument page after the sale.
 *
 * A piece that was being restored for sale (an open Repairs & Restoration
 * ticket, migration 101): the form asks whether that ticket becomes the
 * buyer's restoration (they go on it; it keeps its place -- that's their
 * ticket, nothing new is opened) or is archived because the piece sold
 * as-is (then a new ticket is opened, like a piece with no ticket at all).
 */
import { ref, computed } from 'vue';
import api from '../api';
import { useSettings, useRefData } from '../stores';
import { CUSTOMER_SOURCES, blankAddress } from '../customerSources';
import CustomerSearchSelect from './CustomerSearchSelect.vue';
import AddressFields from './AddressFields.vue';

const props = defineProps({ item: { type: Object, required: true } });
const emit = defineEmits(['done', 'cancel']);

const RESTORATION_KEY = 'repairs_restoration';
const INVENTORY_RESTORATION_KEY = 'inventory_restoration';

const form = ref({
  sold_at: new Date().toISOString().slice(0, 10),
  sold_price: props.item.asking_price !== null && props.item.asking_price !== undefined ? String(Number(props.item.asking_price)) : '',
  sold_to_customer_id: '',
  restoration_ticket_action: 'keep',
  ticket_category: RESTORATION_KEY,
});
const newCustomer = ref({
  enabled: false, name: '', email: '', phone: '', source: 'direct', address: blankAddress(),
});
const busy = ref(false);
const error = ref('');
const isConsignment = computed(() => props.item.ownership === 'consignment');
// Migration 090: a consignment's sale opens a payout ticket, unless the
// Consignment Payouts category has been retired (Settings) to turn that off.
const settings = useSettings();
const refData = useRefData();
const opensPayoutTicket = computed(() => isConsignment.value
  && settings.active('ticket_category').some((c) => c.key === 'consignment_payout'));
const payoutAssignee = computed(() => {
  const id = settings.active('ticket_category').find((c) => c.key === 'consignment_payout')?.meta?.default_assignee_id;
  return id ? refData.employees.find((e) => e.id === id && e.active)?.name : null;
});

// Stock restoration tickets: nobody on them, or the consignor (the same
// set the server hands over -- restorationIntake.js stockTickets).
const forSaleTickets = computed(() => (props.item.tickets || [])
  .filter((t) => !t.archived && t.category_key === RESTORATION_KEY
    && !/^(Inventory|Fleet) QC —/i.test(t.title || '')
    && (!t.customer_id || (isConsignment.value && t.customer_id === props.item.customer_id))));

// Where the buyer's new ticket can go: Repairs & Restoration or one of its
// sub-categories (Custom Shop...), minus the stock-only one -- the same
// list the server checks (restorationIntake.js categoryChoices).
const ticketChoices = computed(() => {
  const parent = settings.active('ticket_category').find((c) => c.key === RESTORATION_KEY);
  if (!parent) return [];
  return [parent, ...settings.childrenOf('ticket_category', RESTORATION_KEY)
    .filter((c) => c.key !== INVENTORY_RESTORATION_KEY)];
});
// Kept restoration ticket = the buyer's ticket; otherwise a new one opens.
const opensNewTicket = computed(() => ticketChoices.value.length > 0
  && !(forSaleTickets.value.length && form.value.restoration_ticket_action === 'keep'));
const buyerName = ref('');
const buyerLabel = computed(() => (newCustomer.value.enabled
  ? newCustomer.value.name.trim() : buyerName.value) || 'the buyer');

function onBuyer(row) {
  buyerName.value = row ? row.name : '';
}

async function submit() {
  error.value = '';
  if (newCustomer.value.enabled ? !newCustomer.value.name.trim() : !form.value.sold_to_customer_id) {
    error.value = newCustomer.value.enabled
      ? "What's the new customer's name?"
      : 'Who bought it? Pick their customer record, or add them as a new customer.';
    return;
  }
  busy.value = true;
  try {
    // A new buyer is created first. If the sale then fails, the form switches
    // to that record so trying again doesn't make a second one.
    if (newCustomer.value.enabled) {
      const created = await api.post('/customers', {
        name: newCustomer.value.name.trim(),
        email: newCustomer.value.email.trim() || null,
        phone: newCustomer.value.phone.trim() || null,
        source: newCustomer.value.source || null,
        ...newCustomer.value.address,
      });
      form.value.sold_to_customer_id = created.id;
      buyerName.value = created.name;
      newCustomer.value.enabled = false;
    }
    emit('done', await api.post(`/inventory/${props.item.id}/sell`, {
      sold_at: form.value.sold_at || null,
      sold_price: form.value.sold_price === '' ? null : form.value.sold_price,
      sold_to_customer_id: form.value.sold_to_customer_id,
      restoration_ticket_action: forSaleTickets.value.length ? form.value.restoration_ticket_action : undefined,
      ticket_category: opensNewTicket.value ? form.value.ticket_category : undefined,
    }));
  } catch (err) {
    error.value = err.message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <form class="sell-form" @submit.prevent="submit">
    <h3 style="margin: 0 0 8px">Mark sold</h3>
    <div class="field-row">
      <div class="field"><label>Sold for</label><input v-model="form.sold_price" inputmode="decimal" placeholder="7750" /></div>
      <div class="field"><label>Sold on</label><input v-model="form.sold_at" type="date" /></div>
    </div>
    <div class="field">
      <label>Buyer *</label>
      <CustomerSearchSelect
        v-model="form.sold_to_customer_id" :disabled="newCustomer.enabled"
        placeholder="Search customers…" @change="onBuyer"
      />
    </div>
    <div class="field">
      <label class="checkbox">
        <input v-model="newCustomer.enabled" type="checkbox" />
        <span>Add a new customer instead</span>
      </label>
    </div>
    <div v-if="newCustomer.enabled" class="card tight" style="margin-bottom: 14px">
      <div class="field-row">
        <div class="field">
          <label>Name *</label>
          <input v-model="newCustomer.name" placeholder="Steve Dawson" />
        </div>
        <div class="field">
          <label>Source</label>
          <select v-model="newCustomer.source">
            <option v-for="src in CUSTOMER_SOURCES" :key="src.value" :value="src.value">{{ src.label }}</option>
          </select>
        </div>
      </div>
      <div class="field-row">
        <div class="field"><label>Email</label><input v-model="newCustomer.email" type="email" autocomplete="email" /></div>
        <div class="field"><label>Phone</label><input v-model="newCustomer.phone" type="tel" autocomplete="tel" /></div>
      </div>
      <AddressFields v-model="newCustomer.address" />
    </div>
    <div v-if="forSaleTickets.length" class="field">
      <label>
        Its restoration ticket{{ forSaleTickets.length > 1 ? 's' : '' }}
        <span class="muted">({{ forSaleTickets.map((t) => `#${t.id}`).join(', ') }})</span>
      </label>
      <select v-model="form.restoration_ticket_action">
        <option value="keep">Keep — it's the buyer's restoration now</option>
        <option value="archive">Archive — sold as-is</option>
      </select>
    </div>
    <div v-if="opensNewTicket" class="field">
      <label>Ticket for the buyer</label>
      <select v-model="form.ticket_category">
        <option v-for="c in ticketChoices" :key="c.key" :value="c.key">{{ c.label }}</option>
      </select>
    </div>
    <p class="muted small" style="margin-top: -4px">
      It becomes {{ buyerLabel }}'s instrument and shows on their customer page.
      <template v-if="opensNewTicket">A ticket is opened for {{ buyerLabel }} at the back of the queue.</template>
      <template v-else-if="forSaleTickets.length">The restoration ticket moves to {{ buyerLabel }} and keeps its place.</template>
      <template v-if="isConsignment"> The consignor's payout is marked due</template>
      <template v-if="opensPayoutTicket"> and a ticket to pay them is opened<template v-if="payoutAssignee"> for {{ payoutAssignee }}</template></template>
      <template v-if="isConsignment">.</template>
      A mistake can be undone from the ownership history.
    </p>
    <div v-if="error" class="alert" style="margin-bottom: 10px">{{ error }}</div>
    <div class="row">
      <button class="primary" type="submit" :disabled="busy">{{ busy ? 'Saving…' : 'Mark sold' }}</button>
      <button type="button" :disabled="busy" @click="emit('cancel')">Cancel</button>
    </div>
  </form>
</template>

<style scoped>
.sell-form { border-top: 1px solid var(--border); padding-top: 12px; margin-top: 4px; }
</style>
