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
  Network,
  Snowflake,
  Terminal,
  X,
} from 'lucide-react';
import { Space, SpaceTopology, TopologyNode, VaultSecretMeta } from '../api';
import { useTheme } from '../theme';
import { useI18n } from '../i18n';
import { formatMemberLabel } from '../memberDisplay';

const AutoFitView: React.FC<{ count: number; spaceId: string; containerRef: React.RefObject<HTMLDivElement | null> }> = ({ count, spaceId, containerRef }) => {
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
          fitView({ padding: 0.22, maxZoom: 0.92, duration: 180 });
        }
      }, 60);
    };
    scheduleFit();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => scheduleFit()) : null;
    ro?.observe(el);
    return () => {
      if (timer) window.clearTimeout(timer);
      ro?.disconnect();
    };
  }, [count, spaceId, fitView, containerRef]);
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
  kind: string;
  label: string;
  status: string;
  ready?: string;
  detail?: string;
  accessUrl?: string;
  images?: string[];
  creator?: string;
  sleeping?: boolean;
  layer: 'entry' | 'service' | 'workload' | 'storage' | 'vault';
};

/* Custom Animated Beam Edge with luminous travelling data-plane particle */
function BeamEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data }: EdgeProps) {
  const [edgePath] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const sleeping = Boolean((data as any)?.sleeping);
  const unhealthy = Boolean((data as any)?.unhealthy);
  const strokeColor = sleeping ? '#94a3b8' : unhealthy ? '#f59e0b' : '#4f46e5';

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        style={{
          stroke: strokeColor,
          strokeWidth: sleeping ? 1.5 : 2,
          strokeDasharray: sleeping ? '5 5' : undefined,
          opacity: sleeping ? 0.45 : 0.72,
        }}
      />
      {!sleeping && (
        <circle r="3.5" fill={unhealthy ? '#f59e0b' : '#06b6d4'}>
          <animateMotion dur={unhealthy ? '3.2s' : '2.1s'} repeatCount="indefinite" path={edgePath} />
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
    d.status === 'Ready';
  const isUnhealthy = d.status === 'Rejected' || d.status === 'Failed';
  const isWarn = d.status === 'Unprogrammed' || d.status === 'Progressing' || d.status === 'Pending';

  const iconMap = {
    entry: <Globe className="w-4 h-4 text-cyan-500" />,
    service: <Network className="w-4 h-4 text-indigo-500" />,
    workload: <Box className="w-4 h-4 text-emerald-500" />,
    storage: <Database className="w-4 h-4 text-amber-500" />,
    vault: <KeyRound className="w-4 h-4 text-violet-500" />,
  };

  const dotColor = d.sleeping
    ? 'bg-sky-400'
    : isHealthy
    ? 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.7)]'
    : isUnhealthy
    ? 'bg-rose-500 shadow-[0_0_8px_rgba(244,63,94,0.7)]'
    : isWarn
    ? 'bg-amber-500 shadow-[0_0_8px_rgba(245,158,11,0.7)]'
    : 'bg-slate-400';

  return (
    <div
      className={`min-w-[205px] max-w-[240px] rounded-2xl px-3.5 py-2.5 border transition-all backdrop-blur-xl shadow-md ${
        d.sleeping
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
      <div className="font-semibold text-xs text-slate-900 dark:text-zinc-100 truncate mt-1">{d.label}</div>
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

export const SpaceTopologyCanvas: React.FC<Props> = ({ space, topology, vaultSecrets, memberNames, onInspectLogs }) => {
  const { theme } = useTheme();
  const { t } = useI18n();
  const [selected, setSelected] = useState<KBNodeData | null>(null);
  useEffect(() => {
    setSelected(null);
  }, [space.id]);

  const { nodes, edges } = useMemo(() => {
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

    const placeColumn = (colX: number, items: TopologyNode[], layer: 'entry' | 'service' | 'workload' | 'storage') => {
      items.forEach((n, idx) => {
        outNodes.push({
          id: n.id,
          type: 'kbNode',
          position: { x: colX, y: 30 + idx * 112 },
          data: {
            kind: n.kind,
            label: n.name,
            status: n.status,
            ready: n.ready,
            detail: n.detail,
            accessUrl: n.accessUrl,
            images: n.images,
            creator: n.createdByUser,
            sleeping: space.sleeping,
            layer,
          } as KBNodeData,
        });
      });
    };

    // Pure 4-layer real K8s traffic & dependency topology:
    // Entry (Gateway HTTPRoute/TCPRoute/NodePort) -> Service -> Workload -> Storage (PVC) & Mounted Vault Secrets
    placeColumn(40, byLayer.entry, 'entry');
    placeColumn(310, byLayer.service, 'service');
    placeColumn(580, byLayer.workload, 'workload');
    placeColumn(850, byLayer.storage, 'storage');

    // Place Secret Vault nodes beneath storage column; edges come ONLY from real PodSpec secret mounts in topology.edges!
    const vaultIds = new Set<string>();
    vaultSecrets.forEach((vs, idx) => {
      const id = `vault:${vs.name}`;
      vaultIds.add(id);
      outNodes.push({
        id,
        type: 'kbNode',
        position: { x: 850, y: 30 + (byLayer.storage.length + idx) * 112 },
        data: {
          kind: 'Secret Vault',
          label: vs.name,
          status: 'Ready',
          ready: `${vs.keys.length} keys`,
          detail: vs.keys.join(', '),
          sleeping: space.sleeping,
          layer: 'vault',
        } as KBNodeData,
      });
    });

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
      outEdges.push({
        id: `e-${idx}-${ed.from}-${ed.to}`,
        source: ed.from,
        target: ed.to,
        type: 'beam',
        data: { sleeping: space.sleeping, unhealthy },
      });
    });

    return { nodes: outNodes, edges: outEdges };
  }, [space, topology, vaultSecrets]);

  const containerRef = React.useRef<HTMLDivElement | null>(null);
  return (
    <div ref={containerRef} className="relative h-[400px] w-full rounded-2xl overflow-hidden border border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-zinc-950/80">
      {/* Status Overlays (Frozen / Sleep) */}
      <div className="absolute top-3 left-3 z-20 flex items-center gap-2 pointer-events-none">
        {space.frozen && (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-400/40 backdrop-blur">
            <Lock className="w-3 h-3" /> {t.spaces.frozenBadge}
          </span>
        )}
        {space.sleeping && (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-400/40 backdrop-blur">
            <Snowflake className="w-3 h-3" /> {t.spaces.sleepingBadge}
          </span>
        )}
      </div>

      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        fitViewOptions={{ padding: 0.22, maxZoom: 0.92 }}
        minZoom={0.35}
        maxZoom={1.5}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_, node) => setSelected(node.data as unknown as KBNodeData)}
      >
        <AutoFitView count={nodes.length} spaceId={space.id} containerRef={containerRef} />
        <Background
          variant={BackgroundVariant.Dots}
          gap={20}
          size={1.2}
          color={theme === 'dark' ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.14)'}
        />
        <Controls showInteractive={false} />
      </ReactFlow>

      {/* Spring Frosted-Glass Node Detail Drawer */}
      <AnimatePresence>
        {selected && (
          <motion.div
            initial={{ x: 320, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: 320, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 360, damping: 32 }}
            className="absolute top-3 right-3 bottom-3 w-72 z-30 rounded-2xl bg-white/95 dark:bg-zinc-900/95 backdrop-blur-2xl border border-slate-200 dark:border-white/15 shadow-2xl p-4 flex flex-col justify-between overflow-y-auto"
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
};
