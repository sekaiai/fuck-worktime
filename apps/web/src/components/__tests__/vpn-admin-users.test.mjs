import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileScript, parse } from 'vue/compiler-sfc';

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('vite'))('esbuild');
const sfcPath = fileURLToPath(new URL('../VpnAdminUsers.vue', import.meta.url));
const { descriptor } = parse(fs.readFileSync(sfcPath, 'utf8'), { filename: sfcPath });
const compiled = compileScript(descriptor, { id: 'vpn-admin-users-test', inlineTemplate: false });

const bundle = await build({
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  stdin: {
    contents: compiled.content,
    resolveDir: path.dirname(sfcPath),
    sourcefile: 'VpnAdminUsers.vue.js',
    loader: 'ts',
  },
  plugins: [
    {
      name: 'vpn-admin-users-test-stubs',
      setup(build) {
        build.onResolve({ filter: /^vue$/ }, () => ({ path: 'vue', namespace: 'vpn-test-stub' }));
        build.onResolve({ filter: /\.vue$/ }, () => ({ path: 'confirm-dialog', namespace: 'vpn-test-stub' }));
        build.onResolve({ filter: /useToast$/ }, () => ({ path: 'toast', namespace: 'vpn-test-stub' }));
        build.onLoad({ filter: /.*/, namespace: 'vpn-test-stub' }, (args) => {
          if (args.path === 'vue') {
            return {
              contents: `
                export const defineComponent = (options) => options;
                export const shallowRef = (value) => ({ value });
                export const computed = (getter) => ({ get value() { return getter(); } });
                export const onMounted = () => {};
                export const onBeforeUnmount = () => {};
              `,
              loader: 'js',
            };
          }
          if (args.path === 'confirm-dialog') {
            return { contents: 'export default { name: "ConfirmDialog" };', loader: 'js' };
          }
          return {
            contents: `export const showToast = (message, type) => globalThis.__vpnToasts.push({ message, type });`,
            loader: 'js',
          };
        });
      },
    },
  ],
});
const component = (
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)
).default;

const originalFetch = globalThis.fetch;
const storage = new Map([['vpnAdminToken', 'vpn-admin-test-token']]);
globalThis.sessionStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
};

function createState() {
  globalThis.__vpnToasts = [];
  const emitted = [];
  return {
    emitted,
    state: component.setup({}, { expose: () => {}, emit: (...args) => emitted.push(args) }),
  };
}

function user(overrides = {}) {
  return {
    userId: 'user-1',
    nickname: '张三',
    department: '研发部',
    phone: '13800000000',
    status: 'logged_in',
    disabled: false,
    updatedAt: '2026-12-29T02:00:00.000Z',
    ...overrides,
  };
}

function mockApi(initialUsers) {
  let users = initialUsers;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ url, method, body: init.body });
    if (method === 'GET' && url === '/api/vpn-admin/users') {
      return Response.json(users);
    }
    if (method === 'PATCH' && url.startsWith('/api/vpn-admin/users/')) {
      const userId = decodeURIComponent(url.split('/').pop());
      const { action } = JSON.parse(init.body);
      users = users.map((entry) =>
        entry.userId === userId
          ? {
              ...entry,
              status: 'expired',
              disabled: action === 'disable' ? true : action === 'enable' ? false : entry.disabled,
            }
          : entry,
      );
      return Response.json({ ok: true });
    }
    if (method === 'DELETE' && url.startsWith('/api/vpn-admin/users/')) {
      const userId = decodeURIComponent(url.split('/').pop());
      users = users.filter((entry) => entry.userId !== userId);
      return Response.json({ ok: true });
    }
    return Response.json({ message: 'not found' }, { status: 404 });
  };
  return calls;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('删除必须确认并提示保留工时设置，成功后移除记录', async () => {
  const calls = mockApi([user()]);
  const { state } = createState();
  await state.refreshUsers();
  const target = state.users.value[0];

  state.requestAction(target, 'delete');
  assert.equal(state.pending.value.action, 'delete');
  assert.match(state.dialogTitle.value, /删除/);
  assert.match(state.dialogMessage.value, /保留工时设置/);
  assert.equal(calls.some((call) => call.method === 'DELETE'), false);

  await state.confirmAction();
  assert.equal(calls.some((call) => call.method === 'DELETE'), true);
  assert.deepEqual(state.users.value, []);
  assert.match(globalThis.__vpnToasts[0].message, /删除登录记录成功/);
});

test('停用需确认，停用后删除被禁止直到显式启用', async () => {
  const calls = mockApi([user()]);
  const { state } = createState();
  await state.refreshUsers();

  state.requestAction(state.users.value[0], 'disable');
  assert.equal(state.pending.value.action, 'disable');
  assert.match(state.dialogMessage.value, /启用前/);
  await state.confirmAction();
  assert.equal(state.users.value[0].disabled, true);
  assert.equal(calls.find((call) => call.method === 'PATCH').body, JSON.stringify({ action: 'disable' }));

  state.requestAction(state.users.value[0], 'delete');
  assert.equal(state.pending.value, null);
  state.pending.value = { user: state.users.value[0], action: 'delete' };
  await state.confirmAction();
  assert.equal(calls.some((call) => call.method === 'DELETE'), false);

  state.requestAction(state.users.value[0], 'enable');
  assert.equal(state.dialogTitle.value, '启用');
  await state.confirmAction();
  assert.equal(state.users.value[0].disabled, false);
  assert.equal(calls.filter((call) => call.method === 'PATCH').at(-1).body, JSON.stringify({ action: 'enable' }));

  state.requestAction(state.users.value[0], 'delete');
  assert.equal(state.pending.value.action, 'delete');
});

test('强制重登需确认，管理员失效会通知父页面', async () => {
  const calls = mockApi([user()]);
  const { state } = createState();
  await state.refreshUsers();

  state.requestAction(state.users.value[0], 'force_relogin');
  assert.equal(state.pending.value.action, 'force_relogin');
  assert.equal(state.dialogTitle.value, '强制重新登录');
  state.pending.value = null;
  await state.confirmAction();
  assert.equal(calls.some((call) => call.method === 'PATCH'), false);

  state.requestAction(state.users.value[0], 'force_relogin');
  await state.confirmAction();
  assert.equal(calls.find((call) => call.method === 'PATCH').body, JSON.stringify({ action: 'force_relogin' }));
  assert.equal(state.users.value[0].status, 'expired');

  globalThis.fetch = async () => Response.json({ message: '管理员口令错误' }, { status: 401 });
  const { state: nextState, emitted } = createState();
  await nextState.refreshUsers();
  assert.equal(emitted[0][0], 'authFailure');
  assert.equal(emitted[0][1].status, 401);
});

test('操作后列表刷新失败时不能继续对旧记录操作', async () => {
  mockApi([user()]);
  const { state } = createState();
  await state.refreshUsers();
  const calls = [];
  globalThis.fetch = async (_input, init) => {
    const method = init.method ?? 'GET';
    calls.push(method);
    return method === 'PATCH'
      ? Response.json({ ok: true })
      : Response.json({ message: '暂时不可用' }, { status: 503 });
  };

  state.requestAction(state.users.value[0], 'disable');
  await state.confirmAction();
  assert.match(state.listError.value, /暂时不可用/);
  state.requestAction(state.users.value[0], 'delete');
  assert.equal(state.pending.value, null);
  assert.deepEqual(calls, ['PATCH', 'GET']);
});
