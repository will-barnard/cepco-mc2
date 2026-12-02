<script setup>
/**
 * Settings -> Parts / Supplies vendors. The `vendors` table (migration 001)
 * had no editor at all until now -- rows only came from the CSV import and
 * seed, which is why "Other…" free text (migration 025) carried so much.
 *
 * Rename, reorder (the order vendor boxes appear on Parts / Supplies and in
 * every vendor picker), hide/unhide, add. No delete on purpose: the FK is
 * ON DELETE SET NULL, so deleting would strip the vendor off every order
 * that ever used it. Hiding takes it out of the pickers while existing
 * orders keep its name.
 *
 * Adding a vendor whose name matches orders filed under "Other…" moves those
 * orders under it (routes/parts.js POST /vendors) -- the notice says how many.
 *
 * Merge: collapses one vendor into another to cut down the number of boxes
 * on Parts / Supplies. All of the source's orders (open and archived) move
 * to the target, then the source is deleted. "Other…" names get the same
 * treatment in their own table below -- they're boxes on the board too.
 */
import { ref, computed, onMounted } from 'vue';
import api from '../api';

const vendors = ref([]);
const newName = ref('');
const error = ref('');
const notice = ref('');

const others = ref([]);

const active = computed(() => vendors.value.filter((v) => v.active));
const hidden = computed(() => vendors.value.filter((v) => !v.active));

async function load() {
  [vendors.value, others.value] = await Promise.all([
    api.get('/parts/vendors', { all: 'true' }),
    api.get('/parts/vendors/other'),
  ]);
}

// --- merge ------------------------------------------------------------------
// One row at a time: `mergingKey` is `id:<vendor id>` or `other:<name>`, and
// `mergeInto` the picked target. Targets are active vendors only -- merging
// into a hidden one would make the orders vanish from every picker.
const mergingKey = ref(null);
const mergeInto = ref('');

function startMerge(key) {
  mergingKey.value = mergingKey.value === key ? null : key;
  mergeInto.value = '';
}

function mergeTargets(exceptId = null) {
  return active.value.filter((v) => v.id !== exceptId);
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function mergedNotice(r) {
  notice.value = `Merged ${r.from} into ${r.into} — moved ${plural(r.moved_orders, 'order')}`
    + ` (${r.moved_open} open).`;
}

function mergeVendor(v) {
  const into = vendors.value.find((x) => x.id === Number(mergeInto.value));
  if (!into) return;
  if (!confirm(`Merge "${v.name}" into "${into.name}"?\n\n`
    + `Every order filed under ${v.name} moves to ${into.name}, and ${v.name} is removed. `
    + 'This can\'t be undone.')) return;
  run(async () => {
    const r = await api.post(`/parts/vendors/${v.id}/merge`, { into_id: into.id });
    mergingKey.value = null;
    await load();
    mergedNotice(r);
  });
}

function mergeOther(o) {
  const into = vendors.value.find((x) => x.id === Number(mergeInto.value));
  if (!into) return;
  run(async () => {
    const r = await api.post('/parts/vendors/merge-other', { name: o.name, into_id: into.id });
    mergingKey.value = null;
    await load();
    mergedNotice(r);
  });
}

async function run(fn) {
  error.value = '';
  notice.value = '';
  try {
    await fn();
  } catch (err) {
    error.value = err.message;
    await load(); // put a rejected rename back the way it was
  }
}

function rename(v, value) {
  const name = value.trim();
  if (!name || name === v.name) return;
  run(async () => {
    await api.patch(`/parts/vendors/${v.id}`, { name });
    await load();
  });
}

// Renumbers the whole active list in steps of 10 and saves only the rows
// whose number changed -- a handful of vendors, so a few small PATCHes.
function move(i, dir) {
  run(async () => {
    const list = [...active.value];
    [list[i], list[i + dir]] = [list[i + dir], list[i]];
    const changes = list
      .map((v, idx) => ({ v, sort: (idx + 1) * 10 }))
      .filter(({ v, sort }) => v.sort_order !== sort);
    await Promise.all(changes.map(({ v, sort }) => api.patch(`/parts/vendors/${v.id}`, { sort_order: sort })));
    await load();
  });
}

function setActive(v, value) {
  run(async () => {
    await api.patch(`/parts/vendors/${v.id}`, { active: value });
    await load();
  });
}

function add() {
  const name = newName.value.trim();
  if (!name) return;
  run(async () => {
    const created = await api.post('/parts/vendors', { name });
    newName.value = '';
    if (created.moved_orders) {
      notice.value = `Moved ${created.moved_orders} existing "Other…" order${created.moved_orders === 1 ? '' : 's'} under ${created.name}.`;
    }
    await load();
  });
}

onMounted(load);
</script>

<template>
  <div class="card">
    <h2>Parts / Supplies vendors</h2>
    <p class="muted small" style="margin-top: -6px">
      Order here is the order vendor boxes show on Parts / Supplies and in the vendor pickers.
      Hiding a vendor takes it out of the pickers; orders already filed under it keep its name.
    </p>

    <div v-if="error" class="alert" style="margin-bottom: 12px">{{ error }}</div>
    <div v-if="notice" class="alert ok" style="margin-bottom: 12px">{{ notice }}</div>

    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Name</th><th>Open orders</th><th>Order</th><th>State</th><th /></tr>
        </thead>
        <tbody>
          <template v-for="(v, i) in active" :key="v.id">
          <tr>
            <td>
              <input :value="v.name" style="min-width: 200px" @change="rename(v, $event.target.value)" />
            </td>
            <td class="small">{{ v.open_orders || '—' }}</td>
            <td class="nowrap">
              <button class="small" :disabled="i === 0" @click="move(i, -1)">↑</button>
              <button class="small" :disabled="i === active.length - 1" @click="move(i, 1)">↓</button>
            </td>
            <td><span class="pill green">Active</span></td>
            <td class="right nowrap">
              <button class="small" @click="startMerge(`id:${v.id}`)">Merge…</button>
              <button class="small" style="margin-left: 6px" @click="setActive(v, false)">Hide</button>
            </td>
          </tr>
          <tr v-if="mergingKey === `id:${v.id}`" class="merging">
            <td colspan="5">
              <form class="row" @submit.prevent="mergeVendor(v)">
                <span class="small">Merge <strong>{{ v.name }}</strong> into</span>
                <select v-model="mergeInto" required style="max-width: 240px">
                  <option value="" disabled>Pick a vendor…</option>
                  <option v-for="t in mergeTargets(v.id)" :key="t.id" :value="t.id">{{ t.name }}</option>
                </select>
                <button class="primary small" type="submit" :disabled="!mergeInto">Merge</button>
                <button class="small" type="button" @click="mergingKey = null">Cancel</button>
              </form>
              <p class="muted small" style="margin: 6px 0 0">
                Moves {{ plural(v.open_orders || 0, 'open order') }} (and any archived history)
                to the vendor you pick, then removes {{ v.name }}.
              </p>
            </td>
          </tr>
          </template>
          <template v-for="v in hidden" :key="v.id">
          <tr class="muted">
            <td>
              <input :value="v.name" style="min-width: 200px" @change="rename(v, $event.target.value)" />
            </td>
            <td class="small">{{ v.open_orders || '—' }}</td>
            <td />
            <td><span class="pill slate">Hidden</span></td>
            <td class="right nowrap">
              <button class="small" @click="startMerge(`id:${v.id}`)">Merge…</button>
              <button class="small" style="margin-left: 6px" @click="setActive(v, true)">Unhide</button>
            </td>
          </tr>
          <tr v-if="mergingKey === `id:${v.id}`" class="merging">
            <td colspan="5">
              <form class="row" @submit.prevent="mergeVendor(v)">
                <span class="small">Merge <strong>{{ v.name }}</strong> into</span>
                <select v-model="mergeInto" required style="max-width: 240px">
                  <option value="" disabled>Pick a vendor…</option>
                  <option v-for="t in mergeTargets(v.id)" :key="t.id" :value="t.id">{{ t.name }}</option>
                </select>
                <button class="primary small" type="submit" :disabled="!mergeInto">Merge</button>
                <button class="small" type="button" @click="mergingKey = null">Cancel</button>
              </form>
              <p class="muted small" style="margin: 6px 0 0">
                Moves {{ plural(v.open_orders || 0, 'open order') }} (and any archived history)
                to the vendor you pick, then removes {{ v.name }}.
              </p>
            </td>
          </tr>
          </template>
          <tr v-if="!vendors.length">
            <td colspan="5" class="muted small">No vendors yet.</td>
          </tr>
        </tbody>
      </table>
    </div>

    <form class="row" style="margin-top: 12px" @submit.prevent="add">
      <input v-model="newName" placeholder="New vendor name" style="max-width: 280px" />
      <button type="submit" :disabled="!newName.trim()">Add</button>
    </form>

    <template v-if="others.length">
      <h3 style="margin: 20px 0 4px">"Other…" names</h3>
      <p class="muted small" style="margin-top: 0">
        Typed-in vendor names. Each is its own box on Parts / Supplies — file them under a real
        vendor to fold them in, or add a vendor above with the same name to promote one.
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Name</th><th>Open orders</th><th>All orders</th><th /></tr>
          </thead>
          <tbody>
            <template v-for="o in others" :key="o.name">
              <tr>
                <td>{{ o.name }}</td>
                <td class="small">{{ o.open_orders || '—' }}</td>
                <td class="small">{{ o.orders }}</td>
                <td class="right">
                  <button class="small" @click="startMerge(`other:${o.name}`)">File under…</button>
                </td>
              </tr>
              <tr v-if="mergingKey === `other:${o.name}`" class="merging">
                <td colspan="4">
                  <form class="row" @submit.prevent="mergeOther(o)">
                    <span class="small">File <strong>{{ o.name }}</strong> orders under</span>
                    <select v-model="mergeInto" required style="max-width: 240px">
                      <option value="" disabled>Pick a vendor…</option>
                      <option v-for="t in mergeTargets()" :key="t.id" :value="t.id">{{ t.name }}</option>
                    </select>
                    <button class="primary small" type="submit" :disabled="!mergeInto">Move</button>
                    <button class="small" type="button" @click="mergingKey = null">Cancel</button>
                  </form>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>

<style scoped>
tr.merging > td { background: var(--surface-2); }
</style>
