export interface EnvPreset {
  key: string;
  zh: string;
  en: string;
}

export const ENV_PRESETS: EnvPreset[] = [
  { key: 'dev', zh: '开发', en: 'Dev' },
  { key: 'test', zh: '测试', en: 'Test' },
  { key: 'uat', zh: '验收 (UAT)', en: 'UAT' },
  { key: 'staging', zh: '预发', en: 'Staging' },
  { key: 'demo', zh: '演示', en: 'Demo' },
  { key: 'prod', zh: '生产', en: 'Production' },
];

export function isProdEnvValue(env?: string): boolean {
  const v = (env || '').trim().toLowerCase();
  return v === 'prod' || v === 'production' || v === '生产';
}

export function formatEnvLabel(env: string | undefined, zh: boolean): string {
  const raw = (env || '').trim();
  if (!raw) return zh ? '开发' : 'Dev';
  const lower = raw.toLowerCase();
  if (lower === 'production' || raw === '生产') return zh ? '生产' : 'Production';
  const match = ENV_PRESETS.find((p) => p.key === lower);
  if (match) return zh ? match.zh : match.en;
  return raw;
}

/**
 * Generates a DNS-1123 compatible ASCII prefix for auto-named K8s namespaces.
 * Falls back to 'dev' when the custom environment label contains no ASCII alphanumerics (e.g. '联调').
 */
export function envNamespacePrefix(env?: string): string {
  const slug = (env || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'dev';
}
