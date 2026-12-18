import React, { useId } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { LogoSpinner } from './LoadingLogoOverlay.jsx';

export default function PaginationControls({
  meta,
  onPageChange,
  onLimitChange,
  loading = false,
}) {
  if (!meta) return null;

  const pageSizeId = useId();
  const page = meta.page || 1;
  const limit = meta.limit || 20;
  const total = meta.total || 0;
  const totalPages = Math.max(meta.totalPages || 1, 1);
  const firstItem = total === 0 ? 0 : (page - 1) * limit + 1;
  const lastItem = Math.min(page * limit, total);

  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-slate-200 px-4 py-3 text-sm">
      <div className="flex items-center gap-2.5 text-xs font-medium text-slate-500" aria-live="polite">
        <span>Showing {firstItem}-{lastItem} of {total}</span>
        {loading && (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
            <LogoSpinner size="xs" alt="Loading page" />
            <span>Loading...</span>
          </span>
        )}
      </div>
      <div className="flex items-center gap-2">
        <label className="text-xs font-medium text-slate-500" htmlFor={pageSizeId}>
          Rows per page
        </label>
        <select
          id={pageSizeId}
          value={limit}
          disabled={loading}
          onChange={(event) => onLimitChange(Number(event.target.value))}
          className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-semibold text-slate-700"
        >
          {[20, 50, 100].map((size) => (
            <option key={size} value={size}>{size}</option>
          ))}
        </select>
        <span className="min-w-[5rem] text-center text-xs font-semibold text-slate-600">
          Page {page} of {totalPages}
        </span>
        <button
          type="button"
          aria-label="Previous page"
          disabled={loading || !meta.hasPreviousPage}
          onClick={() => onPageChange(page - 1)}
          className="rounded-lg border border-slate-200 p-1.5 text-slate-600 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ChevronLeft size={16} />
        </button>
        <button
          type="button"
          aria-label="Next page"
          disabled={loading || !meta.hasNextPage}
          onClick={() => onPageChange(page + 1)}
          className="rounded-lg border border-slate-200 p-1.5 text-slate-600 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ChevronRight size={16} />
        </button>
      </div>
    </div>
  );
}
