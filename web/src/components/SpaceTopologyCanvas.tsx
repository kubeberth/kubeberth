import React, { useEffect, useMemo, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  Edge,
  EdgeProps,
  getBezierPath,
  Handle,
  MiniMap,
  Node,
  NodeProps,
  Position,
  ReactFlow,
  useReactFlow,
} from '@xyflow/react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Box,
  Database,
  Globe,
  KeyRound,
  Lock,
  Maximize2,
  Minimize2,
  Network,
  Snowflake,
  Terminal,
  X,
} from 'lucide-react';
import { Space, SpaceTopology, TopologyNode, VaultSecretMeta } from '../api';
import { useTheme } from '../theme';
import { useI18n } from '../i18n';
import { formatMemberLabel } from '../memberDisplay';

const AutoFitView: React.FC<{ count: number; spaceId: string; expanded: boolean; containerRef: React.RefObject<HTMLDivElement | null> }> = ({
  count,
  spaceId,
  expanded,
  containerRef,
}) => {
  const { fitView } = useReactFlow();
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let timer: number | undefined;
    const scheduleFit = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          fitView({ padding: count > 14 ? 0.08 : 0.16, maxZoom: 0.96, duration: 180 });
        }
      }, 70);
    };
    scheduleFit();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => scheduleFit()) : null;
    ro?.observe(el);
    return () => {
      if (timer) window.clearTimeout(timer);
      ro?.disconnect();
    };
  }, [count, spaceId, expanded, fitView, containerRef]);
  return null;
};

interface Props {
  space: Space;
  topology: SpaceTopology | null;
  vaultSecrets: VaultSecretMeta[];
  memberNames?: Record<string, string>;
  onInspectLogs?: (workloadName: string) => void;
}

type KBNodeData = {
  id: string;
  kind: string;
  label: string;
  status: string;
  ready?: string;
  detail?: string;
  accessUrl?: string;
  images?: string[];
  creator?: string;
  sleeping?: boolean;
  compact?: boolean;
  dimmed?: boolean;
  highlighted?: boolean;
  layer: 'entry' | 'service' | 'workload' | 'storage' | 'vault';
};

/* Custom Animated Beam Edge with luminous travelling data-plane particle */
function BeamEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data }: EdgeProps) {
  const [edgePath] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const sleeping = Boolean((data as any)?.sleeping);
  const unhealthy = Boolean((data as any)?.unhealthy);
  const dimmed = Boolean((data as any)?.dimmed);
  const highlighted = Boolean((data as any)?.highlighted);
  const strokeColor = sleeping ? '#94a3b8' : unhealthy ? '#f59e0b' : highlighted ? '#4f46e5' : '#6366f1';

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        style={{
          stroke: strokeColor,
          strokeWidth: highlighted ? 2.5 : sleeping ? 1.4 : 1.75,
          strokeDasharray: sleeping ? '5 5' : undefined,
          opacity: dimmed ? 0.14 : sleeping ? 0.45 : highlighted ? 0.95 : 0.65,
          transition: 'opacity 160ms ease, stroke-width 160ms ease',
        }}
      />
      {!sleeping && !dimmed && (
        <circle r={highlighted ? '3.5' : '2.8'} fill={unhealthy ? '#f59e0b' : '#06b6d4'}>
          <animateMotion dur={unhealthy ? '3.2s' : '2.2s'} repeatCount="indefinite" path={edgePath} />
        </circle>
      )}
    </>
  );
}

/* Custom Frosted Glass Architecture Node */
function KBNode({ data }: NodeProps<Node<KBNodeData>>) {
  const d = data;
  const isHealthy =
    d.status === 'Healthy' ||
    d.status === 'Bound' ||
    d.status === 'Programmed' ||
    d.status === 'Accepted' ||
    d.status === 'ClusterIP' ||
    d.status === 'Active' ||
    d.status === 'Ready';
  const isUnhealthy = d.status === 'Rejected' || d.status === 'Failed';
  const isWarn = d.status === 'Unprogrammed' || d.status === 'Progressing' || d.status === 'Pending';

  const iconMap = {
    entry: <Globe className="w-3.5 h-3.5 text-cyan-500" />,
    service: <Network className="w-3.5 h-3.5 text-indigo-500" />,
    workload: <Box className="w-3.5 h-3.5 text-emerald-500" />,
    storage: <Database className="w-3.5 h-3.5 text-amber-500" />,
    vault: <KeyRound className="w-3.5 h-3.5 text-violet-500" />,
  };

  const dotColor = d.sleeping
    ? 'bg-sky-400'
    : isHealthy
    ? 'bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.65)]'
    : isUnhealthy
    ? 'bg-rose-500 shadow-[0_0_6px_rgba(244,63,94,0.65)]'
    : isWarn
    ? 'bg-amber-500 shadow-[0_0_6px_rgba(245,158,11,0.65)]'
    : 'bg-slate-400';

  return (
    <div
      className={`${d.compact ? 'w-[196px] px-3 py-2 rounded-xl' : 'min-w-[205px] max-w-[235px] px-3.5 py-2.5 rounded-2xl'} border transition-all backdrop-blur-xl shadow-sm ${
        d.dimmed ? 'opacity-25' : 'opacity-100'
      } ${
        d.highlighted
          ? 'ring-2 ring-indigo-500/70 border-indigo-400 dark:border-cyan-400 bg-white dark:bg-zinc-900 shadow-md'
          : d.sleeping
          ? 'bg-sky-50/85 dark:bg-sky-950/50 border-sky-200 dark:border-sky-500/30 opacity-80'
          : isWarn
          ? 'bg-white/95 dark:bg-zinc-900/90 border-amber-300/80 dark:border-amber-500/35 hover:border-amber-400'
          : 'bg-white/95 dark:bg-zinc-900/90 border-slate-200/90 dark:border-white/15 hover:border-indigo-400 dark:hover:border-cyan-400/60'
      }`}
    >
      {d.layer !== 'entry' && (
        <Handle type="target" position={Position.Left} className="!w-2 !h-2 !bg-indigo-500 !border-0" />
      )}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="shrink-0">{iconMap[d.layer]}</span>
          <span className="text-[10px] kb-mono uppercase tracking-wider text-slate-500 dark:text-zinc-400 truncate">
            {d.kind}
          </span>
        </div>
        <span className={`w-2 h-2 rounded-full shrink-0 ${dotColor}`} title={d.status} />
      </div>
      <div className="font-semibold text-xs text-slate-900 dark:text-zinc-100 truncate mt-0.5">{d.label}</div>
      {(d.ready || d.detail) && (
        <div className="text-[10px] kb-mono text-slate-500 dark:text-zinc-400 truncate mt-0.5">
          {d.ready ? `${d.ready} ` : ''}
          {d.detail || ''}
        </div>
      )}
      {d.layer !== 'storage' && d.layer !== 'vault' && (
        <Handle type="source" position={Position.Right} className="!w-2 !h-2 !bg-cyan-500 !border-0" />
      )}
    </div>
  );
}

const nodeTypes = { kbNode: KBNode };
const edgeTypes = { beam: BeamEdge };

const KIND_ORDER: Record<string, number> = { Deployment: 0, StatefulSet: 1, DaemonSet: 2 };

export const SpaceTopologyCanvas: React.FC<Props> = ({ space, topology, vaultSecrets, memberNames, onInspectLogs }) => {
  const { theme } = useTheme();
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const [selected, setSelected] = useState<KBNodeData | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setSelected(null);
  }, [space.id]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expanded]);

  // Compute connected neighborhood when a node is selected so clicking a microservice highlights its exact call chain
  const focusedSet = useMemo(() => {
    if (!selected) return null;
    const topoEdges = topology?.edges || [];
    const adjOut = new Map<string, string[]>();
    const adjIn = new Map<string, string[]>();
    for (const e of topoEdges) {
      if (!adjOut.has(e.from)) adjOut.set(e.from, []);
      adjOut.get(e.from)!.push(e.to);
      if (!adjIn.has(e.to)) adjIn.set(e.to, []);
      adjIn.get(e.to)!.push(e.from);
    }
    const visited = new Set<string>([selected.id]);
    const walk = (start: string, adj: Map<string, string[]>) => {
      const q = [start];
      while (q.length) {
        const cur = q.shift()!;
        for (const nxt of adj.get(cur) || []) {
          if (!visited.has(nxt)) {
            visited.add(nxt);
            q.push(nxt);
          }
        }
      }
    };
    walk(selected.id, adjOut);
    walk(selected.id, adjIn);
    return visited;
  }, [selected, topology]);

  const { nodes, edges, maxColumnCount } = useMemo(() => {
    const outNodes: Node[] = [];
    const outEdges: Edge[] = [];

    const topoNodes = topology?.nodes || [];
    const topoEdges = topology?.edges || [];

    const byLayer: Record<'entry' | 'service' | 'workload' | 'storage', TopologyNode[]> = {
      entry: [],
      service: [],
      workload: [],
      storage: [],
    };
    for (const n of topoNodes) {
      if (byLayer[n.layer]) byLayer[n.layer].push(n);
    }

    // 1. Sort workloads deterministically (Deployments first, then StatefulSets, alphabetically)
    const workloads = [...byLayer.workload].sort(
      (a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9) || a.name.localeCompare(b.name)
    );
    const maxCount = Math.max(
      byLayer.entry.length,
      byLayer.service.length,
      workloads.length,
      byLayer.storage.length + vaultSecrets.length
    );
    const compact = maxCount >= 7;
    const pitchY = compact ? 80 : 108;
    const startY = 36;

    const yById = new Map<string, number>();
    workloads.forEach((n, idx) => {
      yById.set(n.id, startY + idx * pitchY);
    });

    const avgConnectedY = (id: string, dir: 'out' | 'in'): number | null => {
      const ys: number[] = [];
      for (const e of topoEdges) {
        const other = dir === 'out' && e.from === id ? e.to : dir === 'in' && e.to === id ? e.from : null;
        if (other && yById.has(other)) ys.push(yById.get(other)!);
      }
      if (!ys.length) return null;
      return ys.reduce((a, b) => a + b, 0) / ys.length;
    };

    // Place items near their desired Y with clean non-overlapping vertical spacing
    const assignAlignedY = <T extends { id: string }>(items: T[], desired: (it: T) => number | null): Map<string, number> => {
      const ranked = items.map((it, idx) => ({
        it,
        want: desired(it),
        fallbackIdx: idx,
      }));
      ranked.sort((a, b) => {
        if (a.want !== null && b.want !== null && a.want !== b.want) return a.want - b.want;
        if (a.want !== null && b.want === null) return -1;
        if (a.want === null && b.want !== null) return 1;
        return a.fallbackIdx - b.fallbackIdx;
      });
      const result = new Map<string, number>();
      let prevY = -Infinity;
      for (const r of ranked) {
        const base = r.want !== null ? Math.max(startY, r.want) : prevY === -Infinity ? startY : prevY + pitchY;
        const y = prevY === -Infinity ? base : Math.max(base, prevY + pitchY);
        result.set(r.it.id, y);
        prevY = y;
      }
      return result;
    };

    // 2. Align Services directly across from their target Workloads (eliminates crossing wires!)
    const svcY = assignAlignedY(byLayer.service, (s) => avgConnectedY(s.id, 'out'));
    svcY.forEach((y, id) => yById.set(id, y));

    // 3. Align Entry (Ingress/HTTPRoute/NodePort) against their backend Services
    const entryY = assignAlignedY(byLayer.entry, (e) => avgConnectedY(e.id, 'out'));
    entryY.forEach((y, id) => yById.set(id, y));

    // 4. Align Storage (PVC) + Vault Secrets directly across from their mounting Workloads
    const rightItems: Array<{ id: string; kind: 'storage' | 'vault'; node?: TopologyNode; vault?: VaultSecretMeta }> = [
      ...byLayer.storage.map((n) => ({ id: n.id, kind: 'storage' as const, node: n })),
      ...vaultSecrets.map((vs) => ({ id: `vault:${vs.name}`, kind: 'vault' as const, vault: vs })),
    ];
    const rightY = assignAlignedY(rightItems, (r) => avgConnectedY(r.id, 'in'));
    rightY.forEach((y, id) => yById.set(id, y));

    // Only keep columns that actually have nodes so empty columns don't leave giant blank gaps
    const colPositions: Record<'entry' | 'service' | 'workload' | 'right', number> = {
      entry: 30,
      service: 315,
      workload: 600,
      right: 885,
    };

    const pushNode = (id: string, x: number, y: number, data: Omit<KBNodeData, 'id' | 'compact' | 'dimmed' | 'highlighted'>) => {
      const dimmed = Boolean(focusedSet && !focusedSet.has(id));
      const highlighted = Boolean(focusedSet && focusedSet.has(id));
      outNodes.push({
        id,
        type: 'kbNode',
        position: { x, y },
        data: { ...data, id, compact, dimmed, highlighted } as KBNodeData,
      });
    };

    for (const n of byLayer.entry) {
      pushNode(n.id, colPositions.entry, entryY.get(n.id) ?? startY, {
        kind: n.kind,
        label: n.name,
        status: n.status,
        ready: n.ready,
        detail: n.detail,
        accessUrl: n.accessUrl,
        images: n.images,
        creator: n.createdByUser,
        sleeping: space.sleeping,
        layer: 'entry',
      });
    }
    for (const n of byLayer.service) {
      pushNode(n.id, colPositions.service, svcY.get(n.id) ?? startY, {
        kind: n.kind,
        label: n.name,
        status: n.status,
        ready: n.ready,
        detail: n.detail,
        creator: n.createdByUser,
        sleeping: space.sleeping,
        layer: 'service',
      });
    }
    for (const n of workloads) {
      pushNode(n.id, colPositions.workload, yById.get(n.id) ?? startY, {
        kind: n.kind,
        label: n.name,
        status: n.status,
        ready: n.ready,
        detail: n.detail,
        images: n.images,
        creator: n.createdByUser,
        sleeping: space.sleeping,
        layer: 'workload',
      });
    }
    for (const r of rightItems) {
      const y = rightY.get(r.id) ?? startY;
      if (r.kind === 'storage' && r.node) {
        pushNode(r.id, colPositions.right, y, {
          kind: r.node.kind,
          label: r.node.name,
          status: r.node.status,
          ready: r.node.ready,
          detail: r.node.detail,
          creator: r.node.createdByUser,
          sleeping: space.sleeping,
          layer: 'storage',
        });
      } else if (r.kind === 'vault' && r.vault) {
        pushNode(r.id, colPositions.right, y, {
          kind: 'Secret Vault',
          label: r.vault.name,
          status: 'Ready',
          ready: `${r.vault.keys.length} keys`,
          detail: r.vault.keys.join(', '),
          sleeping: space.sleeping,
          layer: 'vault',
        });
      }
    }

    const nodeIdSet = new Set(outNodes.map((n) => n.id));
    topoEdges.forEach((ed, idx) => {
      if (!nodeIdSet.has(ed.from) || !nodeIdSet.has(ed.to)) return;
      const src = topoNodes.find((n) => n.id === ed.from);
      const tgt = topoNodes.find((n) => n.id === ed.to);
      const unhealthy =
        src?.status === 'Unprogrammed' ||
        src?.status === 'Rejected' ||
        tgt?.status === 'Progressing' ||
        tgt?.status === 'Pending';
      const inFocus = Boolean(focusedSet && focusedSet.has(ed.from) && focusedSet.has(ed.to));
      const dimmed = Boolean(focusedSet && !inFocus);
      outEdges.push({
        id: `e-${idx}-${ed.from}-${ed.to}`,
        source: ed.from,
        target: ed.to,
        type: 'beam',
        data: { sleeping: space.sleeping, unhealthy, dimmed, highlighted: inFocus },
      });
    });

    return { nodes: outNodes, edges: outEdges, maxColumnCount: maxCount };
  }, [space, topology, vaultSecrets, focusedSet]);

  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const defaultHeightClass = maxColumnCount >= 8 ? 'h-[580px]' : maxColumnCount >= 5 ? 'h-[480px]' : 'h-[400px]';

  const canvasInner = (
    <div
      ref={containerRef}
      className={`relative w-full overflow-hidden border border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-zinc-950/85 ${
        expanded ? 'h-full rounded-2xl shadow-2xl' : `${defaultHeightClass} rounded-2xl`
      }`}
    >
      {/* Top-Left Legend + Status Badges */}
      <div className="absolute top-3 left-3 z-20 flex flex-wrap items-center gap-1.5 pointer-events-none">
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-medium bg-white/90 dark:bg-zinc-900/90 border border-slate-200/80 dark:border-white/10 text-slate-600 dark:text-zinc-300 backdrop-blur">
          <Globe className="w-3 h-3 text-cyan-500" />
          {zh ? '入口' : 'Entry'}
          <span className="text-slate-300 dark:text-zinc-600">→</span>
          <Network className="w-3 h-3 text-indigo-500" />
          {zh ? '服务' : 'Service'}
          <span className="text-slate-300 dark:text-zinc-600">→</span>
          <Box className="w-3 h-3 text-emerald-500" />
          {zh ? '工作负载' : 'Workload'}
          <span className="text-slate-300 dark:text-zinc-600">→</span>
          <Database className="w-3 h-3 text-amber-500" />
          {zh ? '存储/密钥' : 'Data/Vault'}
        </span>
        {space.frozen && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-400/40 backdrop-blur">
            <Lock className="w-3 h-3" /> {t.spaces.frozenBadge}
          </span>
        )}
        {space.sleeping && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-400/40 backdrop-blur">
            <Snowflake className="w-3 h-3" /> {t.spaces.sleepingBadge}
          </span>
        )}
      </div>

      {/* Top-Right Controls: Click-focus hint + Fullscreen Toggle */}
      <div className="absolute top-3 right-3 z-20 flex items-center gap-2">
        {selected ? (
          <button
            type="button"
            onClick={() => setSelected(null)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium bg-indigo-600 text-white shadow-sm hover:bg-indigo-700 cursor-pointer"
          >
            {zh ? `已聚焦：${selected.label}` : `Focused: ${selected.label}`}
            <X className="w-3 h-3" />
          </button>
        ) : (
          <span className="hidden sm:inline-block px-2 py-1 rounded-lg text-[10px] bg-white/85 dark:bg-zinc-900/85 border border-slate-200/70 dark:border-white/10 text-slate-500 dark:text-zinc-400 backdrop-blur">
            {zh ? '点击任意节点聚焦上下游链路 · 滚轮缩放' : 'Click any node to highlight its chain · Scroll to zoom'}
          </span>
        )}
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium bg-white/95 dark:bg-zinc-900/95 border border-slate-200 dark:border-white/15 text-slate-700 dark:text-zinc-200 hover:border-indigo-400 shadow-sm cursor-pointer"
        >
          {expanded ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          {expanded ? (zh ? '收起' : 'Exit') : (zh ? '展开大图' : 'Expand')}
        </button>
      </div>

      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        fitViewOptions={{ padding: nodes.length > 14 ? 0.08 : 0.16, maxZoom: 0.96 }}
        minZoom={0.22}
        maxZoom={1.6}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_, node) => setSelected(node.data as unknown as KBNodeData)}
        onPaneClick={() => setSelected(null)}
      >
        <AutoFitView count={nodes.length} spaceId={space.id} expanded={expanded} containerRef={containerRef} />
        <Background
          variant={BackgroundVariant.Dots}
          gap={20}
          size={1.2}
          color={theme === 'dark' ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.14)'}
        />
        <Controls showInteractive={false} />
        {nodes.length >= 8 && !selected && (
          <MiniMap
            pannable
            zoomable
            nodeStrokeWidth={2}
            className="!bg-white/85 dark:!bg-zinc-900/85 !border !border-slate-200 dark:!border-white/15 !rounded-xl !shadow-sm"
            nodeColor={(n) => {
              const l = (n.data as any)?.layer;
              if (l === 'entry') return '#06b6d4';
              if (l === 'service') return '#6366f1';
              if (l === 'workload') return '#10b981';
              if (l === 'vault') return '#8b5cf6';
              return '#f59e0b';
            }}
          />
        )}
      </ReactFlow>

      {/* Spring Frosted-Glass Node Detail Drawer */}
      <AnimatePresence>
        {selected && (
          <motion.div
            initial={{ x: 320, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: 320, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 360, damping: 32 }}
            className="absolute top-12 right-3 bottom-3 w-72 z-30 rounded-2xl bg-white/95 dark:bg-zinc-900/95 backdrop-blur-2xl border border-slate-200 dark:border-white/15 shadow-2xl p-4 flex flex-col justify-between overflow-y-auto"
          >
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[10px] kb-mono uppercase tracking-wider text-indigo-600 dark:text-cyan-400">
                    {selected.kind}
                  </div>
                  <div className="text-sm font-semibold text-slate-900 dark:text-white truncate mt-0.5">{selected.label}</div>
                </div>
                <button
                  aria-label={t.common.close}
                  onClick={() => setSelected(null)}
                  className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-2 text-xs">
                <div className="flex justify-between py-1.5 border-b border-slate-100 dark:border-white/10">
                  <span className="text-slate-500 dark:text-zinc-400">{t.common.status}</span>
                  <span className="kb-mono font-medium text-slate-900 dark:text-zinc-100">
                    {selected.status} {selected.ready ? `(${selected.ready})` : ''}
                  </span>
                </div>
                {selected.creator && (
                  <div className="flex justify-between py-1.5 border-b border-slate-100 dark:border-white/10">
                    <span className="text-slate-500 dark:text-zinc-400">{t.spaces.creator}</span>
                    <span className="text-indigo-600 dark:text-indigo-400">{formatMemberLabel(selected.creator, memberNames)}</span>
                  </div>
                )}
                {selected.accessUrl && (
                  <div className="py-1.5 border-b border-slate-100 dark:border-white/10">
                    <div className="text-slate-500 dark:text-zinc-400 mb-1">URL</div>
                    <div className="kb-mono text-[11px] text-cyan-600 dark:text-cyan-400 break-all">{selected.accessUrl}</div>
                  </div>
                )}
                {selected.images && selected.images.length > 0 && (
                  <div className="py-1.5 border-b border-slate-100 dark:border-white/10">
                    <div className="text-slate-500 dark:text-zinc-400 mb-1">Image</div>
                    {selected.images.map((im) => (
                      <div key={im} className="kb-mono text-[11px] text-slate-700 dark:text-zinc-300 break-all">
                        {im}
                      </div>
                    ))}
                  </div>
                )}
                {selected.detail && (
                  <div className="py-1.5">
                    <div className="text-slate-500 dark:text-zinc-400 mb-1">{t.spaces.fieldDesc}</div>
                    <div className="kb-mono text-[11px] text-slate-700 dark:text-zinc-300 break-words">{selected.detail}</div>
                  </div>
                )}
              </div>
            </div>

            {selected.layer === 'workload' && onInspectLogs && (
              <button
                onClick={() => onInspectLogs(selected.label)}
                className="kb-btn-primary w-full text-xs py-2 mt-3"
              >
                <Terminal className="w-3.5 h-3.5" />
                {t.spaces.viewLogs}
              </button>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );

  if (expanded) {
    return (
      <div
        className="fixed inset-0 !m-0 z-50 bg-slate-950/60 backdrop-blur-sm p-4 sm:p-6 flex items-center justify-center"
        onClick={(e) => {
          if (e.target === e.currentTarget) setExpanded(false);
        }}
      >
        <div className="w-full h-full max-w-[1600px]">{canvasInner}</div>
      </div>
    );
  }
  return canvasInner;
};
