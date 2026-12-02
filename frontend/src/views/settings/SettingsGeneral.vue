<script setup>
/**
 * Shop-wide values that don't belong to any one feature. Each is a
 * shop_config settings row edited through the generic PATCH /settings/:id.
 * (Shopify's default ticket category used to sit here too; it lives on
 * Settings -> Shopify orders now, next to the rest of the Shopify rules.)
 */
import { ref, computed } from 'vue';
import api from '../../api';
import { useSettings } from '../../stores';

const settings = useSettings();
const error = ref('');
const notice = ref('');

const row = (key) => computed(() => (settings.data.shop_config || []).find((r) => r.key === key) || null);
const laborRate = row('labor_rate');
const defaultStatus = row('default_ticket_status');

async function save(r, value, message) {
  error.value = '';
  notice.value = '';
  try {
    await api.patch(`/settings/${r.id}`, { meta: { ...r.meta, value } });
    notice.value = message;
    await settings.load(true);
  } catch (err) {
    error.value = err.message;
  }
}

function setLaborRate(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    error.value = 'Enter a positive number.';
    return;
  }
  save(laborRate.value, num, `${laborRate.value.label} is now ${num}. Estimates already written keep the rate they were quoted at.`);
}

// Which status a new ticket starts at (migration 079). A category's own
// override (meta.default_status_key) and shipping tickets' In Progress
// still win over this.
function setDefaultStatus(key) {
  save(defaultStatus.value, key, 'New tickets will now start at this status.');
}
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1 style="margin-bottom: 4px">General</h1>
        <p class="muted small" style="margin: 0">Shop-wide defaults.</p>
      </div>
    </div>

    <div v-if="error" class="alert" style="margin-bottom: 16px">{{ error }}</div>
    <div v-if="notice" class="alert ok" style="margin-bottom: 16px">{{ notice }}</div>

    <div class="card">
      <div class="field-row" style="max-width: 640px">
        <div v-if="laborRate" class="field">
          <label>{{ laborRate.label }}</label>
          <input
            type="number" step="1" min="1" :value="laborRate.meta.value"
            @change="setLaborRate($event.target.value)"
          />
          <p class="muted small" style="margin: 4px 0 0">
            Affects new estimates only. Estimates already written keep the rate they were quoted at.
          </p>
        </div>
        <div v-if="defaultStatus" class="field">
          <label>{{ defaultStatus.label }}</label>
          <select :value="defaultStatus.meta.value" @change="setDefaultStatus($event.target.value)">
            <option v-for="st in settings.active('ticket_status')" :key="st.key" :value="st.key">
              {{ st.label }}
            </option>
          </select>
          <p class="muted small" style="margin: 4px 0 0">
            Where a new ticket starts, unless its category sets its own.
          </p>
        </div>
      </div>
    </div>
  </div>
</template>
