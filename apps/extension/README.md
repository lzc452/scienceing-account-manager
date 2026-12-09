# 科应共享账号助手（Chrome / Edge Manifest V3）

浏览器扩展做五件事（PRD §8.1）：检查插件状态、建立 Lease↔科应 Tab 绑定、监听页面真实操作、显示账号状态悬浮窗、**打开科应时自动填充并登录**。已交付 t9 扩展核心 + t10 Activity/悬浮窗 + t11 归还清理 + **t12 自动登录（1.6.0 起）**。

## 目录结构

```text
apps/extension/
├── manifest.json                 MV3 清单（最小权限：tabs + storage；只注入看板域 + 科应域）
├── src/
│   ├── background.js             module SW：握手/领取证明 / BIND_AND_OPEN / AUTOFILL_REQUEST / Tab 继承 / 状态轮询 / Activity 节流上报 / 悬浮窗跳转
│   ├── lib/
│   │   ├── claim.js              一次性领取证明 + 领取请求（纯函数，可单测）
│   │   ├── config.js             域名/后端地址 + 自动填充默认配置（部署时替换）
│   │   ├── purge.js              归还清理判定（纯函数，可单测）
│   │   └── version.js            纯函数版本比较（node:test 覆盖）
│   ├── content/
│   │   ├── dashboard.js          看板域：握手 EXTENSION_PING/EXTENSION_READY + BIND_AND_OPEN
│   │   └── scienceing/
│   │       ├── autofill.js       科应登录页：自动回填 / 勾协议 / 提交；冲突弹窗交人工（绝不代点）
│   │       ├── password-protection.css  隐藏密码眼睛图标、禁止选中复制
│   │       └── scienceing.js     科应域：Activity 监听 + 状态推送驱动 + 本机会话清理
│   └── panel/
│       └── panel.js              Shadow DOM 悬浮窗五态（#__scienceing_account_assistant__）
├── scripts/validate.mjs          「构建」= 结构校验 + 最小权限审计（无打包，unpacked 直载）
└── test/                         version / claim / purge / binding / autofill 等 node:test 单测
```

## 安装（手动加载已解压扩展，PRD §53）

1. 确认本目录即扩展根目录（含 `manifest.json`）。
2. Chrome：打开 `chrome://extensions`；Edge：打开 `edge://extensions`。
3. 打开右上角「开发者模式」。
4. 点「加载已解压的扩展程序」，选择 `apps/extension` 目录。
5. 保持此目录不动（unpacked 扩展依赖原目录，PRD §53）。

## 地址配置（部署必读）

**不要手工改** `manifest.json` 与 `src/lib/config.js` —— 看板域与后端域都已由部署脚本自动替换。

| 项 | 开发默认值 | 说明 |
|---|---|---|
| 看板域 | `http://localhost:5173`（Vite） | `manifest.json` content_scripts.matches + `src/lib/config.js` DASHBOARD_ORIGINS / DASHBOARD_URL / DASHBOARD_MY_URL |
| 后端域 | `http://localhost:3000`（NestJS） | `manifest.json` host_permissions + `src/lib/config.js` API_BASE（生产为看板同源） |
| 科应域 | `https://www.scienceing.com` | **无需替换**，开发与生产一致 |

两条部署路径各自有自动化脚本：

- **局域网（Windows）**：`deploy-lan` 的 `extension:pack`（见 `deploy-lan/README.md`）
- **云端（腾讯云轻量）**：`node deploy-cloud/scripts/patch-extension.mjs --host <IP 或域名>`

云端脚本除了替换地址，还会往 `manifest.json` 注入 `key`（RSA 公钥）以**固定扩展 ID** —— 未打包扩展的 ID 原本由解压路径派生，不固定就无法把后端 CORS 来源收敛到具体 ID。私钥落在 `deploy-cloud/extension-key.pem`，必须离线备份。

完整流程见 `docs/install-extension.md` §4。

科应真实域名请以正式开通通知为准（[科应全球创新数据平台 Scienceing](https://www.lib.szu.edu.cn/node/18772) 等试用页）。

## 握手协议（看板 ↔ 扩展，PRD §10）

看板页面与扩展 Content Script 通过受控 `window.postMessage` 通信；扩展内部再经 `chrome.runtime` 通信。

```text
看板广播 → 扩展：{ source:'scienceing-dashboard', type:'EXTENSION_PING' }
扩展应答 → 看板：{ source:'scienceing-extension', type:'EXTENSION_READY',
                    version:'1.6.1', extensionId:'<chrome.runtime.id>',
                    status:'ready'|'outdated'|'error',
                    minimumVersion:'1.0.0', latestVersion:'1.6.1',
                    supportsAccountSelection:true, supportsSessionPurge:true, supportsAutoLogin:true }
```

- 看板侧 8 秒窗口内未收到 `EXTENSION_READY` 判「未安装」，禁用领取（PRD §10）；期间每 1.2s 重发一次 ping，避免 MV3 SW 冷启动被误判。
- `status` 语义：`ready` 就绪；`outdated` 版本低于 `GET /api/extension/config` 的 `minimumVersion`（禁止领取，PRD §11/R4）；`error` 后端不可达（PRD §45 系统不可用，看板应禁领取）。
- 额外提供 document 自定义事件 `scienceing:extension-ready`（detail 同 EXTENSION_READY），看板可不实现 ping 广播而直接监听。
- `supportsAccountSelection` 为 true 才启用定向领取；旧扩展缺少此字段时保持禁用，防止丢弃账号编号后普通领取。
- **`extensionId` 用于识别「同一浏览器装了多个助手副本」**：每个副本都有自己的 Service Worker 与 tab 绑定，
  会让「打开科应」一次开出多个登录页，且只有开窗的那个副本持有租约（另一个的悬浮窗显示「未绑」、
  自动填充被跳过）。看板统计应答来源数量 >1 时在状态条提示「请只保留一个」。

看板侧最小接线（apps/web，非本包范围，供前端对接参考）：

```js
window.postMessage({ source: 'scienceing-dashboard', type: 'EXTENSION_PING' }, '*')
window.addEventListener('message', (e) => {
  if (e.source !== window || e.data?.source !== 'scienceing-extension') return
  if (e.data?.type === 'EXTENSION_READY') { /* 更新 pluginState：ready/outdated/error */ }
})
```

## 运行时消息（content script ↔ worker）

| 方向 | 消息 | 载荷 → 返回 |
|---|---|---|
| dashboard → worker | `EXTENSION_INFO` | → `{ version, extensionId, status, minimumVersion, latestVersion, supportsAccountSelection, supportsSessionPurge, supportsAutoLogin }` |
| dashboard → worker | `CLAIM_LEASE` | `{ authToken, accountId? }` → 扩展先申请一次性证明，再领取账号；返回 `{ ok, data?, error? }` |
| dashboard → worker | `BIND_AND_OPEN` | `{ leaseId, leaseToken, accountCode? }` → `{ ok, leaseId, tabId, reused }`；同一租约重复点击复用已打开的登录页（连点只开一个窗口） |
| scienceing → worker | `GET_TAB_LEASE` | → `{ bound, leaseId?, accountCode? }` |
| scienceing → worker | `GET_LEASE_STATUS` | `{ leaseId }` → `{ ok, leaseId, status }` |
| scienceing → worker | `REPORT_ACTIVITY` | `{ leaseId }` → `{ ok, reported }`（worker 5~10s 节流合并后 POST） |
| scienceing → worker | `OPEN_DASHBOARD` | `{ path }` → `{ ok, tabId }`（立即归还确认 / 返回看板跳转） |
| scienceing → worker | `AUTOFILL_REQUEST` | 无凭据 → `{ ok, username, password, config }`（仅登录页；见下节） |
| worker → scienceing tab | `LEASE_STATUS`（含 config 阈值）/ `LEASE_RELEASED` / `LEASE_SERVICE_ERROR` | 状态推送（驱动悬浮窗） |
| worker → scienceing tab | `LEASE_BOUND` / `LEASE_UNBOUND` | `{ leaseId?, accountCode? }`，晚绑定启用操作监听，离开受支持域名后停止续期 |

## 自动登录（t12，1.6.0 起；COOKIE-PRD §3.1 / §3.3）

点「打开科应」→ SW 打开 **`https://www.scienceing.com/user/login`**（不再是首页）并绑定该 tab。登录页 content script `autofill.js` 只在 `location.pathname` 命中 `/user/login` 时发 `AUTOFILL_REQUEST`（**请求不含凭据**）：

1. SW 校验：科应域 → 登录页路径 → tab 已绑定 lease → leaseToken 仍在 → 1.5s 节流；
2. SW 带 `Authorization: Bearer <leaseToken>` 调 `GET /api/leases/:id/credentials`（后端 60s 内最多 5 次，租约非 ACTIVE 返回 409 `LEASE_NOT_ACTIVE`）；
3. 凭据作为**扩展内部消息**回传给该 tab，自动回填（React 兼容的原生 setter）、勾选用户协议、点击登录；
4. 若正文出现「账号已经在其他地方登录」→ 插入提示条，**绝不代点「确 定」**，交人工处理；
5. 无冲突且 URL 离开 `/user/login` → 科应自己跳 `/search`（首页），助手清理提示条并停表。

**凭据红线**：看板 `POST /api/leases` 与 `GET /api/leases/current` 返回不含 password 的 `AccountView`；密码只在 SW 内存与扩展内部消息里瞬时存在，**不写 storage、不打印、不向页面 postMessage、不进 DOM**，填充完立即置空。仍**不申请** `scripting` / `activeTab` 权限，最小权限审计不变。

选择器、冲突标记、超时由 `GET /api/extension/config` 的 `autofill` 字段热配（科应改版不必发版扩展）；`autofill_enabled=0` 可一键关闭。看板对 `supportsAutoLogin=false`（版本 < 1.6.0）的扩展硬禁用「打开科应」按钮。

**选择器兜底（1.6.1）**：热配选择器全部落空时，按结构定位——页面第一个 `input[type=password]`，以及它所在 `form` 里的第一个文本输入 / 复选框 / `button[type=submit]`。平台把 id、class 改掉也不会静默失败；仍找不到表单时页面顶部给出明确提示（而不是「什么都没发生」）。
**未绑定提示（1.6.1）**：`AUTOFILL_REQUEST` 返回「当前标签页未绑定租约」时不再静默跳过，而是提示「请从看板点『打开科应』；若多开助手副本，请只保留一个」。
**已登录不再误报（1.6.3）**：账号登录成功后未归还又点一次「打开科应」时，站点会打开登录页并立刻跳走（已登录），此前会等表单 8s 后弹「未找到科应登录表单」，且提示不会被清除。现在：① 等待期间离开登录页即静默收尾、不弹提示；② `watchLeaveLogin` 轮询路径，一旦不在登录页就清除提示（SPA 路由切换不重载脚本）；③ 复用到已登录的科应标签页时，`BIND_ACK` 返回 `alreadySignedIn:true`，看板提示「已切到科应页面」而不是「正在自动填充」。
**提示可关闭（1.6.4）**：`showNotice` 产生的所有页面内提示（含单点冲突、凭据不可用、未找到表单等 12 种文案）统一带右上角 `×` 手动关闭按钮，且 **6 秒后自动消失**，与看板 toast 行为一致；新提示替换旧计时器，避免旧 timer 误清新提示。注意：单点冲突提示的自动消失**不影响**人工处理——科应弹窗上的「确 定」仍需用户本人点击，助手不代点。

**Keta 智能体页（1.6.5）**：科应新建的 `https://keta.scienceing.com/` 使用同一套共享账号，但它是独立子域，旧的 `matches` / `SCIENCEING_ORIGINS` 只覆盖 `www.scienceing.com` 与裸域，content script 根本不注入——没有悬浮窗、Activity 不续期、归还时也不清该域会话。现在 ① manifest 增加 keta 的 `host_permissions`，并新增一个**更窄的注入块**：只注入 `scienceing.js` + `panel.js`（不注入 `autofill.js` / 密码框样式，因为 keta 没有 `/user/login`）；② `SCIENCEING_ORIGINS` 增加 keta，后台 `isScienceingUrl()` 认它，租约绑定 / Activity 上报 / `browsingData` 清理都覆盖它。
注意：直接手输网址打开 keta 仍按既有设计视为「未绑」（需从看板点「打开科应」登录后在同一标签页跳转，或从已绑定页面点链接打开新标签页继承绑定）才计入续期。

**重复副本（1.6.1）**：`extensionId` 用于看板识别多副本；`BIND_AND_OPEN` 对同一租约幂等（连点复用同一标签页，`reused:true`）；悬浮窗宿主已存在时按绑定状态让位/接管，避免已绑定的页面被另一个副本的「未绑」环盖住。

领取时，worker 以 `chrome-extension://<runtime.id>` Origin 调用 `POST /api/extension/claim-proof`，再把短时一次性 `extensionProof` 提交给 `POST /api/leases`。证明绑定当前用户、扩展 ID 与版本且消费后失效；普通看板页面仅伪造请求体版本号无法领取。企业部署建议同时设置后端 `SCIENCEING_EXTENSION_IDS` 白名单。

1.4.0 起，`CLAIM_LEASE` 可携带正整数 `accountId`，内容脚本和后台完整转发至领取请求。失败直接返回状态及错误 code，不改为普通领取。成功领取的 token 会更新当前租约，旧 token 的迟到轮询响应不会清除新绑定。

新标签先保存可信父标签的候选绑定，确认网址属于 `SCIENCEING_ORIGINS` 后才绑定；候选与绑定均保存在会话存储中，后台恢复完成后再处理事件。无法确认的页面显示未绑定，由用户从看板重新打开。外部网站不继承租约，父标签关闭不影响已绑定子标签。租约进入回收或其他非 ACTIVE 状态后清除全部绑定和待发续期计时器。

## Activity 与悬浮窗（t10，PRD §17/§18/§20/§21/§22/§44）

- **监听**：仅 `pointerdown / keydown / wheel / touchstart`，且 `event.isTrusted === true`；不监听 `mousemove`（PRD §17.2）。
- **排除插件 UI**：通过 `event.composedPath()` 判断是否命中 `#__scienceing_account_assistant__`，命中即 return（点击「立即归还」不续期，PRD §44）。
- **节流**：content script 本地 2s 粗节流 → worker 5~10s 合并（读 config `activityThrottleSeconds`，夹紧 5~10）→ `POST /api/leases/{id}/activity`，body 仅 `{ leaseToken, event:'activity' }`（PRD §9，不采集搜索词/正文/输入/Cookie/密码）。
- **悬浮窗（缩小面板）**（Shadow DOM `#__scienceing_account_assistant__`，右下角 48×48，radius 10px，白底）：默认仅显示「预计释放时间环」——环形逆时针倒计时，环内居中文字「释放时间」（8px）。环色随剩余时间：超过 2h 绿 / 1–2h 黄 / 不超过 1h 红（数据源仅后端 `expiresAt`）。点击面板展开小型浮层（账号 + 预计释放 + 立即归还 / 返回看板）。
  - ① 正常（绿环）② 警告（黄环，剩余 1–2h）③ 临界（红环，剩余 ≤1h，自动弹一次提醒 Modal：继续使用 / 立即归还，含实时倒计时）④ 已释放（灰环「已释放」+ 弹窗仅「返回看板」）⑤ 连接异常（琥珀环「异常」，冻结本地倒计时）。另有未绑定（灰环「未绑」）。
- **倒计时**：数据源仅后端 `expiresAt`；本地每 1s 只做渲染，不自行决定 `last_activity_at`（PRD §19）。
- **立即归还**：Shadow DOM 确认弹窗 → 打开看板 `/my` 完成释放确认（release 端点需用户会话，扩展按 PRD §43 只持有 leaseToken，不存用户会话，故跳转看板完成）。

## 手动验证

### t9（握手/绑定/多 Tab）

1. **看板检测版本**：打开看板页 Console 执行 `window.postMessage({source:'scienceing-dashboard',type:'EXTENSION_PING'},'*')`，`message` 事件应收 `EXTENSION_READY`（version/status）。
2. **绑定**：`window.postMessage({source:'scienceing-dashboard',type:'BIND_AND_OPEN',leaseId:1,leaseToken:'<token>'},'*')`；Service Worker 控制台（`chrome://extensions` → 本扩展 → 检查视图 service worker）应打印 `BIND_AND_OPEN { tabId, leaseId }`。
3. **多 Tab 继承**：已绑定科应 Tab 内 Ctrl+点击链接，受支持域名的新页面应显示同一租约的倒计时；关闭父页面后子页面仍可正常续期。

### t10（Activity / 悬浮窗）

1. **Activity 续期**：绑定后，在科应页真实点击/滚动/按键 → Worker 控制台 `POST /api/leases/{id}/activity`；后端 `last_activity_at` 更新（DB 或 `/api/leases/{id}/status` 验证），悬浮窗「无操作」回到 ~00:00。
2. **倒计时刷新**：悬浮窗「预计释放」每 1s 递减；操作页面后回到 ~24:00:00。
3. **阈值态切换**：临时调整 `system_settings.warning_hours`、`critical_warning_hours`（管理端单位为小时；`GET /api/extension/config` 仍以秒下发）观察 ②/③ 态；临界态 Modal 只弹一次。
4. **立即归还不续期**：点击悬浮窗「立即归还」→ 确认弹窗 → 打开看板 `/my`；期间不触发 `REPORT_ACTIVITY`（Worker 控制台无新增 activity POST）。

## 权限与隐私（PRD §9 / §43 / §44）

- 权限仅 `tabs`（读 `openerTabId`）+ `storage`（`chrome.storage.session` 会话级折叠记忆，浏览器关闭即清空）。
- 不申请 `cookies` / `history` / `webRequest` / `scripting` 等多余权限；`scripts/validate.mjs` 审计拦截。
- 只保存 `leaseToken`（短期随机值，PRD §43）；**绝不采集/保存**搜索词、正文、输入、Cookie、科应密码、管理员凭据（PRD §9）。

## 校验命令

```bash
pnpm --filter @scienceing/extension build   # 结构 + 最小权限审计
pnpm --filter @scienceing/extension test    # 版本、领取、标签绑定与内容脚本行为（node:test）
```

连续使用的一期边界、接口与验收见 `docs/superpowers/specs/2026-10-10-account-continuity-design.md`。
