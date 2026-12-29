import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  stdin: {
    contents: "export * from './src/api/request.ts';",
    resolveDir: new URL('../../../', import.meta.url).pathname,
    sourcefile: 'request-test-entry.ts',
    loader: 'ts',
  },
});
const request = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

test('任意业务接口返回 401 都调用统一的登录过期处理', async () => {
  let expiredCalls = 0;
  request.setTokenExpiredHandler(() => { expiredCalls += 1; });
  globalThis.fetch = async () => new Response(JSON.stringify({ code: 401, msg: '登录已失效' }), { status: 200 });
  await assert.rejects(request.apiRequest('/timesheet/week-board'), { code: 'TOKEN_EXPIRED' });
  assert.equal(expiredCalls, 1);
});

test('连接失败不触发登录过期处理', async () => {
  let expiredCalls = 0;
  request.setTokenExpiredHandler(() => { expiredCalls += 1; });
  globalThis.fetch = async () => { throw new Error('network down'); };
  await assert.rejects(request.apiRequest('/timesheet/week-board'), { status: undefined });
  assert.equal(expiredCalls, 0);
});
