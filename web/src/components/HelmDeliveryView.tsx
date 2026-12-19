import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Download,
  Package,
  RefreshCw,
  Search,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import { api, CapturePlan, ChartRecord, Space } from '../api';
import { useI18n } from '../i18n';
import { formatTime } from '../utils';
import { SpotlightCard } from './ui/Primitives';

interface Props {
  spaces: Space[];
}

export const HelmDeliveryView: React.FC<Props> = ({ spaces }) => {
  const { lang, t } = useI18n();
  const [spaceId, setSpaceId] = useState(spaces[0]?.id || '');
  const [chartName, setChartName] = useState('');
  const [chartVersion, setChartVersion] = useState('1.0.0');
  const [description, setDescription] = useState('');

  const [inspection, setInspection] = useState<{ spaceId: string; plan: CapturePlan } | null>(null);
  const [charts, setCharts] = useState<ChartRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [toast, setToast] = useState('');
  const [errMsg, setErrMsg] = useState('');

  const selectedSpace = spaces.find((s) => s.id === spaceId) || spaces[0];
  const plan = inspection && inspection.spaceId === selectedSpace?.id ? inspection.plan : null;

  useEffect(() => {
    if (!spaceId && spaces.length > 0) {
      setSpaceId(spaces[0].id);
    }
  }, [spaces]);

  useEffect(() => {
    if (selectedSpace) {
      setChartName(selectedSpace.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-'));
    }
  }, [selectedSpace?.id]);

  const loadCharts = async () => {
    try {
      const res = await api.listCharts();
      setCharts(res.items || []);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    loadCharts();
  }, []);

  const showToast = (m: string) => {
    setToast(m);
    setTimeout(() => setToast(''), 4500);
  };

  const handleInspect = async () => {
    if (!selectedSpace) return;
    setLoading(true);
    setInspection(null);
    setErrMsg('');
    try {
      const res = await api.capturePlan(selectedSpace.id);
      setInspection({ spaceId: selectedSpace.id, plan: res });
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setLoading(false);
    }
  };

  const handleExportChart = async () => {
    if (!selectedSpace) return;
    setBusy('export');
    setErrMsg('');
    try {
      await api.captureExportChart(
        selectedSpace.id,
        {
          chartName: chartName || selectedSpace.name,
          chartVersion: chartVersion || '1.0.0',
          appVersion: chartVersion || '1.0.0',
          description: description || `White-box Helm Chart captured from ${selectedSpace.name}`,
        },
        `${chartName || selectedSpace.name}-${chartVersion || '1.0.0'}.tgz`
      );
      showToast(lang === 'zh' ? '标准 Helm v3 Chart (.tgz) 已导出下载！' : 'Standard Helm v3 Chart (.tgz) downloaded!');
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setBusy('');
    }
  };

  const handlePublishCatalog = async () => {
    if (!selectedSpace) return;
    setBusy('publish');
    setErrMsg('');
    try {
      const res: any = await api.capturePublishChart(selectedSpace.id, {
        chartName: chartName || selectedSpace.name,
        chartVersion: chartVersion || '1.0.0',
        appVersion: chartVersion || '1.0.0',
        description: description || `Published from Space ${selectedSpace.name}`,
      });
      const rec = res.record || res;
      await loadCharts();
      showToast(
        lang === 'zh'
          ? `已发布到 Chart 仓库：${rec.name} v${rec.version}`
          : `Published to Chart Catalog: ${rec.name} v${rec.version}`
      );
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight flex items-center gap-2">
            <Package className="w-5 h-5 text-indigo-500" />
            {lang === 'zh' ? '白盒 Helm Chart 导出与离线交付中心' : 'White-Box Helm Chart & Delivery Center'}
          </h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            {lang === 'zh'
              ? '内置插件 builtin://helm-delivery · 将项目空间内 AI 跑通的资源一键去噪捕获为标准 Helm v3 Chart (.tgz) 并归档交付'
              : 'Built-in plugin builtin://helm-delivery · Capture any Project Space into standard Helm v3 Charts (.tgz) and manage your Chart Catalog'}
          </p>
        </div>
        <button onClick={loadCharts} className="kb-btn-secondary">
          <RefreshCw className="w-4 h-4" />
          {t.common.refresh}
        </button>
      </div>

      {toast && (
        <div className="p-3 rounded-xl text-xs bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-400/30 text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          {toast}
        </div>
      )}
      {errMsg && (
        <div className="p-3 rounded-xl text-xs bg-rose-50 dark:bg-rose-500/15 border border-rose-200 dark:border-rose-400/30 text-rose-700 dark:text-rose-300">
          {errMsg}
        </div>
      )}

      {/* Space Capture & Export Card */}
      <SpotlightCard className="p-5">
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <div>
              <label className="kb-label">{t.common.space}</label>
              <select value={spaceId} onChange={(e) => setSpaceId(e.target.value)} className="kb-input">
                {spaces.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} (ns/{s.namespace})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="kb-label">{lang === 'zh' ? 'Helm Chart 名称' : 'Chart Name'}</label>
              <input value={chartName} onChange={(e) => setChartName(e.target.value)} className="kb-input kb-mono text-xs" />
            </div>
            <div>
              <label className="kb-label">{lang === 'zh' ? 'Helm Chart 版本' : 'Chart Version'}</label>
              <input value={chartVersion} onChange={(e) => setChartVersion(e.target.value)} className="kb-input kb-mono text-xs" />
            </div>
            <div>
              <label className="kb-label">{lang === 'zh' ? '说明' : 'Description'}</label>
              <input
                placeholder="Production delivery chart"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="kb-input text-xs"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button onClick={handleInspect} disabled={loading || !selectedSpace} className="kb-btn-secondary">
              <Search className="w-3.5 h-3.5 text-indigo-500" />
              {loading ? t.common.loading : lang === 'zh' ? '扫描交付就绪度 (Plan)' : 'Inspect Capture Plan'}
            </button>
            <button onClick={handleExportChart} disabled={busy === 'export' || !selectedSpace} className="kb-btn-primary">
              <Download className="w-3.5 h-3.5" />
              {lang === 'zh' ? '一键导出 Helm Chart (.tgz)' : 'Export Helm Chart (.tgz)'}
            </button>
            <button onClick={handlePublishCatalog} disabled={busy === 'publish' || !selectedSpace} className="kb-btn-secondary">
              <UploadCloud className="w-3.5 h-3.5 text-emerald-500" />
              {lang === 'zh' ? '发布至平台 Chart 仓库' : 'Publish to Chart Catalog'}
            </button>
          </div>

          {plan && (
            <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-zinc-950/60 p-4 space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-slate-900 dark:text-white">
                  {lang === 'zh' ? '捕获扫描结果' : 'Capture Plan Result'}: {(plan.resources || []).length} resource(s) ·{' '}
                  {(plan.images || []).length} image(s)
                </span>
                <span className="kb-mono text-slate-500">ns/{plan.namespace}</span>
              </div>
              {plan.hazards && plan.hazards.length > 0 && (
                <div className="space-y-1">
                  {plan.hazards.map((hazard, i) => (
                    <div key={i} className="flex items-start gap-1.5 text-amber-700 dark:text-amber-300">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <div className="min-w-0 break-words">
                        <strong>{hazard.severity.toUpperCase()} · {hazard.resource}</strong> {hazard.message}
                        {hazard.suggestion && <p className="mt-0.5">{hazard.suggestion}</p>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap gap-1.5">
                {(plan.resources || []).map((r, idx) => (
                  <span
                    key={idx}
                    className="px-2 py-0.5 rounded bg-white dark:bg-zinc-900 border border-slate-200 dark:border-white/10 kb-mono text-[11px]"
                  >
                    {r.kind}/{r.name}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </SpotlightCard>

      {/* Chart Catalog Table */}
      <div className="kb-card p-5 space-y-3">
        <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
          <Archive className="w-4 h-4 text-indigo-500" />
          {lang === 'zh' ? `平台 Chart 交付仓库 (${charts.length})` : `Chart Catalog (${charts.length})`}
        </h2>
        {charts.length === 0 ? (
          <div className="text-xs text-slate-400 py-8 text-center">{t.common.empty}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-slate-500 border-b border-slate-200/70 dark:border-white/10">
                  <th className="pb-2">{lang === 'zh' ? 'Helm Chart 名称' : 'Chart'}</th>
                  <th className="pb-2">{lang === 'zh' ? '版本' : 'Version'}</th>
                  <th className="pb-2">{lang === 'zh' ? '来源命名空间' : 'Source NS'}</th>
                  <th className="pb-2">{lang === 'zh' ? '镜像' : 'Images'}</th>
                  <th className="pb-2">{lang === 'zh' ? '包大小' : 'Size'}</th>
                  <th className="pb-2">{lang === 'zh' ? '创建时间' : 'Created'}</th>
                  <th className="pb-2 text-right">{t.common.actions}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                {charts.map((ch) => (
                  <tr key={ch.id}>
                    <td className="py-2.5 font-semibold text-slate-900 dark:text-white">{ch.name}</td>
                    <td className="py-2.5 kb-mono text-indigo-600 dark:text-indigo-400">v{ch.version}</td>
                    <td className="py-2.5 kb-mono text-slate-500">ns/{ch.sourceNamespace}</td>
                    <td className="py-2.5 kb-mono text-slate-500">{(ch.images || []).slice(0, 2).join(', ') || '-'}</td>
                    <td className="py-2.5 kb-mono text-slate-500">{Math.max(1, Math.round((ch.archiveSize || 0) / 1024))} KB</td>
                    <td className="py-2.5 kb-mono text-slate-500">{formatTime(ch.createdAt)}</td>
                    <td className="py-2.5 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          onClick={() => api.downloadChart(ch.id, `${ch.name}-${ch.version}.tgz`)}
                          className="kb-btn-secondary py-1 px-2 text-[11px]"
                        >
                          <Download className="w-3 h-3" />
                          .tgz
                        </button>
                        <button
                          onClick={async () => {
                            if (confirm(t.common.confirmDelete)) {
                              await api.deleteChart(ch.id);
                              loadCharts();
                            }
                          }}
                          className="p-1 text-slate-400 hover:text-rose-500 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
