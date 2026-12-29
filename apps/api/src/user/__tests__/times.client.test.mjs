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
      name: 'times-client-test-stubs',
      setup(buildContext) {
        const stubs = new Map([
          ['@nestjs/common', 'export const Injectable = () => (target) => target;'],
          ['axios', 'export default { create: () => ({ get: async () => ({ status: 200, data: {} }) }), isAxiosError: (error) => error?.isAxiosError === true };'],
          ['https', 'export class Agent {}'],
          ['../common/times-proxy', 'export const createTimesHttpsAgent = () => ({}); export const getTimesProxyUrl = () => undefined; export const getBrowserProxy = () => undefined;'],
        ]);

        buildContext.onResolve({ filter: /.*/ }, (args) => {
          if (!stubs.has(args.path)) {
            return undefined;
          }

          return { path: args.path, namespace: 'times-client-test-stub' };
        });
        buildContext.onLoad({ filter: /.*/, namespace: 'times-client-test-stub' }, (args) => ({
          contents: stubs.get(args.path),
          loader: 'ts',
        }));
      },
    },
  ],
  stdin: {
    contents: `
      export { TimesClient, TimesClientError } from './api/src/user/times.client.ts';
    `,
    resolveDir: new URL('../../../../', import.meta.url).pathname,
    sourcefile: 'times-client-test-entry.ts',
    loader: 'ts',
  },
});

const clientModule = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`,
);

function createClient(response) {
  const client = new clientModule.TimesClient();
  client.client = {
    get: async () => response,
  };
  return client;
}

test('getUserInfo 将 HTTP 200 + 业务 code 401 作为失败并保留上游响应', async () => {
  const responseData = {
    msg: '请求访问：/getInfo，认证失败，无法访问系统资源',
    code: 401,
  };
  const client = createClient({ status: 200, data: responseData });

  await assert.rejects(
    client.getUserInfo('Bearer test-token'),
    (error) => {
      assert.equal(error instanceof clientModule.TimesClientError, true);
      assert.equal(error.message, responseData.msg);
      assert.equal(error.statusCode, 401);
      assert.deepEqual(error.responseData, responseData);
      return true;
    },
  );
});

test('getUserInfo 接受业务成功码 200 和 0', async () => {
  for (const code of [200, 0]) {
    const responseData = { code, msg: '操作成功', user: { nickName: '测试用户' } };
    const client = createClient({ status: 200, data: responseData });

    assert.deepEqual(await client.getUserInfo('Bearer test-token'), responseData);
  }
});

test('ping 不使用响应内容判断登录状态', async () => {
  const responseData = { code: 401, msg: '该接口响应不代表登录状态' };
  const client = createClient({ status: 200, data: responseData });

  assert.deepEqual(await client.ping('Bearer test-token'), {
    statusCode: 200,
    data: responseData,
  });
});

test('Axios 错误统一保留 HTTP 状态和响应内容', async () => {
  const responseData = { message: '上游错误' };
  const client = createClient({ status: 200, data: {} });
  client.client = {
    get: async () => {
      throw { isAxiosError: true, message: 'request failed', response: { status: 502, data: responseData } };
    },
  };

  await assert.rejects(
    client.ping('Bearer test-token'),
    (error) => {
      assert.equal(error instanceof clientModule.TimesClientError, true);
      assert.equal(error.message, '心跳请求失败（HTTP 502）');
      assert.equal(error.statusCode, 502);
      assert.deepEqual(error.responseData, responseData);
      return true;
    },
  );
});
