<script setup>
/**
 * The vendor picker every parts-order form uses (board, edit form, ticket
 * box, New Ticket). Vendors are grouped under their category, each category
 * also offering "<category> — vendor TBD"; uncategorized vendors follow,
 * then "Other…" (free text, which the parent shows a name field for).
 * v-model is the string format in partsVendors.js.
 *
 * `current` (an order row) keeps an order's hidden vendor selectable, so
 * saving an unrelated field doesn't silently drop it.
 */
import { ref, computed, onMounted } from 'vue';
import { loadVendorLists, OTHER } from '../partsVendors';

const model = defineModel({ type: [String, Number], default: '' });
const props = defineProps({ current: { type: Object, default: null } });

const vendors = ref([]);
const categories = ref([]);

onMounted(async () => {
  ({ vendors: vendors.value, categories: categories.value } = await loadVendorLists());
});

const groups = computed(() => categories.value.map((c) => ({
  c, vendors: vendors.value.filter((v) => v.category_id === c.id),
})));
const loose = computed(() => vendors.value.filter((v) => !v.category_id));
const hiddenCurrent = computed(() => {
  const o = props.current;
  return o?.vendor_id && !vendors.value.some((v) => v.id === o.vendor_id) ? o : null;
});
</script>

<template>
  <select v-model="model">
    <option value="">— none —</option>
    <optgroup v-for="g in groups" :key="g.c.id" :label="g.c.name">
      <option :value="`c:${g.c.id}`">{{ g.c.name }} — vendor TBD</option>
      <option v-for="v in g.vendors" :key="v.id" :value="`v:${v.id}`">{{ v.name }}</option>
    </optgroup>
    <!-- Before any categories exist this is just the flat list it always was. -->
    <optgroup v-if="groups.length && loose.length" label="No category">
      <option v-for="v in loose" :key="v.id" :value="`v:${v.id}`">{{ v.name }}</option>
    </optgroup>
    <template v-else>
      <option v-for="v in loose" :key="v.id" :value="`v:${v.id}`">{{ v.name }}</option>
    </template>
    <option v-if="hiddenCurrent" :value="`v:${hiddenCurrent.vendor_id}`">
      {{ hiddenCurrent.vendor_name }} (hidden)
    </option>
    <option :value="OTHER">Other…</option>
  </select>
</template>
