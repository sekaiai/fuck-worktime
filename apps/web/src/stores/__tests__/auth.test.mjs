import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  plugins: [
    {
      name: 'auth-store-test-stubs',
      setup(buildContext) {
        const routes = [];
        const storage = new Map([['userId', 'user-1']]);
        let response;
        let error;
        let expiredHandler;
        const stubs = new Map([
          ['pinia', 'export const defineStore = (_name, setup) => setup;'],
          ['../router', `export default { currentRoute: { value: { fullPath: '/' } }, push: (route) => { globalThis.__authRoutes.push(route); } };`],
          ['../api/dingtalk-client', 'export async function getUserByUserId() { if (globalThis.__authError) throw globalThis.__authError; return globalThis.__authResponse; }'],
          ['../api/request', `export class ApiError extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } }
            export function setTokenExpiredHandler(handler) { globalThis.__authExpiredHandler = handler; }
            export function setAuthRequestGate() {}
            export function clearAuthToken() {}
            export function setAuthToken() {}`],
          ['../utils/cache', 'export function clearSessionCache() {} export function getLocalStorage(key) { return globalThis.__authStorage.get(key) ?? null; } export function removeLocalStorage(key) { globalThis.__authStorage.delete(key); } export function setLocalStorage(key, value) { globalThis.__authStorage.set(key, value); }'],
        ]);
        buildContext.onResolve({ filter: /.*/ }, (args) => stubs.has(args.path) ? { path: args.path, namespace: 'auth-store-test-stub' } : undefined);
        buildContext.onLoad({ filter: /.*/, namespace: 'auth-store-test-stub' }, (args) => ({ contents: stubs.get(args.path), loader: 'ts' }));
      },
    },
  ],
  stdin: {
    contents: "export { useAuthStore } from './src/stores/auth.ts';",
    resolveDir: new URL('../../../', import.meta.url).pathname,
    sourcefile: 'auth-store-test-entry.ts',
    loader: 'ts',
  },
});
const { useAuthStore } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

test('过期会话跳回扫码，不清空 userId 以外的数据，工作台未确认前不可访问', async () => {
  globalThis.__authRoutes = [];
  globalThis.__authStorage = new Map([['userId', 'user-1']]);
  globalThis.__authResponse = { data: { userId: 'user-1', token: null, status: 'expired' } };
  const store = useAuthStore();
  assert.equal(store.isAuthenticated.value, false);
  assert.equal(await store.restoreAuth(), false);
  assert.equal(globalThis.__authRoutes[0].query.reason, 'expired');
  assert.equal(globalThis.__authStorage.has('userId'), false);
  assert.equal(store.restoreError.value, '');
});

test('网络故障保留会话且允许重试，不跳登录也不循环请求', async () => {
  globalThis.__authRoutes = [];
  globalThis.__authStorage = new Map([['userId', 'user-1']]);
  globalThis.__authError = new Error('network down');
  const store = useAuthStore();
  assert.equal(await store.restoreAuth(), false);
  assert.match(store.restoreError.value, /重试/);
  assert.equal(globalThis.__authRoutes.length, 0);
  assert.equal(globalThis.__authStorage.get('userId'), 'user-1');
  globalThis.__authError = null;
});

test('确认有效会话后才进入工作台', async () => {
  globalThis.__authRoutes = [];
  globalThis.__authStorage = new Map([['userId', 'user-1']]);
  globalThis.__authResponse = { data: { userId: 'user-1', token: 'valid-token', status: 'logged_in' } };
  const store = useAuthStore();
  assert.equal(store.isAuthenticated.value, false);
  assert.equal(await store.restoreAuth(), true);
  assert.equal(store.isAuthenticated.value, true);
  assert.equal(globalThis.__authRoutes.length, 0);
});
