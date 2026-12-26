export interface DiffLine {
  type: 'ctx' | 'add' | 'del';
  text: string;
  oldNo?: number;
  newNo?: number;
}

export type DiffChunk =
  | { kind: 'lines'; lines: DiffLine[] }
  | { kind: 'fold'; count: number; lines: DiffLine[] };

// Lightweight LCS line diff bounded for snappy browser rendering.
export function computeLineDiff(before: string, after: string): DiffLine[] {
  const a = before ? before.replace(/\r\n/g, '\n').split('\n') : [];
  const b = after ? after.replace(/\r\n/g, '\n').split('\n') : [];
  const maxMatrix = 350000;
  if (a.length * b.length > maxMatrix) {
    return [
      ...a.map((text, i) => ({ type: 'del' as const, text, oldNo: i + 1 })),
      ...b.map((text, i) => ({ type: 'add' as const, text, newNo: i + 1 })),
    ];
  }
  const m = a.length;
  const n = b.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ type: 'ctx', text: a[i], oldNo: i + 1, newNo: j + 1 });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'del', text: a[i], oldNo: i + 1 });
      i++;
    } else {
      out.push({ type: 'add', text: b[j], newNo: j + 1 });
      j++;
    }
  }
  while (i < m) {
    out.push({ type: 'del', text: a[i], oldNo: i + 1 });
    i++;
  }
  while (j < n) {
    out.push({ type: 'add', text: b[j], newNo: j + 1 });
    j++;
  }
  return out;
}

export function foldContext(lines: DiffLine[], ctx = 3): DiffChunk[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].type !== 'ctx') {
      for (let k = Math.max(0, i - ctx); k <= Math.min(lines.length - 1, i + ctx); k++) {
        keep[k] = true;
      }
    }
  }
  const chunks: DiffChunk[] = [];
  let i = 0;
  while (i < lines.length) {
    if (keep[i]) {
      const start = i;
      while (i < lines.length && keep[i]) i++;
      chunks.push({ kind: 'lines', lines: lines.slice(start, i) });
    } else {
      const start = i;
      while (i < lines.length && !keep[i]) i++;
      const seg = lines.slice(start, i);
      if (seg.length <= 2) {
        chunks.push({ kind: 'lines', lines: seg });
      } else {
        chunks.push({ kind: 'fold', count: seg.length, lines: seg });
      }
    }
  }
  return chunks;
}

export function diffStats(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const ln of lines) {
    if (ln.type === 'add') added++;
    else if (ln.type === 'del') removed++;
  }
  return { added, removed };
}
