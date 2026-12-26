import { useEffect, useState } from 'react';
import {
  api,
  AuditEvent,
  Cluster,
  KubeconfigToken,
  ProductionStatus,
  ReleaseTrack,
  Space,
  SpaceTemplate,
  UsageSummary,
} from '../api';
import { LiveStatus } from './workbench';

interface Sample {
  key: string;
  busy: boolean;
  updated?: string;
  audit?: AuditEvent[] | null;
  audit24h?: AuditEvent[] | null;
  audit24hDenied?: AuditEvent[] | null;
  usage?: UsageSummary | null;
  tracks?: ReleaseTrack[] | null;
  templates?: SpaceTemplate[] | null;
  tokens?: KubeconfigToken[] | null;
  live: LiveStatus;
  serviceReports: Record<string, ProductionStatus | undefined>;
  gateways: Record<string, 'missing' | 'unavailable' | 'ok'>;
}

const blank = (key: string): Sample => ({ key, busy: true, live: {}, serviceReports: {}, gateways: {} });

export function useWorkbench(
  selectedClusterId: string,
  production: Space[],
  selected: Cluster[],
  admin: boolean,
  firstRun: boolean,
  refreshGlobal: () => void
) {
  const [refresh, setRefresh] = useState(0);
  const [state, setState] = useState<Sample>(() => blank(''));
  // Cap the checks on the home page. Full coverage remains available in the resource views.
  const gateways = admin
    ? selected.filter((c) => c.poolConfig?.gatewayPlugin && c.poolConfig.gatewayPlugin !== 'none')
    : [];
  const bounded = production.length > 6 || gateways.length > 4;
  const key = JSON.stringify([
    selectedClusterId,
    admin,
    firstRun,
    production.slice(0, 6).map((s) => s.id),
    gateways.slice(0, 4).map((c) => [c.id, c.poolConfig?.gatewayPlugin]),
  ]);
  const data = state.key === key ? state : blank(key);
  function reload() {
    setRefresh((n) => n + 1);
    refreshGlobal();
  }
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) reload();
    }, 60000);
    return () => clearInterval(timer);
  }, [refreshGlobal]);
  useEffect(() => {
    let active = true;
    const update = (patch: Partial<Sample> | ((value: Sample) => Partial<Sample>)) => {
      if (active) setState((prev) => ({ ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) }));
    };
    // Retain same-scope data during refresh. Never reuse a result after changing scopes.
    setState((prev) => (prev.key === key ? { ...prev, busy: true } : blank(key)));
    const tasks: Promise<void>[] = [
      api
        .listAudit({ clusterId: selectedClusterId || undefined, limit: 12 })
        .then((res) => update({ audit: res.items || [] }))
        .catch(() => update({ audit: null })),
      api
        .listAudit({ clusterId: selectedClusterId || undefined, hours: 24, limit: 200 })
        .then((res) => update({ audit24h: res.items || [] }))
        .catch(() => update({ audit24h: null })),
      api
        .listAudit({ clusterId: selectedClusterId || undefined, hours: 24, onlyDenied: true, limit: 200 })
        .then((res) => update({ audit24hDenied: res.items || [] }))
        .catch(() => update({ audit24hDenied: null })),
      api
        .usage(selectedClusterId || undefined)
        .then((res) => update({ usage: res }))
        .catch(() => update({ usage: null })),
      api
        .listReleaseTracks({ releaseLimit: 0 })
        .then((res) => update({ tracks: res.items || [] }))
        .catch(() => update({ tracks: null })),
      api
        .listTokens()
        .then((res) => update({ tokens: res.items || [] }))
        .catch(() => update({ tokens: null })),
    ];
    if (firstRun)
      tasks.push(
        api
          .listSpaceTemplates()
          .then((r) => update({ templates: r.items || [] }))
          .catch(() => update({ templates: null }))
      );
    for (const sp of production.slice(0, 6))
      tasks.push(
        api
          .productionWorkloads(sp.id)
          .then((res) =>
            update((prev) => ({
              live: { ...prev.live, [sp.id]: res.items || [] },
              serviceReports: { ...prev.serviceReports, [sp.id]: res },
            }))
          )
          .catch(() =>
            update((prev) => ({
              live: { ...prev.live, [sp.id]: null },
              serviceReports: { ...prev.serviceReports, [sp.id]: undefined },
            }))
          )
      );
    for (const c of gateways.slice(0, 4))
      tasks.push(
        api
          .clusterGateways(c.id)
          .then((res) =>
            update((prev) => ({
              gateways: {
                ...prev.gateways,
                [c.id]: res.gatewayClasses?.length && res.gateways?.length ? 'ok' : 'missing',
              },
            }))
          )
          .catch(() => update((prev) => ({ gateways: { ...prev.gateways, [c.id]: 'unavailable' } })))
      );
    Promise.all(tasks).then(() => update({ busy: false, updated: new Date().toISOString() }));
    return () => {
      active = false;
    };
  }, [key, refresh]);
  return { data, bounded, reload };
}
