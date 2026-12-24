import React, { useEffect, useMemo, useState } from 'react';
import { FileDiff, Search, X } from 'lucide-react';
import type { AppRelease, ReleaseDiffItem } from '../api';

interface DiffLine {
  type: 'ctx' | 'add' | 'del';
  text: string;
  oldNo?: number;
  newNo?: number;
}

// Lightweight LCS line diff bounded for snappy browser rendering.
function computeLineDiff(before: string, after: string): DiffLine[] {
  const a = before ? before.split('\n') : [];
  const b = after ? after.split('\n') : [];
  const maxMatrix = 350000;
  if (a.length * b.length > maxMatrix) {
    return [
      ...a.map((text, i) => ({ type: 'del' as const, text, oldNo: i + 1 })),
      ...b.map((text, i) => ({ type: 'add' as const, text, newNo: i + 1 })),
    ];
  }
  const m = a.length;
  const n = b.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ type: 'ctx', text: a[i], oldNo: i + 1, newNo: j + 1 });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'del', text: a[i], oldNo: i + 1 });
      i++;
    } else {
      out.push({ type: 'add', text: b[j], newNo: j + 1 });
      j++;
    }
  }
  while (i < m) {
    out.push({ type: 'del', text: a[i], oldNo: i + 1 });
    i++;
  }
  while (j < n) {
    out.push({ type: 'add', text: b[j], newNo: j + 1 });
    j++;
  }
  return out;
}

type DiffChunk =
  | { kind: 'lines'; lines: DiffLine[] }
  | { kind: 'fold'; count: number; lines: DiffLine[] };

function foldContext(lines: DiffLine[], ctx = 3): DiffChunk[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].type !== 'ctx') {
      for (let k = Math.max(0, i - ctx); k <= Math.min(lines.length - 1, i + ctx); k++) {
        keep[k] = true;
      }
    }
  }
  const chunks: DiffChunk[] = [];
  let i = 0;
  while (i < lines.length) {
    if (keep[i]) {
      const start = i;
      while (i < lines.length && keep[i]) i++;
      chunks.push({ kind: 'lines', lines: lines.slice(start, i) });
    } else {
      const start = i;
      while (i < lines.length && !keep[i]) i++;
      const seg = lines.slice(start, i);
      if (seg.length <= 2) {
        chunks.push({ kind: 'lines', lines: seg });
      } else {
        chunks.push({ kind: 'fold', count: seg.length, lines: seg });
      }
    }
  }
  return chunks;
}

function summarizeText(summary: string, zh: boolean): string {
  if (!zh) return summary;
  return summary
    .replace(/^New resource will be created in (.+)$/, '将在命名空间 $1 中创建')
    .replace(/^Migration Job will run as a new timestamped Job in (.+)$/, '迁移 Job 将在 $1 中以新时间戳名称执行')
    .replace(/^Existing PVC will be retained unchanged \(volume data preserved\)$/, '已存在同名存储卷，保留原数据且不修改')
    .replace(/^Exists in (.+) and is not in this release \(kept untouched\)$/, '存在于 $1 但不在本次发布中（保持原样）')
    .replace(/^No spec changes detected$/, '无配置变更')
    .replace(/^\+(\d+) \/ -(\d+) lines modified$/, '新增 $1 行 · 删除 $2 行');
}

function actionBadge(action: string, zh: boolean): { label: string; cls: string } {
  switch (action) {
    case 'create':
      return { label: zh ? '新增' : 'NEW', cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300' };
    case 'update':
      return { label: zh ? '更新' : 'MOD', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300' };
    case 'retain':
      return { label: zh ? '保留' : 'KEEP', cls: 'bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-300' };
    default:
      return { label: zh ? '不变' : 'SAME', cls: 'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400' };
  }
}

export interface ReleaseDiffModalProps {
  release: AppRelease;
  stage: 'test' | 'prod';
  stageLabel?: string;
  targetSpaceName: string;
  targetNamespace: string;
  clusterName: string;
  diffs: ReleaseDiffItem[];
  zh: boolean;
  onClose: () => void;
}

type FilterKey = 'changed' | 'all' | 'create' | 'update' | 'retain' | 'unchanged';

export const ReleaseDiffModal: React.FC<ReleaseDiffModalProps> = ({
  release,
  stage,
  stageLabel,
  targetSpaceName,
  targetNamespace,
  clusterName,
  diffs,
  zh,
  onClose,
}) => {
  const hasChanges = diffs.some((d) => d.action === 'create' || d.action === 'update');
  const [filter, setFilter] = useState<FilterKey>(hasChanges ? 'changed' : 'all');
  const [query, setQuery] = useState('');
  const [viewMode, setViewMode] = useState<'diff' | 'yaml'>('diff');
  const [expandedFolds, setExpandedFolds] = useState<Record<number, boolean>>({});

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const counts = useMemo(() => {
    const c = { create: 0, update: 0, retain: 0, unchanged: 0 };
    for (const d of diffs) {
      if (d.action === 'create') c.create++;
      else if (d.action === 'update') c.update++;
      else if (d.action === 'retain') c.retain++;
      else c.unchanged++;
    }
    return c;
  }, [diffs]);

  const highlights = useMemo(() => {
    let imageChanges = 0;
    let replicaChanges = 0;
    for (const d of diffs) {
      if (d.action !== 'update' || !d.beforeYaml || !d.afterYaml) continue;
      const beforeImgs = [...d.beforeYaml.matchAll(/^\s*image:\s*(.+)$/gm)].map((m) => m[1].trim()).join('|');
      const afterImgs = [...d.afterYaml.matchAll(/^\s*image:\s*(.+)$/gm)].map((m) => m[1].trim()).join('|');
      if (beforeImgs !== afterImgs) imageChanges++;
      const beforeRep = d.beforeYaml.match(/^\s*replicas:\s*(\d+)/m)?.[1];
      const afterRep = d.afterYaml.match(/^\s*replicas:\s*(\d+)/m)?.[1];
      if (beforeRep && afterRep && beforeRep !== afterRep) replicaChanges++;
    }
    return { imageChanges, replicaChanges };
  }, [diffs]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return diffs.filter((d) => {
      if (filter === 'changed' && d.action !== 'create' && d.action !== 'update') return false;
      if (filter !== 'all' && filter !== 'changed' && d.action !== filter) return false;
      if (q && !d.resource.toLowerCase().includes(q) && !d.name.toLowerCase().includes(q) && !d.kind.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [diffs, filter, query]);

  const [selectedKey, setSelectedKey] = useState<string>(filtered[0]?.resource || diffs[0]?.resource || '');

  useEffect(() => {
    if (!filtered.some((d) => d.resource === selectedKey)) {
      setSelectedKey(filtered[0]?.resource || '');
    }
    setExpandedFolds({});
  }, [filtered, selectedKey]);

  const selected = filtered.find((d) => d.resource === selectedKey) || null;

  const chunks = useMemo<DiffChunk[]>(() => {
    if (!selected) return [];
    if (selected.action === 'create') {
      const lines = (selected.afterYaml || '').split('\n').map((text, i) => ({ type: 'add' as const, text, newNo: i + 1 }));
      return [{ kind: 'lines' as const, lines }];
    }
    if (selected.action === 'unchanged' || (selected.action === 'retain' && !selected.afterYaml)) {
      const raw = selected.beforeYaml || selected.afterYaml || '';
      return [{ kind: 'lines' as const, lines: raw.split('\n').map((text, i) => ({ type: 'ctx' as const, text, oldNo: i + 1, newNo: i + 1 })) }];
    }
    const lines = computeLineDiff(selected.beforeYaml || '', selected.afterYaml || '');
    return foldContext(lines, 3);
  }, [selected]);

  const chips: { key: FilterKey; label: string; count: number }[] = [
    { key: 'changed', label: zh ? '仅看变更' : 'Changed', count: counts.create + counts.update },
    { key: 'all', label: zh ? '全部' : 'All', count: diffs.length },
    ...(counts.create > 0 ? [{ key: 'create' as FilterKey, label: zh ? '新增' : 'New', count: counts.create }] : []),
    ...(counts.update > 0 ? [{ key: 'update' as FilterKey, label: zh ? '更新' : 'Updated', count: counts.update }] : []),
    ...(counts.retain > 0 ? [{ key: 'retain' as FilterKey, label: zh ? '保留' : 'Retained', count: counts.retain }] : []),
    ...(counts.unchanged > 0 ? [{ key: 'unchanged' as FilterKey, label: zh ? '不变' : 'Same', count: counts.unchanged }] : []),
  ];

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={zh ? '资源配置变更' : 'Manifest Diff'}
        className="kb-card max-w-6xl w-full h-[86vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200/80 dark:border-white/10 flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0 space-y-1">
            <h3 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
              <FileDiff className="w-4 h-4 text-indigo-500 shrink-0" />
              <span>{zh ? '资源配置变更' : 'Manifest Diff'}</span>
              <span className="kb-mono px-2 py-0.5 rounded-md text-xs bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
                {release.version}
              </span>
              <span className="text-slate-400">→</span>
              <span>{stageLabel || (stage === 'prod' ? (zh ? '生产环境' : 'PROD') : (zh ? '测试环境' : 'TEST'))}</span>
            </h3>
            <p className="text-xs text-slate-500 dark:text-zinc-400 truncate">
              {clusterName} · {targetSpaceName} (ns/{targetNamespace})
            </p>
          </div>
          <button
            type="button"
            aria-label={zh ? '关闭' : 'Close'}
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-white/10 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Executive Summary Strip */}
        <div className="px-5 py-2.5 bg-slate-50/80 dark:bg-zinc-900/60 border-b border-slate-200/70 dark:border-white/10 flex flex-wrap items-center gap-2 text-[11px] shrink-0">
          {counts.create > 0 && <span className={`px-2 py-0.5 rounded-full font-semibold ${actionBadge('create', zh).cls}`}>{zh ? `新增 ${counts.create}` : `${counts.create} new`}</span>}
          {counts.update > 0 && <span className={`px-2 py-0.5 rounded-full font-semibold ${actionBadge('update', zh).cls}`}>{zh ? `更新 ${counts.update}` : `${counts.update} updated`}</span>}
          {counts.retain > 0 && <span className={`px-2 py-0.5 rounded-full font-semibold ${actionBadge('retain', zh).cls}`}>{zh ? `保留现有 ${counts.retain}` : `${counts.retain} retained`}</span>}
          {counts.unchanged > 0 && <span className={`px-2 py-0.5 rounded-full font-semibold ${actionBadge('unchanged', zh).cls}`}>{zh ? `不变 ${counts.unchanged}` : `${counts.unchanged} unchanged`}</span>}
          {highlights.imageChanges > 0 && (
            <span className="px-2 py-0.5 rounded-full font-medium bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300">
              {zh ? `镜像变更 ${highlights.imageChanges} 处` : `${highlights.imageChanges} image change(s)`}
            </span>
          )}
          {highlights.replicaChanges > 0 && (
            <span className="px-2 py-0.5 rounded-full font-medium bg-violet-50 text-violet-700 dark:bg-violet-500/15 dark:text-violet-300">
              {zh ? `副本变更 ${highlights.replicaChanges} 处` : `${highlights.replicaChanges} replica change(s)`}
            </span>
          )}
          <span className="text-slate-500 dark:text-zinc-400 ml-auto hidden sm:inline">
            {zh ? '已存在 PVC 与卷内数据不会修改' : 'Existing PVCs and volume data remain untouched'}
          </span>
        </div>

        {/* Split Pane Body */}
        <div className="flex-1 min-h-0 flex flex-col md:flex-row">
          {/* Left Pane: Filterable Resource List */}
          <aside className="md:w-72 lg:w-80 shrink-0 border-b md:border-b-0 md:border-r border-slate-200/80 dark:border-white/10 flex flex-col min-h-0 max-h-56 md:max-h-none">
            <div className="p-3 space-y-2 border-b border-slate-100 dark:border-white/5 shrink-0">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={zh ? '搜索资源类型或名称…' : 'Filter resource…'}
                  className="kb-input pl-8 py-1.5 text-xs"
                />
              </div>
              <div className="flex flex-wrap gap-1">
                {chips.map((c) => {
                  const active = filter === c.key;
                  return (
                    <button
                      key={c.key}
                      type="button"
                      onClick={() => setFilter(c.key)}
                      className={`px-2 py-0.5 rounded-md text-[11px] font-medium cursor-pointer transition-colors ${
                        active
                          ? 'bg-indigo-600 text-white'
                          : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-200 dark:hover:bg-zinc-700'
                      }`}
                    >
                      {c.label} {c.count}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-white/5">
              {filtered.length === 0 ? (
                <div className="p-4 text-xs text-slate-500 dark:text-zinc-400 text-center space-y-2">
                  <p>{zh ? '当前筛选下没有资源。' : 'No resources match this filter.'}</p>
                  {filter !== 'all' && (
                    <button type="button" onClick={() => { setFilter('all'); setQuery(''); }} className="kb-text-link">
                      {zh ? '查看全部资源' : 'Show all resources'}
                    </button>
                  )}
                </div>
              ) : (
                filtered.map((d) => {
                  const active = d.resource === selectedKey;
                  const b = actionBadge(d.action, zh);
                  return (
                    <button
                      key={d.resource}
                      type="button"
                      onClick={() => setSelectedKey(d.resource)}
                      className={`w-full text-left px-3 py-2.5 flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                        active
                          ? 'bg-indigo-50/90 dark:bg-indigo-500/15 border-l-2 border-indigo-600'
                          : 'hover:bg-slate-50 dark:hover:bg-white/[0.03] border-l-2 border-transparent'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-[10px] uppercase tracking-wide text-slate-400 dark:text-zinc-500">{d.kind}</div>
                        <div className="text-xs font-medium kb-mono text-slate-900 dark:text-white truncate">{d.name}</div>
                      </div>
                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0 ${b.cls}`}>
                        {b.label}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          {/* Right Pane: Single Resource Diff / Full YAML */}
          <section className="flex-1 min-w-0 min-h-0 flex flex-col bg-slate-950 text-slate-100">
            {!selected ? (
              <div className="flex-1 flex items-center justify-center text-xs text-slate-400 p-6">
                {zh ? '从左侧选择一个资源查看变更详情' : 'Select a resource on the left to inspect changes'}
              </div>
            ) : (
              <>
                <div className="px-4 py-2.5 bg-slate-900/90 border-b border-white/10 flex flex-wrap items-center justify-between gap-2 shrink-0">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs kb-mono font-semibold text-white truncate">{selected.resource}</span>
                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${actionBadge(selected.action, zh).cls}`}>
                        {actionBadge(selected.action, zh).label}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">{summarizeText(selected.summary, zh)}</p>
                  </div>
                  <div className="inline-flex rounded-lg bg-slate-800 p-0.5 text-[11px] shrink-0">
                    <button
                      type="button"
                      onClick={() => setViewMode('diff')}
                      className={`px-2.5 py-1 rounded-md cursor-pointer ${viewMode === 'diff' ? 'bg-indigo-600 text-white font-medium' : 'text-slate-300 hover:text-white'}`}
                    >
                      {zh ? '变更对比' : 'Diff'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode('yaml')}
                      className={`px-2.5 py-1 rounded-md cursor-pointer ${viewMode === 'yaml' ? 'bg-indigo-600 text-white font-medium' : 'text-slate-300 hover:text-white'}`}
                    >
                      {zh ? '完整 YAML' : 'Full YAML'}
                    </button>
                  </div>
                </div>

                <div className="flex-1 overflow-auto font-mono text-[11px] leading-5">
                  {viewMode === 'diff' ? (
                    <div className="min-w-max py-2">
                      {chunks.map((chunk, idx) => {
                        if (chunk.kind === 'fold' && !expandedFolds[idx]) {
                          return (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => setExpandedFolds((prev) => ({ ...prev, [idx]: true }))}
                              className="w-full text-left px-4 py-1 text-slate-400 bg-slate-900/70 hover:bg-slate-800 border-y border-white/5 cursor-pointer"
                            >
                              {zh ? `⋯ 展开未变更的 ${chunk.count} 行` : `⋯ Expand ${chunk.count} unchanged line(s)`}
                            </button>
                          );
                        }
                        return chunk.lines.map((line, li) => (
                          <div
                            key={`${idx}-${li}`}
                            className={`flex px-3 whitespace-pre ${
                              line.type === 'add'
                                ? 'bg-emerald-950/60 text-emerald-200'
                                : line.type === 'del'
                                  ? 'bg-rose-950/60 text-rose-200'
                                  : 'text-slate-300'
                            }`}
                          >
                            <span className="w-9 shrink-0 select-none text-right pr-2 text-slate-500">{line.oldNo ?? ''}</span>
                            <span className="w-9 shrink-0 select-none text-right pr-2 text-slate-500">{line.newNo ?? ''}</span>
                            <span className="w-4 shrink-0 select-none opacity-80">{line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}</span>
                            <span>{line.text}</span>
                          </div>
                        ));
                      })}
                    </div>
                  ) : (
                    <div className={`grid h-full divide-y lg:divide-y-0 lg:divide-x divide-white/10 ${selected.beforeYaml && selected.afterYaml ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'}`}>
                      {selected.beforeYaml && (
                        <div className="p-3 overflow-auto">
                          <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 mb-2">
                            {zh ? '当前线上 YAML' : 'Current live YAML'}
                          </div>
                          <pre className="whitespace-pre text-slate-300">{selected.beforeYaml}</pre>
                        </div>
                      )}
                      {selected.afterYaml && (
                        <div className="p-3 overflow-auto">
                          <div className="text-[10px] font-semibold uppercase tracking-wide text-emerald-400 mb-2">
                            {zh ? '目标版本 YAML' : 'Incoming release YAML'}
                          </div>
                          <pre className="whitespace-pre text-slate-100">{selected.afterYaml}</pre>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};
