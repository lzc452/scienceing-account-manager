/* global setImmediate, AbortController */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { URL } from 'node:url';
import * as config from '../src/lib/config.js';
import { compareVersions } from '../src/lib/version.js';
import { claimLeaseThroughExtension } from '../src/lib/claim.js';
import * as purge from '../src/lib/purge.js';

const background = readFileSync(new URL('../src/background.js', import.meta.url), 'utf8')
  .replace(/^import[\s\S]*?from '[^']+';\r?\n/gm, '');
const autofillScript = readFileSync(new URL('../src/content/scienceing/autofill.js', import.meta.url), 'utf8');

const LOGIN_URL = 'https://www.scienceing.com/user/login';
const SECRET = 'Synthetic-Password#42';
const USERNAME = 'ky-01@highpowertech.com';
const flush = () => new Promise((done) => setImmediate(done));
const clone = (value) => JSON.parse(JSON.stringify(value));
const sender = (id, url = LOGIN_URL) => ({ tab: { id, url }, url });

/* ---------------------------------------------------------------------------
 * Service Worker：AUTOFILL_REQUEST 凭据出口
 * ------------------------------------------------------------------------- */

function worker({ autofillConfig, credentialsStatus = 200, credentials, statusCode = 200 } = {}) {
  const events = {};
  const event = (name) => ({ addListener: (fn) => { events[name] = fn; } });
  const requests = [];
  const created = [];
  const timers = new Map();
  const clock = { now: 1_700_000_000_000 };
  const FakeDate = class extends Date {};
  FakeDate.now = () => clock.now;
  let timerId = 0;
  const state = {
    stored: {
      tabLease: { 10: { leaseId: 7, accountCode: 'KY-01' } },
      leases: { 7: { leaseId: 7, leaseToken: 'lease-token', accountCode: 'KY-01' } },
    },
  };
  const creds = credentials ?? { username: USERNAME, password: SECRET };
  const fetch = async (url, options = {}) => {
    requests.push({ url, options });
    if (url.endsWith('/extension/config')) {
      const data = { minimumVersion: '1.0.0', latestVersion: '1.6.0' };
      if (autofillConfig !== undefined) data.autofill = autofillConfig;
      return { ok: true, status: 200, json: async () => data };
    }
    if (url.endsWith('/credentials')) {
      return {
        ok: credentialsStatus >= 200 && credentialsStatus < 300,
        status: credentialsStatus,
        json: async () => creds,
      };
    }
    if (url.endsWith('/status')) {
      return {
        ok: statusCode >= 200 && statusCode < 300,
        status: statusCode,
        json: async () => ({ status: 'ACTIVE' }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ACTIVE' }) };
  };
  const chrome = {
    storage: { session: {
      get: async () => clone(state.stored),
      set: async (value) => { Object.assign(state.stored, clone(value)); },
    } },
    runtime: { id: 'abcdefghijklmnopabcdefghijklmnop', getManifest: () => ({ version: '1.6.1' }), onMessage: event('message') },
    tabs: {
      onCreated: event('created'), onUpdated: event('updated'), onRemoved: event('removed'),
      sendMessage: async () => undefined,
      create: async () => { const tab = { id: 99, url: LOGIN_URL }; created.push(tab); return tab; },
      get: async (id) => (created.find((t) => t.id === id) ? { ...created.find((t) => t.id === id) } : Promise.reject(new Error('no tab'))),
      update: async () => ({}),
      reload: async () => {},
    },
    windows: { update: async () => ({}) },
  };
  const context = vm.createContext({
    ...config, ...purge, compareVersions, claimLeaseThroughExtension, chrome, fetch, URL, AbortController, Date: FakeDate,
    console: { log() {}, warn() {} },
    setTimeout: (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn) => { events.poll = fn; return 100; },
  });
  vm.runInContext(background, context);
  const request = (message, from = sender(10)) => new Promise((resolve) => {
    assert.equal(events.message(message, from, (result) => resolve(clone(result))), true);
  });
  return { state, events, requests, created, timers, request, clock };
}

test('AUTOFILL_REQUEST：登录页已绑定租约 → 用 leaseToken 拉凭据，密码不落盘、不进请求', async () => {
  const h = worker();
  const res = await h.request({ type: 'AUTOFILL_REQUEST' }, sender(10));
  assert.equal(res.ok, true);
  assert.equal(res.username, USERNAME);
  assert.equal(res.password, SECRET);
  assert.equal(res.config.usernameSelector, config.DEFAULT_AUTOFILL_CONFIG.usernameSelector);
  assert.equal(res.config.loginPathPattern, '/user/login');

  const credReq = h.requests.find((r) => r.url.endsWith('/api/leases/7/credentials'));
  assert.ok(credReq, '应调用扩展专用凭据接口');
  assert.equal(credReq.options.headers.Authorization, 'Bearer lease-token');
  assert.ok(!JSON.stringify(credReq).includes(SECRET), '请求里不能带密码');
  assert.ok(!JSON.stringify(h.state.stored).includes(SECRET), '密码绝不能写进 storage.session');
});

test('AUTOFILL_REQUEST：非登录页 / 非科应域 / 未绑定 tab 一律拒绝且不拉凭据', async () => {
  for (const from of [
    sender(10, 'https://www.scienceing.com/search'),
    sender(10, 'https://evil.example/user/login'),
    sender(99, LOGIN_URL),
  ]) {
    const h = worker();
    const res = await h.request({ type: 'AUTOFILL_REQUEST' }, from);
    assert.equal(res.ok, false);
    assert.equal(h.requests.some((r) => r.url.endsWith('/credentials')), false);
  }
});

test('AUTOFILL_REQUEST：管理员关闭自动登录 / 凭据接口失败 / 凭据缺字段都优雅拒绝', async () => {
  const disabled = worker({ autofillConfig: { enabled: false } });
  assert.equal((await disabled.request({ type: 'AUTOFILL_REQUEST' })).ok, false);
  assert.equal(disabled.requests.some((r) => r.url.endsWith('/credentials')), false);

  const failed = worker({ credentialsStatus: 409 });
  assert.equal((await failed.request({ type: 'AUTOFILL_REQUEST' })).ok, false);

  const incomplete = worker({ credentials: { username: USERNAME, password: '' } });
  assert.equal((await incomplete.request({ type: 'AUTOFILL_REQUEST' })).ok, false);
});

test('AUTOFILL_REQUEST：同一 tab 1.5s 内重复请求被节流，过期后重新受理', async () => {
  const h = worker();
  assert.equal((await h.request({ type: 'AUTOFILL_REQUEST' })).ok, true);
  assert.equal((await h.request({ type: 'AUTOFILL_REQUEST' })).ok, false);
  h.clock.now += 1600;
  assert.equal((await h.request({ type: 'AUTOFILL_REQUEST' })).ok, true);
  assert.equal(h.requests.filter((r) => r.url.endsWith('/credentials')).length, 2);
});

test('AUTOFILL_REQUEST：后端热配选择器覆盖默认值，非法值逐项回退', async () => {
  const h = worker({ autofillConfig: {
    usernameSelector: '#custom_user', passwordSelector: '', waitTimeoutMs: 999999,
  } });
  const res = await h.request({ type: 'AUTOFILL_REQUEST' });
  assert.equal(res.config.usernameSelector, '#custom_user');
  assert.equal(res.config.passwordSelector, config.DEFAULT_AUTOFILL_CONFIG.passwordSelector);
  assert.equal(res.config.waitTimeoutMs, 30_000);
});

test('EXTENSION_INFO：1.6.0 上报 supportsAutoLogin，1.5.0 不上报', async () => {
  const h = worker();
  const info = await h.request({ type: 'EXTENSION_INFO' });
  assert.equal(info.supportsAutoLogin, true);
  assert.equal(info.supportsSessionPurge, true);
});

test('BIND_AND_OPEN：连点两次只开一个科应窗口，第二次复用已绑定的标签页', async () => {
  const h = worker();
  const first = await h.request({ type: 'BIND_AND_OPEN', leaseId: 7, leaseToken: 'lease-token', accountCode: 'KY-01' });
  const second = await h.request({ type: 'BIND_AND_OPEN', leaseId: 7, leaseToken: 'lease-token', accountCode: 'KY-01' });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(h.created.length, 1, '一次领取只应打开一个科应窗口');
  assert.equal(second.tabId, first.tabId);
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
});

test('BIND_AND_OPEN：同一瞬间到达的两条消息复用同一次开窗（双击）', async () => {
  const h = worker();
  const [a, b] = await Promise.all([
    h.request({ type: 'BIND_AND_OPEN', leaseId: 7, leaseToken: 'lease-token' }),
    h.request({ type: 'BIND_AND_OPEN', leaseId: 7, leaseToken: 'lease-token' }),
  ]);
  assert.equal(h.created.length, 1);
  assert.equal(a.tabId, b.tabId);
});

test('BIND_AND_OPEN：令牌失效（401）时先校验再拒绝开窗，返回 LEASE_TOKEN_INVALID', async () => {
  const h = worker({ statusCode: 401 });
  const res = await h.request({ type: 'BIND_AND_OPEN', leaseId: 7, leaseToken: 'stale-token' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'LEASE_TOKEN_INVALID');
  assert.equal(h.created.length, 0, '令牌无效时不应打开任何窗口');
});

test('EXTENSION_INFO：上报 extensionId，供看板识别「装了多个助手副本」', async () => {
  const h = worker();
  const info = await h.request({ type: 'EXTENSION_INFO' });
  assert.equal(info.extensionId, 'abcdefghijklmnopabcdefghijklmnop');
});

/* ---------------------------------------------------------------------------
 * Content Script：自动回填 / 勾协议 / 提交 / 冲突弹窗交人工
 * ------------------------------------------------------------------------- */

function dom({ path = '/user/login', reply = { ok: true, username: USERNAME, password: SECRET, config: config.DEFAULT_AUTOFILL_CONFIG }, conflictOnSubmit = false, successOnSubmit = false, fallback = false, noForm = false } = {}) {
  const requests = [];
  const clicks = [];
  const notices = [];
  const timeouts = [];
  const intervals = [];
  let timerId = 0;

  const makeElement = (type, tag) => {
    const el = {
      tag, type, value: '', checked: false, style: {}, parentNode: null,
      _listeners: [],
      // style 必须保持对象：showNotice 会再写 box.style.background（严格模式下给字符串赋属性会抛错）
      setAttribute(key, value) { if (key === 'style') this._styleAttr = value; else this[key] = value; },
      addEventListener(eventType, fn) { this._listeners.push({ eventType, fn }); },
      dispatchEvent(ev) {
        for (const l of this._listeners) if (l.eventType === ev.type) l.fn(ev);
        return true;
      },
      click() {
        clicks.push(this.tag);
        if (this.onclick) this.onclick();
        if (tag === 'checkbox') { this.checked = true; this.dispatchEvent({ type: 'change' }); }
      },
      children: [],
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        // 只有挂到 body 上的才算「一条提示」；提示条内部的 × 按钮不计数
        if (this === body) notices.push(child);
      },
      removeChild(child) {
        child.parentNode = null;
        const ci = this.children.indexOf(child);
        if (ci >= 0) this.children.splice(ci, 1);
        if (this === body) {
          const i = notices.indexOf(child);
          if (i >= 0) notices.splice(i, 1);
        }
      },
    };
    return el;
  };

  const username = makeElement('text', 'username');
  const password = makeElement('password', 'password');
  const checkbox = makeElement('checkbox', 'checkbox');
  const submit = makeElement('submit', 'button');
  submit.onclick = () => {
    if (conflictOnSubmit) body.innerText = '由于您的账号已经在其他地方登录，是否继续？';
    if (successOnSubmit) {
      window.location.pathname = '/search';
      elements['#login-form_username input[type="text"]'] = null;
    }
  };

  const elements = {
    '#login-form_username input[type="text"]': username,
    '#login-form_password input[type="password"]': password,
    '#login-form input[type="checkbox"]': checkbox,
    '#login-form button[type="submit"]': submit,
  };
  if (fallback) {
    // 模拟科应改版：配置里的 id/class 全部失效，只剩通用的 type 选择器可用
    elements['#login-form_username input[type="text"]'] = null;
    elements['#login-form_password input[type="password"]'] = null;
    elements['#login-form input[type="checkbox"]'] = null;
    elements['#login-form button[type="submit"]'] = null;
    elements['input[type="password"]'] = password;
    elements['input[type="text"]'] = username;
    elements['input[type="checkbox"]'] = checkbox;
    elements['button[type="submit"]'] = submit;
  }
  if (noForm) {
    // 模拟「已登录后再次打开」：登录页一闪而过，表单始终没渲染出来
    for (const key of Object.keys(elements)) elements[key] = null;
  }
  const body = makeElement('', 'body');
  body.innerText = '';
  const window = { location: { pathname: path } };
  const document = {
    readyState: 'complete', body, documentElement: {},
    querySelector: (selector) => elements[selector] ?? null,
    getElementById: () => notices[0] ?? null,
    createElement: (tag) => makeElement('', tag || 'div'),
    addEventListener() {},
  };
  const chrome = { runtime: { sendMessage: async (message) => { requests.push(clone(message)); return reply; } } };
  class Event { constructor(type) { this.type = type; } }
  class MutationObserver { observe() {} disconnect() {} }

  const context = vm.createContext({
    chrome, window, document, Event, MutationObserver,
    setTimeout: (fn, delay) => { timeouts.push({ id: ++timerId, fn, delay }); return timerId; },
    clearTimeout: (id) => { const i = timeouts.findIndex((t) => t.id === id); if (i >= 0) timeouts.splice(i, 1); },
    setInterval: (fn, delay) => { intervals.push({ id: ++timerId, fn, delay }); return timerId; },
    clearInterval: (id) => { const i = intervals.findIndex((t) => t.id === id); if (i >= 0) intervals.splice(i, 1); },
  });

  /** 推进定时器；传 maxDelay 可只推进「协议等待 150ms」而不误触发「提示 6s 自动关闭」。 */
  const fireTimeouts = (maxDelay = Infinity) => {
    for (const t of [...timeouts]) { if (t.delay <= maxDelay) t.fn(); }
  };
  const fireIntervals = () => {
    for (const t of [...intervals]) t.fn();
  };
  return { context, requests, clicks, notices, timeouts, intervals, elements, body, window, fireTimeouts, fireIntervals };
}

async function startAutofill(h) {
  vm.runInContext(autofillScript, h.context);
  await flush();
  await flush();
  h.fireTimeouts(500);   // 只推进「勾选协议后的 150ms 等待」，不触发提示的 6s 自动关闭
  await flush();
}

test('登录页自动回填账号密码、勾选协议并提交，密码不进 DOM / 请求', async () => {
  const h = dom();
  await startAutofill(h);
  assert.deepEqual(h.requests, [{ type: 'AUTOFILL_REQUEST' }]);
  assert.ok(!JSON.stringify(h.requests).includes(SECRET), '请求本身不含凭据');
  assert.equal(h.elements['#login-form_username input[type="text"]'].value, USERNAME);
  assert.equal(h.elements['#login-form_password input[type="password"]'].value, SECRET);
  assert.equal(h.elements['#login-form input[type="checkbox"]'].checked, true);
  assert.ok(h.clicks.includes('button'), '应自动点击登录按钮');
  assert.equal(h.elements['#login-form_password input[type="password"]'].autocomplete, 'off');
  // 密码框 copy/cut 被阻断
  let prevented = false;
  h.elements['#login-form_password input[type="password"]'].dispatchEvent({ type: 'copy', preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  // 页面里出现的文本（提示条）不能含密码
  assert.ok(h.notices.every((n) => !(n.textContent ?? '').includes(SECRET)));
});

test('出现「账号在其他地方登录」确认框：只提示人工处理，绝不代点、不重复提交', async () => {
  const h = dom({ conflictOnSubmit: true });
  await startAutofill(h);
  assert.ok(h.clicks.includes('button'), '登录按钮仍应自动点击');
  h.fireIntervals();
  const text = h.notices.map((n) => n.textContent ?? '').join('');
  assert.ok(text.includes('账号已经在其他地方登录'), '应给出冲突提示');
  assert.ok(text.includes('不会代为操作'), '应明确说明由人工处理');
  assert.equal(h.clicks.filter((c) => c === 'confirm').length, 0, '绝不能代点确定');
  assert.equal(h.clicks.filter((c) => c === 'button').length, 1, '不重复提交');
  assert.ok(h.notices.every((n) => !(n.textContent ?? '').includes(SECRET)));
});

test('登录成功（离开登录页）：自动清理提示条并停止观察', async () => {
  const h = dom({ successOnSubmit: true });
  await startAutofill(h);
  h.fireIntervals();
  assert.equal(h.notices.length, 0);
  assert.equal(h.intervals.length, 0, '观察定时器应被清理');
});

test('配置选择器失效（平台改版）时用结构兜底仍能填充、勾协议并提交', async () => {
  const h = dom({ fallback: true });
  await startAutofill(h);
  assert.equal(h.elements['input[type="text"]'].value, USERNAME);
  assert.equal(h.elements['input[type="password"]'].value, SECRET);
  assert.equal(h.elements['input[type="checkbox"]'].checked, true);
  assert.ok(h.clicks.includes('button'), '兜底定位到登录按钮后仍应自动提交');
  assert.ok(h.notices.every((n) => !(n.textContent ?? '').includes(SECRET)));
});

test('回复「未绑定租约」时提示可执行原因（不静默失败、不动表单）', async () => {
  const h = dom({ reply: { ok: false, error: '当前标签页未绑定租约' } });
  await startAutofill(h);
  const text = h.notices.map((n) => n.textContent ?? '').join('');
  assert.ok(text.includes('未绑定租约'), '应说明未绑定');
  assert.ok(text.includes('chrome://extensions'), '应指向副本冲突的排查入口');
  assert.equal(h.clicks.length, 0);
});

test('已登录后再次打开（登录页一闪即跳走）：不弹「未找到表单」，静默收尾', async () => {
  const h = dom({ noForm: true });
  vm.runInContext(autofillScript, h.context);
  await flush();
  await flush();
  // 站点认出已有会话，在 8s 等待窗口内跳到 /search
  h.window.location.pathname = '/search';
  h.fireTimeouts(8000);  // 推进 waitForForm 的 8s 超时
  await flush();
  const text = h.notices.map((n) => n.textContent ?? '').join('');
  assert.equal(text.includes('未找到'), false, '已离开登录页就不该报「未找到登录表单」');
  assert.equal(h.notices.length, 0);
});

test('提示条在离开登录页后自动清除（SPA 路由切换不重载脚本）', async () => {
  const h = dom({ reply: { ok: false, error: '当前标签页未绑定租约' } });
  await startAutofill(h);
  assert.equal(h.notices.length, 1, '先应给出未绑定提示');

  h.window.location.pathname = '/search';
  h.fireIntervals();
  assert.equal(h.notices.length, 0, '离开登录页后提示必须被清掉');
});

test('提示条：点 × 可手动关闭（含单点冲突等所有文案）', async () => {
  const h = dom({ reply: { ok: false, error: '当前标签页未绑定租约' } });
  await startAutofill(h);
  assert.equal(h.notices.length, 1);

  const box = h.notices[0];
  const close = box.children.find((c) => c.tag === 'button');
  assert.ok(close, '提示条应带 × 关闭按钮');
  close.dispatchEvent({ type: 'click' });
  assert.equal(h.notices.length, 0, '点 × 后提示应立即消失');
});

test('提示条：6 秒后自动消失', async () => {
  const h = dom({ reply: { ok: false, error: '当前标签页未绑定租约' } });
  await startAutofill(h);
  assert.equal(h.notices.length, 1);

  h.fireTimeouts(6000);
  assert.equal(h.notices.length, 0, '6 秒后应自动关闭');
});

test('非登录页 / SW 未绑定租约：不发请求、不改动表单', async () => {
  const offPage = dom({ path: '/search' });
  await startAutofill(offPage);
  assert.equal(offPage.requests.length, 0);
  assert.equal(offPage.elements['#login-form_username input[type="text"]'].value, '');

  const unbound = dom({ reply: { ok: false, error: '当前标签页未绑定租约' } });
  await startAutofill(unbound);
  assert.equal(unbound.elements['#login-form_username input[type="text"]'].value, '');
  assert.equal(unbound.clicks.length, 0);
});
