/* global chrome, window, document, MutationObserver, Event, setTimeout, clearTimeout, setInterval, clearInterval, globalThis */

/**
 * 科应登录页「自动回填 + 自动登录」（COOKIE-PRD §3.3，2026-11 实装）。
 *
 * 链路：
 *  1. 只在本页是 /user/login 时向 Service Worker 发 AUTOFILL_REQUEST（**请求里不带任何凭据**）；
 *  2. SW 校验该 tab 已绑定 lease → 用 leaseToken 调 GET /api/leases/:id/credentials
 *     → 把 { username, password, config } 作为扩展内部消息回传；
 *  3. 这里用 React 受控组件兼容的「原生 setter + 事件派发」回填账号/密码；
 *  4. 自动勾选用户协议、**自动点击登录按钮**；
 *  5. 若出现「账号已经在其他地方登录」确认框：**绝不代点**，插入页面内提示交人工处理；
 *  6. 无冲突且 URL 离开登录页 / 表单消失 → 视为登录成功，科应自己跳 /search（首页）。
 *  7. 已登录后再次点「打开科应」：站点会打开登录页并立刻跳走，此时**静默收尾**，
 *     绝不弹「未找到登录表单」，提示也会随 SPA 路由切换自动清除（见 watchLeaveLogin）。
 *  8. 所有页面内提示统一带 × 手动关闭，且 6 秒后自动消失（含单点冲突提示，
 *    冲突仍需用户本人在科应弹窗上点「确 定」，助手不代点）。
 *
 * 安全边界（与 COOKIE-PRD §3.2 一致）：
 *  - 密码只在函数局部变量里存活，填充完立即置空；
 *  - 不写 storage、不 console、不向页面 postMessage、不写进 DOM；
 *  - 本脚本运行在扩展的隔离世界，页面 JS 读不到这些变量；
 *  - 密码框额外阻断 copy/cut/paste/拖拽/右键，配合 password-protection.css 隐藏眼睛图标。
 *
 * 选择器与超时由后端 /api/extension/config 的 autofill 字段下发（SW 合并默认值后回传），
 * 科应改版时改系统设置即可，不必重新发版扩展。不使用 eval / new Function。
 */
(() => {
  'use strict';

  const NOTICE_ID = '__scienceing_autofill_notice__';
  const LOGIN_PATH_RE = /\/user\/login/i;
  const FALLBACK_CONFLICT_MARKER = '账号已经在其他地方登录';
  const ELEMENT_POLL_MS = 200;
  const POST_SUBMIT_POLL_MS = 400;
  /** 提交后观察窗口：无冲突 12s；出现冲突（交人工）放宽到 3min。 */
  const OBSERVE_MS = 12_000;
  const CONFLICT_OBSERVE_MS = 180_000;
  /** 勾选协议到点击提交之间的等待：给 React 一次状态更新，避免按钮仍为 disabled。 */
  const AGREEMENT_SETTLE_MS = 150;
  /** 提示条存活时间：6 秒后自动关闭（与看板 toast 一致）。 */
  const NOTICE_TTL_MS = 6000;
  /** 离开登录页的检测间隔：科应是 SPA，路由切换不会重新注入脚本，只能主动轮询路径。 */
  const LEAVE_POLL_MS = 600;

  let started = false;
  let leaveTimer = null;
  let noticeTimer = null;

  function isLoginPage() {
    try {
      return LOGIN_PATH_RE.test(window.location.pathname || '');
    } catch {
      return false;
    }
  }

  /**
   * 离开登录页就收尾。
   *
   * 典型场景：账号已经登录过、未归还想再点一次「打开科应」。站点认出已有会话，
   * 打开登录页后立刻跳到 /search；脚本还在等表单，8 秒后弹「未找到登录表单」，
   * 而这条提示没有任何时机被清掉，会一直盖在页面顶部。
   * 这里用轮询路径兜住 SPA 跳转：一旦不在登录页，立即清提示并停止观察。
   */
  function watchLeaveLogin() {
    if (leaveTimer !== null) return;
    leaveTimer = setInterval(() => {
      if (isLoginPage()) return;
      clearInterval(leaveTimer);
      leaveTimer = null;
      clearNotice();
    }, LEAVE_POLL_MS);
  }

  /** 页面内提示条。只写不含凭据的说明文字，独立节点不影响登录表单。 */
  function showNotice(text, tone) {
    // 已经离开登录页（登录成功 / 站点自动跳走）就不再打扰用户
    if (!isLoginPage()) return;
    try {
      let box = document.getElementById(NOTICE_ID);
      if (!box) {
        box = document.createElement('div');
        box.id = NOTICE_ID;
        box.setAttribute(
          'style',
          'position:fixed;z-index:2147483647;top:16px;left:50%;transform:translateX(-50%);'
            + 'max-width:min(560px,90vw);padding:12px 40px 12px 16px;border-radius:10px;'
            + 'box-shadow:0 8px 28px rgba(0,0,0,.18);font:14px/1.6 system-ui,sans-serif;text-align:center;',
        );
        (document.body || document.documentElement).appendChild(box);
      }
      const warn = tone === 'warn';
      box.style.background = warn ? '#fff7e6' : '#eef6ff';
      box.style.color = warn ? '#8a4b00' : '#0b4a8f';
      box.style.border = `1px solid ${warn ? '#ffd591' : '#91caff'}`;

      // textContent 会清掉旧的子节点，所以先写文案、再重建 × 按钮，保证每次更新都能手动关闭
      box.textContent = text;
      const close = document.createElement('button');
      close.type = 'button';
      close.setAttribute('aria-label', '关闭提示');
      close.setAttribute(
        'style',
        'position:absolute;top:4px;right:8px;border:0;background:transparent;cursor:pointer;'
          + 'font-size:18px;line-height:1;color:inherit;padding:2px 6px;',
      );
      close.textContent = '×';
      close.addEventListener('click', (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
        clearNotice();
      });
      box.appendChild(close);

      // 6 秒自动关闭；新提示替换旧计时器，避免旧 timer 误清新提示
      if (noticeTimer !== null) clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => {
        noticeTimer = null;
        clearNotice();
      }, NOTICE_TTL_MS);
    } catch {
      // 页面 DOM 受限时静默跳过提示，不影响填充主流程
    }
  }

  function clearNotice() {
    if (noticeTimer !== null) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    try {
      const box = document.getElementById(NOTICE_ID);
      if (box && box.parentNode) box.parentNode.removeChild(box);
    } catch {
      // 忽略
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 安全 querySelector：选择器来自后端热配，写错或与线上 DOM 不符时不能抛异常打断流程。 */
  function pick(selector) {
    if (!selector) return null;
    try {
      return document.querySelector(selector);
    } catch {
      return null;
    }
  }

  function pickInside(scope, selector) {
    if (!scope || !selector) return null;
    try {
      return scope.querySelector(selector);
    } catch {
      return null;
    }
  }

  /** 结构型兜底候选：科应改版把 id/class 换掉时，按「密码框 + 同 form 的文本框」仍能定位。 */
  const USERNAME_FALLBACKS = ['input[type="text"]', 'input[type="email"]', 'input[type="tel"]', 'input:not([type])'];
  const SUBMIT_FALLBACKS = ['button[type="submit"]', 'button'];

  /**
   * 解析登录表单（含兜底）：
   *  1. 先用后端下发的选择器；
   *  2. 密码框缺失时退到页面第一个 `input[type=password]`；
   *  3. 账号框缺失时退到「密码框所在 form 内的第一个文本输入」；
   *  4. 协议框 / 登录按钮同理。
   *
   * 为什么必须兜底：自动登录一旦「找不到表单」就是静默失败，用户只看到「没自动填」，
   * 而平台前端一次改版（改 id、换成不带 type 的 input）就会触发这种失败。
   */
  function resolveForm(config) {
    const password = pick(config.passwordSelector) || pick('input[type="password"]');
    if (!password) return null;

    let scope = null;
    try {
      scope = password.form || (typeof password.closest === 'function' ? password.closest('form') : null);
    } catch {
      scope = null;
    }
    if (!scope) scope = document;

    let username = pick(config.usernameSelector);
    if (!username) {
      for (const selector of USERNAME_FALLBACKS) {
        username = pickInside(scope, selector) || pick(selector);
        if (username) break;
      }
    }
    // 极端情况：兜底可能命中密码框自身（无 type 的密码框），避免把账号写进密码框
    if (!username || username === password) return null;

    let agreement = pick(config.agreementSelector) || pickInside(scope, 'input[type="checkbox"]');

    let submit = pick(config.submitSelector);
    if (!submit) {
      for (const selector of SUBMIT_FALLBACKS) {
        submit = pickInside(scope, selector) || pick(selector);
        if (submit) break;
      }
    }
    return { username, password, agreement, submit };
  }

  /** 等表单出现：同步查一次 → 轮询 + MutationObserver 覆盖 SPA 异步渲染。 */
  function waitForForm(config) {
    return new Promise((resolve) => {
      function done(value) {
        clearInterval(poller);
        clearTimeout(deadline);
        if (observer) observer.disconnect();
        resolve(value);
      }

      const immediate = resolveForm(config);
      if (immediate) {
        resolve(immediate);
        return;
      }
      let observer = null;
      const poller = setInterval(() => {
        const hit = resolveForm(config);
        if (hit) done(hit);
      }, ELEMENT_POLL_MS);
      const deadline = setTimeout(() => done(null), Number(config.waitTimeoutMs) || 8000);
      try {
        observer = new MutationObserver(() => {
          const hit = resolveForm(config);
          if (hit) done(hit);
        });
        observer.observe(document.documentElement || document, { childList: true, subtree: true });
      } catch {
        // 没有 MutationObserver 时靠轮询兜底
      }
    });
  }

  /**
   * React 受控组件兼容：绕开 React 在 input 实例上装的 value tracker，
   * 用原型上的原生 setter 写入，再派发 input/change 让 React 的 onChange 收到。
   */
  function setInputValue(input, value) {
    try {
      const proto = Object.getPrototypeOf(input);
      const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
      if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(input, value);
      else input.value = value;
    } catch {
      input.value = value;
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /** 密码框加固：不给看清、不给复制、不给第三方密码管理器抓取。 */
  function hardenPasswordInput(input) {
    try {
      input.setAttribute('autocomplete', 'off');
      input.setAttribute('data-lpignore', 'true');
      input.setAttribute('data-1p-ignore', 'true');
      input.style.userSelect = 'none';
      input.style.webkitUserSelect = 'none';
      for (const type of ['copy', 'cut', 'paste', 'dragstart', 'drop', 'contextmenu']) {
        input.addEventListener(type, (event) => event.preventDefault(), true);
      }
    } catch {
      // 属性受限时忽略，CSS 层仍有 -webkit-text-security 兜底
    }
  }

  /** antd checkbox：点原生 input 才会触发 React onChange，直接改 checked 不会。 */
  function checkAgreement(box) {
    if (!box) return false;
    if (box.checked) return true;
    try {
      box.click();
    } catch {
      // 忽略，走下面的兜底
    }
    if (!box.checked) {
      try {
        const proto = Object.getPrototypeOf(box);
        const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'checked') : null;
        if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(box, true);
        else box.checked = true;
        box.dispatchEvent(new Event('click', { bubbles: true }));
        box.dispatchEvent(new Event('change', { bubbles: true }));
      } catch {
        // 勾不上就明确报错，不静默提交一个必然失败的登录
      }
    }
    return Boolean(box.checked);
  }

  function submitLogin(button) {
    if (!button) return false;
    try {
      button.click();
      return true;
    } catch {
      return false;
    }
  }

  function hasConflict(config) {
    const marker = config.singleSessionMarker || FALLBACK_CONFLICT_MARKER;
    try {
      const text = (document.body && document.body.innerText) || '';
      return text.includes(marker);
    } catch {
      return false;
    }
  }

  /** 表单是否还在页面上：选择器失效时用通用密码框兜底判断，避免误判「登录成功」。 */
  function loginFormGone(config) {
    return !pick(config.usernameSelector) && !pick('input[type="password"]');
  }

  /**
   * 提交后的观察：
   *  - URL 离开 /user/login 或表单消失 → 登录成功，清提示；
   *  - 出现「账号在其他地方登录」→ 提示人工点「确 定」，**不代点、不重复提交**；
   *  - 一直停在登录页又没冲突 → 提示检查密码错误/验证码/风控（常见于占位符密码）。
   */
  function observeAfterSubmit(config) {
    const startedAt = Date.now();
    let conflictSeen = false;
    let failureNotified = false;
    const timer = setInterval(() => {
      const elapsed = Date.now() - startedAt;
      if (!isLoginPage() || loginFormGone(config)) {
        clearInterval(timer);
        clearNotice();
        return;
      }
      if (hasConflict(config)) {
        conflictSeen = true;
        if (!failureNotified) {
          failureNotified = true;
          showNotice('检测到「账号已经在其他地方登录」确认框，请由你本人点击「确 定」继续；助手不会代为操作。', 'warn');
        }
      } else if (!failureNotified && elapsed >= OBSERVE_MS) {
        failureNotified = true;
        showNotice('自动登录暂未完成，请查看页面提示（如密码错误、验证码或账号锁定）；若账号密码尚未托管，请联系管理员。', 'warn');
      }
      if (elapsed >= (conflictSeen ? CONFLICT_OBSERVE_MS : OBSERVE_MS + 1000)) {
        clearInterval(timer);
      }
    }, POST_SUBMIT_POLL_MS);
  }

  async function fillAndLogin(reply) {
    const config = reply.config || {};
    const credentials = { username: reply.username, password: reply.password };
    const form = await waitForForm(config);

    // 等待期间已经离开登录页 = 站点认出已有会话并自动跳走（重复点「打开科应」的常见结果）。
    // 这不是失败，静默收尾，绝不能弹「未找到登录表单」。
    if (!isLoginPage()) {
      clearNotice();
      return;
    }

    if (!form) {
      showNotice('自动填充失败：未找到科应登录表单（账号框 / 密码框）。可能页面尚未渲染完成或平台已改版，请刷新重试；持续失败请联系管理员。', 'warn');
      return;
    }

    setInputValue(form.username, credentials.username);
    // 用户名失焦触发 antd Form 校验，避免「请输入用户名」红字残留
    form.username.dispatchEvent(new Event('blur', { bubbles: true }));
    setInputValue(form.password, credentials.password);
    hardenPasswordInput(form.password);
    // 填充完即焚：清掉局部变量里的凭据
    credentials.username = '';
    credentials.password = '';

    if (!form.agreement) {
      showNotice('账号密码已自动填充，但未找到用户协议勾选项，请手动勾选后点击登录。', 'warn');
      return;
    }
    if (!checkAgreement(form.agreement)) {
      showNotice('账号密码已自动填充，但用户协议未能自动勾选，请手动勾选后点击登录。', 'warn');
      return;
    }
    await sleep(AGREEMENT_SETTLE_MS);
    if (hasConflict(config)) {
      showNotice('检测到「账号已经在其他地方登录」确认框，请由你本人点击「确 定」继续；助手不会代为操作。', 'warn');
      return;
    }
    if (!submitLogin(form.submit)) {
      showNotice('账号密码已自动填充，但未找到登录按钮，请手动点击登录。', 'warn');
      return;
    }
    observeAfterSubmit(config);
  }

  /**
   * 把 SW 的拒绝原因翻译成「用户能照着做」的提示。
   *
   * 自动填充失败时静默跳过最难排查：用户只看到「没自动填」，分不清是没绑定租约、
   * 凭据不可用还是管理员关了功能。这里统一给出一条可执行说明。
   */
  function describeAutofillSkip(error) {
    const reason = String(error || '');
    if (reason.includes('未绑定')) {
      return '本页未绑定租约，无法自动填充。请从看板点「打开科应」进入；若曾多开助手副本，请到 chrome://extensions 只保留一个。';
    }
    if (reason.includes('凭据')) {
      return '自动填充已跳过：当前租约凭据不可用。请回看板重新点「打开科应」绑定；多次失败请联系管理员。';
    }
    if (reason.includes('关闭')) {
      return '自动填充已跳过：管理员已关闭自动登录。请在科应页面手动登录，或联系管理员开启。';
    }
    if (reason.includes('频繁')) {
      return '自动填充已跳过：请求过于频繁，请刷新本页重试。';
    }
    return `自动填充已跳过：${reason || '未知原因'}。请刷新本页重试；持续失败请联系管理员。`;
  }

  async function start() {
    if (started || !isLoginPage()) return;
    started = true;
    // 无论在等表单、等凭据还是提交后，一旦离开登录页立刻清提示（SPA 跳转不会重载脚本）
    watchLeaveLogin();
    let reply = null;
    try {
      // 请求里不含任何凭据；SW 校验 tab 绑定后才回传密码。
      reply = await chrome.runtime.sendMessage({ type: 'AUTOFILL_REQUEST' });
    } catch {
      return; // SW 不可达：静默跳过，不打扰用户
    }
    if (!reply) return;
    if (!reply.ok) {
      showNotice(describeAutofillSkip(reply.error), 'warn');
      return;
    }
    try {
      await fillAndLogin(reply);
    } catch {
      showNotice('自动登录未成功，请刷新本页重试或联系管理员。', 'warn');
    } finally {
      reply.username = '';
      reply.password = '';
      reply = null;
    }
  }

  // 暴露给调试与单元测试；不向页面 postMessage，页面 JS 读不到（隔离世界）。
  globalThis.__scienceingAutofill = { start, isLoginPage };

  try {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => void start());
    else void start();
  } catch {
    void start();
  }
})();
