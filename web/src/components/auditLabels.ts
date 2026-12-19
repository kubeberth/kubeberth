export const verbLabels: Record<string, string> = {
  call: '调用',
  verify_service: '验证',
  create: '创建',
  update: '更新',
  patch: '修改',
  delete: '删除',
  exec: '容器内命令',
  portforward: '端口转发',
  reuse: '复用',
  restart: '重启',
  scale: '扩缩容',
  restore: '恢复快照',
  get: '读取',
  list: '查询列表',
  watch: '监听',
  logs: '查看日志',
};
export const resourceLabels: Record<string, string> = {
  tools: 'MCP 工具',
  deployment: '无状态工作负载',
  deployments: '无状态工作负载',
  statefulset: '有状态工作负载',
  statefulsets: '有状态工作负载',
  services: '服务',
  spacesnapshot: '空间快照',
  persistentvolumeclaims: '存储卷',
  pods: '容器实例',
  ingresses: '访问入口',
  gateways: '网关',
  httproutes: 'HTTP 路由',
  tcproutes: 'TCP 路由',
  tlsroutes: 'TLS 路由',
  configmaps: '配置项',
  secrets: '密钥',
  namespaces: '命名空间',
  jobs: '任务',
  cronjobs: '定时任务',
};
export const shortLabel = (value?: string) => {
  if (!value || /localhost|(?:\d{1,3}\.){3}\d{1,3}|[\\/?:=&\r\n]/i.test(value)) return '—';
  return value.length > 28 ? value.slice(0, 12) + '…' + value.slice(-6) : value;
};
