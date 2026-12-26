import React from 'react';
import { useI18n } from '../i18n';

export type ClusterWorkspaceTab = 'overview' | 'usage' | 'storage' | 'routes' | 'components';

interface Props {
  active: ClusterWorkspaceTab;
  clusterId?: string;
  onNavigate: (tab: string) => void;
}

export const ClusterWorkspaceTabs: React.FC<Props> = ({ active, clusterId, onNavigate }) => {
  const { lang } = useI18n();
  const zh = lang === 'zh';

  const componentsTarget = clusterId
    ? `clusters/components?cluster=${encodeURIComponent(clusterId)}`
    : 'clusters/components';

  const items: { id: ClusterWorkspaceTab; label: string; target: string }[] = [
    { id: 'overview', label: zh ? '概况' : 'Overview', target: 'clusters' },
    { id: 'usage', label: zh ? '用量与配额' : 'Usage & Quotas', target: 'pools/usage' },
    { id: 'storage', label: zh ? '存储卷' : 'Storage', target: 'pools/storage' },
    { id: 'routes', label: zh ? '访问入口' : 'Routes', target: 'pools/routes' },
    { id: 'components', label: zh ? '集群组件' : 'Components', target: componentsTarget },
  ];

  return (
    <div className="kb-cluster-tabs" role="tablist" aria-label={zh ? '集群管理导航' : 'Cluster management tabs'}>
      {items.map((item) => {
        const isCurrent = active === item.id;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={isCurrent}
            aria-pressed={isCurrent}
            aria-current={isCurrent ? 'page' : undefined}
            onClick={() => onNavigate(item.target)}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
};
