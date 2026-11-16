/**
 * 按正式站点域名打包「科应共享账号助手」扩展（线上版）。
 *
 * 与 deploy-lan 的 extension:pack 区别：
 *  - 目标 origin 是 HTTPS 正式域名（默认 appdockai.cn），不是 http://<LAN_IP>:18080；
 *  - 线上 nginx 只反代 /scienceing/，所以 API_BASE / DASHBOARD_URL / DASHBOARD_MY_URL
 *    都必须带 WEB_BASE_PATH 前缀，否则扩展会打到 nginx 的 404；
 *  - extension.json 的 downloadPath 同样带前缀，保证看板「下载助手」入口可达。
 *
 * 用法（默认即为线上配置，可直接执行）：
 *   node scripts/pack-extension-online.mjs
 *   node scripts/pack-extension-online.mjs --origin https://www.appdockai.cn \
 *        --alt https://appdockai.cn --base /scienceing --out dist/extension-online-v1.6.0
 *
 * 产物目录（默认 dist/extension-online-v<manifest 版本>/）：
 *   unpacked/                       可直接「加载已解压的扩展程序」
 *   scienceing-extension.zip        看板下载入口用的固定文件名
 *   extension.json                  包元信息（版本/大小/路径/sha256）
 * 另在 dist/ 放一份版本化归档 scienceing-extension-online-v<version>.zip，便于回溯/回滚。
 */
import { cpSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { dirFilesRecursive, writeZip } from '../deploy-lan/scripts/lib.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(REPO, 'apps', 'extension');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const stripSlash = (s) => s.replace(/\/+$/, '');
const ORIGIN = stripSlash(arg('--origin', 'https://www.appdockai.cn'));
const ALT = stripSlash(arg('--alt', 'https://appdockai.cn'));
const BASE = stripSlash(arg('--base', '/scienceing'));
if (!existsSync(join(SRC, 'manifest.json'))) throw new Error(`扩展源码不存在：${SRC}`);
/** 默认输出目录跟随 manifest 版本，避免每次升版都要手改脚本里的硬编码。 */
const VERSION = JSON.parse(readFileSync(join(SRC, 'manifest.json'), 'utf8')).version;
const OUT = resolve(REPO, arg('--out', `dist/extension-online-v${VERSION}`));

// 产物目录每次重建，避免旧包残留文件被收进 zip（只清理本脚本自己的输出目录）
if (existsSync(OUT)) rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const UNPACKED = join(OUT, 'unpacked');
cpSync(SRC, UNPACKED, { recursive: true, force: true });

// ── 1) manifest：追加正式域名的 host_permissions 与 dashboard content_script matches ──
const manifestPath = join(UNPACKED, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const origins = [...new Set([ORIGIN, ALT])];
for (const origin of origins) {
  const hp = `${origin}/*`;
  if (!manifest.host_permissions.includes(hp)) manifest.host_permissions.push(hp);
}
for (const cs of manifest.content_scripts ?? []) {
  const targets = cs.matches ?? [];
  // 只给「看板」那段注入脚本加域名；科应域那段保持不变
  if (targets.some((m) => /localhost|127\.0\.0\.1|5173/.test(m))) {
    for (const origin of origins) {
      const m = `${origin}/*`;
      if (!targets.includes(m)) targets.push(m);
    }
  }
}
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

// ── 2) config.js：看板/后端地址全部指向「正式域名 + 子路径」 ──
// 注意 DASHBOARD_URL 不能有尾斜杠：background.js 用 `${DASHBOARD_URL}${path}` 拼接，
// path 自带前导 /，多一个斜杠会变成 //my。
const cfgPath = join(UNPACKED, 'src', 'lib', 'config.js');
let cfg = readFileSync(cfgPath, 'utf8');
const originList = [...origins, 'http://localhost:5173', 'http://127.0.0.1:5173']
  .map((o) => `'${o}'`).join(', ');
const repl = (re, value) => {
  if (!re.test(cfg)) throw new Error(`config.js 缺少待替换项：${re}`);
  cfg = cfg.replace(re, value);
};
// 正则必须吃掉行尾分号，否则替换值自带的分号会留下 `;;` 空语句。
repl(/export const DASHBOARD_ORIGINS = \[[^\]]*\];/, `export const DASHBOARD_ORIGINS = [${originList}];`);
repl(/export const DASHBOARD_URL = '[^']*';/, `export const DASHBOARD_URL = '${ORIGIN}${BASE}';`);
repl(/export const DASHBOARD_MY_URL = '[^']*';/, `export const DASHBOARD_MY_URL = '${ORIGIN}${BASE}/my';`);
repl(/export const API_BASE = '[^']*';/, `export const API_BASE = '${ORIGIN}${BASE}';`);
writeFileSync(cfgPath, cfg, 'utf8');

// ── 3) 结构 + 最小权限校验（基于副本自身，不动开发原版） ──
const validate = spawnSync(process.execPath, [join(UNPACKED, 'scripts', 'validate.mjs')], {
  cwd: UNPACKED, encoding: 'utf8', windowsHide: true, timeout: 20_000,
});
const validateOut = `${validate.stdout || ''}${validate.stderr || ''}`.trim();
if (validate.status !== 0) throw new Error(`扩展校验失败：\n${validateOut}`);
console.log(`[validate] ${validateOut}`);

// ── 4) 打 zip（store 模式，零第三方依赖；relPath 用正斜杠） ──
const zipPath = join(OUT, 'scienceing-extension.zip');
const entries = dirFilesRecursive(UNPACKED);
writeZip(zipPath, entries);
const zipBuf = readFileSync(zipPath);

// ── 5) 包元信息：路径带 /scienceing 前缀，与线上 nginx 的 location 一致 ──
const meta = {
  available: true,
  version: manifest.version,
  fileName: 'scienceing-extension.zip',
  size: zipBuf.length,
  downloadPath: `${BASE}/downloads/scienceing-extension.zip`,
  updatedAt: new Date().toISOString(),
  dashboardOrigin: ORIGIN,
  sha256: createHash('sha256').update(zipBuf).digest('hex'),
};
writeFileSync(join(OUT, 'extension.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');

// ── 6) 版本化归档（回溯/回滚用） ──
const archive = join(REPO, 'dist', `scienceing-extension-online-v${manifest.version}.zip`);
copyFileSync(zipPath, archive);

console.log('\n=== 打包完成 ===');
console.log(`版本        : ${manifest.version}`);
console.log(`看板 origin : ${ORIGIN}（备用 ${ALT}）`);
console.log(`API 根      : ${ORIGIN}${BASE}/api/...`);
console.log(`下载路径    : ${meta.downloadPath}`);
console.log(`zip         : ${zipPath} (${zipBuf.length} bytes, ${entries.length} 个文件)`);
console.log(`sha256      : ${meta.sha256}`);
console.log(`解压目录    : ${UNPACKED}`);
console.log(`归档        : ${archive}`);
