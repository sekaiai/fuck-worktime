import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const app = await readFile(new URL('../../App.vue', import.meta.url), 'utf8');
const home = await readFile(new URL('../../stores/home.ts', import.meta.url), 'utf8');

test('受保护页面只有在会话确认后才挂载', () => {
  assert.match(app, /<component v-if="!route\.meta\.requiresAuth \|\| isAuthenticated" :is="Component" \/>/);
  assert.match(app, /role="alert"/);
  assert.match(app, /重试/);
});

test('首屏数据请求失败显示重试，不由多个并发请求中断初始化', () => {
  assert.match(home, /Promise\.allSettled\(/);
  assert.match(home, /部分数据暂时无法加载，请稍后重试/);
});
