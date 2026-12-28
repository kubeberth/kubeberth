import React from 'react';
import { ChevronDown, ExternalLink, HardDriveDownload, Package, ShieldCheck } from 'lucide-react';
import { useI18n } from '../i18n';

export const OFFICIAL_RELEASES_URL = 'https://github.com/kubeberth/kubeberth/releases';
export const OFFICIAL_CHINA_INSTALL_URL = 'https://kubeberth.github.io/guide/china-install';
export const OFFICIAL_COMPATIBILITY_URL = 'https://kubeberth.github.io/en/guide/compatibility';

interface Props {
  version: string;
  mode?: string;
}

function releaseNotesUrlForVersion(version: string): string {
  const clean = version.trim();
  if (/^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(clean)) {
    const tag = clean.startsWith('v') ? clean : `v${clean}`;
    return `${OFFICIAL_RELEASES_URL}/tag/${encodeURIComponent(tag)}`;
  }
  return OFFICIAL_RELEASES_URL;
}

export const PlatformVersionView: React.FC<Props> = ({ version, mode }) => {
  const { lang } = useI18n();
  const zh = lang === 'zh';
  const hasVersion = Boolean(version && version.trim());
  const displayVersion = hasVersion ? version.trim() : zh ? '未知' : 'Unknown';
  const notesUrl = hasVersion ? releaseNotesUrlForVersion(version) : OFFICIAL_RELEASES_URL;

  return (
    <div className="space-y-4 min-w-0 max-w-full">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
            {zh ? '版本与升级' : 'Version & Upgrade'}
          </h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            {zh ? '仅管理员可见。' : 'Admin only.'}
          </p>
        </div>
        <a
          href="#/clusters/components"
          className="kb-btn-secondary py-1.5 px-3 text-xs shrink-0"
        >
          <Package className="w-3.5 h-3.5 text-indigo-500" />
          {zh ? '集群组件与网关' : 'Cluster Components & Gateways'}
        </a>
      </div>

      {/* Above-the-fold: real running version and upgrade method */}
      <section className="kb-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-xs font-medium text-slate-500 dark:text-zinc-400">
              {zh ? '当前运行版本' : 'Running Version'}
            </div>
            <div className="flex items-center gap-2.5 flex-wrap">
              <span className="text-2xl font-bold kb-mono text-slate-900 dark:text-white">
                {displayVersion}
              </span>
              {mode && (
                <span className="px-2 py-0.5 text-[11px] font-medium rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 kb-mono">
                  {zh ? `模式：${mode}` : `Mode: ${mode}`}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <a
              href={notesUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="kb-btn-secondary py-1.5 px-3 text-xs"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              {zh ? '官方版本说明' : 'Official Release Notes'}
            </a>
            <a
              href={zh ? OFFICIAL_CHINA_INSTALL_URL : OFFICIAL_COMPATIBILITY_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="kb-btn-secondary py-1.5 px-3 text-xs"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              {zh ? '国内安装与离线说明' : 'Compatibility Guide'}
            </a>
          </div>
        </div>

        <p className="text-sm text-slate-700 dark:text-zinc-200 leading-relaxed border-t border-slate-100 dark:border-white/10 pt-3.5">
          {zh
            ? '当前版本支持手动升级。升级平台不会同时升级集群组件。'
            : 'This version supports manual upgrades. Upgrading the platform does not upgrade cluster components.'}
        </p>
      </section>

      {/* Collapsed by default: offline, backup, checksum, and rollback details */}
      <details className="kb-card group">
        <summary className="list-none cursor-pointer p-4 flex items-center justify-between gap-2 text-sm font-medium text-slate-900 dark:text-white select-none">
          <span>{zh ? '离线升级、备份、校验与回退详情' : 'Offline, Backup, Checksum & Rollback Details'}</span>
          <ChevronDown className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-180 shrink-0" />
        </summary>
        <div className="px-4 pb-5 pt-1 grid grid-cols-1 lg:grid-cols-2 gap-4 border-t border-slate-100 dark:border-white/10">
          <div className="space-y-2.5 pt-3">
            <h2 className="text-xs font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-indigo-500 shrink-0" />
              {zh ? '升级前准备与备份' : 'Preparation & Backup'}
            </h2>
            <ul className="space-y-1.5 text-xs text-slate-600 dark:text-zinc-300 list-disc pl-4 leading-relaxed">
              <li>
                {zh
                  ? '备份 KubeBerth 数据库与当前配置，并保留现有二进制或镜像标签。'
                  : 'Back up the KubeBerth database and configuration, and retain the current binary or image tag.'}
              </li>
              <li>
                {zh
                  ? '核对目标版本说明中的配置变更、数据库迁移与维护窗口。'
                  : 'Check target release notes for config changes, migrations, and maintenance window needs.'}
              </li>
              <li>
                {zh
                  ? '升级后验证 /api/v1/health、登录态、集群连接及审批发布链路。'
                  : 'Verify /api/v1/health, login, cluster connectivity, and approval/release flows after upgrading.'}
              </li>
            </ul>
          </div>

          <div className="space-y-2.5 pt-3">
            <h2 className="text-xs font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
              <HardDriveDownload className="w-4 h-4 text-cyan-500 shrink-0" />
              {zh ? '离线升级、校验与回退' : 'Offline, Checksum & Rollback'}
            </h2>
            <ul className="space-y-1.5 text-xs text-slate-600 dark:text-zinc-300 list-disc pl-4 leading-relaxed">
              <li>
                {zh
                  ? '下载同版本安装包与校验文件，并在离线环境核对 SHA256。'
                  : 'Download matching artifacts and checksums, then verify SHA256 offline.'}
              </li>
              <li>
                {zh
                  ? '提前导入所需镜像或二进制至内网仓库或目标主机。'
                  : 'Pre-load required images or binaries into your internal registry or host.'}
              </li>
              <li>
                {zh
                  ? '若启动或健康检查异常，立即回退至旧版本二进制/镜像并核对数据库备份。'
                  : 'If startup or health checks fail, roll back to the previous binary/image and check database backups.'}
              </li>
              <li>
                {zh
                  ? '集群组件离线包（.tgz）在「集群组件与网关」中单独导入。'
                  : 'Import cluster component packages (.tgz) separately under Cluster Components & Gateways.'}
              </li>
            </ul>
          </div>
        </div>
      </details>
    </div>
  );
};
