import React, { useEffect } from 'react';
import { useERP } from '../context/ERPContext.jsx';
import { X, ExternalLink, FileText, Loader2 } from 'lucide-react';

export default function FilePreviewModal() {
  const { previewFile, closeFilePreview } = useERP();

  useEffect(() => {
    if (!previewFile) return undefined;
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') closeFilePreview();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [previewFile, closeFilePreview]);

  if (!previewFile) return null;

  const { name, url, loading } = previewFile;
  const lowerName = String(name || '').toLowerCase();
  const lowerUrl = String(url || '').toLowerCase();
  const isPdf =
    lowerName.endsWith('.pdf') ||
    lowerUrl.includes('.pdf') ||
    lowerUrl.startsWith('data:application/pdf');
  const isImage = Boolean(
    url &&
      !isPdf &&
      (/\.(jpg|jpeg|png|webp|gif)(\?|$)/i.test(lowerUrl) ||
        lowerUrl.startsWith('data:image/') ||
        lowerUrl.includes('/image/upload/') ||
        lowerName.endsWith('.jpg') ||
        lowerName.endsWith('.jpeg') ||
        lowerName.endsWith('.png'))
  );

  return (
    <div
      className="cf-preview-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={name || 'Attachment Preview'}
      onClick={closeFilePreview}
    >
      <div
        className="cf-preview-window"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Pinned Fixed Header */}
        <div className="cf-preview-header">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-blue-100 text-blue-700 flex items-center justify-center shrink-0">
              <FileText size={16} />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-900 truncate m-0">
                {name || 'Attachment Preview'}
              </h3>
              <span className="text-[11px] text-slate-500">
                Secure signed cloud storage asset
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {url && (
              <a
                href={url}
                target="_blank"
                rel="noreferrer"
                className="btn btn-outline btn-xs flex items-center gap-1.5"
                title="Open in new window"
              >
                <ExternalLink size={13} />
                <span>Open Raw</span>
              </a>
            )}
            <button
              type="button"
              onClick={closeFilePreview}
              aria-label="Close preview"
              title="Close preview"
              className="cf-preview-close"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Fixed-Window Scrollable Content */}
        <div className="cf-preview-body">
          {loading ? (
            <div className="flex flex-col items-center justify-center gap-2 text-slate-500 m-auto">
              <Loader2 size={28} className="animate-spin text-blue-600" />
              <span className="text-xs font-semibold">Generating secure signed preview...</span>
            </div>
          ) : isImage ? (
            <div className="cf-preview-image-wrap">
              <img
                src={url}
                alt={name || 'Attachment preview'}
                className="cf-preview-image"
              />
            </div>
          ) : url ? (
            <iframe
              src={url}
              title={name || 'Attachment preview'}
              className="cf-preview-iframe"
            />
          ) : (
            <div className="text-xs text-rose-500 font-semibold m-auto">
              Failed to load preview for this file.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
