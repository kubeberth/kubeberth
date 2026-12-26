import React from 'react';
import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import type { ReleaseQuotaCheck } from '../api';

export function isQuotaCheckBlocked(quotaCheck?: ReleaseQuotaCheck | null): boolean {
  return Boolean(quotaCheck && quotaCheck.allowed === false);
}

export function sanitizeDisplayReason(raw?: string): string {
  if (!raw) return '';
  return raw
    .trim()
    .replace(/\bBearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [redacted]')
    .replace(/\b(token|password|secret|apikey|api_key)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');
}

function dimensionLabel(dim: string, zh: boolean): string {
  switch (dim.toLowerCase()) {
    case 'cpu':
      return 'CPU';
    case 'memory':
      return zh ? '内存' : 'Memory';
    case 'pods':
      return zh ? '副本数 (Pods)' : 'Pods';
    case 'storage':
      return zh ? '存储' : 'Storage';
    default:
      return dim;
  }
}

interface Props {
  quotaCheck?: ReleaseQuotaCheck | null;
  zh: boolean;
}

export const QuotaCheckNotice: React.FC<Props> = ({ quotaCheck, zh }) => {
  if (!quotaCheck) return null;

  const blocked = isQuotaCheckBlocked(quotaCheck);
  const exceededDims = (quotaCheck.dimensions || []).filter((d) => d.exceeded);
  const reasons = (quotaCheck.reasons || []).map(sanitizeDisplayReason).filter(Boolean);
  const warnings = (quotaCheck.warnings || []).map(sanitizeDisplayReason).filter(Boolean);
  const summary = sanitizeDisplayReason(quotaCheck.summary);
  const unverified = !blocked && quotaCheck.enforced && !quotaCheck.liveInspected && !quotaCheck.configOnly;

  if (!blocked && !unverified && warnings.length === 0) {
    if (!quotaCheck.enforced || quotaCheck.configOnly) return null;
    return (
      <div className="rounded-xl border border-emerald-200/80 dark:border-emerald-500/25 bg-emerald-50/70 dark:bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200 flex flex-wrap items-center gap-x-2 gap-y-1">
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
        <span className="font-medium">{zh ? '配额预检通过' : 'Quota pre-check passed'}</span>
        <span className="kb-mono text-[11px] opacity-90">
          CPU {quotaCheck.requiredCpu}
          {quotaCheck.limitCpu ? ` / ${quotaCheck.limitCpu}` : ''} ·{' '}
          {zh ? '内存' : 'Mem'} {quotaCheck.requiredMemory}
          {quotaCheck.limitMemory ? ` / ${quotaCheck.limitMemory}` : ''} · Pods {quotaCheck.requiredPods}
          {quotaCheck.limitPods ? ` / ${quotaCheck.limitPods}` : ''}
        </span>
      </div>
    );
  }

  return (
    <div className="space-y-2 text-xs">
      {blocked && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50/90 dark:bg-rose-500/10 p-3 text-rose-800 dark:text-rose-200 space-y-2"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="font-semibold">
                {zh ? '目标空间配额不足，已阻止发布' : 'Target space quota exceeded — release blocked'}
              </div>
              {summary && (
                <p className="break-words whitespace-pre-wrap leading-relaxed">{summary}</p>
              )}
            </div>
          </div>

          {exceededDims.length > 0 && (
            <ul className="space-y-1 pl-6 list-disc">
              {exceededDims.map((dim) => (
                <li key={dim.dimension} className="break-words whitespace-pre-wrap">
                  <span className="font-semibold">{dimensionLabel(dim.dimension, zh)}</span>{' '}
                  <span className="kb-mono">
                    {zh ? '需' : 'req'} {dim.required} / {zh ? '上限' : 'limit'} {dim.limit}
                  </span>
                  {dim.reason ? ` — ${sanitizeDisplayReason(dim.reason)}` : ''}
                </li>
              ))}
            </ul>
          )}

          {exceededDims.length === 0 && reasons.length > 0 && (
            <ul className="space-y-1 pl-6 list-disc">
              {reasons.map((r, i) => (
                <li key={i} className="break-words whitespace-pre-wrap">{r}</li>
              ))}
            </ul>
          )}

          {!summary && (
            <p className="pl-6 text-[11px] opacity-90 break-words">
              {zh
                ? '请先在「项目空间」扩容目标空间配额，或在「编辑通道」调低副本数 / 容器资源限制后重试。'
                : 'Expand the target space quota in Spaces, or reduce replicas / container limits in Edit track, then retry.'}
            </p>
          )}
        </div>
      )}

      {unverified && (
        <div
          role="status"
          className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-500/10 px-3 py-2 text-amber-800 dark:text-amber-200 flex items-start gap-2"
        >
          <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0 space-y-0.5">
            <div className="font-medium">
              {zh ? '未能核对目标空间实时配额' : 'Could not verify live target quota'}
            </div>
            <p className="text-[11px] opacity-90 break-words whitespace-pre-wrap">
              {summary ||
                (zh
                  ? '暂时无法读取目标空间当前运行负载或实时配额，执行时将由服务端再次校验。'
                  : 'Live workloads or quota could not be inspected right now. The server will re-check on execute.')}
            </p>
          </div>
        </div>
      )}

      {warnings.length > 0 && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-500/10 px-3 py-2 text-amber-800 dark:text-amber-200 space-y-1">
          <div className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            {zh ? '滚动升级峰值风险提示' : 'Rolling update peak risk'}
          </div>
          <ul className="space-y-0.5 pl-5 list-disc text-[11px]">
            {warnings.map((w, i) => (
              <li key={i} className="break-words whitespace-pre-wrap">{w}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
};
