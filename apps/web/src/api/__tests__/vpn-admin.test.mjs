import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('vite'))('esbuild');

const bundle = await build({
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  stdin: {
    contents: `
      export * from './src/api/vpn-admin.ts';
      export { setAuthToken, setTokenExpiredHandler } from './src/api/request.ts';
    `,
    resolveDir: fileURLToPath(new URL('../../../', import.meta.url)),
    sourcefile: 'vpn-admin-test-entry.ts',
    loader: 'ts',
  },
});
const client = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const originalFetch = globalThis.fetch;
const storage = new Map();
globalThis.sessionStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: (key) => storage.delete(key),
};
client.setVpnAdminToken('vpn-admin-test-token');
client.setAuthToken('worktime-test-token');

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('用户列表直接读取数组并使用现有管理员口令', async () => {
  const users = [
    {
      userId: 'user-1',
      nickname: '张三',
      department: '研发部',
      phone: '13800000000',
      status: 'logged_in',
      disabled: false,
      updatedAt: '2026-12-29T02:00:00.000Z',
    },
  ];
  let captured;
  globalThis.fetch = async (input, init) => {
    captured = { input: String(input), init };
    return Response.json(users);
  };

  const result = await client.getVpnAdminUsers();

  assert.deepEqual(result, users);
  assert.equal(captured.input, '/api/vpn-admin/users');
  assert.equal(captured.init.method, undefined);
  assert.equal(new Headers(captured.init.headers).get('X-VPN-Admin-Token'), 'vpn-admin-test-token');
  assert.equal(new Headers(captured.init.headers).has('X-Gzdata-Token'), false);
});

test('PATCH 用户接口支持强制重登、停用和启用并编码 userId', async () => {
  for (const action of ['force_relogin', 'disable', 'enable']) {
    let captured;
    globalThis.fetch = async (input, init) => {
      captured = { input: String(input), init };
      return Response.json({ ok: true });
    };

    const result = await client.updateVpnAdminUser('user/a b', action);

    assert.deepEqual(result, { ok: true });
    assert.equal(captured.input, '/api/vpn-admin/users/user%2Fa%20b');
    assert.equal(captured.init.method, 'PATCH');
    assert.deepEqual(JSON.parse(captured.init.body), { action });
    assert.equal(new Headers(captured.init.headers).get('Content-Type'), 'application/json');
  }
});

test('DELETE 用户接口使用同路径并返回 ok', async () => {
  let captured;
  globalThis.fetch = async (input, init) => {
    captured = { input: String(input), init };
    return Response.json({ ok: true });
  };

  const result = await client.deleteVpnAdminUser('user-1');

  assert.deepEqual(result, { ok: true });
  assert.equal(captured.input, '/api/vpn-admin/users/user-1');
  assert.equal(captured.init.method, 'DELETE');
});

test('用户管理请求保留后端错误信息和 401 状态', async () => {
  let expiredCalls = 0;
  client.setTokenExpiredHandler(() => { expiredCalls += 1; });
  globalThis.fetch = async () => Response.json({ message: '已停用用户需先启用' }, { status: 409 });
  await assert.rejects(client.deleteVpnAdminUser('user-1'), {
    message: '已停用用户需先启用',
    status: 409,
  });

  globalThis.fetch = async () => Response.json({ message: '管理员口令错误' }, { status: 401 });
  await assert.rejects(client.getVpnAdminUsers(), { status: 401 });
  assert.equal(expiredCalls, 0);
});
