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
      name: 'timesheet-service-test-stubs',
      setup(buildContext) {
        const stubs = new Map([
          [
            '@nestjs/common',
            `export const Injectable = () => (target) => target;
             export class Logger { log() {} warn() {} error() {} }
             export class HttpException extends Error {
               constructor(message, status) { super(message); this.status = status; }
             }
             export class BadRequestException extends Error {}`,
          ],
          ['axios', 'export default { create: () => ({}), isAxiosError: (error) => error?.isAxiosError === true };'],
          ['https', 'export class Agent {}'],
          ['../common/times-proxy', 'export const createTimesHttpsAgent = () => ({}); export const getTimesProxyUrl = () => undefined; export const getBrowserProxy = () => undefined;'],
          ['../dingtalk/dingtalk.store', 'export class DingtalkStore {}'],
          ['./ai/ai.service', 'export class AiService {}'],
        ]);

        buildContext.onResolve({ filter: /.*/ }, (args) => {
          if (!stubs.has(args.path)) {
            return undefined;
          }

          return { path: args.path, namespace: 'timesheet-service-test-stub' };
        });
        buildContext.onLoad({ filter: /.*/, namespace: 'timesheet-service-test-stub' }, (args) => ({
          contents: stubs.get(args.path),
          loader: 'ts',
        }));
      },
    },
  ],
  stdin: {
    contents: `
      export { TimesheetService } from './api/src/timesheet/timesheet.service.ts';
    `,
    resolveDir: new URL('../../../../', import.meta.url).pathname,
    sourcefile: 'timesheet-service-test-entry.ts',
    loader: 'ts',
  },
});

const serviceModule = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`,
);

function createService(users = []) {
  const service = new serviceModule.TimesheetService(
    { getUsersByStatus: async () => users },
    {},
  );
  service.client = {
    get: async () => ({ data: {} }),
    post: async () => ({ data: {} }),
  };
  return service;
}

function upstreamError(status, data) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, data },
  });
}

test('工时类型通过 v2 接口按项目查询', async () => {
  const service = createService();
  const requests = [];
  const payload = { code: 200, data: [{ id: 'group-1', name: '工时类型', children: [] }] };
  service.client.get = async (url, { params }) => {
    requests.push([new URL(url).pathname, params]);
    return { data: payload };
  };

  assert.deepEqual(await service.getWorkTypes('1977377077544046594', 'test-token'), payload);
  assert.deepEqual(requests, [
    ['/prod-api/admin/working-config/v2/tree', { projectId: '1977377077544046594' }],
  ]);
});

test('工时分页保留页码和每页条数，并将跨月日期扩展为整天', async () => {
  const service = createService();
  const page = { code: 200, rows: [{ id: 'entry-1' }], total: 5 };
  service.client.get = async (url, { params }) => {
    assert.match(url, /\/working\/timing\/list$/);
    assert.deepEqual(params, {
      pageNum: '2',
      pageSize: '1',
      reportStartTime: '2026-11-30 00:00:00',
      reportEndTime: '2027-01-10 23:59:59',
    });
    return { data: page };
  };

  assert.deepEqual(await service.getTimingList({
    pageNum: '2',
    pageSize: '1',
    reportStartTime: '2026-11-30',
    reportEndTime: '2027-01-10',
  }, 'test-token'), page);
});

test('工时分页透传完整时间并保留缺省筛选条件', async () => {
  const service = createService();
  service.client.get = async (_url, { params }) => ({ data: params });

  for (const query of [
    { reportStartTime: '2026-12-14 08:30:00', reportEndTime: '2026-12-14 17:15:00' },
    { pageNum: '1', pageSize: '10' },
  ]) {
    assert.deepEqual(await service.getTimingList(query, 'test-token'), query);
  }
});

test('上游 HTTP 错误按原状态码和消息返回', async () => {
  const service = createService();
  service.client.get = async () => {
    throw upstreamError(403, { msg: '无权查看周看板' });
  };

  await assert.rejects(
    service.getWeekBoard('2026-12-14', 'test-token'),
    { status: 403, message: '无权查看周看板' },
  );

  service.client.get = async () => {
    throw upstreamError(401, { message: '登录已失效' });
  };

  await assert.rejects(
    service.getWeekBoard('2026-12-14', 'test-token'),
    { status: 401, message: '登录已失效' },
  );
});

test('上游超时和无响应分别返回 504、502', async () => {
  const service = createService();
  service.client.get = async () => {
    throw Object.assign(new Error('timeout'), { isAxiosError: true, code: 'ECONNABORTED' });
  };

  await assert.rejects(
    service.getProjects('test-token'),
    { status: 504 },
  );

  service.client.get = async () => {
    throw Object.assign(new Error('network'), { isAxiosError: true });
  };

  await assert.rejects(
    service.getProjects('test-token'),
    { status: 502 },
  );
});

test('流程写接口从登录记录转发 isSigned cookie', async () => {
  const service = createService([
    { token: 'test-token', isSigned: 'signed-value', status: 'logged_in' },
  ]);
  const requests = [];
  service.client.post = async (url, body, config) => {
    requests.push({ url, body, headers: config.headers });
    return { data: { code: 200 } };
  };

  await service.handleReportFlow('test-token', { taskId: 'task-1' });
  await service.deleteReport('test-token', 'entry/1');
  await service.deleteReport('another-token', 'entry/1');

  assert.equal(requests[0].headers.Cookie, 'isSigned=signed-value');
  assert.equal(requests[1].headers.Cookie, 'isSigned=signed-value');
  assert.equal(requests[2].headers.Cookie, undefined);
});
