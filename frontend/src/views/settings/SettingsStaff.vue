<script setup>
import { ref, onMounted } from 'vue';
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

// --- employees -------------------------------------------------------------
const showNewEmployee = ref(false);
const employeeForm = ref({ name: '', email: '', password: '', role: 'junior', initials: '' });

// Admin-only password reset/overwrite for any staff account (including
// another admin's — requireAdmin at the route doesn't special-case the
// target's own role, so there's nothing extra to gate here). No current
// password needed, unlike AccountView.vue's self-service change — an admin
// resetting someone else's forgotten password can't know it. Only one
// row's form is open at a time.
const passwordResetFor = ref(null);
const passwordDraft = ref('');
const passwordConfirmDraft = ref('');

async function createEmployee() {
  error.value = '';
  try {
    await api.post('/employees', employeeForm.value);
    employeeForm.value = { name: '', email: '', password: '', role: 'junior', initials: '' };
    showNewEmployee.value = false;
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

async function toggleEmployee(emp) {
  error.value = '';
  try {
    await api.patch(`/employees/${emp.id}`, { active: !emp.active });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

// Admin-only inline edits for the attributes an account is defined by
// (name, role, initials) — everything else about "who this person is" in
// the app. Each is a no-op if unchanged, mirroring the rename() pattern
// above for settings values. The server still enforces the guardrails
// (e.g. an admin can't demote/deactivate themselves — see routes/employees.js);
// that comes back through the same error banner as everything else here.
async function updateEmployeeField(emp, field, value) {
  error.value = '';
  notice.value = '';
  try {
    await api.patch(`/employees/${emp.id}`, { [field]: value });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

async function updateEmployeeName(emp, value) {
  const name = value.trim();
  if (!name || name === emp.name) return;
  await updateEmployeeField(emp, 'name', name);
}

async function updateEmployeeInitials(emp, value) {
  const initials = value.trim();
  if (initials === (emp.initials || '')) return;
  await updateEmployeeField(emp, 'initials', initials || null);
}

async function updateEmployeeRole(emp, value) {
  if (value === emp.role) return;
  await updateEmployeeField(emp, 'role', value);
}

function startPasswordReset(emp) {
  error.value = '';
  notice.value = '';
  passwordResetFor.value = emp.id;
  passwordDraft.value = '';
  passwordConfirmDraft.value = '';
}

function cancelPasswordReset() {
  passwordResetFor.value = null;
  passwordDraft.value = '';
  passwordConfirmDraft.value = '';
}

async function submitPasswordReset(emp) {
  error.value = '';
  notice.value = '';
  if (passwordDraft.value.length < 10) {
    error.value = 'New password must be at least 10 characters';
    return;
  }
  if (passwordDraft.value !== passwordConfirmDraft.value) {
    error.value = 'New password and confirmation do not match';
    return;
  }
  try {
    await api.patch(`/employees/${emp.id}`, { password: passwordDraft.value });
    notice.value = `Password reset for ${emp.name}. Give them the new password directly — `
      + `they weren't notified.`;
    cancelPasswordReset();
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

onMounted(refresh);
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1 style="margin-bottom: 4px">Staff accounts</h1>
        <p class="muted small" style="margin: 0">
          Everyone who can sign in to Mission Control, and what they can do.
        </p>
      </div>
      <button class="small" @click="showNewEmployee = !showNewEmployee">
        {{ showNewEmployee ? 'Cancel' : 'Add staff member' }}
      </button>
    </div>

    <div v-if="error" class="alert" style="margin-bottom: 16px">{{ error }}</div>
    <div v-if="notice" class="alert ok" style="margin-bottom: 16px">{{ notice }}</div>

    <div class="card">

      <form
        v-if="showNewEmployee" class="card tight" style="margin-bottom: 12px"
        @submit.prevent="createEmployee"
      >
        <div class="field-row">
          <div class="field">
            <label>Name *</label>
            <input v-model="employeeForm.name" required />
          </div>
          <div class="field">
            <label>Email *</label>
            <input v-model="employeeForm.email" type="email" required />
          </div>
          <div class="field">
            <label>Initials</label>
            <input v-model="employeeForm.initials" maxlength="6" placeholder="MB" />
          </div>
          <div class="field">
            <label>Role *</label>
            <select v-model="employeeForm.role">
              <option value="junior">Junior tech</option>
              <option value="senior">Senior tech</option>
              <option value="admin">Admin</option>
            </select>
          </div>
          <div class="field">
            <label>Password * (min 10 chars)</label>
            <input v-model="employeeForm.password" type="password" minlength="10" required />
          </div>
        </div>
        <button class="primary" type="submit">Create account</button>
      </form>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Name</th><th>Email</th><th>Role</th><th>Initials</th>
              <th title="Weekly chore rotation (A2) skips anyone checked here">Skip chores</th>
              <th title="Adds a view-only Parts/Supplies card to this person's Dashboard">
                Parts on dashboard
              </th>
              <th>State</th><th />
            </tr>
          </thead>
          <tbody>
            <template v-for="e in refData.employees" :key="e.id">
              <tr>
                <td>
                  <input
                    :value="e.name" style="min-width: 160px"
                    @change="updateEmployeeName(e, $event.target.value)"
                  />
                </td>
                <td class="small muted">{{ e.email }}</td>
                <td>
                  <select :value="e.role" style="min-width: 130px" @change="updateEmployeeRole(e, $event.target.value)">
                    <option value="junior">Junior tech</option>
                    <option value="senior">Senior tech</option>
                    <option value="admin">Admin</option>
                  </select>
                </td>
                <td>
                  <input
                    :value="e.initials || ''" maxlength="6" style="width: 70px" placeholder="—"
                    @change="updateEmployeeInitials(e, $event.target.value)"
                  />
                </td>
                <td>
                  <input
                    type="checkbox" :checked="e.excluded_from_chore_rotation"
                    @change="updateEmployeeField(e, 'excluded_from_chore_rotation', $event.target.checked)"
                  />
                </td>
                <td>
                  <input
                    type="checkbox" :checked="e.show_parts_on_dashboard"
                    @change="updateEmployeeField(e, 'show_parts_on_dashboard', $event.target.checked)"
                  />
                </td>
                <td>
                  <span :class="['pill', e.active ? 'green' : 'slate']">
                    {{ e.active ? 'Active' : 'Inactive' }}
                  </span>
                </td>
                <td class="right nowrap">
                  <button class="small" @click="startPasswordReset(e)">Reset password</button>
                  <button class="small" @click="toggleEmployee(e)">
                    {{ e.active ? 'Deactivate' : 'Reactivate' }}
                  </button>
                </td>
              </tr>
              <tr v-if="passwordResetFor === e.id">
                <td colspan="8">
                  <form class="card tight" @submit.prevent="submitPasswordReset(e)">
                    <p class="muted small" style="margin-top: 0">
                      Setting a new password for {{ e.name }}. This overwrites their current
                      password immediately and doesn't require knowing it.
                    </p>
                    <div class="field-row">
                      <div class="field" style="margin-bottom: 0">
                        <label>New password (min 10 chars)</label>
                        <input
                          v-model="passwordDraft" type="password" minlength="10"
                          autocomplete="new-password" required
                        />
                      </div>
                      <div class="field" style="margin-bottom: 0">
                        <label>Confirm password</label>
                        <input
                          v-model="passwordConfirmDraft" type="password" minlength="10"
                          autocomplete="new-password" required
                        />
                      </div>
                    </div>
                    <div class="row" style="margin-top: 10px">
                      <button class="primary small" type="submit">Save new password</button>
                      <button class="small" type="button" @click="cancelPasswordReset">Cancel</button>
                    </div>
                  </form>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
