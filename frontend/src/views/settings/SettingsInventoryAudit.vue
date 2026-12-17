<script setup>
import { ref, computed, onMounted } from 'vue';
import { RouterLink } from 'vue-router';
import api from '../../api';
import { useSettings, useRefData } from '../../stores';

const settings = useSettings();
const refData = useRefData();
const error = ref('');
const notice = ref('');

async function refresh() {
  await settings.load(true);
  await refData.load(true);
}

// Inventory audit (migration 077): while meta.active, the Inventory page
// shows a checkbox on every piece and flags the unaudited ones. Ending it
// hides all of that; the marks themselves are kept, so resuming picks up
// where it left off.
const auditRow = computed(() => settings.inventoryAudit);
const auditSummary = ref(null);
async function loadAuditSummary() {
  try {
    auditSummary.value = await api.get('/inventory/audit');
  } catch {
    auditSummary.value = null; // progress is a nicety; the toggle still works
  }
}
// Pieces + parts still unticked in families that haven't been retired.
const leftIn = (fam) => {
  const f = auditSummary.value?.by_family?.[fam];
  return f ? (f.instruments.total - f.instruments.audited) + (f.parts.total - f.parts.audited) : 0;
};
async function setAuditActive(active) {
  if (!auditRow.value) return;
  const s = auditSummary.value;
  const left = s?.by_family
    ? Object.keys(s.by_family).filter((f) => !retired.value.includes(f)).reduce((n, f) => n + leftIn(f), 0)
    : 0;
  if (!active && left > 0 && !confirm(`${left} item${left === 1 ? ' is' : 's are'} still not audited. End the audit anyway?`)) return;
  error.value = '';
  notice.value = '';
  try {
    const now = new Date().toISOString();
    await api.patch(`/settings/${auditRow.value.id}`, {
      meta: { ...auditRow.value.meta, active, ...(active ? { resumed_at: now } : { ended_at: now }) },
    });
    notice.value = active
      ? 'Inventory audit resumed — checkboxes are back on the Inventory page.'
      : 'Inventory audit ended — the checkboxes and highlighting are gone from the Inventory page.';
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}
// Retire one family's audit (Dec 2026): Rhodes is counted, so its
// checkboxes and highlighting go while Wurlitzer etc. carry on. Stored as
// meta.retired_families on the same setting; the ticks are kept, and
// "Bring back" restores the checkboxes as they were.
const retired = computed(() => auditRow.value?.meta?.retired_families || []);
const families = computed(() => Object.keys(auditSummary.value?.by_family || {}));
async function setFamilyRetired(fam, retire) {
  if (!auditRow.value) return;
  const left = leftIn(fam);
  if (retire && left > 0
    && !confirm(`${left} ${refData.familyLabel(fam)} item${left === 1 ? ' is' : 's are'} still not audited. Retire its audit anyway?`)) return;
  error.value = '';
  notice.value = '';
  const next = retire ? [...new Set([...retired.value, fam])] : retired.value.filter((f) => f !== fam);
  try {
    await api.patch(`/settings/${auditRow.value.id}`, { meta: { ...auditRow.value.meta, retired_families: next } });
    notice.value = retire
      ? `${refData.familyLabel(fam)} audit retired — its checkboxes are gone from the Inventory page.`
      : `${refData.familyLabel(fam)} is back in the audit.`;
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}
const auditPct = (part) => (part?.total ? Math.round((part.audited / part.total) * 100) : 0);

onMounted(loadAuditSummary);
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1 style="margin-bottom: 4px">Inventory audit</h1>
        <p class="muted small" style="margin: 0">
          Run a stock count from the Inventory page.
        </p>
      </div>
    </div>

    <div v-if="error" class="alert" style="margin-bottom: 16px">{{ error }}</div>
    <div v-if="notice" class="alert ok" style="margin-bottom: 16px">{{ notice }}</div>

    <div v-if="auditRow" class="card">
      <div class="row" style="margin-bottom: 8px">
        <span :class="['pill', auditRow.meta?.active ? 'amber' : 'slate']">
          {{ auditRow.meta?.active ? 'In progress' : 'Ended' }}
        </span>
        <div class="spacer" />
        <button v-if="auditRow.meta?.active" class="small" @click="setAuditActive(false)">End audit</button>
        <button v-else class="small" @click="setAuditActive(true)">Resume audit</button>
      </div>
      <p class="muted small" style="margin-top: 0">
        While the audit runs, every piece on the Inventory page (and every part &amp; accessory) has an
        “Audited” checkbox, and anything not yet ticked is highlighted. Ending it hides both; the
        ticks are kept, so resuming picks up where you left off.
      </p>
      <div v-if="auditSummary" class="row small" style="gap: 18px">
        <span>
          Instruments: <strong>{{ auditSummary.instruments.audited }}</strong> / {{ auditSummary.instruments.total }}
          ({{ auditPct(auditSummary.instruments) }}%)
        </span>
        <span>
          Parts &amp; accessories: <strong>{{ auditSummary.parts.audited }}</strong> / {{ auditSummary.parts.total }}
          ({{ auditPct(auditSummary.parts) }}%)
        </span>
        <RouterLink :to="{ path: '/inventory', query: { status: 'all', audit: 'todo' } }">
          See what's left →
        </RouterLink>
      </div>
    </div>

    <div v-if="auditRow && families.length" class="card" style="margin-top: 16px">
      <h2 style="margin-bottom: 4px">By family</h2>
      <p class="muted small" style="margin-top: 0">
        Done with one family? Retire its audit — its checkboxes and highlighting disappear from the
        Inventory page while the rest carry on. The ticks are kept, so you can bring it back.
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Family</th><th>Instruments</th><th>Parts &amp; accessories</th><th>Audit</th><th /></tr>
          </thead>
          <tbody>
            <tr v-for="f in families" :key="f">
              <td><strong>{{ refData.familyLabel(f) }}</strong></td>
              <td class="small">
                {{ auditSummary.by_family[f].instruments.audited }} / {{ auditSummary.by_family[f].instruments.total }}
                <span class="muted">({{ auditPct(auditSummary.by_family[f].instruments) }}%)</span>
              </td>
              <td class="small">
                {{ auditSummary.by_family[f].parts.audited }} / {{ auditSummary.by_family[f].parts.total }}
                <span class="muted">({{ auditPct(auditSummary.by_family[f].parts) }}%)</span>
              </td>
              <td>
                <span v-if="retired.includes(f)" class="pill slate">Retired</span>
                <span v-else-if="auditRow.meta?.active" class="pill amber">Auditing</span>
                <span v-else class="pill slate">Paused</span>
              </td>
              <td class="right">
                <button v-if="retired.includes(f)" type="button" class="small" @click="setFamilyRetired(f, false)">Bring back</button>
                <button v-else type="button" class="small" @click="setFamilyRetired(f, true)">Retire audit</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
    <p v-if="!auditRow" class="muted small">This setting hasn't been created yet — it arrives with migration 077.</p>
  </div>
</template>
