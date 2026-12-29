import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  formatClock,
  formatLatency,
  formatRelativeTime,
  getVpnPollDelay,
  getVpnStateMeta,
} from '../vpn-admin-status.ts';

test('轮询间隔按状态区分', () => {
  assert.equal(getVpnPollDelay('qr_waiting'), 3000);
  assert.equal(getVpnPollDelay('sms_waiting'), 2000);
  assert.equal(getVpnPollDelay('logged_in'), 60000);
  assert.equal(getVpnPollDelay('session_expired'), 30000);
});

test('状态徽标文案与语义色', () => {
  assert.deepEqual(getVpnStateMeta('logged_in'), { label: '已登录', tone: 'success' });
  assert.deepEqual(getVpnStateMeta('qr_expired'), { label: '二维码已过期', tone: 'danger' });
  assert.deepEqual(getVpnStateMeta('qr_waiting'), { label: '待扫码', tone: 'warning' });
});

test('延迟格式化为秒', () => {
  assert.equal(formatLatency(310), '0.31s');
  assert.equal(formatLatency(null), '—');
});

test('相对时间格式化', () => {
  const now = Date.parse('2026-12-29T04:00:00.000Z');
  assert.equal(formatRelativeTime('2026-12-29T03:59:48.000Z', now), '12 秒前');
  assert.equal(formatRelativeTime('2026-12-29T03:52:00.000Z', now), '8 分钟前');
  assert.equal(formatRelativeTime('2026-12-29T01:00:00.000Z', now), '3 小时前');
  assert.equal(formatRelativeTime(null, now), '—');
});

test('时钟格式化输出 HH:mm:ss', () => {
  assert.equal(formatClock('2026-12-29T04:00:05.000Z').length, 8);
  assert.equal(formatClock(null), '--:--:--');
});
