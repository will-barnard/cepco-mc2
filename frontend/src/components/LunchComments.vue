<script setup>
/**
 * Friday Lunch comments (migrations 097-098). One short, anonymous comment
 * per person ("no Chinese, no Mexican"), made as the first step of the
 * suggestions phase and shown to everyone through suggestions, review and
 * voting to steer what gets suggested and picked.
 *
 * `step` mode is that first step: write a comment or choose "no
 * comments", either of which emits `done` so the page moves the person on
 * to suggesting. Otherwise it's the read-only list (admins can still remove
 * one). In a runoff the comments come from its parent round, so that's the
 * round id writes go to.
 */
import { ref, computed, watch } from 'vue';
import api from '../api';
import { useAuth } from '../stores';

const props = defineProps({
  state: { type: Object, required: true },
  step: { type: Boolean, default: false },
});
const emit = defineEmits(['update', 'done']);
const auth = useAuth();

const comments = computed(() => props.state.comments || []);
const myComment = computed(() => props.state.my_comment); // null | { comment_text: string|null }
const commentRoundId = computed(() => props.state.round.parent_round_id || props.state.round.id);

const draft = ref('');
watch(() => myComment.value?.comment_text, (t) => { draft.value = t || ''; }, { immediate: true });

const busy = ref(false);
const error = ref('');
async function run(fn, { confirmText, done = false } = {}) {
  if (confirmText && !confirm(confirmText)) return;
  error.value = '';
  busy.value = true;
  try {
    const next = await fn();
    // In a runoff the response is the parent round's state; the page only
    // needs the refreshed list, so splice that into the runoff's state.
    emit('update', next.round.id === props.state.round.id
      ? next
      : { ...props.state, comments: next.comments, my_comment: next.my_comment });
    if (done) emit('done');
  } catch (err) {
    error.value = err.message;
  } finally {
    busy.value = false;
  }
}
const base = computed(() => `/lunch/rounds/${commentRoundId.value}`);
const save = () => run(() => api.put(`${base.value}/comment`, { text: draft.value }), { done: true });
const noComments = () => run(() => api.put(`${base.value}/comment`, { none: true }), { done: true });
const removeOther = (r) => run(
  () => api.del(`${base.value}/comments/${r.id}`),
  { confirmText: `Remove the comment “${r.comment_text}”?` },
);
</script>

<template>
  <div v-if="step || comments.length" class="lunch-comments">
    <template v-if="step">
      <h3>First, any comments?</h3>
      <p class="muted small" style="margin-top: 0">
        Anything people should keep in mind when suggesting and voting, like “no Mexican this week”
        or “somewhere with vegetarian options”. One each, and anonymous.
      </p>
      <div v-if="error" class="alert" style="margin-bottom: 10px">{{ error }}</div>
      <form class="row nowrap" style="margin-bottom: 8px" @submit.prevent="save">
        <input v-model="draft" maxlength="200" placeholder="Your comment…" autocomplete="off" />
        <button class="primary" type="submit" :disabled="busy || !draft.trim()">
          {{ myComment?.comment_text ? 'Update and continue' : 'Add and continue' }}
        </button>
      </form>
      <button class="small" type="button" :disabled="busy" @click="noComments">
        {{ myComment?.comment_text ? 'Remove mine and continue' : 'No comments, continue' }}
      </button>
      <h3 v-if="comments.length" style="margin-top: 16px">Comments so far</h3>
    </template>
    <template v-else>
      <h3>Comments</h3>
      <div v-if="error" class="alert" style="margin-bottom: 10px">{{ error }}</div>
    </template>

    <ul v-if="comments.length" class="lunch-comment-list">
      <li v-for="r in comments" :key="r.id" class="row nowrap">
        <span>{{ r.comment_text }}</span>
        <span v-if="r.mine" class="tag">yours</span>
        <span class="spacer" />
        <button v-if="auth.isAdmin && !r.mine" class="small" :disabled="busy" @click="removeOther(r)">Remove</button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.lunch-comments { margin-bottom: 18px; }
.lunch-comments h3 { font-size: 14px; margin: 0 0 8px; }
.lunch-comment-list { list-style: none; margin: 0; padding: 0; }
.lunch-comment-list li { padding: 6px 0; border-bottom: 1px solid var(--border); }
.lunch-comment-list li:last-child { border-bottom: none; }
</style>
