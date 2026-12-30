import assert from 'node:assert/strict';
import { test } from 'node:test';
import crypto from 'node:crypto';
import { build } from 'esbuild';

const bundle = await build({
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  plugins: [
    {
      name: 'vpn-protocol-test-stubs',
      setup(buildContext) {
        const stubs = new Map([
          [
            '@nestjs/common',
            `export const Injectable = () => (target) => target;
             export const UseGuards = () => (target) => target;
             export const SetMetadata = () => () => {};
             export const HttpStatus = { OK: 200, UNAUTHORIZED: 401, TOO_MANY_REQUESTS: 429, SERVICE_UNAVAILABLE: 503 };
             export class HttpException extends Error { constructor(msg, status) { super(msg); this.status = status; } }
             export class ServiceUnavailableException extends HttpException {}
             export class UnauthorizedException extends HttpException {}
             export class Logger { log() {} warn() {} error() {} debug() {} }`,
          ],
          ['@nestjs/schedule', 'export const Cron = () => () => {};'],
        ]);
        buildContext.onResolve({ filter: /.*/ }, (args) =>
          stubs.has(args.path) ? { path: args.path, namespace: 'vpn-protocol-stub' } : undefined,
        );
        buildContext.onLoad({ filter: /.*/, namespace: 'vpn-protocol-stub' }, (args) => ({
          contents: stubs.get(args.path),
          loader: 'ts',
        }));
      },
    },
  ],
  stdin: {
    contents: `
      export * from './api/src/vpn-admin/vpn-protocol.service.ts';
      export { VpnAdminService, classifyProbeFailure, VPN_MONITOR_INTERVAL_MS } from './api/src/vpn-admin/vpn-admin.service.ts';
      export { getVpnDriver, getTimesProxyUrl } from './api/src/common/times-proxy.ts';
    `,
    resolveDir: fileURLToPath(new URL('../../../..', import.meta.url)),
    sourcefile: 'vpn-protocol-test-entry.ts',
    loader: 'ts',
  },
});

import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const outFile = join(tmpdir(), `vpn-protocol-test-${process.pid}.cjs`);
writeFileSync(outFile, bundle.outputFiles[0].text);
const mod = await import(pathToFileURL(outFile).href);

function withEnv(patch, fn) {
  const keys = [
    'VPN_DRIVER',
    'TIMES_PROXY_URL',
    'VPN_PROTOCOL_HTTP_BIND',
    'VPN_ADMIN_TOKEN',
    'VPN_PROBE_RETRY_SECONDS',
    'SCHEDULE_ENABLED',
  ];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, patch);
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await sleep(5);
  }
  assert.equal(predicate(), true, 'condition not reached before timeout');
}

function createMonitoringHarness({
  initial = {},
  probeResults = [{ ok: false, statusCode: null, latencyMs: 8000, error: 'timeout of 8000ms exceeded', errorCode: 'ECONNABORTED' }],
  protocolInfo = {},
  sidInvalid = false,
} = {}) {
  const mails = [];
  const saves = [];
  const probeCalls = [];
  let sequence = 0;
  const store = {
    load: async () => ({ state: undefined, existed: false }),
    save: async (state) => {
      saves.push(JSON.parse(JSON.stringify(state)));
    },
  };
  const cdp = {
    isEnabled: () => false,
    readPageInfo: async () => ({ kind: 'unreachable' }),
    captureQr: async () => null,
  };
  const probe = {
    check: async (force) => {
      probeCalls.push(force);
      const spec = probeResults[Math.min(probeCalls.length - 1, probeResults.length - 1)];
      sequence += 1;
      return {
        ok: false,
        statusCode: null,
        latencyMs: 100,
        ...spec,
        checkedAt: new Date(Date.now() + sequence).toISOString(),
      };
    },
  };
  const mailer = {
    isConfigured: () => true,
    primaryRecipient: 'ops@example.test',
    send: async (subject, text) => {
      mails.push({ subject, text });
      return { ok: true, message: 'sent' };
    },
  };
  const info = {
    kind: 'logged_in',
    qrImage: null,
    qrVersion: null,
    qrCreatedAt: null,
    qrExpiresAt: null,
    phoneHint: null,
    message: null,
    tunnelPid: 123,
    tunnelRunning: true,
    ...protocolInfo,
  };
  const protocol = {
    getSessionInfo: () => ({ ...info, tunnelSidInvalid: sidInvalid }),
    hasSavedClientData: () => true,
    isTunnelSidInvalid: () => sidInvalid,
    onTunnelSidInvalid: () => () => {},
    getTunnelGeneration: () => 1,
    ensureInitialQr: async () => {},
    submitSms: async () => ({ ok: false, message: null, smsAttemptsLeft: null }),
  };
  const svc = new mod.VpnAdminService(store, cdp, probe, mailer, protocol);
  svc.hasPreviousState = true;
  svc.state = {
    state: 'logged_in',
    lastCheckAt: null,
    lastSuccessAt: '2026-12-29T23:55:00.000Z',
    probeLatencyMs: 100,
    consecutiveFailures: 0,
    alertCooldowns: {},
    lastAlertAt: null,
    smsWaitingSince: null,
    events: [],
    ...initial,
  };
  return { svc, mails, saves, probeCalls };
}

test('computeSignKey 与参考 SHA256 异或派生算法一致', () => {
  const anti = { devicePubKeyMod: 'ab12cd', devicePubKeyExp: '010001', challenge: 'chal-1' };
  const key = mod.computeSignKey(anti);
  assert.ok(key);
  const first = crypto
    .createHash('sha256')
    .update('ab12cd' + '010001' + '3uW5IEy8KwDaOMK8uw1TmNr50U3aK1Qdu8b6vopXxGstzan3AJXxVNR6piuKi5Nq')
    .digest();
  const second = crypto
    .createHash('sha256')
    .update(first.toString('hex').toUpperCase() + 'chal-1')
    .digest();
  const expected = Buffer.alloc(first.length);
  for (let i = 0; i < first.length; i++) expected[i] = first[i] ^ second[i];
  assert.equal(key.toString('hex'), expected.toString('hex'));
  assert.equal(mod.computeSignKey(null), null);
});

test('buildSortedQuery 按 key 排序且 urlencode', () => {
  assert.equal(
    mod.buildSortedQuery({ lang: 'en-US', clientType: 'SDPBrowserClient', platform: 'Mac' }),
    'clientType=SDPBrowserClient&lang=en-US&platform=Mac',
  );
});

test('resolveAuthStep 归一化 auth/sendSms 与空 nextService 回退', () => {
  assert.deepEqual(
    mod.resolveAuthStep('auth/sendSms', [{ authType: 'auth/sms', authId: 'a-1' }]),
    { service: 'auth/sms', authId: 'a-1' },
  );
  assert.deepEqual(mod.resolveAuthStep('', [{ authType: 'auth/sms', authId: 'a-2' }]), {
    service: 'auth/sms',
    authId: 'a-2',
  });
  assert.deepEqual(mod.resolveAuthStep('', []), { service: '', authId: '' });
});

test('parseSmsAttemptsLeft 提取剩余尝试次数', () => {
  assert.equal(mod.parseSmsAttemptsLeft('The verification code is incorrect. You still have 9 attempts left'), 9);
  assert.equal(mod.parseSmsAttemptsLeft('SMS authentication succeeded'), null);
});

test('getTimesProxyUrl 在 protocol 模式缺省走 10881，显式 TIMES_PROXY_URL 优先，cdp 缺省直连', async () => {
  await withEnv({}, () => {
    assert.equal(mod.getVpnDriver(), 'protocol');
    assert.equal(mod.getTimesProxyUrl(), 'http://127.0.0.1:10881');
  });
  await withEnv({ VPN_PROTOCOL_HTTP_BIND: '0.0.0.0:18080' }, () => {
    assert.equal(mod.getTimesProxyUrl(), 'http://127.0.0.1:18080');
  });
  await withEnv({ TIMES_PROXY_URL: 'http://127.0.0.1:8888' }, () => {
    assert.equal(mod.getTimesProxyUrl(), 'http://127.0.0.1:8888');
  });
  await withEnv({ VPN_DRIVER: 'cdp' }, () => {
    assert.equal(mod.getVpnDriver(), 'cdp');
    assert.equal(mod.getTimesProxyUrl(), undefined);
  });
});

test('VpnAdminService 在 protocol 模式下探针通过判 logged_in，快照不触发 CDP', async () => {
  await withEnv({ VPN_DRIVER: 'protocol', VPN_ADMIN_TOKEN: 'test-token-123456' }, async () => {
    let cdpCalled = 0;
    const protocolInfo = {
      kind: 'qr_waiting',
      qrImage: 'data:image/png;base64,AAA',
      qrVersion: '3',
      qrCreatedAt: Date.now(),
      qrExpiresAt: Date.now() + 120000,
      phoneHint: null,
      message: '请使用钉钉 App 扫码',
      tunnelPid: null,
      tunnelRunning: false,
    };
    const fakeStore = { load: async () => ({ state: undefined, existed: false }), save: async () => {} };
    const fakeCdp = {
      isEnabled: () => false,
      readPageInfo: async () => (cdpCalled += 1, { kind: 'unreachable' }),
      captureQr: async () => null,
    };
    const fakeProbe = {
      check: async () => ({ ok: true, checkedAt: new Date().toISOString(), latencyMs: 120, statusCode: 200 }),
    };
    const fakeMailer = { isConfigured: () => false, primaryRecipient: null };
    const fakeProtocol = {
      getSessionInfo: () => protocolInfo,
      hasSavedClientData: () => true,
      submitSms: async () => ({ ok: true, message: 'ok', smsAttemptsLeft: null }),
    };
    const svc = new mod.VpnAdminService(fakeStore, fakeCdp, fakeProbe, fakeMailer, fakeProtocol);
    // 手动设置 DEFAULT state（store.load 返回 state undefined 时走默认）
    svc.state = {
      state: 'session_expired', lastCheckAt: null, lastSuccessAt: null, probeLatencyMs: null,
      consecutiveFailures: 3, alertCooldowns: {}, lastAlertAt: null, smsWaitingSince: null, events: [],
    };
    await svc.runRefresh(true);
    assert.equal(svc.getStatus().state, 'logged_in');
    assert.equal(svc.getStatus().driver, 'protocol');
    assert.equal(svc.getStatus().vpnAdminEnabled, true);
    assert.equal(cdpCalled, 0);

    // 隧道 200 优先于 QR 状态
    const snap = await svc.buildSnapshot();
    assert.equal(snap.state, 'logged_in');
    assert.equal(snap.driver, 'protocol');
  });
});

test('VpnAdminService 在 protocol 短信阶段保持 sms_waiting 并透传剩余次数与脱敏手机号', async () => {
  await withEnv({ VPN_DRIVER: 'protocol', VPN_ADMIN_TOKEN: 'test-token-123456' }, async () => {
    const protocolInfo = {
      kind: 'sms_waiting', qrImage: null, qrVersion: null, qrCreatedAt: null, qrExpiresAt: null,
      phoneHint: '136****5005', message: 'The verification code is incorrect. You still have 9 attempts left',
      tunnelPid: null, tunnelRunning: false,
    };
    const fakeStore = { save: async () => {} };
    const fakeCdp = { isEnabled: () => false, readPageInfo: async () => ({ kind: 'other' }) };
    const fakeProbe = { check: async () => ({ ok: false, checkedAt: new Date().toISOString(), latencyMs: 8000, statusCode: null }) };
    const fakeMailer = { isConfigured: () => false, primaryRecipient: null };
    const fakeProtocol = {
      getSessionInfo: () => protocolInfo,
      hasSavedClientData: () => false,
      submitSms: async () => ({ ok: false, message: protocolInfo.message, smsAttemptsLeft: 9 }),
    };
    const svc = new mod.VpnAdminService(fakeStore, fakeCdp, fakeProbe, fakeMailer, fakeProtocol);
    svc.state = {
      state: 'qr_waiting', lastCheckAt: null, lastSuccessAt: null, probeLatencyMs: null,
      consecutiveFailures: 0, alertCooldowns: {}, lastAlertAt: null, smsWaitingSince: null, events: [],
    };
    const res = await svc.submitSms('123456');
    assert.equal(res.state, 'sms_waiting');
    assert.equal(res.smsAttemptsLeft, 9);
    const snap = await svc.buildSnapshot();
    assert.equal(snap.state, 'sms_waiting');
    assert.equal(snap.smsPhoneHint, '136****5005');
    assert.equal(snap.smsAttemptsLeft, 9);
  });
});

test('SCHEDULE_ENABLED=false 暂停业务 Cron 但 VPN 后台 tick 仍可执行', async () => {
  await withEnv(
    { VPN_DRIVER: 'protocol', SCHEDULE_ENABLED: 'false' },
    async () => {
      const h = createMonitoringHarness({
        probeResults: [{ ok: true, statusCode: 200, error: undefined, errorCode: undefined }],
      });
      await h.svc.tick();
      assert.equal(h.probeCalls.length, 1);
      assert.equal(h.svc.getStatus().state, 'logged_in');
    },
  );
});

test('VPN 监控使用独立 10 分钟后台定时器，且销毁时清理', async () => {
  assert.equal(mod.VPN_MONITOR_INTERVAL_MS, 10 * 60_000);
  const h = createMonitoringHarness({
    probeResults: [{ ok: true, statusCode: 200, error: undefined, errorCode: undefined }],
  });
  const originalSetInterval = globalThis.setInterval;
  let capturedInterval = null;
  let capturedCallback = null;
  globalThis.setInterval = (callback, interval) => {
    capturedCallback = callback;
    capturedInterval = interval;
    return { unref() {} };
  };
  const originalClearInterval = globalThis.clearInterval;
  let cleared = false;
  globalThis.clearInterval = () => {
    cleared = true;
  };
  try {
    await h.svc.onModuleInit();
  } finally {
    globalThis.setInterval = originalSetInterval;
  }
  assert.equal(capturedInterval, 10 * 60_000);
  assert.equal(typeof capturedCallback, 'function');
  try {
    h.svc.onModuleDestroy();
  } finally {
    globalThis.clearInterval = originalClearInterval;
  }
  assert.equal(cleared, true);
});

test('已登录状态超过两个监控周期未成功探测时不再对外报告为正常', () => {
  const h = createMonitoringHarness({
    initial: {
      state: 'logged_in',
      lastCheckAt: new Date(Date.now() - 21 * 60_000).toISOString(),
    },
  });
  const status = h.svc.getStatus();
  assert.equal(status.state, 'browser_unavailable');
  assert.equal(status.probeStale, true);
});

test('isTunnelSidRejection 只识别明确的 SID 拒绝日志，不把普通超时判为失效', () => {
  assert.equal(
    mod.isTunnelSidRejection(
      '2026/12/30 01:02:03 VPN client setup error: login method is nil, but user is not logged in',
    ),
    true,
  );
  assert.equal(mod.isTunnelSidRejection('ERROR invalid sid for current tunnel'), true);
  assert.equal(mod.isTunnelSidRejection('ERROR sid expired'), true);
  assert.equal(mod.isTunnelSidRejection('timeout while dialing tunnel'), false);
  assert.equal(mod.isTunnelSidRejection('tcp tunnel authentication failed (code 3): timeout'), false);
});

test('classifyProbeFailure 区分连接超时与明确会话拒绝', () => {
  assert.equal(mod.classifyProbeFailure({ statusCode: null, error: 'timeout of 8000ms exceeded' }), 'connection');
  assert.equal(mod.classifyProbeFailure({ statusCode: 502, error: 'HTTP 502' }), 'connection');
  assert.equal(mod.classifyProbeFailure({ statusCode: 302, error: 'HTTP 302' }), 'invalid_sid');
  assert.equal(mod.classifyProbeFailure({ statusCode: 401, error: 'HTTP 401' }), 'invalid_sid');
});

test('已确认当前隧道 SID 无效时立即变为 session_expired 并发送一次邮件', async () => {
  const h = createMonitoringHarness();
  await h.svc.handleConfirmedInvalidSid();
  assert.equal(h.svc.getStatus().state, 'session_expired');
  assert.equal(h.svc.getStatus().lastFailureKind, 'invalid_sid');
  assert.ok(h.svc.getStatus().lastCheckAt);
  await h.svc.handleConfirmedInvalidSid();
  assert.equal(h.mails.length, 1);
  assert.match(h.mails[0].subject, /会话已失效/);
});

test('探针失败先保留 logged_in 并复查；复查仍超时归为连接异常且不重复发信', async () => {
  await withEnv(
    { VPN_DRIVER: 'protocol', VPN_PROBE_RETRY_SECONDS: '0.01' },
    async () => {
      const h = createMonitoringHarness();
      await h.svc.tick();
      assert.equal(h.svc.getStatus().state, 'logged_in');
      assert.equal(h.svc.getStatus().lastFailureKind, 'connection');
      assert.equal(h.probeCalls.length, 1);
      assert.equal(h.mails.length, 0);
      assert.ok(h.svc.getStatus().lastCheckAt);

      await waitFor(() => h.svc.getStatus().state === 'browser_unavailable' && h.mails.length === 1);
      assert.deepEqual(h.probeCalls, [false, true]);
      assert.equal(h.svc.getStatus().lastFailureKind, 'connection');
      assert.match(h.mails[0].subject, /连接异常/);

      await h.svc.tick();
      await h.svc.tick();
      assert.equal(h.mails.length, 1);
    },
  );
});

test('探针失败后复查恢复则回到 logged_in 且不发送告警', async () => {
  await withEnv(
    { VPN_DRIVER: 'protocol', VPN_PROBE_RETRY_SECONDS: '0.01' },
    async () => {
      const h = createMonitoringHarness({
        probeResults: [
          { ok: false, statusCode: null, error: 'timeout' },
          { ok: true, statusCode: 200, error: undefined, errorCode: undefined },
        ],
      });
      await h.svc.tick();
      await waitFor(() => h.probeCalls.length === 2 && h.svc.getStatus().consecutiveFailures === 0);
      await sleep(20);
      assert.equal(h.svc.getStatus().state, 'logged_in');
      assert.equal(h.mails.length, 0);
    },
  );
});

test('session_expired 状态下普通超时仍按连接失败记录，不会误发会话失效告警', async () => {
  await withEnv({ VPN_DRIVER: 'protocol' }, async () => {
    const h = createMonitoringHarness({
      initial: {
        state: 'session_expired',
        lastCheckAt: new Date(Date.now() - 60_000).toISOString(),
        alertCooldowns: {
          session_expired: new Date(Date.now() - 7 * 3600_000).toISOString(),
        },
      },
    });
    await h.svc.tick();
    assert.equal(h.svc.getStatus().state, 'session_expired');
    assert.equal(h.svc.getStatus().lastFailureKind, 'connection');
    assert.equal(h.probeCalls.length, 1);
    assert.equal(h.mails.length, 0);
  });
});

test('browser_unavailable 恢复为 logged_in 时发送一次恢复告警并按冷却去重', async () => {
  await withEnv({ VPN_DRIVER: 'protocol' }, async () => {
    const h = createMonitoringHarness({
      initial: { state: 'browser_unavailable' },
      probeResults: [{ ok: true, statusCode: 200, error: undefined, errorCode: undefined }],
    });
    await h.svc.tick();
    assert.equal(h.svc.getStatus().state, 'logged_in');
    assert.equal(h.mails.length, 1);
    assert.match(h.mails[0].subject, /VPN 已恢复/);
    await h.svc.tick();
    assert.equal(h.mails.length, 1);
  });
});

test('复查等待期间强制刷新成功会取消待执行的重试', async () => {
  await withEnv(
    { VPN_DRIVER: 'protocol', VPN_PROBE_RETRY_SECONDS: '0.08' },
    async () => {
      const h = createMonitoringHarness({
        probeResults: [
          { ok: false, statusCode: null, error: 'timeout' },
          { ok: true, statusCode: 200, error: undefined, errorCode: undefined },
        ],
      });
      await h.svc.tick();
      assert.equal(h.probeCalls.length, 1);
      await h.svc.refreshShared(true);
      assert.equal(h.svc.getStatus().state, 'logged_in');
      assert.equal(h.probeCalls.length, 2);
      await sleep(140);
      assert.equal(h.probeCalls.length, 2);
      assert.equal(h.mails.length, 0);
    },
  );
});

test('当前隧道确认无效 SID 时跳过普通超时重试并立即告警', async () => {
  await withEnv(
    { VPN_DRIVER: 'protocol', VPN_PROBE_RETRY_SECONDS: '0.01' },
    async () => {
      const h = createMonitoringHarness({ sidInvalid: true });
      await h.svc.tick();
      assert.equal(h.svc.getStatus().state, 'session_expired');
      assert.equal(h.probeCalls.length, 1);
      assert.equal(h.mails.length, 1);
      assert.match(h.mails[0].subject, /会话已失效/);
      await sleep(25);
      assert.equal(h.probeCalls.length, 1);
    },
  );
});

test('缓存探针成功也不能覆盖当前隧道已确认的 SID 失效状态', async () => {
  await withEnv({ VPN_DRIVER: 'protocol' }, async () => {
    const h = createMonitoringHarness({
      sidInvalid: true,
      probeResults: [{ ok: true, statusCode: 200, error: undefined, errorCode: undefined }],
    });
    await h.svc.tick();
    assert.equal(h.svc.getStatus().state, 'session_expired');
    assert.equal(h.svc.getStatus().lastFailureKind, 'invalid_sid');
    assert.equal(h.mails.length, 1);
    assert.match(h.mails[0].subject, /会话已失效/);
    assert.doesNotMatch(h.mails[0].subject, /VPN 已恢复/);
  });
});
