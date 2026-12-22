import { req, downloadMarketVersion } from './api';

export type Visibility = 'team' | 'enterprise';
export type MarketStatus = 'draft' | 'pending' | 'published' | 'rejected' | 'withdrawn';
export type Transition = 'submit' | 'publish' | 'reject' | 'withdraw';

export interface MarketPageBinding {
  slot: 'space-tab' | 'sidebar' | string;
  title: string;
  service: string;
  port: number;
  path: string;
}

export interface MarketVersion {
  id: string;
  teamId: string;
  name: string;
  version: string;
  description?: string;
  visibility: Visibility;
  status: MarketStatus;
  sha256: string;
  archiveSize: number;
  revision: number;
  createdBy: string;
  authorId?: string;
  reviewedBy?: string;
  reviewNote?: string;
  sourceSpaceId?: string;
  createdAt: string;
  updatedAt: string;
  images?: string[] | null;
  resources?: string[] | null;
  extension?: {
    apiVersion: string;
    kind: string;
    spec: {
      displayName?: string;
      scope?: string;
      pages?: MarketPageBinding[];
      images?: { valuesKey: string; usage: string }[];
      readiness?: { deployment: string; httpPath?: string };
      aiTools?: { openapiPath: string; description?: string };
    };
  } | null;
  allowedActions?: (Transition | 'download' | 'preview' | 'install')[] | null;
}

export interface MarketPreview {
  spaceId: string;
  clusterId: string;
  namespace: string;
  releaseName: string;
  resources: string[] | null;
  images: string[] | null;
  sha256: string;
}

export interface MarketSource {
  id: string;
  name: string;
  url: string;
  region: 'global' | 'cn' | 'custom' | string;
  trust: 'official' | 'community' | 'private' | string;
  enabled: boolean;
  hasToken: boolean;
  builtin?: boolean;
  description?: string;
  createdAt?: string;
}

export interface RemoteCatalogItem {
  sourceId: string;
  sourceName: string;
  trust: string;
  region: string;
  name: string;
  version: string;
  appVersion?: string;
  description?: string;
  home?: string;
  chartUrl: string;
  digest?: string;
  created?: string;
  annotations?: Record<string, string>;
}

export interface MarketInstall {
  id: string;
  versionId?: string;
  sourceId?: string;
  sourceName?: string;
  chartName: string;
  chartVersion: string;
  displayName: string;
  sha256: string;
  clusterId: string;
  spaceId: string;
  teamId: string;
  namespace: string;
  releaseName: string;
  valuesYaml?: string;
  status: string;
  pages?: MarketPageBinding[] | null;
  extensionEnabled: boolean;
  installedBy: string;
  createdAt: string;
  updatedAt: string;
}

const versions = '/market/versions';
const versionPath = (id: string) => versions + '/' + encodeURIComponent(id);
const post = <T>(path: string, data: object) => req<T>(path, {
  method: 'POST',
  body: data instanceof FormData ? data : JSON.stringify(data),
});
const put = <T>(path: string, data: object) => req<T>(path, {
  method: 'PUT',
  body: JSON.stringify(data),
});

export const market = {
  list: (signal?: AbortSignal) => req<{ items: MarketVersion[] | null; allowSelfPublish?: boolean }>(versions, { signal }),
  upload: (chart: File, teamId: string, visibility: Visibility) => {
    const form = new FormData();
    form.set('chart', chart);
    form.set('teamId', teamId);
    form.set('visibility', visibility);
    return post<MarketVersion>(versions, form);
  },
  capture: (spaceId: string, name: string, version: string, visibility: Visibility) =>
    post<MarketVersion>('/market/capture', { spaceId, name, version, visibility }),
  transition: ({ id, revision }: MarketVersion, action: Transition, note: string) =>
    post<MarketVersion>(versionPath(id) + '/transition', { action, revision, note }),
  preview: (id: string, spaceId: string, releaseName: string) =>
    post<MarketPreview>(versionPath(id) + '/preview', { spaceId, releaseName }),
  install: (id: string, body: { spaceId: string; releaseName: string; valuesYaml?: string; enableExtension?: boolean }) =>
    post<{ install: MarketInstall; release: unknown }>(versionPath(id) + '/install', body),
  download: ({ id, name, version }: MarketVersion) => downloadMarketVersion(id, name + '-' + version + '.tgz'),

  // Settings (solo-developer direct publish toggle)
  getSettings: () => req<{ allowSelfPublish: boolean }>('/market/settings'),
  updateSettings: (allowSelfPublish: boolean) => put<{ allowSelfPublish: boolean }>('/market/settings', { allowSelfPublish }),

  // Decentralized external Helm repo sources ($0 official storage)
  listSources: () => req<{ items: MarketSource[] }>('/market/sources'),
  createSource: (body: { name: string; url: string; region?: string; trust?: string; authToken?: string; description?: string; enabled?: boolean }) =>
    post<MarketSource>('/market/sources', body),
  updateSource: (id: string, body: { name?: string; url?: string; region?: string; authToken?: string; description?: string; enabled?: boolean }) =>
    put<MarketSource>('/market/sources/' + encodeURIComponent(id), body),
  deleteSource: (id: string) => req<{ deleted: boolean }>('/market/sources/' + encodeURIComponent(id), { method: 'DELETE' }),
  remoteCatalog: (sourceId?: string) =>
    req<{ items: RemoteCatalogItem[]; errors?: Record<string, string> }>(
      '/market/sources/catalog' + (sourceId ? '?sourceId=' + encodeURIComponent(sourceId) : '')
    ),
  importFromSource: (sourceId: string, body: { name: string; version: string; teamId: string; visibility: Visibility; autoPublish?: boolean }) =>
    post<MarketVersion>('/market/sources/' + encodeURIComponent(sourceId) + '/import', body),
  installFromSource: (sourceId: string, body: { name: string; version: string; spaceId: string; releaseName: string; valuesYaml?: string; enableExtension?: boolean }) =>
    post<{ install: MarketInstall; release: unknown }>('/market/sources/' + encodeURIComponent(sourceId) + '/install', body),
  installUpload: (body: { chart: File; spaceId: string; releaseName: string; valuesYaml?: string; enableExtension?: boolean }) => {
    const form = new FormData();
    form.set('chart', body.chart);
    form.set('spaceId', body.spaceId);
    form.set('releaseName', body.releaseName);
    if (body.valuesYaml) form.set('valuesYaml', body.valuesYaml);
    form.set('enableExtension', body.enableExtension === false ? 'false' : 'true');
    return post<{ install: MarketInstall; release: unknown }>('/market/install-upload', form);
  },

  // Installed market apps & dynamic UI slots
  listInstalls: (opts?: { spaceId?: string; slot?: string; enabledOnly?: boolean }) => {
    const q = new URLSearchParams();
    if (opts?.spaceId) q.set('spaceId', opts.spaceId);
    if (opts?.slot) q.set('slot', opts.slot);
    if (opts?.enabledOnly) q.set('enabledOnly', 'true');
    const qs = q.toString();
    return req<{ items: MarketInstall[] }>('/market/installs' + (qs ? '?' + qs : ''));
  },
  updateInstall: (id: string, body: { extensionEnabled?: boolean }) =>
    put<MarketInstall>('/market/installs/' + encodeURIComponent(id), body),
  deleteInstall: (id: string, recordOnly?: boolean) =>
    req<{ deleted: boolean; helmWarning?: string }>(
      '/market/installs/' + encodeURIComponent(id) + (recordOnly ? '?recordOnly=true' : ''),
      { method: 'DELETE' }
    ),
  issueUIToken: (id: string, pageIdx: number) =>
    post<{ token: string; url: string; expiresAt: string }>('/market/installs/' + encodeURIComponent(id) + '/ui-token', { pageIdx }),
};
