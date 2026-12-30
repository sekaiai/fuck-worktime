<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowRef } from 'vue';

import { ApiError, getErrorMessage } from '../api/request';
import {
  deleteVpnAdminUser,
  getVpnAdminUsers,
  updateVpnAdminUser,
  type VpnAdminUser,
  type VpnAdminUserAction,
} from '../api/vpn-admin';
import { showToast } from '../composables/useToast';
import ConfirmDialog from './common/ConfirmDialog.vue';

type UserAction = VpnAdminUserAction | 'delete';

const emit = defineEmits<{ authFailure: [error: ApiError] }>();

const STATUS_LABELS: Record<VpnAdminUser['status'], string> = {
  logged_in: '已登录',
  expired: '已失效',
  refreshing: '刷新中',
};

const ACTION_LABELS: Record<UserAction, string> = {
  force_relogin: '强制重新登录',
  disable: '停用',
  enable: '启用',
  delete: '删除登录记录',
};

const ACTION_DETAILS: Record<UserAction, string> = {
  force_relogin: '当前会话将失效，用户需重新扫码登录。',
  disable: '当前会话将失效，启用前该用户不能登录。',
  enable: '恢复该用户的登录权限，用户需重新扫码登录。',
  delete: '仅删除登录记录，保留工时设置。用户可重新扫码登录。',
};

const controller = new AbortController();
const users = shallowRef<VpnAdminUser[]>([]);
const busy = shallowRef(false);
const listError = shallowRef('');
const actionError = shallowRef('');
const pending = shallowRef<{ user: VpnAdminUser; action: UserAction } | null>(null);
const blocked = computed(() => busy.value || !!listError.value);
const dialogTitle = computed(() => (pending.value ? ACTION_LABELS[pending.value.action] : ''));
const dialogMessage = computed(() => {
  if (!pending.value) return '';
  const { user, action } = pending.value;
  const name = user.nickname ? `${user.nickname}（${user.userId}）` : user.userId;
  return `确认对 ${name} 执行「${ACTION_LABELS[action]}」？${ACTION_DETAILS[action]}`;
});

function formatUpdatedAt(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { hour12: false });
}

function handleAuthFailure(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 401) return false;
  controller.abort();
  emit('authFailure', error);
  return true;
}

async function loadUsers(): Promise<void> {
  if (controller.signal.aborted) return;
  listError.value = '';
  try {
    const result = await getVpnAdminUsers(controller.signal);
    if (!controller.signal.aborted) users.value = result;
  } catch (error) {
    if (!controller.signal.aborted && !handleAuthFailure(error)) {
      listError.value = `获取用户列表失败：${getErrorMessage(error, '请稍后重试')}`;
    }
  }
}

async function refreshUsers(): Promise<void> {
  if (busy.value || pending.value) return;
  busy.value = true;
  actionError.value = '';
  try {
    await loadUsers();
  } finally {
    busy.value = false;
  }
}

function canAct(user: VpnAdminUser, action: UserAction): boolean {
  return (
    !blocked.value &&
    !controller.signal.aborted &&
    (user.disabled ? action === 'enable' : action !== 'enable')
  );
}

function requestAction(user: VpnAdminUser, action: UserAction): void {
  if (!pending.value && canAct(user, action)) pending.value = { user, action };
}

async function confirmAction(): Promise<void> {
  const target = pending.value;
  pending.value = null;
  if (!target) return;
  const { action } = target;
  const user = users.value.find((entry) => entry.userId === target.user.userId);
  if (!user || !canAct(user, action)) return;

  busy.value = true;
  actionError.value = '';
  try {
    if (action === 'delete') {
      await deleteVpnAdminUser(user.userId, controller.signal);
    } else {
      await updateVpnAdminUser(user.userId, action, controller.signal);
    }
    if (!controller.signal.aborted) showToast(`${ACTION_LABELS[action]}成功`, 'success');
  } catch (error) {
    if (!controller.signal.aborted && !handleAuthFailure(error)) {
      actionError.value = `${ACTION_LABELS[action]}失败：${getErrorMessage(error, '请稍后重试')}`;
    }
  } finally {
    await loadUsers();
    busy.value = false;
  }
}

onMounted(refreshUsers);
onBeforeUnmount(() => controller.abort());
</script>

<template>
  <section class="vpn-users" aria-labelledby="vpn-users-title">
    <header class="vpn-users__head">
      <div>
        <h2 id="vpn-users-title" class="vpn-users__title">用户管理</h2>
        <p class="vpn-users__muted">管理工时系统的登录记录。删除记录会保留工时设置。</p>
      </div>
      <button
        class="vpn-users__button"
        type="button"
        :disabled="busy || !!pending"
        @click="refreshUsers"
      >
        {{ busy ? '处理中…' : '刷新用户列表' }}
      </button>
    </header>

    <p v-if="actionError" class="vpn-users__error" role="alert">{{ actionError }}</p>
    <p v-if="listError" class="vpn-users__error" role="alert">{{ listError }}。请刷新列表后再操作。</p>
    <p v-if="busy && !users.length" class="vpn-users__muted" role="status">正在读取用户列表…</p>
    <p v-else-if="!users.length && !listError" class="vpn-users__muted">暂无用户登录记录。</p>
    <div v-if="users.length" class="vpn-users__scroll" tabindex="0" role="region" aria-label="用户列表">
      <table class="vpn-users__table" aria-labelledby="vpn-users-title">
        <thead>
          <tr>
            <th scope="col">用户</th>
            <th scope="col">部门</th>
            <th scope="col">手机号</th>
            <th scope="col">状态</th>
            <th scope="col">更新于</th>
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="user in users" :key="user.userId">
            <th scope="row">
              {{ user.nickname || user.userId }}
              <small v-if="user.nickname" class="vpn-users__id">{{ user.userId }}</small>
            </th>
            <td>{{ user.department || '—' }}</td>
            <td>{{ user.phone || '—' }}</td>
            <td>
              <span :class="`vpn-users__status--${user.status}`">{{ STATUS_LABELS[user.status] }}</span>
              <small v-if="user.disabled" class="vpn-users__disabled">已停用</small>
            </td>
            <td><time :datetime="user.updatedAt">{{ formatUpdatedAt(user.updatedAt) }}</time></td>
            <td>
              <div class="vpn-users__actions">
                <template v-if="user.disabled">
                  <button
                    class="vpn-users__button"
                    type="button"
                    :disabled="blocked || !!pending"
                    @click="requestAction(user, 'enable')"
                  >
                    启用
                  </button>
                  <span class="vpn-users__muted">须先启用才能删除</span>
                </template>
                <template v-else>
                  <button
                    class="vpn-users__button"
                    type="button"
                    :disabled="blocked || !!pending"
                    @click="requestAction(user, 'force_relogin')"
                  >
                    强制重新登录
                  </button>
                  <button
                    class="vpn-users__button"
                    type="button"
                    :disabled="blocked || !!pending"
                    @click="requestAction(user, 'disable')"
                  >
                    停用
                  </button>
                  <button
                    class="vpn-users__button vpn-users__button--danger"
                    type="button"
                    :disabled="blocked || !!pending"
                    @click="requestAction(user, 'delete')"
                  >
                    删除登录记录
                  </button>
                </template>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <ConfirmDialog
      :open="!!pending"
      :title="dialogTitle"
      :message="dialogMessage"
      :confirm-text="`确认${dialogTitle}`"
      :danger="pending?.action !== 'enable'"
      @confirm="confirmAction"
      @cancel="pending = null"
    />
  </section>
</template>

<style scoped>
.vpn-users {
  min-width: 0;
  display: grid;
  gap: 0.75rem;
  padding: 1rem 1.15rem;
  background: var(--color-bg-panel);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-soft);
}

.vpn-users__head,
.vpn-users__actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.vpn-users__head {
  justify-content: space-between;
}

.vpn-users__title {
  margin: 0 0 0.25rem;
  font-size: 0.96rem;
}

.vpn-users__muted,
.vpn-users__error {
  margin: 0;
  font-size: 0.8rem;
  color: var(--color-text-secondary);
}

.vpn-users__error,
.vpn-users__disabled,
.vpn-users__status--expired,
.vpn-users__button--danger {
  color: var(--color-danger);
}

.vpn-users__status--logged_in {
  color: var(--color-success);
}

.vpn-users__status--refreshing {
  color: var(--color-info);
}

.vpn-users__scroll {
  overflow-x: auto;
}

.vpn-users__table {
  width: 100%;
  min-width: 48rem;
  border-collapse: collapse;
  text-align: left;
  font-size: 0.8rem;
}

.vpn-users__table :is(th, td) {
  padding: 0.6rem 0.5rem;
  border-bottom: 1px solid var(--color-border);
}

.vpn-users__id,
.vpn-users__disabled {
  display: block;
  margin-top: 0.15rem;
}

.vpn-users__id {
  color: var(--color-text-secondary);
  overflow-wrap: anywhere;
  font-weight: normal;
}

.vpn-users__button {
  border: 1px solid var(--color-border);
  border-radius: 999px;
  padding: 0.3rem 0.65rem;
  background: var(--color-bg-panel);
  font: inherit;
  font-size: 0.75rem;
  white-space: nowrap;
  cursor: pointer;
}

.vpn-users__button:hover:not(:disabled) {
  border-color: currentColor;
}

.vpn-users__button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
