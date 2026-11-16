/**
 * 核查线上 1.5.0 扩展的 PURGE（零改密）回收链路是否真的跑通。
 *
 * 使用场景：用户按「重装 1.5.0 扩展 → 领取 → 打开科应 → 归还」操作完之后运行。
 *   node scripts/verify-online-purge.mjs            断言模式（给出 PASS/FAIL + 退出码）
 *   node scripts/verify-online-purge.mjs --snapshot  只看快照，不做断言
 *
 * 只读：通过 ssh 在容器内以 readOnly 打开数据库，不改动任何线上数据。
 * 前提：本机已配置 `ssh aliyun-ops`（见 .workbuddy/memory/MEMORY.md 的线上服务器章节）。
 */
import { spawnSync } from 'node:child_process';

// 2026-11-11 15:23 基线：改密任务 1 FAILED + 2 SUCCESS，审计中还没有任何 PURGE 记录。
const BASELINE = { resetJobFailed: 1, resetJobSuccess: 2, purgeAudits: 0 };

const REMOTE_JS = `
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const db = new DatabaseSync('/data/scienceing.prod.db', { readOnly: true });
const meta = JSON.parse(fs.readFileSync('/app/apps/web/dist/downloads/extension.json', 'utf8'));
const out = {
  packageVersion: meta.version,
  packageSha256: meta.sha256,
  settings: Object.fromEntries(
    db.prepare("SELECT key,value FROM system_settings WHERE key LIKE 'extension_%'").all().map(r => [r.key, r.value])
  ),
  accounts: db.prepare('SELECT id,code,status FROM scienceing_accounts ORDER BY code').all(),
  recentLeases: db.prepare(
    'SELECT id,account_id,status,extension_version,release_reason,released_at,purge_ack_at,purge_method,purge_detail FROM leases ORDER BY id DESC LIMIT 5'
  ).all(),
  purgeAudits: db.prepare(
    "SELECT id,action,result,metadata,created_at FROM audit_logs WHERE action LIKE '%PURGE%' OR action LIKE '%SESSION%' ORDER BY id DESC LIMIT 5"
  ).all(),
  resetAudits: db.prepare(
    "SELECT id,action,created_at FROM audit_logs WHERE action LIKE 'RESET_%' ORDER BY id DESC LIMIT 5"
  ).all(),
  resetJobs: db.prepare('SELECT status,COUNT(*) AS c FROM reset_jobs GROUP BY status').all(),
};
console.log(JSON.stringify(out));
db.close();
`;

const b64 = Buffer.from(REMOTE_JS, 'utf8').toString('base64');
// 逐行交给远程 shell；用分号断开 node 调用，保证即使它失败也能拿到 rc 并清理临时文件。
const remote = [
  `echo ${b64} | base64 -d > /tmp/verify-purge.cjs`,
  'docker cp /tmp/verify-purge.cjs scienceing-local-app:/tmp/verify-purge.cjs >/dev/null',
  'docker exec scienceing-local-app node /tmp/verify-purge.cjs',
  'rc=$?',
  'rm -f /tmp/verify-purge.cjs',
  'docker exec scienceing-local-app rm -f /tmp/verify-purge.cjs >/dev/null 2>&1 || true',
  'exit $rc',
].join('\n');

const result = spawnSync('ssh', ['aliyun-ops', remote], { encoding: 'utf8', timeout: 60_000 });
if (result.error) throw result.error;
if (result.status !== 0) {
  console.error('远程读取失败：', (result.stderr || result.stdout || '').trim().slice(0, 800));
  process.exit(1);
}

let data;
try {
  data = JSON.parse(result.stdout.trim());
} catch {
  console.error('远程输出不是 JSON：\n' + result.stdout.slice(0, 800));
  process.exit(1);
}

const semverAtLeast = (a, b) => {
  const pa = String(a || '0.0.0').split('.').map(Number);
  const pb = String(b || '0.0.0').split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return true;
};

console.log('=== 线上快照 ===');
console.log(`下载包版本 : ${data.packageVersion}  (${data.packageSha256?.slice(0, 12)}…)`);
console.log(`版本设置   : latest=${data.settings.extension_latest_version} min=${data.settings.extension_min_version}`);
console.log(`改密任务   : ${data.resetJobs.map((r) => `${r.status}=${r.c}`).join(' ') || '无'}`);
console.log('最近租约   :');
for (const l of data.recentLeases) {
  console.log(`  #${l.id} account=${l.account_id} ${l.status} ext=${l.extension_version} purge=${l.purge_method || '-'} ack=${l.purge_ack_at || '-'}`);
}
console.log('PURGE 审计 :');
for (const a of data.purgeAudits) console.log(`  #${a.id} ${a.action} ${a.result} ${a.created_at}`);
if (!data.purgeAudits.length) console.log('  （暂无，等待用户完成一次归还）');

if (process.argv.includes('--snapshot')) process.exit(0);

const checks = [];
const check = (name, ok, detail) => checks.push({ name, ok, detail });
const jobs = Object.fromEntries(data.resetJobs.map((r) => [r.status, r.c]));
const latestLease = data.recentLeases[0];
const purged = data.purgeAudits.filter((a) => /PURGE|SESSION_PURGED/i.test(a.action));

check('下载包为 1.5.0', data.packageVersion === '1.5.0', String(data.packageVersion));
check('系统设置 extension_latest_version=1.5.0', data.settings.extension_latest_version === '1.5.0', String(data.settings.extension_latest_version));
check('最近一次租约由 1.5.0 扩展归还', !!latestLease && semverAtLeast(latestLease.extension_version, '1.5.0'),
  latestLease ? `ext=${latestLease.extension_version}` : '无租约');
check('清理回执已收到（purge_ack_at 非空）', !!latestLease?.purge_ack_at, latestLease?.purge_ack_at || '空');
check('清理方式为 PAGE（非改密）', /PAGE/i.test(latestLease?.purge_method || ''), latestLease?.purge_method || '空');
check('产生 SESSION_PURGED 类审计', purged.length > BASELINE.purgeAudits, `新增 ${purged.length - BASELINE.purgeAudits} 条`);
check('归还账号回到 AVAILABLE', !!latestLease && (data.accounts.find((a) => a.id === latestLease.account_id)?.status === 'AVAILABLE'),
  latestLease ? String(data.accounts.find((a) => a.id === latestLease.account_id)?.status) : '无租约');
check('没有新增改密任务（零改密）', (jobs.FAILED || 0) === BASELINE.resetJobFailed && (jobs.SUCCESS || 0) === BASELINE.resetJobSuccess,
  `FAILED=${jobs.FAILED || 0} SUCCESS=${jobs.SUCCESS || 0}`);

console.log('\n=== 验收断言 ===');
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`);
if (failed.length) {
  console.log(failed.some((c) => c.name.includes('PURGE') || c.name.includes('回执'))
    ? '提示：若尚未完成「重装 1.5.0 → 领取 → 归还」，这些 FAIL 属预期。'
    : '');
  process.exitCode = 1;
}
