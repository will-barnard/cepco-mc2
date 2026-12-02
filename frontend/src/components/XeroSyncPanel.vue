<script setup>
/**
 * Xero customer sync controls: daily schedule, Sync now, and the one-off
 * catch-up tools (fill missing fields, tidy contacts, missed changes).
 * Lifted out of CustomersView.vue so it can live in Settings -> Xero too;
 * the Customers page still opens it from its "Xero sync" button.
 *
 * Emits `changed` after anything that may have created or edited MC2
 * customers, so a host showing a customer list can reload it.
 */
import { ref, computed, watch } from 'vue';
import { RouterLink } from 'vue-router';
import api from '../api';
import { useSettings } from '../stores';

const emit = defineEmits(['changed']);
const settings = useSettings();
const error = ref('');
const when = (ts) => new Date(ts).toLocaleString();

// --- admin: Xero sync panel -------------------------------------------------
// Same "not a bespoke endpoint, just a shop_config settings row edited
// through the generic PATCH /settings/:id" shape as CeppysView.vue's own
// Configure panel — see routes/xero.js's header. useSettings already
// loaded this row as part of the normal settings fetch (App.vue), so this
// panel just finds it and patches it.
const xeroScheduleRow = computed(() => (settings.data.shop_config || []).find((r) => r.key === 'xero_sync'));
const xeroScheduleDraft = ref({ enabled: false, time: '02:00' });
const savingXeroSchedule = ref(false);
const xeroScheduleNotice = ref('');
const syncingXero = ref(false);
const xeroSyncResult = ref(null);

function openXeroConfig() {
  if (xeroScheduleRow.value) {
    xeroScheduleDraft.value = {
      enabled: !!xeroScheduleRow.value.meta.enabled,
      time: xeroScheduleRow.value.meta.time || '02:00',
    };
  }
  xeroScheduleNotice.value = '';
  xeroSyncResult.value = null;
}

async function saveXeroSchedule() {
  if (!xeroScheduleRow.value) return;
  error.value = '';
  xeroScheduleNotice.value = '';
  savingXeroSchedule.value = true;
  try {
    await api.patch(`/settings/${xeroScheduleRow.value.id}`, {
      meta: {
        ...xeroScheduleRow.value.meta,
        enabled: xeroScheduleDraft.value.enabled,
        time: xeroScheduleDraft.value.time,
      },
    });
    await settings.load(true);
    xeroScheduleNotice.value = 'Schedule saved.';
  } catch (err) {
    error.value = err.message;
  } finally {
    savingXeroSchedule.value = false;
  }
}

async function syncXeroNow() {
  if (!confirm('Sync customers with Xero right now? This can create or update records on both sides.')) return;
  error.value = '';
  xeroSyncResult.value = null;
  syncingXero.value = true;
  try {
    xeroSyncResult.value = await api.post('/xero/sync');
    await settings.load(true); // picks up the new last_synced_at
    emit('changed');
  } catch (err) {
    error.value = err.message;
  } finally {
    syncingXero.value = false;
  }
}

// One-time catch-up (routes/xero.js POST /xero/fill-missing-fields) for
// customers linked to Xero before listContacts() was fixed to request
// full contact detail — the regular sync's own change-detection has no
// way to notice address/phone were missing only because of that bug, not
// because anything actually changed in Xero, so it never re-pulls them
// on its own. Separate button, not folded into "Sync now", since this
// only ever fills a blank field and never overwrites or creates a
// record — a much narrower, safer action than a full sync.
const fillingXeroFields = ref(false);
const xeroFillResult = ref(null);

async function fillXeroFields() {
  error.value = '';
  xeroFillResult.value = null;
  fillingXeroFields.value = true;
  try {
    xeroFillResult.value = await api.post('/xero/fill-missing-fields');
    emit('changed');
  } catch (err) {
    error.value = err.message;
  } finally {
    fillingXeroFields.value = false;
  }
}

// Tidy-up of contacts already in Xero (POST /xero/tidy-contacts): Primary
// person from the customer name when Xero's is blank, and US phones split
// into Area / "491-9935". Always previewed first; Apply writes exactly
// what the preview listed.
const tidyingXero = ref(false);
const xeroTidyPreview = ref(null);
const xeroTidyResult = ref(null);

async function tidyXeroContacts(apply) {
  error.value = '';
  tidyingXero.value = true;
  try {
    const result = await api.post('/xero/tidy-contacts', { dry_run: !apply });
    if (apply) { xeroTidyResult.value = result; xeroTidyPreview.value = null; } else { xeroTidyPreview.value = result; xeroTidyResult.value = null; }
  } catch (err) {
    error.value = err.message;
  } finally {
    tidyingXero.value = false;
  }
}

// Missed Xero changes (POST /xero/missed-changes): edits made in Xero
// before the sync's date fix were stamped as synced without being pulled,
// so only a value-by-value compare finds them (NOTES.md 2.115). Lists the
// differences, everything ticked by default; Pull writes the ticked ones
// into MC2 and the list refreshes with whatever's left.
const checkingMissed = ref(false);
const missedPreview = ref(null);
const missedPicked = ref(new Set());
const missedPulled = ref(null);
const missedKey = (c, ch) => `${c.customer_id}:${ch.field}`;

async function checkMissedChanges(apply = false) {
  error.value = '';
  checkingMissed.value = true;
  try {
    const body = apply
      ? { apply: [...missedPicked.value].map((k) => { const [id, field] = k.split(':'); return { customer_id: Number(id), field }; }) }
      : {};
    const result = await api.post('/xero/missed-changes', body);
    missedPreview.value = result;
    missedPulled.value = apply ? result.pulled : null;
    missedPicked.value = new Set(result.differences.flatMap((c) => c.changes.map((ch) => missedKey(c, ch))));
    if (apply) emit('changed');
  } catch (err) {
    error.value = err.message;
  } finally {
    checkingMissed.value = false;
  }
}
function toggleMissed(key) {
  const next = new Set(missedPicked.value);
  if (next.has(key)) next.delete(key); else next.add(key);
  missedPicked.value = next;
}

// Fill the schedule form once the settings row is there -- on a direct
// load of Settings -> Xero the settings store may still be loading.
watch(() => xeroScheduleRow.value?.id, (id) => { if (id) openXeroConfig(); }, { immediate: true });
</script>

<template>
  <div>
    <div v-if="error" class="alert" style="margin-bottom: 12px">{{ error }}</div>
    <h2>Xero customer sync</h2>
    <p class="muted small">
      Two-way: a customer created here gets pushed to Xero, a contact created or edited in
      Xero gets pulled in here. When both sides changed the same record since the last sync,
      whichever change is newer wins — see the conflict list below when that happens.
    </p>
    <p class="muted small">
      First time connecting? <RouterLink to="/customers/xero-backfill">Review backfill matches</RouterLink>
      before your first sync, so pre-existing records that don't match exactly (a typo, a
      missing email) get linked instead of duplicated.
    </p>
    <p class="muted small">
      Already synced and see doubled-up customers? <RouterLink to="/customers/xero-duplicates">Review duplicates</RouterLink>
      to merge a customer the sync created from Xero back into the original record.
    </p>
    <div class="field-row">
      <div class="field">
        <label class="checkbox" style="margin-top: 22px">
          <input v-model="xeroScheduleDraft.enabled" type="checkbox" />
          <span>Sync automatically every day</span>
        </label>
      </div>
      <div class="field">
        <label>Time</label>
        <input v-model="xeroScheduleDraft.time" type="time" />
      </div>
      <div class="field" style="flex: none">
        <label>&nbsp;</label>
        <button class="primary" :disabled="savingXeroSchedule" @click="saveXeroSchedule">
          {{ savingXeroSchedule ? 'Saving…' : 'Save schedule' }}
        </button>
      </div>
    </div>
    <p v-if="xeroScheduleNotice" class="small" style="color: #4ade80; margin: 8px 0 0">{{ xeroScheduleNotice }}</p>
    <p v-if="xeroScheduleRow?.meta?.last_synced_at" class="muted small" style="margin: 8px 0 0">
      Last synced {{ when(xeroScheduleRow.meta.last_synced_at) }}.
    </p>

    <div class="row" style="margin-top: 16px; align-items: center">
      <button class="small" :disabled="syncingXero" @click="syncXeroNow">
        {{ syncingXero ? 'Syncing…' : 'Sync now' }}
      </button>
      <span v-if="xeroSyncResult" class="muted small">
        MC2: +{{ xeroSyncResult.mc2_created }} created, {{ xeroSyncResult.mc2_updated }} updated ·
        Xero: +{{ xeroSyncResult.xero_created }} created, {{ xeroSyncResult.xero_updated }} updated
        <span v-if="xeroSyncResult.conflicts.length"> · {{ xeroSyncResult.conflicts.length }} conflict(s)</span>
        <span v-if="xeroSyncResult.notes?.pushed"> · {{ xeroSyncResult.notes.pushed }} ticket note(s) posted</span>
        <span v-if="xeroSyncResult.customer_notes?.posted"> · {{ xeroSyncResult.customer_notes.posted }} customer note(s) posted</span>
        <span v-if="xeroSyncResult.customer_notes?.failed" style="color: var(--amber)">
          · {{ xeroSyncResult.customer_notes.failed }} customer note(s) failed
        </span>
        <span v-if="xeroSyncResult.customer_notes?.waiting">
          · {{ xeroSyncResult.customer_notes.waiting }} customer note(s) waiting for the next sync
        </span>
        <span v-if="xeroSyncResult.notes?.failed" style="color: var(--amber)">
          · {{ xeroSyncResult.notes.failed }} note(s) failed
        </span>
        <span v-if="xeroSyncResult.addresses_upgraded">
          · {{ xeroSyncResult.addresses_upgraded }} address(es) split into street/city/state/ZIP
        </span>
      </span>
    </div>
    <ul v-if="xeroSyncResult?.conflicts.length" class="timeline" style="margin-top: 10px">
      <li v-for="(c, i) in xeroSyncResult.conflicts" :key="i" class="small">{{ c }}</li>
    </ul>

    <div class="row" style="margin-top: 12px; align-items: center">
      <button class="small" :disabled="fillingXeroFields" @click="fillXeroFields">
        {{ fillingXeroFields ? 'Filling…' : 'Fill in missing contact info from Xero' }}
      </button>
      <span class="muted small">
        One-time catch-up — only fills a blank name, email, phone, or address, never overwrites anything.
      </span>
    </div>
    <p v-if="xeroFillResult" class="small" style="color: #4ade80; margin: 8px 0 0">
      Checked {{ xeroFillResult.checked }} linked customer(s) — filled
      {{ xeroFillResult.email_filled }} email(s), {{ xeroFillResult.phone_filled }} phone(s), and
      {{ xeroFillResult.address_filled }} address(es).
    </p>

    <div class="row" style="margin-top: 12px; align-items: center">
      <button class="small" :disabled="tidyingXero" @click="tidyXeroContacts(false)">
        {{ tidyingXero && !xeroTidyPreview ? 'Checking…' : 'Tidy Xero contacts…' }}
      </button>
      <span class="muted small">
        Fills a blank Primary person from the customer's name and formats phones as 516 / 491-9935. Shows you the list first.
      </span>
    </div>
    <div v-if="xeroTidyPreview" class="card tight" style="margin-top: 8px">
      <p class="small" style="margin: 0 0 6px">
        {{ xeroTidyPreview.primary_people_filled }} primary person(s) to fill,
        {{ xeroTidyPreview.phones_formatted }} phone(s) to format
        (of {{ xeroTidyPreview.contacts_checked }} linked).
      </p>
      <ul v-if="xeroTidyPreview.changes.length" class="small" style="max-height: 220px; overflow: auto; margin: 0 0 8px; padding-left: 18px">
        <li v-for="c in xeroTidyPreview.changes" :key="c.customer_id">
          <strong>{{ c.name }}</strong>
          <span v-if="c.primary_person"> · person: {{ c.primary_person }}</span>
          <span v-if="c.phone" class="muted"> · phone: {{ c.phone }}</span>
        </li>
      </ul>
      <div class="row">
        <button
          class="small primary" :disabled="tidyingXero || !xeroTidyPreview.changes.length"
          @click="tidyXeroContacts(true)"
        >{{ tidyingXero ? 'Updating Xero…' : `Apply ${xeroTidyPreview.changes.length} change(s) in Xero` }}</button>
        <button class="small" :disabled="tidyingXero" @click="xeroTidyPreview = null">Cancel</button>
      </div>
    </div>
    <div class="row" style="margin-top: 12px; align-items: center">
      <button class="small" :disabled="checkingMissed" @click="checkMissedChanges(false)">
        {{ checkingMissed && !missedPreview ? 'Checking…' : 'Check for missed Xero changes…' }}
      </button>
      <span class="muted small">
        Finds edits made in Xero that never came back to MC2 (before the Nov 2026 sync fix). Shows you the list first.
      </span>
    </div>
    <div v-if="missedPreview" class="card tight" style="margin-top: 8px">
      <p class="small" style="margin: 0 0 6px">
        <span v-if="missedPulled !== null" style="color: #4ade80">Pulled {{ missedPulled }} change(s) into MC2. </span>
        {{ missedPreview.differences.length }} customer(s) differ from Xero
        (of {{ missedPreview.checked }} linked). Ticked items are replaced with Xero's value.
      </p>
      <ul v-if="missedPreview.differences.length" class="small" style="max-height: 280px; overflow: auto; margin: 0 0 8px; padding-left: 0; list-style: none">
        <li v-for="c in missedPreview.differences" :key="c.customer_id" style="margin-bottom: 6px">
          <strong>{{ c.name }}</strong>
          <label v-for="ch in c.changes" :key="ch.field" class="checkbox" style="margin: 2px 0 0 4px">
            <input type="checkbox" :checked="missedPicked.has(missedKey(c, ch))" @change="toggleMissed(missedKey(c, ch))" />
            <span>{{ ch.field }}: <span class="muted">{{ ch.mc2 || '(blank)' }}</span> → {{ ch.xero }}</span>
          </label>
        </li>
      </ul>
      <div class="row">
        <button
          class="small primary" :disabled="checkingMissed || !missedPicked.size"
          @click="checkMissedChanges(true)"
        >{{ checkingMissed ? 'Pulling…' : `Pull ${missedPicked.size} into MC2` }}</button>
        <button class="small" :disabled="checkingMissed" @click="missedPreview = null">Close</button>
      </div>
    </div>

    <p v-if="xeroTidyResult" class="small" style="color: #4ade80; margin: 8px 0 0">
      Updated Xero — filled {{ xeroTidyResult.primary_people_filled }} primary person(s), formatted
      {{ xeroTidyResult.phones_formatted }} phone(s).
    </p>
  </div>
</template>
