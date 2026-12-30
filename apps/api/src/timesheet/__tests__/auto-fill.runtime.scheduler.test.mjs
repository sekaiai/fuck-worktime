import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build } from 'esbuild';

const bundle = await build({
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  plugins: [
    {
      name: 'auto-fill-scheduler-test-stubs',
      setup(buildContext) {
        const stubs = new Map([
          [
            '@nestjs/common',
            `export const Injectable = () => (target) => target;
             export class Logger { log() {} warn() {} error() {} }`,
          ],
          ['@nestjs/config', 'export class ConfigService {}'],
          ['@nestjs/schedule', 'export const Cron = () => () => {};'],
          ['axios', 'export default { isAxiosError: () => false };'],
          ['../../dingtalk/dingtalk.service', 'export class DingtalkService {}'],
          ['../../push/push-delivery.service', 'export class PushDeliveryService {}'],
          ['../ai/ai.service', 'export class AiService {}'],
          ['../timesheet.service', 'export class TimesheetService {}'],
          ['./auto-fill.store', 'export class AutoFillStore {}'],
          ['../../common/response-message', 'export const getChineseErrorMessage = (_error, fallback) => fallback;'],
        ]);
        buildContext.onResolve({ filter: /.*/ }, (args) =>
          stubs.has(args.path) ? { path: args.path, namespace: 'auto-fill-scheduler-stub' } : undefined,
        );
        buildContext.onLoad({ filter: /.*/, namespace: 'auto-fill-scheduler-stub' }, (args) => ({
          contents: stubs.get(args.path),
          loader: 'ts',
        }));
      },
    },
  ],
  stdin: {
    contents: `
      export { AutoFillRuntimeScheduler } from './api/src/timesheet/scheduler/auto-fill.runtime.scheduler.ts';
    `,
    resolveDir: fileURLToPath(new URL('../../../..', import.meta.url)),
    sourcefile: 'auto-fill-scheduler-test-entry.ts',
    loader: 'ts',
  },
});

const outFile = join(tmpdir(), `auto-fill-scheduler-test-${process.pid}.cjs`);
writeFileSync(outFile, bundle.outputFiles[0].text);
const mod = await import(pathToFileURL(outFile).href);

function createScheduler({ scheduleEnabled, store } = {}) {
  const calls = [];
  const autoFillStore = store ?? {
    getAll: async () => {
      calls.push('getAll');
      return [];
    },
    get: async () => null,
  };
  const scheduler = new mod.AutoFillRuntimeScheduler(
    autoFillStore,
    {},
    {},
    {},
    {},
    { get: (key) => (key === 'SCHEDULE_ENABLED' ? scheduleEnabled : undefined) },
  );
  return { scheduler, calls };
}

test('SCHEDULE_ENABLED=false 时自动填报 Cron 直接跳过，不读取配置', async () => {
  const { scheduler, calls } = createScheduler({ scheduleEnabled: 'false' });
  await scheduler.handleAutoFill();
  assert.deepEqual(calls, []);
});

test('SCHEDULE_ENABLED=true 时自动填报 Cron 正常读取配置', async () => {
  const { scheduler, calls } = createScheduler({ scheduleEnabled: 'true' });
  await scheduler.handleAutoFill();
  assert.deepEqual(calls, ['getAll']);
});

test('SCHEDULE_ENABLED=false 时手动立即执行入口仍可用', async () => {
  const { scheduler } = createScheduler({
    scheduleEnabled: 'false',
    store: {
      get: async () => ({ userId: 'u1', enabled: false }),
    },
  });
  const result = await scheduler.triggerNow('u1');
  assert.equal(result.code, 400);
});
