import { Controller, Get, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseService } from '../../db/database.service';
import { AuthGuard } from '../../guards/auth.guard';
import { CurrentUser } from '../../guards/current-user.decorator';
import type { AuthUser } from '../auth/auth.types';
import { ExtensionProofService } from './extension-proof.service';
import { isVersionAtLeast } from '../../lib/version';

/** 部署时由 deploy-lan 产出的扩展包元信息（apps/web/dist/downloads/extension.json）。 */
interface ExtensionPackageMeta {
  available: boolean;
  version?: string;
  fileName?: string;
  size?: number;
  downloadPath?: string;
  updatedAt?: string;
  dashboardOrigin?: string;
  extensionId?: string;
  sha256?: string;
}

// 编译产物位于 apps/server/dist/modules/extension → 上溯 4 级到 apps/，再进 web/dist/downloads
// （docker / 自定义目录可用 EXTENSION_DOWNLOAD_DIR 覆盖）
const DOWNLOAD_DIR = resolve(
  process.env.EXTENSION_DOWNLOAD_DIR || join(__dirname, '..', '..', '..', '..', 'web', 'dist', 'downloads'),
);
const PACKAGE_JSON = join(DOWNLOAD_DIR, 'extension.json');

/**
 * 读取扩展下载包元信息。
 *
 * 包由 `deploy-lan` 的 extension:pack 生成（zip + extension.json 落在前端静态目录，
 * 由网关直接托管在 /downloads/*）。未打包（或包被清理）时 available=false，
 * 前端据此提示「执行 deploy 后可用」而不是给出一个必然 404 的链接。
 */
function readPackage(): ExtensionPackageMeta {
  if (!existsSync(PACKAGE_JSON)) return { available: false };
  try {
    const meta = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8'));
    const zip = meta.fileName ? join(DOWNLOAD_DIR, meta.fileName) : '';
    if (!zip || !existsSync(zip)) return { available: false };
    return {
      available: true,
      version: meta.version,
      fileName: meta.fileName,
      size: meta.size ?? statSync(zip).size,
      downloadPath: meta.downloadPath ?? `/downloads/${meta.fileName}`,
      updatedAt: meta.updatedAt,
      dashboardOrigin: meta.dashboardOrigin,
      extensionId: meta.extensionId,
      sha256: meta.sha256,
    };
  } catch {
    return { available: false };
  }
}

@Controller('extension')
export class ExtensionController {
  constructor(
    private readonly dbService: DatabaseService,
    private readonly extensionProofs: ExtensionProofService,
  ) {}

  /** 插件配置（PRD §11 / §40），游客可访问。 */
  @Get('config')
  config() {
    const settings = this.readSettings();
    const extensionPackage = readPackage();
    const latestVersion = settings['extension_latest_version'] ?? '1.4.0';
    return {
      minimumVersion: settings['extension_min_version'] ?? '1.0.0',
      latestVersion: extensionPackage.version && isVersionAtLeast(extensionPackage.version, latestVersion)
        ? extensionPackage.version : latestVersion,
      activityThrottleSeconds: Number(settings['activity_throttle_seconds'] ?? 5),
      // 管理端三条租约规则统一按小时配置；扩展协议继续按秒下发，兼容已安装版本。
      warningSeconds: this.numericSetting(settings, 'warning_hours', 2) * 60 * 60,
      criticalWarningSeconds: this.numericSetting(settings, 'critical_warning_hours', 1) * 60 * 60,
      inactivityTimeoutSeconds: this.numericSetting(settings, 'inactivity_timeout_hours', 24) * 60 * 60,
      // 回收协议：扩展据此决定「归还时是否需要清理本机会话并回执」。
      // recycleMode=ROTATE 时扩展什么都不用做（服务端会改密），这是紧急止血开关。
      // purgeGateVersion 同时下发，方便扩展自行判断（低于该版本即使服务端说 PURGE 也不该尝试）。
      recycleMode: settings['recycle_mode'] === 'ROTATE' ? 'ROTATE' : 'PURGE',
      purgeAckTimeoutSeconds: this.numericSetting(settings, 'purge_ack_timeout_seconds', 120),
      purgeGateVersion: settings['purge_gate_min_version'] ?? '1.5.0',
      // 自动登录（COOKIE-PRD §3.10）：登录页地址与选择器全部后端热配，
      // 科应改版时改系统设置即可，不必重新发版扩展。扩展侧另有内置默认值兜底。
      autofill: {
        enabled: settings['autofill_enabled'] !== '0',
        loginUrl: this.setting(settings, 'autofill_login_url', 'https://www.scienceing.com/user/login'),
        usernameSelector: this.setting(settings, 'autofill_username_selector', '#login-form_username input[type="text"]'),
        passwordSelector: this.setting(settings, 'autofill_password_selector', '#login-form_password input[type="password"]'),
        agreementSelector: this.setting(settings, 'autofill_agreement_selector', '#login-form input[type="checkbox"]'),
        submitSelector: this.setting(settings, 'autofill_submit_selector', '#login-form button[type="submit"]'),
        // 单点冲突确认框正文标记：命中后扩展停止自动代点，交由人工点「确 定」。
        singleSessionMarker: this.setting(settings, 'autofill_single_session_marker', '账号已经在其他地方登录'),
        waitTimeoutMs: this.numericSetting(settings, 'autofill_wait_timeout_ms', 8000),
      },
      // 下载包信息：前端「下载助手 / 下载最新版 ZIP」据此给出真实入口
      package: extensionPackage,
    };
  }

  /** 扩展 Service Worker 申领短时一次性领取证明；普通网页 Origin 会被拒绝。 */
  @Post('claim-proof')
  @UseGuards(AuthGuard)
  issueClaimProof(@CurrentUser() user: AuthUser, @Req() req: Request) {
    const identity = this.extensionProofs.requireIdentity(req.headers);
    return this.extensionProofs.issue(user.id, identity);
  }

  /** 读取字符串型系统设置：空白值回退默认（避免管理员误存空串把选择器清空）。 */
  private setting(settings: Record<string, string>, key: string, fallback: string): string {
    const value = (settings[key] ?? '').trim();
    return value || fallback;
  }

  /** 读取数值型系统设置：仅采用 >0 的有效数字，否则回退 fallback（与 leases/accounts 的超时判定语义一致）。 */
  private numericSetting(settings: Record<string, string>, key: string, fallback: number): number {
    const value = Number(settings[key] ?? fallback);
    return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
  }

  private readSettings(): Record<string, string> {
    const rows = this.dbService.db
      .prepare('SELECT key, value FROM system_settings')
      .all() as unknown as Array<{ key: string; value: string }>;
    const result: Record<string, string> = {};
    for (const row of rows) result[row.key] = row.value;
    return result;
  }
}
