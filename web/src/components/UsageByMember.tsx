import React, { useEffect, useState } from 'react';
import { Users, Cpu } from 'lucide-react';
import { api, UsageSummary } from '../api';
import { useI18n } from '../i18n';
import { formatBytes, formatCPU } from '../utils';
import { SpotlightCard } from './ui/Primitives';

export function UsageByMember({ clusterId }: { clusterId: string }) {
  const { t, lang } = useI18n();
  const [usage, setUsage] = useState<UsageSummary>();
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!visible) return;
    let active = true;
    setUsage(undefined);
    setFailed(false);
    api
      .usage(clusterId || undefined)
      .then((data) => {
        if (active) setUsage(data);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [visible, clusterId]);
  return (
    <details onToggle={(e) => setVisible(e.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-medium py-3">
        {lang === 'zh' ? '按团队和资源创建者查看用量' : 'Usage by team and creator'}
      </summary>
      {failed ? (
        <p role="alert">{lang === 'zh' ? '用量暂时不可用' : 'Usage unavailable'}</p>
      ) : !usage ? (
        <p>{t.common.loading}</p>
      ) : (
        <>
          <p className="text-xs mb-3">
            {lang === 'zh'
              ? '此处按资源创建者归属，与空间负责人统计口径不同。存储为申请容量。'
              : 'Grouped by creator rather than space owner. Storage reflects requests.'}
            {usage.hasLiveMetrics
              ? lang === 'zh'
                ? ' CPU 和内存使用采集值。'
                : ' CPU and memory use sampled data.'
              : lang === 'zh'
                ? ' 无实时指标，CPU 和内存展示申请值。'
                : ' No live metrics. CPU and memory reflect requests.'}
          </p>
          {/* Team & Member Resource Usage */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <SpotlightCard className="p-4">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2 mb-3">
                <Users className="w-4 h-4 text-indigo-500" />
                {t.overview.teamRanking}
              </h2>
              {!usage || usage.teams.length === 0 ? (
                <div className="text-xs text-slate-400 dark:text-zinc-500 py-8 text-center">{t.common.empty}</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-xs text-slate-500 dark:text-zinc-400 border-b border-slate-200/70 dark:border-white/10">
                        <th className="pb-2 font-medium whitespace-nowrap">{t.common.team}</th>
                        <th className="pb-2 font-medium whitespace-nowrap">{t.overview.spacesCount}</th>
                        <th className="pb-2 font-medium whitespace-nowrap">{t.overview.pods}</th>
                        <th className="pb-2 font-medium whitespace-nowrap">{t.overview.cpu}</th>
                        <th className="pb-2 font-medium whitespace-nowrap">{t.overview.memory}</th>
                        <th className="pb-2 font-medium whitespace-nowrap">{t.overview.storage}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                      {usage.teams.map((tm) => (
                        <tr key={tm.teamId} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                          <td className="py-2.5 font-medium text-slate-900 dark:text-zinc-100 whitespace-nowrap">
                            {lang === 'zh' && tm.teamName === 'Default Team' ? '默认团队' : lang !== 'zh' && tm.teamName === '默认团队' ? 'Default Team' : tm.teamName}
                          </td>
                          <td className="py-2.5 text-slate-600 dark:text-zinc-400 kb-mono text-xs">
                            {tm.spaceCount}
                          </td>
                          <td className="py-2.5 text-slate-600 dark:text-zinc-400 kb-mono text-xs">
                            {tm.usage.runningPods}/{tm.usage.podCount}
                          </td>
                          <td className="py-2.5 text-slate-700 dark:text-zinc-300 kb-mono text-xs">
                            {formatCPU(usage.hasLiveMetrics ? tm.usage.cpuActualMilli : tm.usage.cpuRequestMilli)}
                          </td>
                          <td className="py-2.5 text-slate-700 dark:text-zinc-300 kb-mono text-xs">
                            {formatBytes(usage.hasLiveMetrics ? tm.usage.memActualBytes : tm.usage.memRequestBytes)}
                          </td>
                          <td className="py-2.5 text-slate-700 dark:text-zinc-300 kb-mono text-xs">
                            {formatBytes(tm.usage.storageBytes)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </SpotlightCard>

            <SpotlightCard className="p-4">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2 mb-3">
                <Cpu className="w-4 h-4 text-cyan-500" />
                {t.overview.memberRanking}
              </h2>
              {!usage || usage.members.length === 0 ? (
                <div className="text-xs text-slate-400 dark:text-zinc-500 py-8 text-center">{t.common.empty}</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-xs text-slate-500 dark:text-zinc-400 border-b border-slate-200/70 dark:border-white/10">
                        <th className="pb-2 font-medium whitespace-nowrap">{t.common.member}</th>
                        <th className="pb-2 font-medium whitespace-nowrap">{t.common.team}</th>
                        <th className="pb-2 font-medium whitespace-nowrap">{t.overview.workloads}</th>
                        <th className="pb-2 font-medium whitespace-nowrap">{t.overview.cpu}</th>
                        <th className="pb-2 font-medium whitespace-nowrap">{t.overview.storage}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                      {usage.members.map((mb) => (
                        <tr key={mb.memberId} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                          <td className="py-2.5 font-medium text-slate-900 dark:text-zinc-100 whitespace-nowrap">
                            {mb.displayName}{' '}
                            <span className="text-xs text-slate-400 dark:text-zinc-500 kb-mono">
                              @{mb.username}
                            </span>
                          </td>
                          <td className="py-2.5 text-slate-600 dark:text-zinc-400 whitespace-nowrap text-xs">
                            {lang === 'zh' && mb.teamName === 'Default Team' ? '默认团队' : lang !== 'zh' && mb.teamName === '默认团队' ? 'Default Team' : mb.teamName}
                          </td>
                          <td className="py-2.5 text-slate-600 dark:text-zinc-400 kb-mono text-xs">
                            {mb.usage.workloadCount}
                          </td>
                          <td className="py-2.5 text-slate-700 dark:text-zinc-300 kb-mono text-xs">
                            {formatCPU(usage.hasLiveMetrics ? mb.usage.cpuActualMilli : mb.usage.cpuRequestMilli)}
                          </td>
                          <td className="py-2.5 text-slate-700 dark:text-zinc-300 kb-mono text-xs">
                            {formatBytes(mb.usage.storageBytes)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </SpotlightCard>
          </div>
        </>
      )}
    </details>
  );
}
