/* global window, localStorage, navigator, history, PopStateEvent */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve, extname } from 'node:path';
import { URL } from 'node:url';
import process from 'node:process';

/**
 * 密码可见性守卫（对齐 2026-11 行为）：
 *  - 员工端与管理员的「我的账号」页：密码默认遮蔽，**无显示/隐藏、无复制入口**，DOM 无明文；
 *    后端 claim/current 也不再下发 password，由扩展自动填充到科应登录页。
 *  - 管理端账号列表仍保留「应急查看」：弹窗打开时可见明文，30s 后自动遮蔽，
 *    但同样没有显示/隐藏与复制按钮。
 *
 * 前置：apps/web/dist 必须是最新构建（本测试直接托管静态产物）。
 */
const root = resolve(import.meta.dirname, '../..');
const require = createRequire(resolve(root, 'playwright/worker/package.json'));
const { chromium } = require('playwright');
const secret = 'Synthetic-Password#42';
const MASK = '••••••••••••';
let browser, server, origin;

before(async () => {
  const directory = resolve(root, 'apps/web/dist');
  server = createServer(async (req, res) => {
    const path = resolve(directory, '.' + new URL(req.url, 'http://localhost').pathname);
    if (!path.startsWith(directory + '/') && !path.startsWith(directory + '\\') && path !== directory) { res.writeHead(404).end(); return; }
    const mime = { '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.html': 'text/html' };
    try { res.setHeader('Content-Type', mime[extname(path)] || 'application/octet-stream'); res.end(await readFile(path)); }
    catch { res.setHeader('Content-Type', 'text/html'); res.end(await readFile(resolve(directory, 'index.html'))); }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined, headless: true });
});
after(async () => { await browser?.close(); await new Promise((done) => server?.close(done)); });

async function fixture(role) {
  const context = await browser.newContext();
  const user = { id: 1, username: 'synthetic', displayName: '测试', role, mustChangePassword: false };
  await context.addInitScript((user) => {
    localStorage.setItem('scienceing_user', JSON.stringify(user));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (value) => { window.__copied = value; } } });
  }, user);
  const state = { requests: 0, delay: null };
  await context.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    let data = {};
    if (path.endsWith('/auth/me')) data = user;
    if (path.endsWith('/leases/current')) data = {
      lease: { id: 1, status: 'ACTIVE', remainingSeconds: 3600, timeoutSeconds: 86400 },
      // 后端已不下发 password：看板页面 JS 从头到尾拿不到凭据
      account: { accountId: 1, code: 'KY-01', username: 'ky-01' },
    };
    if (path.endsWith('/admin/accounts')) data = [1, 2].map((id) => ({ id, code: `KY-0${id}`, username: `ky-0${id}`, status: 'AVAILABLE', passwordProvisioned: true }));
    if (path.endsWith('/password')) {
      state.requests++;
      if (state.delay) await state.delay;
      data = { accountId: Number(path.split('/').at(-2)), password: secret };
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
  });
  const page = await context.newPage();
  await page.clock.install();
  return { context, page, state };
}

/** 两个入口都已移除：全页不应存在「显示密码 / 隐藏密码 / 复制密码」按钮。 */
async function assertNoRevealControls(page) {
  assert.equal(await page.getByRole('button', { name: '显示密码', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '隐藏密码', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '复制密码', exact: true }).count(), 0);
}

test('员工端 /my：密码默认遮蔽、无显示与复制入口、DOM 无明文、剪贴板未被写入', async () => {
  const { context, page } = await fixture('USER');
  try {
    await page.goto(origin + '/my');
    await page.getByText('密码由助手自动填充', { exact: false }).waitFor();
    await assertNoRevealControls(page);
    assert.ok((await page.locator('code').allTextContents()).includes(MASK), '应显示掩码');
    assert.equal((await page.locator('code').allTextContents()).includes(secret), false);
    assert.equal(await page.evaluate(() => window.__copied), undefined, '不应发生任何密码复制');
    // 科应账号仍可复制（username 不是机密）
    assert.equal(await page.getByRole('button', { name: '复制科应账号', exact: true }).count(), 1);
  } finally { await context.close(); }
});

test('管理员 /my：同样无显示/复制入口，页面不含明文', async () => {
  const { context, page } = await fixture('ADMIN');
  try {
    await page.goto(origin + '/my');
    await page.getByText('密码由助手自动填充', { exact: false }).waitFor();
    await assertNoRevealControls(page);
    assert.equal((await page.locator('code').allTextContents()).includes(secret), false);
    assert.ok((await page.locator('code').allTextContents()).includes(MASK));
  } finally { await context.close(); }
});

test('管理端账号列表：应急查看显示明文、30 秒自动遮蔽，仍无显示/复制按钮', async () => {
  const { context, page, state } = await fixture('ADMIN');
  let release;
  try {
    await page.goto(origin + '/admin/accounts');
    const view = page.getByRole('button', { name: '查看密码', exact: true });
    await view.first().waitFor();
    assert.equal(state.requests, 0, '未点击前不应读取密码');

    await view.first().click();
    const dialog = page.getByRole('dialog', { name: '查看密码 KY-01', exact: true });
    await dialog.locator('code').waitFor();
    await assertNoRevealControls(dialog);
    assert.equal(await dialog.locator('code').innerText(), secret, '应急通道仍可看明文');
    await page.clock.fastForward(30_001);
    await page.waitForFunction(
      (s) => document.querySelector('[role="dialog"] code')?.textContent !== s,
      secret,
    );
    assert.equal(await dialog.locator('code').innerText(), MASK);

    await dialog.getByRole('button', { name: '关闭', exact: true }).first().click();
    // 迟到响应：关闭另一个查看框后才放行，不应把已关闭的框重新弹出来
    state.delay = new Promise((done) => { release = done; });
    const pending = page.waitForRequest('**/api/admin/accounts/2/password');
    await view.nth(1).click();
    await pending;
    await page.getByRole('dialog', { name: '查看密码 KY-02' }).getByRole('button', { name: '关闭', exact: true }).first().click();
    release(); state.delay = null;
    await page.waitForLoadState('networkidle');
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal((await page.locator('code').allTextContents()).includes(secret), false);

    // 路由切换 + 退出登录后不残留明文
    await view.nth(1).click();
    await page.getByRole('dialog', { name: '查看密码 KY-02' }).locator('code').waitFor();
    await page.evaluate(() => { history.pushState({}, '', '/my'); window.dispatchEvent(new PopStateEvent('popstate')); });
    await page.getByText('密码由助手自动填充', { exact: false }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
    await page.goto(origin + '/admin/accounts');
    await page.getByRole('button', { name: '查看密码', exact: true }).first().click();
    await page.getByRole('dialog', { name: '查看密码 KY-01' }).locator('code').waitFor();
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).first().click();
    await page.getByRole('button', { name: '退出', exact: true }).click();
    await page.getByRole('button', { name: '确认退出' }).click();
    await page.waitForURL('**/login');
    assert.equal((await page.locator('code').allTextContents()).includes(secret), false);
  } finally { release?.(); await context.close(); }
});
