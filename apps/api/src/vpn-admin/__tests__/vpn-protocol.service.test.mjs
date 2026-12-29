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
      export { VpnAdminService } from './api/src/vpn-admin/vpn-admin.service.ts';
      export { getVpnDriver, getTimesProxyUrl } from './api/src/common/times-proxy.ts';
    `,
    resolveDir: new URL('../../../..', import.meta.url).pathname,
    sourcefile: 'vpn-protocol-test-entry.ts',
    loader: 'ts',
  },
});

import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const outFile = join(tmpdir(), `vpn-protocol-test-${process.pid}.cjs`);
writeFileSync(outFile, bundle.outputFiles[0].text);
const mod = await import(pathToFileURL(outFile).href);

function withEnv(patch, fn) {
  const keys = [
    'VPN_DRIVER',
    'TIMES_PROXY_URL',
    'VPN_PROTOCOL_HTTP_BIND',
    'VPN_ADMIN_TOKEN',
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
