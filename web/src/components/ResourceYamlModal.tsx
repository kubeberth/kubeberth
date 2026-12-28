import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Copy,
  FileCode2,
  FileDiff,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { api, ProductionChange, ResourceYAMLDetail, Space } from '../api';
import { useI18n } from '../i18n';
import { productionMessage } from './ProductionReview';
import { computeLineDiff, diffStats, foldContext } from './yamlDiff';

interface Props {
  space: Space;
  mode: 'edit' | 'create';
  initialKind?: string;
  initialName?: string;
  defaultTemplate?: string;
  workloadTargets?: { kind: string; name: string }[];
  production: boolean;
  canExecute: boolean;
  onClose: () => void;
  onApplied: (msg: string) => void;
  onRequestProdChange: (change: ProductionChange) => void;
}

interface HPAFormState {
  name: string;
  targetKind: string;
  targetName: string;
  minReplicas: number;
  maxReplicas: number;
  targetCpu: number;
  targetMemory: number;
}

function buildHPAYAML(ns: string, f: HPAFormState): string {
  const safeName = (f.name || `${f.targetName || 'my-app'}-hpa`).trim();
  const safeTarget = (f.targetName || 'my-app').trim();
  const minRep = Math.max(1, Number(f.minReplicas) || 1);
  const maxRep = Math.max(minRep, Number(f.maxReplicas) || minRep);
  const lines: string[] = [
    'apiVersion: autoscaling/v2',
    'kind: HorizontalPodAutoscaler',
    'metadata:',
    `  name: ${safeName}`,
    `  namespace: ${ns}`,
    'spec:',
    '  scaleTargetRef:',
    '    apiVersion: apps/v1',
    `    kind: ${f.targetKind || 'Deployment'}`,
    `    name: ${safeTarget}`,
    `  minReplicas: ${minRep}`,
    `  maxReplicas: ${maxRep}`,
  ];
  const metrics: string[] = [];
  if (Number(f.targetCpu) > 0) {
    metrics.push(
      '    - type: Resource',
      '      resource:',
      '        name: cpu',
      '        target:',
      '          type: Utilization',
      `          averageUtilization: ${Math.min(100, Math.max(1, Math.round(Number(f.targetCpu))))}`
    );
  }
  if (Number(f.targetMemory) > 0) {
    metrics.push(
      '    - type: Resource',
      '      resource:',
      '        name: memory',
      '        target:',
      '          type: Utilization',
      `          averageUtilization: ${Math.min(100, Math.max(1, Math.round(Number(f.targetMemory))))}`
    );
  }
  if (metrics.length > 0) {
    lines.push('  metrics:', ...metrics);
  }
  return lines.join('\n') + '\n';
}

export function isUnsupportedIngressKind(kind?: string): boolean {
  const k = (kind || '').trim().toLowerCase();
  return k === 'ingress' || k === 'ingressclass';
}

/**
 * Detects top-level `kind: Ingress` or `kind: IngressClass` in single- or multi-document YAML.
 * Ignores comments and indented fields such as NetworkPolicy `policyTypes: - Ingress` / `ingress:`.
 */
export function detectUnsupportedIngressInYaml(yamlText: string): 'Ingress' | 'IngressClass' | null {
  if (!yamlText) return null;
  for (const rawLine of yamlText.split(/\r?\n/)) {
    const m = /^kind\s*:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/.exec(rawLine);
    if (!m) continue;
    const rawKind = (m[1] || m[2] || m[3] || '').trim().toLowerCase();
    if (rawKind === 'ingressclass') return 'IngressClass';
    if (rawKind === 'ingress') return 'Ingress';
  }
  return null;
}

export function unsupportedIngressErrorMessage(kind: 'Ingress' | 'IngressClass', zh: boolean): string {
  return zh
    ? `平台不支持 ${kind} 资源，禁止通过 YAML 创建或编辑。请前往「网络与访问」或通过平台访问申请使用 Gateway API（HTTPRoute）配置对外路由。`
    : `${kind} is not supported and cannot be created or edited via YAML. Use Network & Access or platform route requests with Gateway API (HTTPRoute) instead.`;
}

export const CREATE_TEMPLATES: { kind: string; zhLabel: string; enLabel: string }[] = [
  { kind: 'Deployment', zhLabel: 'Deployment · 应用', enLabel: 'Deployment' },
  { kind: 'StatefulSet', zhLabel: 'StatefulSet · 有状态', enLabel: 'StatefulSet' },
  { kind: 'HorizontalPodAutoscaler', zhLabel: 'HPA · 弹性伸缩', enLabel: 'HPA' },
  { kind: 'PodDisruptionBudget', zhLabel: 'PDB · 中断预算', enLabel: 'PDB' },
  { kind: 'CronJob', zhLabel: 'CronJob · 定时任务', enLabel: 'CronJob' },
  { kind: 'Job', zhLabel: 'Job · 一次性任务', enLabel: 'Job' },
  { kind: 'Service', zhLabel: 'Service · 内部服务', enLabel: 'Service' },
  { kind: 'NetworkPolicy', zhLabel: 'NetworkPolicy · 网络策略', enLabel: 'NetworkPolicy' },
  { kind: 'ConfigMap', zhLabel: 'ConfigMap · 配置项', enLabel: 'ConfigMap' },
  { kind: 'ServiceAccount', zhLabel: 'ServiceAccount · 服务账号', enLabel: 'ServiceAccount' },
];

interface KVRow {
  key: string;
  value: string;
}

function activeSpaceMax(sp: Space): number | undefined {
  return sp.quota?.maxPods && sp.quota.maxPods > 0 ? sp.quota.maxPods : undefined;
}

function yamlQuoteKey(k: string): string {
  if (/^[A-Za-z0-9._-]+$/.test(k) && !/^(true|false|null|yes|no|on|off|~)$/i.test(k)) {
    return k;
  }
  return JSON.stringify(k);
}

function buildConfigMapYAML(
  name: string,
  namespace: string,
  labels: Record<string, string> | undefined,
  annotations: Record<string, string> | undefined,
  rows: KVRow[]
): string {
  const lines: string[] = ['apiVersion: v1', 'kind: ConfigMap', 'metadata:', `  name: ${name}`, `  namespace: ${namespace}`];
  if (labels && Object.keys(labels).length > 0) {
    lines.push('  labels:');
    for (const k of Object.keys(labels).sort()) {
      lines.push(`    ${yamlQuoteKey(k)}: ${JSON.stringify(labels[k])}`);
    }
  }
  if (annotations && Object.keys(annotations).length > 0) {
    lines.push('  annotations:');
    for (const k of Object.keys(annotations).sort()) {
      lines.push(`    ${yamlQuoteKey(k)}: ${JSON.stringify(annotations[k])}`);
    }
  }
  const cleanRows = rows.filter((r) => r.key.trim() !== '');
  if (cleanRows.length > 0) {
    lines.push('data:');
    for (const row of cleanRows) {
      const k = yamlQuoteKey(row.key.trim());
      if (row.value.includes('\n')) {
        const trailingNL = row.value.endsWith('\n');
        lines.push(`  ${k}: ${trailingNL ? '|' : '|-'}`);
        const body = trailingNL ? row.value.slice(0, -1) : row.value;
        for (const vLine of body.split('\n')) {
          lines.push(`    ${vLine}`);
        }
      } else {
        lines.push(`  ${k}: ${JSON.stringify(row.value)}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

function starterTemplate(kind: string, ns: string, firstTarget?: { kind: string; name: string }): string {
  const targetName = firstTarget?.name || 'my-app';
  const targetKind = firstTarget?.kind || 'Deployment';
  switch (kind) {
    case 'Deployment':
      return `apiVersion: apps/v1
kind: Deployment
metadata:
  name: my-app
  namespace: ${ns}
spec:
  replicas: 1
  selector:
    matchLabels:
      app: my-app
  template:
    metadata:
      labels:
        app: my-app
    spec:
      containers:
        - name: app
          image: nginx:alpine
          ports:
            - containerPort: 80
          resources:
            requests:
              cpu: 50m
              memory: 64Mi
            limits:
              cpu: 500m
              memory: 256Mi
`;
    case 'StatefulSet':
      return `apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: my-stateful
  namespace: ${ns}
spec:
  serviceName: my-stateful
  replicas: 1
  selector:
    matchLabels:
      app: my-stateful
  template:
    metadata:
      labels:
        app: my-stateful
    spec:
      containers:
        - name: app
          image: redis:7-alpine
          ports:
            - containerPort: 6379
          resources:
            requests:
              cpu: 50m
              memory: 64Mi
            limits:
              cpu: 500m
              memory: 256Mi
`;
    case 'HorizontalPodAutoscaler':
      return buildHPAYAML(ns, {
        name: `${targetName}-hpa`,
        targetKind,
        targetName,
        minReplicas: 2,
        maxReplicas: 6,
        targetCpu: 70,
        targetMemory: 0,
      });
    case 'PodDisruptionBudget':
      return `apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: ${targetName}-pdb
  namespace: ${ns}
spec:
  minAvailable: 1
  selector:
    matchLabels:
      app: ${targetName}
`;
    case 'Job':
      return `apiVersion: batch/v1
kind: Job
metadata:
  name: oneoff-task
  namespace: ${ns}
spec:
  backoffLimit: 2
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: task
          image: busybox:1.36
          command: ["sh", "-c", "echo task completed"]
`;
    case 'NetworkPolicy':
      return `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-same-namespace
  namespace: ${ns}
spec:
  podSelector: {}
  policyTypes:
    - Ingress
  ingress:
    - from:
        - podSelector: {}
`;
    case 'Service':
      return `apiVersion: v1
kind: Service
metadata:
  name: my-app
  namespace: ${ns}
spec:
  type: ClusterIP
  selector:
    app: my-app
  ports:
    - name: http
      port: 80
      targetPort: 80
`;
    case 'ConfigMap':
      return `apiVersion: v1
kind: ConfigMap
metadata:
  name: app-config
  namespace: ${ns}
data:
  APP_ENV: "production"
  LOG_LEVEL: "info"
`;
    case 'CronJob':
      return `apiVersion: batch/v1
kind: CronJob
metadata:
  name: nightly-task
  namespace: ${ns}
spec:
  schedule: "0 2 * * *"
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: OnFailure
          containers:
            - name: task
              image: busybox:1.36
              command: ["sh", "-c", "echo done"]
`;
    case 'ServiceAccount':
      return `apiVersion: v1
kind: ServiceAccount
metadata:
  name: app-runner
  namespace: ${ns}
`;
    default:
      return starterTemplate('ConfigMap', ns);
  }
}

export const ResourceYamlModal: React.FC<Props> = ({
  space,
  mode,
  initialKind,
  initialName,
  defaultTemplate,
  workloadTargets = [],
  production,
  canExecute,
  onClose,
  onApplied,
  onRequestProdChange,
}) => {
  const { lang, t } = useI18n();
  const zh = lang === 'zh';
  const firstTarget = workloadTargets[0];
  const initTpl = defaultTemplate && !isUnsupportedIngressKind(defaultTemplate) ? defaultTemplate : 'ConfigMap';

  const [loading, setLoading] = useState(mode === 'edit');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [detail, setDetail] = useState<ResourceYAMLDetail | null>(null);
  const [originalYaml, setOriginalYaml] = useState('');
  const [selectedTemplate, setSelectedTemplate] = useState(initTpl);
  const [yamlText, setYamlText] = useState(() => (mode === 'create' ? starterTemplate(initTpl, space.namespace, firstTarget) : ''));
  const [editorTab, setEditorTab] = useState<'form' | 'yaml' | 'diff'>(() => {
    if (mode === 'edit' && (initialKind === 'ConfigMap' || initialKind === 'HorizontalPodAutoscaler')) return 'form';
    if (mode === 'create' && (initTpl === 'ConfigMap' || initTpl === 'HorizontalPodAutoscaler')) return 'form';
    return 'yaml';
  });
  const [cmCreateName, setCmCreateName] = useState('app-config');
  const [kvRows, setKvRows] = useState<KVRow[]>([{ key: 'APP_ENV', value: 'dev' }, { key: 'LOG_LEVEL', value: 'info' }]);
  const [kvDirty, setKvDirty] = useState(false);
  const [hpaForm, setHpaForm] = useState<HPAFormState>({
    name: `${firstTarget?.name || 'my-app'}-hpa`,
    targetKind: firstTarget?.kind || 'Deployment',
    targetName: firstTarget?.name || 'my-app',
    minReplicas: 2,
    maxReplicas: 6,
    targetCpu: 70,
    targetMemory: 0,
  });
  const [hpaDirty, setHpaDirty] = useState(false);
  const [reason, setReason] = useState('');
  const [copied, setCopied] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [expandedFolds, setExpandedFolds] = useState<Record<number, boolean>>({});

  const activeKind = mode === 'edit' ? (detail?.kind || initialKind || '') : selectedTemplate;
  const hasVisualForm = activeKind === 'ConfigMap' || activeKind === 'HorizontalPodAutoscaler';

  const loadLive = async () => {
    if (mode !== 'edit' || !initialKind || !initialName) return;
    setLoading(true);
    setError('');
    try {
      const res = await api.getSpaceResourceYAML(space.id, initialKind, initialName);
      setDetail(res);
      setOriginalYaml(res.yaml);
      setYamlText(res.yaml);
      if (res.kind === 'ConfigMap' && !res.readOnly) {
        const entries = Object.entries(res.configMapData || {}).sort(([a], [b]) => a.localeCompare(b));
        setKvRows(entries.length > 0 ? entries.map(([key, value]) => ({ key, value })) : [{ key: '', value: '' }]);
        setKvDirty(false);
        setEditorTab('form');
      } else if (res.kind === 'HorizontalPodAutoscaler' && !res.readOnly && res.hpaSpec) {
        setHpaForm({
          name: res.name,
          targetKind: res.hpaSpec.targetKind || 'Deployment',
          targetName: res.hpaSpec.targetName || '',
          minReplicas: res.hpaSpec.minReplicas || 1,
          maxReplicas: res.hpaSpec.maxReplicas || 5,
          targetCpu: res.hpaSpec.targetCpu || 0,
          targetMemory: res.hpaSpec.targetMemory || 0,
        });
        setHpaDirty(false);
        setEditorTab('form');
      } else {
        setEditorTab('yaml');
      }
    } catch (err: any) {
      setError(productionMessage(err, zh));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadLive();
  }, [space.id, mode, initialKind, initialName]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, saving]);

  const effectiveYaml = useMemo(() => {
    if (activeKind === 'ConfigMap' && kvDirty) {
      return buildConfigMapYAML(
        mode === 'edit' && detail ? detail.name : (cmCreateName.trim() || 'app-config'),
        mode === 'edit' && detail ? detail.namespace : space.namespace,
        detail?.configMapLabels,
        detail?.configMapAnnotations,
        kvRows
      );
    }
    if (activeKind === 'HorizontalPodAutoscaler' && hpaDirty) {
      return buildHPAYAML(mode === 'edit' && detail ? detail.namespace : space.namespace, hpaForm);
    }
    return yamlText;
  }, [mode, activeKind, detail, cmCreateName, space.namespace, kvDirty, kvRows, hpaDirty, hpaForm, yamlText]);

  const hasChanges = mode === 'create' ? effectiveYaml.trim().length > 0 : effectiveYaml.trim() !== originalYaml.trim();
  const isLegacyUnsupportedIngress = mode === 'edit' && isUnsupportedIngressKind(detail?.kind || initialKind);
  const pastedUnsupportedIngress = useMemo(() => detectUnsupportedIngressInYaml(effectiveYaml), [effectiveYaml]);
  const unsupportedIngressError = pastedUnsupportedIngress
    ? unsupportedIngressErrorMessage(pastedUnsupportedIngress, zh)
    : '';
  const isReadOnly = (mode === 'edit' && Boolean(detail?.readOnly)) || isLegacyUnsupportedIngress;
  const isSystemProtected =
    isLegacyUnsupportedIngress ||
    (detail?.kind === 'ConfigMap' && detail?.name === 'kube-root-ca.crt') ||
    (detail?.kind === 'ServiceAccount' && detail?.name === 'default') ||
    (isReadOnly && detail?.kind !== 'Pod');
  const canDelete = mode === 'edit' && Boolean(detail) && !isSystemProtected && (production || !space.frozen);
  const canSubmit = !loading && !saving && !isReadOnly && !pastedUnsupportedIngress && hasChanges && (production || !space.frozen);

  const diffLines = useMemo(
    () => computeLineDiff(mode === 'create' ? '' : originalYaml, effectiveYaml),
    [mode, originalYaml, effectiveYaml]
  );
  const diffChunks = useMemo(() => foldContext(diffLines, 3), [diffLines]);
  const stats = useMemo(() => diffStats(diffLines), [diffLines]);

  const switchTab = (next: 'form' | 'yaml' | 'diff') => {
    if (next === 'yaml' && (kvDirty || hpaDirty)) {
      setYamlText(effectiveYaml);
      setKvDirty(false);
      setHpaDirty(false);
    }
    setEditorTab(next);
  };

  const handleSubmit = async () => {
    if (isLegacyUnsupportedIngress) {
      setError(unsupportedIngressErrorMessage((detail?.kind || initialKind) === 'IngressClass' ? 'IngressClass' : 'Ingress', zh));
      return;
    }
    const blockedIngress = detectUnsupportedIngressInYaml(effectiveYaml);
    if (blockedIngress) {
      setError(unsupportedIngressErrorMessage(blockedIngress, zh));
      return;
    }
    if (!canSubmit) return;
    setError('');
    const finalYaml = effectiveYaml;
    if (production) {
      onRequestProdChange({
        action: 'apply_yaml',
        kind: mode === 'edit' ? detail?.kind : undefined,
        name: mode === 'edit' ? detail?.name : undefined,
        manifestYaml: finalYaml,
      });
      return;
    }
    setSaving(true);
    try {
      const res = await api.applySpaceResourceYAML(space.id, {
        yaml: finalYaml,
        expectedResourceVersion: mode === 'edit' ? detail?.resourceVersion : undefined,
        allowCreate: mode === 'create',
        reason: reason.trim() || undefined,
      });
      onApplied(
        res.action === 'create'
          ? (zh ? `已创建资源 ${res.kind}/${res.name}。` : `Created ${res.kind}/${res.name}.`)
          : (zh ? `已更新资源 ${res.kind}/${res.name}。` : `Updated ${res.kind}/${res.name}.`)
      );
    } catch (err: any) {
      setError(productionMessage(err, zh));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!detail || !canDelete || isLegacyUnsupportedIngress) return;
    setError('');
    if (production) {
      onRequestProdChange({
        action: 'delete_yaml',
        kind: detail.kind,
        name: detail.name,
      });
      return;
    }
    setSaving(true);
    try {
      await api.deleteSpaceResourceYAML(space.id, detail.kind, detail.name, {
        resourceVersion: detail.resourceVersion,
        reason: reason.trim() || undefined,
      });
      onApplied(zh ? `已删除资源 ${detail.kind}/${detail.name}。` : `Deleted ${detail.kind}/${detail.name}.`);
    } catch (err: any) {
      setError(productionMessage(err, zh));
      setConfirmDelete(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 !m-0 z-50 bg-slate-950/55 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-white/15 rounded-2xl w-[min(96vw,980px)] h-[min(90vh,780px)] flex flex-col overflow-hidden shadow-2xl">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-white/10 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <FileCode2 className="w-5 h-5 text-indigo-500 shrink-0" />
            <h3 className="text-sm sm:text-base font-semibold text-slate-900 dark:text-white truncate kb-mono">
              {mode === 'create'
                ? (zh ? '新建 Kubernetes 资源 (YAML)' : 'Create Kubernetes Resource (YAML)')
                : `${detail?.kind || initialKind}/${detail?.name || initialName}`}
            </h3>
            <span className="px-2 py-0.5 text-[11px] kb-mono rounded-md bg-slate-100 dark:bg-white/10 text-slate-600 dark:text-zinc-300">
              ns/{space.namespace}
            </span>
            {production && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-full bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-500/30">
                <ShieldCheck className="w-3 h-3" />
                {zh ? '生产受控' : 'Protected'}
              </span>
            )}
            {isReadOnly && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                <Lock className="w-3 h-3" />
                {zh ? '只读' : 'Read-only'}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {mode === 'edit' && (
              <button
                type="button"
                disabled={loading || saving}
                onClick={() => void loadLive()}
                className="kb-btn-secondary !py-1 !px-2.5 !text-xs"
                title={zh ? '从集群重新加载最新 YAML' : 'Reload live YAML'}
              >
                <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
                {zh ? '重载' : 'Reload'}
              </button>
            )}
            <button
              type="button"
              disabled={!effectiveYaml}
              onClick={() => {
                navigator.clipboard?.writeText(effectiveYaml).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1600);
                }).catch(() => {});
              }}
              className="kb-btn-secondary !py-1 !px-2.5 !text-xs"
            >
              <Copy size={13} />
              {copied ? t.common.copied : t.common.copy}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              aria-label={t.common.close}
              className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Governance & Info Banners */}
        <div className="px-5 pt-3 space-y-2 shrink-0">
          {production && !isReadOnly && (
            <div className="rounded-xl bg-indigo-50/80 dark:bg-indigo-950/40 border border-indigo-200/70 dark:border-indigo-500/30 px-3 py-2 text-xs text-indigo-800 dark:text-indigo-200 flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 shrink-0" />
              <span>
                {canExecute
                  ? (zh
                      ? '生产受控模式：点击下方「预览生产变更」核对 Diff 并填写原因；执行前系统将自动创建一份空间快照以便回滚。'
                      : 'Protected mode: preview the Diff and enter a reason before applying. An automatic safety snapshot is taken before execution.')
                  : (zh
                      ? '生产受控模式：编辑完成后点击「预览并提交审批」，将生成带 YAML Diff 的审批单交由平台管理员审批生效。'
                      : 'Protected mode: submitting creates a YAML Diff approval request for platform administrators.')}
              </span>
            </div>
          )}
          {!production && space.frozen && (
            <div className="rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-500/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
              <Lock className="w-4 h-4 shrink-0" />
              <span>{zh ? '当前空间已限制写入，仅可查看 YAML；如需修改请先解除写入锁。' : 'Space is write-locked (read-only). Unfreeze first to edit.'}</span>
            </div>
          )}
          {detail?.managedBy && (
            <div className="rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-500/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                {zh
                  ? `该对象由 ${detail.managedBy} 管理，手动修改可能被控制器自动覆盖。`
                  : `Managed by ${detail.managedBy}; manual changes may be reverted by its controller.`}
              </span>
            </div>
          )}
          {isReadOnly && detail?.kind === 'Pod' && (
            <div className="rounded-xl bg-slate-100 dark:bg-zinc-800/80 px-3 py-2 text-xs text-slate-600 dark:text-zinc-300">
              {zh
                ? 'Pod 规格不可原地编辑。如需修改镜像、环境变量或配额，请编辑所属 Deployment / StatefulSet；若需重建实例，可点击左下角「删除 Pod 重建」。'
                : 'Pod specs are immutable. Edit the owning Deployment/StatefulSet instead, or delete the Pod below to recreate it.'}
            </div>
          )}
          {isReadOnly && (detail?.kind === 'ResourceQuota' || detail?.kind === 'LimitRange') && (
            <div className="rounded-xl bg-slate-100 dark:bg-zinc-800/80 px-3 py-2 text-xs text-slate-600 dark:text-zinc-300">
              {zh
                ? '该对象由空间配额治理自动同步到集群（只读透视）。如需调整配额上限，请前往空间「安全与治理 → 护栏与配额」，以确保团队总预算校准确有效。'
                : 'Managed by space quota governance (read-only). Adjust limits in Space Governance → Guardrails & Quota so team budgets stay enforced.'}
            </div>
          )}
          {isLegacyUnsupportedIngress && (
            <div role="alert" className="rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-500/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                {zh
                  ? '该存量 Ingress / IngressClass 对象不受平台支持，已锁定为只读（不可编辑或删除）。请通过「网络与访问」或平台访问申请迁移至 Gateway API（HTTPRoute）。'
                  : 'This legacy Ingress / IngressClass object is unsupported and locked read-only (edit and delete disabled). Migrate to Gateway API (HTTPRoute) via Network & Access or platform route requests.'}
              </span>
            </div>
          )}
          {(error || (!isLegacyUnsupportedIngress && unsupportedIngressError)) && (
            <div role="alert" className="rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
              {error || unsupportedIngressError}
            </div>
          )}

          {/* Mode Toolbar: Starter Templates (Create) + Visual Form / YAML / Diff Tabs */}
          <div className="space-y-2 pb-1">
            {mode === 'create' && (
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-slate-500 dark:text-zinc-400 mr-0.5">{zh ? '资源类型：' : 'Kind:'}</span>
                {CREATE_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.kind}
                    type="button"
                    onClick={() => {
                      setSelectedTemplate(tpl.kind);
                      setKvDirty(false);
                      setHpaDirty(false);
                      setYamlText(starterTemplate(tpl.kind, space.namespace, firstTarget));
                      setEditorTab(tpl.kind === 'ConfigMap' || tpl.kind === 'HorizontalPodAutoscaler' ? 'form' : 'yaml');
                      setError('');
                    }}
                    className={`px-2 py-1 rounded-lg border cursor-pointer text-[11px] transition-colors ${
                      selectedTemplate === tpl.kind
                        ? 'bg-indigo-600 text-white border-indigo-600 font-medium'
                        : 'bg-slate-50 dark:bg-white/5 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-white/10 hover:border-indigo-300'
                    }`}
                  >
                    {zh ? tpl.zhLabel : tpl.enLabel}
                  </button>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1 p-0.5 rounded-xl bg-slate-100 dark:bg-zinc-800 text-xs">
                {hasVisualForm && !isReadOnly && (
                  <button
                    type="button"
                    onClick={() => switchTab('form')}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium cursor-pointer ${
                      editorTab === 'form'
                        ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-white shadow-sm'
                        : 'text-slate-600 dark:text-zinc-400'
                    }`}
                  >
                    <SlidersHorizontal size={13} />
                    {activeKind === 'HorizontalPodAutoscaler'
                      ? (zh ? '可视化伸缩表单' : 'HPA Form')
                      : (zh ? '可视化键值' : 'Key / Value')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => switchTab('yaml')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium cursor-pointer ${
                    editorTab === 'yaml'
                      ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-white shadow-sm'
                      : 'text-slate-600 dark:text-zinc-400'
                  }`}
                >
                  <FileCode2 size={13} />
                  {zh ? 'YAML 原文' : 'YAML'}
                </button>
                {!isReadOnly && mode === 'edit' && (
                  <button
                    type="button"
                    onClick={() => switchTab('diff')}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium cursor-pointer ${
                      editorTab === 'diff'
                        ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-white shadow-sm'
                        : 'text-slate-600 dark:text-zinc-400'
                    }`}
                  >
                    <FileDiff size={13} />
                    {zh ? '变更对比' : 'Diff'}
                    {hasChanges && (
                      <span className="kb-mono text-[10px] px-1.5 py-0.2 rounded bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300">
                        +{stats.added}/-{stats.removed}
                      </span>
                    )}
                  </button>
                )}
              </div>

              {mode === 'edit' && hasChanges && !isReadOnly && (
                <button
                  type="button"
                  onClick={() => {
                    setYamlText(originalYaml);
                    if (detail?.kind === 'ConfigMap') {
                      const entries = Object.entries(detail.configMapData || {}).sort(([a], [b]) => a.localeCompare(b));
                      setKvRows(entries.length > 0 ? entries.map(([key, value]) => ({ key, value })) : [{ key: '', value: '' }]);
                      setKvDirty(false);
                    }
                    if (detail?.kind === 'HorizontalPodAutoscaler' && detail.hpaSpec) {
                      setHpaForm({
                        name: detail.name,
                        targetKind: detail.hpaSpec.targetKind || 'Deployment',
                        targetName: detail.hpaSpec.targetName || '',
                        minReplicas: detail.hpaSpec.minReplicas || 1,
                        maxReplicas: detail.hpaSpec.maxReplicas || 5,
                        targetCpu: detail.hpaSpec.targetCpu || 0,
                        targetMemory: detail.hpaSpec.targetMemory || 0,
                      });
                      setHpaDirty(false);
                    }
                    setError('');
                  }}
                  className="kb-text-link text-xs"
                >
                  <RotateCcw size={12} />
                  {zh ? '撤销修改' : 'Reset'}
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Main Editor / Visual Form / Diff Canvas */}
        <div className="flex-1 min-h-0 px-5 py-2 overflow-hidden flex flex-col">
          {loading ? (
            <div className="flex-1 flex items-center justify-center text-sm text-slate-500 gap-2">
              <RefreshCw className="w-4 h-4 animate-spin text-indigo-500" />
              {t.common.loading}
            </div>
          ) : editorTab === 'form' && activeKind === 'HorizontalPodAutoscaler' ? (
            <div className="flex-1 overflow-y-auto space-y-4 pr-1 text-xs">
              <div className="rounded-xl bg-slate-50/80 dark:bg-white/[0.03] border border-slate-200/80 dark:border-white/10 p-4 space-y-4">
                <p className="text-slate-500 dark:text-zinc-400">
                  {zh
                    ? '可视化配置 Kubernetes HorizontalPodAutoscaler (autoscaling/v2)，实时生成标准 YAML。启用 HPA 后，该工作负载的副本数将由弹性伸缩控制器自动接管。'
                    : 'Configure autoscaling/v2 HPA visually. Once enabled, HPA manages target workload replicas automatically.'}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="kb-label">{zh ? '弹性伸缩策略名 (HPA Name)' : 'HPA Name'}</label>
                    <input
                      disabled={mode === 'edit'}
                      value={hpaForm.name}
                      onChange={(e) => {
                        setHpaForm({ ...hpaForm, name: e.target.value });
                        setHpaDirty(true);
                      }}
                      className="kb-input kb-mono disabled:opacity-60"
                      placeholder="order-api-hpa"
                    />
                  </div>
                  <div>
                    <label className="kb-label">{zh ? '目标类型' : 'Target Kind'}</label>
                    <select
                      value={hpaForm.targetKind}
                      onChange={(e) => {
                        setHpaForm({ ...hpaForm, targetKind: e.target.value });
                        setHpaDirty(true);
                      }}
                      className="kb-input"
                    >
                      <option value="Deployment">Deployment</option>
                      <option value="StatefulSet">StatefulSet</option>
                    </select>
                  </div>
                  <div>
                    <label className="kb-label">{zh ? '目标工作负载' : 'Target Workload'}</label>
                    {workloadTargets.length > 0 ? (
                      <select
                        value={hpaForm.targetName}
                        onChange={(e) => {
                          const hit = workloadTargets.find((w) => w.name === e.target.value);
                          setHpaForm((prev) => ({
                            ...prev,
                            targetName: e.target.value,
                            targetKind: hit?.kind || prev.targetKind,
                            name: mode === 'create' ? `${e.target.value}-hpa` : prev.name,
                          }));
                          setHpaDirty(true);
                        }}
                        className="kb-input kb-mono"
                      >
                        {!workloadTargets.some((w) => w.name === hpaForm.targetName) && hpaForm.targetName && (
                          <option value={hpaForm.targetName}>{hpaForm.targetName}</option>
                        )}
                        {workloadTargets.map((w) => (
                          <option key={`${w.kind}/${w.name}`} value={w.name}>
                            {w.name} ({w.kind})
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        value={hpaForm.targetName}
                        onChange={(e) => {
                          setHpaForm({ ...hpaForm, targetName: e.target.value });
                          setHpaDirty(true);
                        }}
                        className="kb-input kb-mono"
                        placeholder="order-api"
                      />
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div>
                    <label className="kb-label">{zh ? '最小副本数' : 'Min Replicas'}</label>
                    <input
                      type="number"
                      min={1}
                      max={activeSpaceMax(space)}
                      value={hpaForm.minReplicas}
                      onChange={(e) => {
                        const v = Math.max(1, Number(e.target.value) || 1);
                        setHpaForm((prev) => ({ ...prev, minReplicas: v, maxReplicas: Math.max(prev.maxReplicas, v) }));
                        setHpaDirty(true);
                      }}
                      className="kb-input kb-mono"
                    />
                  </div>
                  <div>
                    <label className="kb-label">{zh ? '最大副本数' : 'Max Replicas'}</label>
                    <input
                      type="number"
                      min={hpaForm.minReplicas}
                      max={activeSpaceMax(space)}
                      value={hpaForm.maxReplicas}
                      onChange={(e) => {
                        setHpaForm({ ...hpaForm, maxReplicas: Math.max(hpaForm.minReplicas, Number(e.target.value) || hpaForm.minReplicas) });
                        setHpaDirty(true);
                      }}
                      className="kb-input kb-mono"
                    />
                  </div>
                  <div>
                    <label className="kb-label">{zh ? 'CPU 触发阈值 (%)' : 'Target CPU (%)'}</label>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={hpaForm.targetCpu}
                      onChange={(e) => {
                        setHpaForm({ ...hpaForm, targetCpu: Math.max(0, Math.min(100, Number(e.target.value) || 0)) });
                        setHpaDirty(true);
                      }}
                      className="kb-input kb-mono"
                      placeholder="70"
                    />
                  </div>
                  <div>
                    <label className="kb-label">{zh ? '内存触发阈值 (%)' : 'Target Memory (%)'}</label>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={hpaForm.targetMemory}
                      onChange={(e) => {
                        setHpaForm({ ...hpaForm, targetMemory: Math.max(0, Math.min(100, Number(e.target.value) || 0)) });
                        setHpaDirty(true);
                      }}
                      className="kb-input kb-mono"
                      placeholder={zh ? '0 表示不按内存' : '0 = off'}
                    />
                  </div>
                </div>
              </div>
              <div className="rounded-xl border border-slate-200 dark:border-white/10 bg-slate-950 text-zinc-300 p-3.5 kb-mono text-[11px] whitespace-pre overflow-x-auto">
                {effectiveYaml}
              </div>
            </div>
          ) : editorTab === 'form' && activeKind === 'ConfigMap' ? (
            <div className="flex-1 overflow-y-auto space-y-2.5 pr-1">
              {mode === 'create' && (
                <div>
                  <label className="kb-label">{zh ? 'ConfigMap 名称' : 'ConfigMap Name'}</label>
                  <input
                    value={cmCreateName}
                    onChange={(e) => {
                      setCmCreateName(e.target.value);
                      setKvDirty(true);
                    }}
                    className="kb-input kb-mono text-xs"
                    placeholder="app-config"
                  />
                </div>
              )}
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400">
                <span>{zh ? '直接修改配置键值，保存时自动生成标准 ConfigMap YAML（支持多行配置文件）。' : 'Edit ConfigMap key/value entries directly (multiline supported).'}</span>
                <button
                  type="button"
                  onClick={() => {
                    setKvRows((prev) => [...prev, { key: '', value: '' }]);
                    setKvDirty(true);
                  }}
                  className="kb-btn-secondary !py-1 !px-2.5 !text-xs"
                >
                  <Plus size={13} />
                  {zh ? '添加配置项' : 'Add entry'}
                </button>
              </div>
              {kvRows.map((row, idx) => (
                <div key={idx} className="rounded-xl border border-slate-200 dark:border-white/10 p-3 bg-slate-50/60 dark:bg-zinc-950/60 space-y-2">
                  <div className="flex items-center gap-2">
                    <input
                      value={row.key}
                      onChange={(e) => {
                        const next = [...kvRows];
                        next[idx] = { ...next[idx], key: e.target.value };
                        setKvRows(next);
                        setKvDirty(true);
                      }}
                      placeholder={zh ? '配置项 Key（如 app.conf / LOG_LEVEL）' : 'Key (e.g. app.conf)'}
                      className="kb-input kb-mono text-xs flex-1"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setKvRows((prev) => prev.filter((_, i) => i !== idx));
                        setKvDirty(true);
                      }}
                      aria-label={t.common.delete}
                      className="p-1.5 text-slate-400 hover:text-rose-600 cursor-pointer"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                  <textarea
                    rows={row.value.includes('\n') ? Math.min(12, Math.max(3, row.value.split('\n').length + 1)) : 2}
                    value={row.value}
                    onChange={(e) => {
                      const next = [...kvRows];
                      next[idx] = { ...next[idx], value: e.target.value };
                      setKvRows(next);
                      setKvDirty(true);
                    }}
                    placeholder={zh ? '配置值（支持多行文本）' : 'Value (multiline supported)'}
                    className="kb-input kb-mono text-xs w-full resize-y"
                    spellCheck={false}
                  />
                </div>
              ))}
            </div>
          ) : editorTab === 'diff' ? (
            <div className="flex-1 overflow-auto rounded-xl border border-slate-200 dark:border-white/10 bg-slate-950 text-zinc-200 text-xs kb-mono leading-5">
              {!hasChanges ? (
                <div className="h-full flex items-center justify-center text-slate-400 text-xs">
                  {zh ? '当前未做任何修改。' : 'No modifications yet.'}
                </div>
              ) : (
                diffChunks.map((ch, idx) =>
                  ch.kind === 'fold' && !expandedFolds[idx] ? (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => setExpandedFolds((prev) => ({ ...prev, [idx]: true }))}
                      className="w-full text-left px-3 py-1 bg-slate-900 text-slate-400 hover:text-slate-200 border-y border-white/5 cursor-pointer"
                    >
                      ⋯ {zh ? `展开未变更的 ${ch.count} 行` : `Show ${ch.count} unchanged lines`}
                    </button>
                  ) : (
                    ch.lines.map((ln, li) => (
                      <div
                        key={`${idx}-${li}`}
                        className={`px-3 whitespace-pre-wrap break-all ${
                          ln.type === 'add'
                            ? 'bg-emerald-500/20 text-emerald-200'
                            : ln.type === 'del'
                              ? 'bg-rose-500/20 text-rose-200'
                              : 'text-zinc-400'
                        }`}
                      >
                        <span className="inline-block w-4 select-none opacity-70">
                          {ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' '}
                        </span>
                        {ln.text}
                      </div>
                    ))
                  )
                )
              )}
            </div>
          ) : (
            <textarea
              value={effectiveYaml}
              readOnly={isReadOnly || (!production && space.frozen)}
              onChange={(e) => {
                setKvDirty(false);
                setHpaDirty(false);
                setYamlText(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Tab' && !isReadOnly) {
                  e.preventDefault();
                  const el = e.currentTarget;
                  const start = el.selectionStart;
                  const end = el.selectionEnd;
                  const next = effectiveYaml.slice(0, start) + '  ' + effectiveYaml.slice(end);
                  setKvDirty(false);
                  setHpaDirty(false);
                  setYamlText(next);
                  requestAnimationFrame(() => {
                    el.selectionStart = el.selectionEnd = start + 2;
                  });
                } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
              spellCheck={false}
              className="flex-1 w-full rounded-xl p-4 text-xs leading-5 kb-mono bg-slate-950 text-zinc-100 border border-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500 resize-none"
              placeholder={zh ? '在此输入标准 Kubernetes YAML…' : 'Enter standard Kubernetes YAML…'}
            />
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-slate-200 dark:border-white/10 flex flex-wrap items-center justify-between gap-3 bg-slate-50/70 dark:bg-zinc-950/50">
          <div className="flex items-center gap-2">
            {canDelete && !confirmDelete && (
              <button
                type="button"
                disabled={saving || loading}
                onClick={() => (production ? void handleDelete() : setConfirmDelete(true))}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/15 border border-rose-200/80 dark:border-rose-500/30 cursor-pointer"
              >
                <Trash2 size={13} />
                {detail?.kind === 'Pod'
                  ? (zh ? '删除 Pod 重建' : 'Delete Pod')
                  : (zh ? '删除资源' : 'Delete')}
              </button>
            )}
            {canDelete && confirmDelete && !production && (
              <div className="flex items-center gap-2 text-xs">
                <span className="text-rose-700 dark:text-rose-300 font-medium">
                  {zh ? `确认删除 ${detail?.kind}/${detail?.name}？` : `Delete ${detail?.kind}/${detail?.name}?`}
                </span>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleDelete()}
                  className="px-2.5 py-1 rounded-lg bg-rose-600 text-white font-medium hover:bg-rose-700 cursor-pointer"
                >
                  {zh ? '确认删除' : 'Confirm'}
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setConfirmDelete(false)}
                  className="kb-btn-secondary !py-1 !px-2 !text-xs"
                >
                  {t.common.cancel}
                </button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 ml-auto">
            {!production && !isReadOnly && !space.frozen && (
              <input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={200}
                placeholder={zh ? '变更备注（可选，记入审计）' : 'Change note (optional, audited)'}
                className="kb-input !w-56 !py-1.5 !text-xs"
              />
            )}
            <button type="button" disabled={saving} onClick={onClose} className="kb-btn-secondary text-xs">
              {t.common.cancel}
            </button>
            {!isReadOnly && (
              <button
                type="button"
                disabled={!canSubmit}
                onClick={() => void handleSubmit()}
                className="kb-btn-primary text-xs"
              >
                {saving
                  ? (zh ? '提交中…' : 'Applying…')
                  : production
                    ? canExecute
                      ? (zh ? '预览生产变更' : 'Preview prod change')
                      : (zh ? '预览并提交审批' : 'Preview & request')
                    : mode === 'create'
                      ? (zh ? '创建资源' : 'Create resource')
                      : (zh ? '应用变更' : 'Apply YAML')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
