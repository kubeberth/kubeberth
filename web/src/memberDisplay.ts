export function formatMemberLabel(
  username?: string,
  memberNames?: Record<string, string>,
  opts?: { compact?: boolean }
): string {
  const u = (username || '').trim();
  if (!u) return '—';
  const dn = (memberNames?.[u] || '').trim();
  if (dn && dn !== u) {
    return opts?.compact ? dn : `${dn} (@${u})`;
  }
  return '@' + u;
}
