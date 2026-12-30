import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { createPinia, setActivePinia } from 'pinia';
import { shallowRef } from 'vue';
import { createServer } from 'vite';

const webRoot = fileURLToPath(new URL('../../../', import.meta.url));
const viewSource = await readFile(new URL('../DingtalkAuthView.vue', import.meta.url), 'utf8');

const stubs = new Map([
  [
    'vue-router',
    'export const useRoute = () => ({ query: {} }); export const useRouter = () => ({ replace: async () => {} });',
  ],
  [
    '../stores/auth',
    'export function useAuthStore() { return { hydrateUser: async () => ({ ok: false, status: "error", userId: null }) }; }',
  ],
  ['../composables/useIsMobile', 'export const useIsMobile = () => ({ value: false });'],
  [
    '../api/dingtalk-client',
    `export async function getQrcode() { throw new Error('controller test must inject getQrcode'); }
     export async function pollStatus() { throw new Error('controller test must inject pollStatus'); }
     export async function getUserByUserId() {
       globalThis.__authCalls.getUserByUserId += 1;
       if (globalThis.__authError) throw globalThis.__authError;
       return globalThis.__authResponse;
     }`,
  ],
  [
    '../api/request',
    `export class ApiError extends Error {
       constructor(message, status, code) {
         super(message);
         this.status = status;
         this.code = code;
       }
     }
     globalThis.__StubApiError = ApiError;
     export function getErrorMessage(error, fallback) {
       return error instanceof Error ? error.message : fallback;
     }
     export function setTokenExpiredHandler(handler) { globalThis.__authExpiredHandler = handler; }
     export function setAuthRequestGate() {}
     export function clearAuthToken() {}
     export function setAuthToken() {}`,
  ],
  [
    '../router',
    `export default {
       currentRoute: { value: { fullPath: '/' } },
       push(route) { globalThis.__authRoutes.push(route); },
     };`,
  ],
  [
    '../utils/cache',
    `export function clearSessionCache() {}
     export function getLocalStorage(key) { return globalThis.__authStorage.get(key) ?? null; }
     export function removeLocalStorage(key) { globalThis.__authStorage.delete(key); }
     export function setLocalStorage(key, value) { globalThis.__authStorage.set(key, value); }`,
  ],
  ['pinia', 'export const defineStore = (_name, setup) => setup;'],
]);

const stubPlugin = {
  name: 'dingtalk-auth-test-stubs',
  enforce: 'pre',
  resolveId(source) {
    return stubs.has(source) ? `\0dingtalk-stub:${source}` : undefined;
  },
  load(id) {
    if (!id.startsWith('\0dingtalk-stub:')) {
      return undefined;
    }
    return { code: stubs.get(id.slice('\0dingtalk-stub:'.length)), loader: 'ts' };
  },
};

const server = await createServer({
  root: webRoot,
  configFile: false,
  logLevel: 'silent',
  plugins: [stubPlugin, vue()],
  server: { middlewareMode: true },
  appType: 'custom',
});

const viewModule = await server.ssrLoadModule('/src/views/DingtalkAuthView.vue');
const authModule = await server.ssrLoadModule('/src/stores/auth.ts');
const createQrLoginController = viewModule.createQrLoginController;
const useAuthStore = authModule.useAuthStore;

after(async () => {
  await server.close();
});

function createClock(t) {
  const timers = new Map();
  let nextId = 0;
  t.mock.method(globalThis, 'setTimeout', (callback) => {
    const id = ++nextId;
    timers.set(id, callback);
    return id;
  });
  t.mock.method(globalThis, 'clearTimeout', (id) => {
    timers.delete(id);
  });
  return {
    tick() {
      const callbacks = [...timers.values()];
      timers.clear();
      for (const callback of callbacks) {
        callback();
      }
    },
    count() {
      return timers.size;
    },
  };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

function createHarness(t, options = {}) {
  const clock = createClock(t);
  const pollQueue = [];
  const hydrateQueue = [];
  const calls = {
    getQrcode: 0,
    pollTaskIds: [],
    hydrateUserIds: [],
    routes: [],
  };
  const controller = createQrLoginController({
    route: { query: options.query ?? { redirect: '/week-board' } },
    router: {
      replace: async (path) => {
        calls.routes.push(path);
      },
    },
    authStore: {
      hydrateUser: async (userId) => {
        calls.hydrateUserIds.push(userId);
        const next = hydrateQueue.shift();
        if (next instanceof Error) throw next;
        return typeof next === 'function' ? next(userId) : next;
      },
    },
    isMobile: shallowRef(false),
    getQrcode: async () => {
      calls.getQrcode += 1;
      return { taskId: 'task-1', qrcode: 'qr-image', loginState: 'qrcode' };
    },
    pollStatus: async (taskId) => {
      calls.pollTaskIds.push(taskId);
      const next = pollQueue.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    getErrorMessage: (error, fallback) => (error instanceof Error ? error.message : fallback),
  });
  return { controller, calls, clock, pollQueue, hydrateQueue };
}

test('等待态不猜测已扫码；只有后端明确 scanned 才显示已扫码', async (t) => {
  const { controller, calls, clock, pollQueue } = createHarness(t);
  await controller.start();

  assert.equal(controller.status.value, 'waiting');
  assert.equal(controller.statusLabel.value, '等待扫码');
  assert.equal(controller.showQr.value, true);
  assert.equal(controller.showOverlay.value, false);
  assert.equal(controller.isPrimaryDisabled.value, false);
  assert.equal(calls.hydrateUserIds.length, 0);

  pollQueue.push({ status: 'scanned' });
  clock.tick();
  await flush();
  assert.equal(controller.status.value, 'scanned');
  assert.equal(controller.statusLabel.value, '已扫码');
  assert.equal(controller.showOverlay.value, false);
  assert.equal(calls.hydrateUserIds.length, 0);
  assert.equal(calls.routes.length, 0);

  pollQueue.push({ status: 'waiting' });
  clock.tick();
  await flush();
  assert.equal(controller.status.value, 'waiting');
  assert.notEqual(controller.statusLabel.value, '已扫码');
});

test('确认 processing 后锁定二维码和刷新，网络中断也重试同一个 taskId', async (t) => {
  const { controller, calls, clock, pollQueue, hydrateQueue } = createHarness(t);
  await controller.start();

  pollQueue.push({ status: 'processing' });
  clock.tick();
  await flush();

  assert.equal(controller.status.value, 'processing');
  assert.equal(controller.qrcode.value, '');
  assert.equal(controller.showQr.value, false);
  assert.equal(controller.showOverlay.value, true);
  assert.equal(controller.isPrimaryDisabled.value, true);
  assert.equal(controller.primaryLabel.value, '处理中...');

  await controller.handlePrimaryAction();
  assert.equal(calls.getQrcode, 1);
  assert.equal(calls.pollTaskIds.length, 1);

  pollQueue.push(new Error('network down'));
  clock.tick();
  await flush();

  assert.equal(controller.status.value, 'error');
  assert.equal(controller.retryTarget.value, 'poll');
  assert.equal(controller.showOverlay.value, true);
  assert.equal(controller.isPrimaryDisabled.value, false);
  assert.equal(controller.primaryLabel.value, '重试查询');
  assert.equal(calls.getQrcode, 1);
  assert.equal(calls.routes.length, 0);

  pollQueue.push({ status: 'success', userId: 'user-approved' });
  hydrateQueue.push({ ok: true, status: 'logged_in', userId: 'user-approved' });
  await controller.handlePrimaryAction();

  assert.deepEqual(calls.pollTaskIds, ['task-1', 'task-1', 'task-1']);
  assert.deepEqual(calls.hydrateUserIds, ['user-approved']);
  assert.deepEqual(calls.routes, ['/week-board']);
  assert.equal(calls.getQrcode, 1);
});

test('success 后先确认用户；hydrate 网络失败重试同一 approved 用户且不提前跳转', async (t) => {
  const { controller, calls, clock, pollQueue, hydrateQueue } = createHarness(t);
  let resolveHydrate;
  const pendingHydrate = new Promise((resolve) => {
    resolveHydrate = resolve;
  });
  await controller.start();

  pollQueue.push({ status: 'success', userId: 'user-approved' });
  hydrateQueue.push(() => pendingHydrate);
  clock.tick();
  await flush();

  assert.equal(controller.status.value, 'hydrating');
  assert.equal(controller.showOverlay.value, true);
  assert.equal(controller.showQr.value, false);
  assert.equal(controller.isPrimaryDisabled.value, true);
  assert.deepEqual(calls.routes, []);

  resolveHydrate({ ok: false, status: 'error', userId: 'user-approved' });
  await flush();
  assert.equal(controller.status.value, 'error');
  assert.equal(controller.retryTarget.value, 'hydrate');
  assert.equal(controller.showOverlay.value, true);
  assert.equal(controller.isPrimaryDisabled.value, false);
  assert.equal(controller.primaryLabel.value, '重试确认');
  assert.deepEqual(calls.routes, []);

  hydrateQueue.push({ ok: true, status: 'logged_in', userId: 'user-approved' });
  await controller.handlePrimaryAction();
  assert.deepEqual(calls.hydrateUserIds, ['user-approved', 'user-approved']);
  assert.equal(calls.getQrcode, 1);
  assert.deepEqual(calls.routes, ['/week-board']);
});

test('超时、后端错误、停用是三种不同的终态，停用不重试二维码也不跳转', async (t) => {
  const timeout = createHarness(t);
  await timeout.controller.start();
  timeout.pollQueue.push({ status: 'timeout' });
  timeout.clock.tick();
  await flush();
  assert.equal(timeout.controller.status.value, 'timeout');
  assert.equal(timeout.controller.statusLabel.value, '已过期');
  assert.match(timeout.controller.emptyStateText.value, /过期/);
  assert.equal(timeout.controller.isPrimaryDisabled.value, false);
  assert.equal(timeout.controller.primaryLabel.value, '刷新二维码');
  assert.equal(timeout.clock.count(), 0);
  assert.deepEqual(timeout.calls.hydrateUserIds, []);
  assert.deepEqual(timeout.calls.routes, []);

  const backendError = createHarness(t);
  await backendError.controller.start();
  backendError.pollQueue.push({ status: 'error' });
  backendError.clock.tick();
  await flush();
  assert.equal(backendError.controller.status.value, 'error');
  assert.equal(backendError.controller.statusLabel.value, '异常');
  assert.match(backendError.controller.emptyStateText.value, /失败/);
  assert.equal(backendError.controller.showOverlay.value, false);
  assert.equal(backendError.calls.routes.length, 0);

  const disabled = createHarness(t);
  await disabled.controller.start();
  disabled.pollQueue.push({ status: 'disabled' });
  disabled.clock.tick();
  await flush();
  assert.equal(disabled.controller.status.value, 'disabled');
  assert.equal(disabled.controller.statusLabel.value, '已停用');
  assert.match(disabled.controller.emptyStateText.value, /账号已停用/);
  assert.equal(disabled.controller.isPrimaryDisabled.value, true);
  assert.equal(disabled.controller.primaryLabel.value, '账号已停用');
  assert.equal(disabled.clock.count(), 0);
  await disabled.controller.handlePrimaryAction();
  assert.equal(disabled.calls.getQrcode, 1);
  assert.deepEqual(disabled.calls.hydrateUserIds, []);
  assert.deepEqual(disabled.calls.routes, []);
});

test('停用恢复路径直接显示停用且不获取新二维码', async (t) => {
  const { controller, calls } = createHarness(t, { query: { reason: 'disabled' } });
  await controller.start();
  assert.equal(controller.status.value, 'disabled');
  assert.equal(controller.statusLabel.value, '已停用');
  assert.equal(controller.isPrimaryDisabled.value, true);
  assert.equal(calls.getQrcode, 0);
  assert.equal(calls.routes.length, 0);
});

test('模板只在实际确认处理时替换二维码为不可保存占位并显示居中白色蒙层', () => {
  assert.match(viewSource, /<img v-if="showQr" :src=/);
  assert.match(viewSource, /<template v-else-if="showOverlay">/);
  assert.match(viewSource, /class="login-card__overlay"/);
  assert.match(viewSource, /:disabled="isPrimaryDisabled"/);
  assert.match(viewSource, /background:\s*rgba\(255, 255, 255, 0\.84\)/);
  assert.match(viewSource, /position:\s*absolute;\s*\n\s*inset:\s*0;/);
  assert.match(viewSource, /align-items:\s*center/);
  assert.match(viewSource, /justify-content:\s*center/);
  assert.doesNotMatch(viewSource, /setInterval\(/);
});

test('账号停用恢复时清空会话并带 disabled 原因回登录页，二维码路径也返回 disabled', async () => {
  setActivePinia(createPinia());
  globalThis.__authRoutes = [];
  globalThis.__authStorage = new Map([['userId', 'user-1']]);
  globalThis.__authCalls = { getUserByUserId: 0 };
  globalThis.__authError = new globalThis.__StubApiError('账号已停用，请联系管理员。', 403, 'ACCOUNT_DISABLED');

  const store = useAuthStore();
  assert.equal(await store.restoreAuth(), false);
  assert.equal(globalThis.__authRoutes[0].query.reason, 'disabled');
  assert.equal(globalThis.__authRoutes[0].query.redirect, '/');
  assert.equal(globalThis.__authStorage.has('userId'), false);
  assert.equal(store.isAuthenticated, false);
  assert.equal(store.restoreError, '');

  globalThis.__authRoutes = [];
  globalThis.__authStorage = new Map([['userId', 'user-1']]);
  const direct = await store.hydrateUser('user-1');
  assert.deepEqual(direct, { ok: false, status: 'disabled', userId: 'user-1' });
  assert.equal(globalThis.__authRoutes.length, 0);
  assert.equal(globalThis.__authStorage.has('userId'), false);
  globalThis.__authError = null;
});
