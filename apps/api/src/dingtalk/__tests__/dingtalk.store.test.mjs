import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'worktime-store-'));
const bundleDir = path.join(tempRoot, 'api', 'dist');
const bundlePath = path.join(bundleDir, 'store.cjs');
await mkdir(bundleDir, { recursive: true });
await build({
  entryPoints: [path.join(root, 'apps/api/src/dingtalk/dingtalk.store.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundlePath,
  plugins: [{
    name: 'store-test-stubs',
    setup(context) {
      context.onResolve({ filter: /^@nestjs\/common$/ }, () => ({
        path: '@nestjs/common',
        namespace: 'store-test-stub',
      }));
      context.onLoad({ filter: /.*/, namespace: 'store-test-stub' }, () => ({
        contents: 'export const Injectable = () => (target) => target; export class Logger { log() {} warn() {} error() {} }',
        loader: 'js',
      }));
    },
  }],
});
const { DingtalkStore } = createRequire(import.meta.url)(bundlePath);
after(() => rm(tempRoot, { recursive: true, force: true }));

const authenticated = (userId, token) => ({
  userId,
  token,
  dingtalkCookies: { session: 'secret' },
  nickname: '测试用户',
  phone: '13800000000',
  department: '测试部门',
  updatedAt: new Date().toISOString(),
  status: 'logged_in',
});

test('停用撤销凭据并保留业务配置，停用期间拒绝写入，恢复后必须重新登录', async () => {
  const store = new DingtalkStore();
  await store.setAutoFill({ userId: 'user-a', enabled: true, work: '保留配置' });
  assert.equal(await store.saveAuthenticatedUser(authenticated('user-a', 'token-1'), Date.now() - 1), 'saved');
  assert.equal(await store.manageUser('user-a', 'disable'), 'ok');
  const disabled = await store.getUser('user-a');
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.token, '');
  assert.deepEqual(disabled.dingtalkCookies, {});
  assert.equal(disabled.autoFill.work, '保留配置');
  assert.equal(await store.saveAuthenticatedUser(authenticated('user-a', 'token-2'), Date.now() + 10), 'disabled');
  assert.equal((await store.listAdminUsers()).find((user) => user.userId === 'user-a').disabled, true);
  assert.equal(await store.manageUser('user-a', 'enable'), 'ok');
  assert.equal(await store.saveAuthenticatedUser(authenticated('user-a', 'token-3'), Date.now() + 20), 'saved');
  assert.equal((await store.getUser('user-a')).token, 'token-3');
});

test('强制重登使进行中的登录失效，之后的新登录可以写入并保留配置', async () => {
  const store = new DingtalkStore();
  await store.setAutoFill({ userId: 'user-b', enabled: true, work: '保留配置' });
  const startedAt = Date.now() - 1;
  assert.equal(await store.manageUser('user-b', 'force_relogin'), 'ok');
  assert.equal(await store.saveAuthenticatedUser(authenticated('user-b', 'stale'), startedAt), 'invalidated');
  assert.equal((await store.getUser('user-b')).token, '');
  assert.equal(await store.saveAuthenticatedUser(authenticated('user-b', 'fresh'), Date.now() + 10), 'saved');
  assert.equal((await store.getUser('user-b')).token, 'fresh');
  assert.equal((await store.getUser('user-b')).autoFill.work, '保留配置');
});

test('删除只移除用户记录和凭据，保留配置；恢复登录后可重新登记', async () => {
  const store = new DingtalkStore();
  await store.setAutoFill({ userId: 'user-c', enabled: true, work: '保留配置' });
  await store.saveAuthenticatedUser(authenticated('user-c', 'old'), Date.now() + 10);
  assert.equal(await store.manageUser('user-c', 'delete'), 'ok');
  assert.equal((await store.listAdminUsers()).some((user) => user.userId === 'user-c'), false);
  assert.equal((await store.getUser('user-c')).token, '');
  assert.equal((await store.getUser('user-c')).autoFill.work, '保留配置');
  assert.equal(await store.manageUser('user-c', 'delete'), 'not_found');
  assert.equal(await store.manageUser('user-c', 'enable'), 'not_found');
  assert.equal(await store.saveAuthenticatedUser(authenticated('user-c', 'new'), Date.now() + 20), 'saved');
  assert.equal((await store.getUser('user-c')).autoFill.work, '保留配置');
});

test('停用账号不会被后台资料校验重新标记为已登录', async () => {
  const store = new DingtalkStore();
  const record = authenticated('user-d', 'old');
  await store.saveAuthenticatedUser(record, Date.now() - 1);
  await store.manageUser('user-d', 'disable');
  const saved = await store.saveValidatedProfile(record, {
    nickname: '不应覆盖', phone: '000', department: '不应覆盖',
  });
  assert.equal(saved.disabled, true);
  assert.equal(saved.token, '');
  assert.equal(saved.nickname, '测试用户');
});
