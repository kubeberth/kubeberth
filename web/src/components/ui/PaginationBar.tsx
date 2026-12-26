import React from 'react';

interface PaginationBarProps {
  page: number;
  totalItems: number;
  pageSize: number;
  onPageChange: (nextPage: number) => void;
  zh: boolean;
}

export const PaginationBar: React.FC<PaginationBarProps> = ({
  page,
  totalItems,
  pageSize,
  onPageChange,
  zh,
}) => {
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  if (totalItems <= pageSize) return null;
  const safePage = Math.min(Math.max(1, page), totalPages);
  const start = (safePage - 1) * pageSize + 1;
  const end = Math.min(totalItems, safePage * pageSize);

  return (
    <div
      data-kb-pagination
      className="px-4 py-2.5 border-t border-slate-100 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-zinc-400"
    >
      <span className="kb-mono">
        {zh
          ? `显示 ${start}–${end} / 共 ${totalItems} 条 · 第 ${safePage} / ${totalPages} 页`
          : `Showing ${start}–${end} of ${totalItems} · Page ${safePage} / ${totalPages}`}
      </span>
      <div className="inline-flex items-center gap-1.5">
        <button
          type="button"
          disabled={safePage <= 1}
          onClick={() => onPageChange(1)}
          className="kb-btn-secondary py-1 px-2 text-xs disabled:opacity-40 cursor-pointer"
        >
          {zh ? '首页' : 'First'}
        </button>
        <button
          type="button"
          disabled={safePage <= 1}
          onClick={() => onPageChange(Math.max(1, safePage - 1))}
          className="kb-btn-secondary py-1 px-2 text-xs disabled:opacity-40 cursor-pointer"
        >
          {zh ? '上一页' : 'Prev'}
        </button>
        <button
          type="button"
          disabled={safePage >= totalPages}
          onClick={() => onPageChange(Math.min(totalPages, safePage + 1))}
          className="kb-btn-secondary py-1 px-2 text-xs disabled:opacity-40 cursor-pointer"
        >
          {zh ? '下一页' : 'Next'}
        </button>
        <button
          type="button"
          disabled={safePage >= totalPages}
          onClick={() => onPageChange(totalPages)}
          className="kb-btn-secondary py-1 px-2 text-xs disabled:opacity-40 cursor-pointer"
        >
          {zh ? '末页' : 'Last'}
        </button>
      </div>
    </div>
  );
};
