<script setup>
/**
 * Inline editor for one parts_orders row -- shared by the Parts / Supplies
 * board (PartsOrdersPanel.vue) and a ticket's Vendor Orders box
 * (TicketVendorOrders.vue), so the two can't drift apart. Saves through the
 * same PATCH /parts/:id either way.
 *
 * `showItem` is off on the ticket box: orders there are named after the
 * ticket (the box doesn't even show the item column), so the item stays
 * editable only on the board.
 *
 * Positioning: the root is sticky and exactly as wide as the nearest
 * size container (100cqw), so on a narrow screen it never opens half off a
 * sideways-scrolling table. The parent's table wrapper must therefore set
 * `container-type: inline-size`, or 100cqw falls back to the viewport.
 */
import { ref } from 'vue';
import api from '../api';
import { shopDate } from '../dates';

const props = defineProps({
  order: { type: Object, required: true },
  vendors: { type: Array, required: true },
  showItem: { type: Boolean, default: true },
});
const emit = defineEmits(['saved', 'removed', 'cancel']);

const OTHER_VENDOR = '__other__';

function pickerValue(o) {
  if (o.vendor_id) return o.vendor_id;
  return o.vendor_other ? OTHER_VENDOR : '';
}

const o = props.order;
const edit = ref({
  vendor_id: pickerValue(o),
  vendor_other: o.vendor_other || '',
  item: o.item,
  quantity: o.quantity || '',
  notes: o.notes || '',
  status: o.status,
  ordered_at: o.ordered_at || '',
});
const saving = ref(false);
const error = ref('');

// An order can point at a vendor that's since been hidden in Settings; keep
// it selectable so saving an unrelated field doesn't silently drop it.
const hiddenVendor = o.vendor_id && !props.vendors.some((v) => v.id === o.vendor_id);

function onStatusChange() {
  // Picking "ordered" pre-fills today so the date field is never blank;
  // it's still editable for "we ordered that on Friday."
  if (edit.value.status === 'ordered' && !edit.value.ordered_at) {
    edit.value.ordered_at = shopDate(new Date());
  }
}

async function save() {
  error.value = '';
  saving.value = true;
  try {
    const usingOther = edit.value.vendor_id === OTHER_VENDOR;
    const body = {
      vendor_id: usingOther ? null : (edit.value.vendor_id || null),
      vendor_other: usingOther ? (edit.value.vendor_other || '').trim() || null : null,
      quantity: edit.value.quantity,
      notes: edit.value.notes,
      status: edit.value.status,
      ordered_at: edit.value.status === 'ordered' ? edit.value.ordered_at || null : null,
    };
    if (props.showItem) body.item = edit.value.item;
    const saved = await api.patch(`/parts/${o.id}`, body);
    emit('saved', saved);
  } catch (err) {
    error.value = err.message;
  } finally {
    saving.value = false;
  }
}

async function remove() {
  if (!confirm(`Remove "${o.item}" from the list?`)) return;
  error.value = '';
  try {
    await api.del(`/parts/${o.id}`);
    emit('removed', o);
  } catch (err) {
    error.value = err.message;
  }
}
</script>

<template>
  <form class="edit-form" @submit.prevent="save" @keydown.esc="emit('cancel')">
    <div v-if="error" class="alert" style="margin-bottom: 10px">{{ error }}</div>
    <div class="form-line">
      <div class="f">
        <label>Vendor</label>
        <select v-model="edit.vendor_id">
          <option value="">— none —</option>
          <option v-for="v in vendors" :key="v.id" :value="v.id">{{ v.name }}</option>
          <option v-if="hiddenVendor" :value="o.vendor_id">{{ o.vendor_name }} (hidden)</option>
          <option :value="OTHER_VENDOR">Other…</option>
        </select>
      </div>
      <div v-if="edit.vendor_id === OTHER_VENDOR" class="f">
        <label>Vendor name *</label>
        <input v-model="edit.vendor_other" required />
      </div>
      <div v-if="showItem" class="f wide">
        <label>Item *</label>
        <input v-model="edit.item" required />
      </div>
      <div class="f narrow">
        <label>Quantity</label>
        <input v-model="edit.quantity" />
      </div>
      <div class="f narrow">
        <label>Status</label>
        <select v-model="edit.status" @change="onStatusChange">
          <option value="needed">needed</option>
          <option value="ordered">ordered</option>
        </select>
      </div>
      <div v-if="edit.status === 'ordered'" class="f">
        <label>Ordered on</label>
        <input v-model="edit.ordered_at" type="date" />
      </div>
      <div class="f full">
        <label>Notes</label>
        <textarea v-model="edit.notes" rows="3" class="notes" />
      </div>
    </div>
    <div class="row" style="margin-top: 10px">
      <button class="primary small" type="submit" :disabled="saving">
        {{ saving ? 'Saving…' : 'Save' }}
      </button>
      <button class="small" type="button" @click="emit('cancel')">Cancel</button>
      <div class="spacer" />
      <button class="small danger" type="button" @click="remove">Remove</button>
    </div>
  </form>
</template>

<style scoped>
.edit-form {
  position: sticky; left: 12px;
  width: calc(100cqw - 24px);
}
.form-line { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-end; }
.form-line > .f { flex: 1 1 170px; min-width: 0; }
.form-line > .f.wide { flex: 2 1 240px; }
.form-line > .f.narrow { flex: 1 1 110px; }
.form-line > .f.full { flex: 1 1 100%; }
textarea.notes { min-height: 64px; }
</style>
