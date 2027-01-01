import { useEffect, useState } from 'react';
import { Download, ExternalLink, FileText } from 'lucide-react';
import api from '../api';
import type { ResidentAttachmentItem } from '../utils/residentOptions';

interface ProtectedImageProps {
    src?: string | null;
    alt?: string;
    className?: string;
    expandable?: boolean;
    emptyText?: string;
    isPdf?: boolean;
    fileName?: string;
}

const API_URL = import.meta.env.VITE_API_URL || '';

function resolveMediaPath(rawSrc: string): string {
    if (rawSrc.startsWith('blob:') || rawSrc.startsWith('data:')) {
        return rawSrc;
    }
    if (rawSrc.startsWith('http://') || rawSrc.startsWith('https://')) {
        try {
            const parsed = new URL(rawSrc);
            if (parsed.pathname.startsWith('/media/')) {
                return `${parsed.pathname}${parsed.search}`;
            }
            if (API_URL && rawSrc.startsWith(API_URL)) {
                return rawSrc.slice(API_URL.length) || '/';
            }
        } catch {
            // Fall through cleanly if malformed URL
        }
        return rawSrc;
    }
    if (rawSrc.startsWith('/')) {
        return rawSrc;
    }
    return `/media/${rawSrc.replace(/^\/+/, '')}`;
}

function useProtectedBlobUrl(src?: string | null) {
    const isDirect = Boolean(src && (src.startsWith('blob:') || src.startsWith('data:')));
    const [fetched, setFetched] = useState<{ src: string; url: string | null; error: boolean }>({
        src: '',
        url: null,
        error: false,
    });

    useEffect(() => {
        if (!src || isDirect) {
            return;
        }

        let cancelled = false;
        let createdUrl: string | null = null;

        const fetchFile = async () => {
            try {
                const mediaPath = resolveMediaPath(src);
                const res = await api.get(mediaPath, { responseType: 'blob' });
                if (!cancelled) {
                    createdUrl = URL.createObjectURL(res.data);
                    setFetched({ src, url: createdUrl, error: false });
                }
            } catch {
                if (!cancelled) {
                    setFetched({ src, url: null, error: true });
                }
            }
        };

        fetchFile();

        return () => {
            cancelled = true;
            if (createdUrl) {
                URL.revokeObjectURL(createdUrl);
            }
        };
    }, [src, isDirect]);

    const displayUrl = !src ? null : isDirect ? src : fetched.src === src ? fetched.url : null;
    const isLoading = Boolean(src && !isDirect && fetched.src !== src);
    const hasError = Boolean(src && !isDirect && fetched.src === src && fetched.error);

    return { displayUrl, isLoading, hasError };
}

export default function ProtectedImage({
    src,
    alt = 'Uploaded Document',
    className = 'w-full max-h-60 object-contain rounded-lg border border-gray-200 bg-gray-50',
    expandable = true,
    emptyText = 'No ID or proof of residency document attached.',
    isPdf,
    fileName,
}: ProtectedImageProps) {
    const { displayUrl, isLoading, hasError } = useProtectedBlobUrl(src);
    const [isExpanded, setIsExpanded] = useState(false);

    if (!src) {
        return (
            <div className="p-4 rounded-lg border border-dashed border-gray-300 bg-gray-50 text-xs text-gray-500 text-center italic">
                {emptyText}
            </div>
        );
    }

    if (isLoading) {
        return (
            <div className="p-6 rounded-lg border border-gray-200 bg-gray-50 text-xs text-gray-500 text-center animate-pulse">
                Loading verification document...
            </div>
        );
    }

    if (hasError || !displayUrl) {
        return (
            <div className="p-4 rounded-lg border border-red-200 bg-red-50 text-xs text-red-600 text-center">
                Unable to preview protected verification document.
            </div>
        );
    }

    const detectedPdf = Boolean(
        isPdf ||
            (fileName || '').toLowerCase().endsWith('.pdf') ||
            (!src.startsWith('blob:') && src.toLowerCase().split('?')[0].endsWith('.pdf'))
    );

    if (detectedPdf) {
        const cleanLabel = fileName || decodeURIComponent(src.split('/').pop()?.split('?')[0] || 'document.pdf');
        return (
            <div className="p-3 rounded-lg border border-gray-200 bg-gray-50 flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <div className="w-9 h-9 rounded-lg bg-red-100 text-red-700 flex items-center justify-center shrink-0">
                        <FileText className="w-5 h-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                        <p className="text-xs font-bold text-gray-900 truncate leading-snug" title={cleanLabel}>
                            {cleanLabel}
                        </p>
                        <p className="text-[11px] text-gray-500 uppercase font-semibold leading-tight whitespace-nowrap">
                            PDF Document
                        </p>
                    </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                    <a
                        href={displayUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-bold bg-white border border-gray-300 text-gray-700 rounded-md hover:bg-gray-100 transition-colors"
                    >
                        <ExternalLink className="w-3.5 h-3.5" />
                        Open
                    </a>
                    <a
                        href={displayUrl}
                        download={cleanLabel}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-bold bg-green-600 text-white rounded-md hover:bg-green-700 transition-colors"
                    >
                        <Download className="w-3.5 h-3.5" />
                        Save
                    </a>
                </div>
            </div>
        );
    }

    return (
        <>
            <div className="relative group">
                <img
                    src={displayUrl}
                    alt={alt}
                    onClick={expandable ? () => setIsExpanded(true) : undefined}
                    className={`${className} ${expandable ? 'cursor-zoom-in hover:opacity-95 transition-opacity' : ''}`}
                />
                {expandable && (
                    <button
                        type="button"
                        onClick={() => setIsExpanded(true)}
                        className="mt-1.5 text-[11px] font-semibold text-green-700 hover:text-green-800 underline"
                    >
                        Click image to enlarge
                    </button>
                )}
            </div>

            {isExpanded && (
                <div
                    className="fixed inset-0 z-[100001] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
                    onClick={() => setIsExpanded(false)}
                >
                    <div className="relative max-w-4xl max-h-[90dvh] flex flex-col items-center" onClick={(e) => e.stopPropagation()}>
                        <button
                            type="button"
                            onClick={() => setIsExpanded(false)}
                            className="self-end mb-2 px-3 py-1 bg-white text-gray-800 rounded-lg text-xs font-bold shadow hover:bg-gray-100"
                        >
                            Close Preview &times;
                        </button>
                        <img src={displayUrl} alt={alt} className="max-h-[82dvh] max-w-full rounded-xl shadow-2xl bg-white" />
                    </div>
                </div>
            )}
        </>
    );
}

interface ProtectedAttachmentGalleryProps {
    attachments?: ResidentAttachmentItem[] | null;
    fallbackSrc?: string | null;
    emptyText?: string;
    compact?: boolean;
}

export function ProtectedAttachmentGallery({
    attachments,
    fallbackSrc,
    emptyText = 'No ID or proof of residency documents attached.',
    compact = false,
}: ProtectedAttachmentGalleryProps) {
    const items: ResidentAttachmentItem[] =
        attachments && attachments.length > 0
            ? attachments
            : fallbackSrc
            ? [
                  {
                      id: null,
                      url: fallbackSrc,
                      original_name: decodeURIComponent(fallbackSrc.split('/').pop()?.split('?')[0] || 'document'),
                      mime_type: fallbackSrc.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/jpeg',
                      file_size: 0,
                      scope: 'APPROVED',
                      is_pdf: fallbackSrc.toLowerCase().split('?')[0].endsWith('.pdf'),
                      is_legacy: true,
                  },
              ]
            : [];

    if (items.length === 0) {
        return (
            <div className="p-4 rounded-lg border border-dashed border-gray-300 bg-gray-50 text-xs text-gray-500 text-center italic">
                {emptyText}
            </div>
        );
    }

    return (
        <div className={`grid gap-3 ${compact ? 'grid-cols-1' : 'grid-cols-1 sm:grid-cols-2'}`}>
            {items.map((att, idx) => (
                <div key={att.id ?? `legacy-${idx}`} className="bg-white border border-gray-200 rounded-lg p-2.5 space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-[11px] text-gray-500">
                        <span className="font-semibold text-gray-700 truncate" title={att.original_name}>
                            {att.original_name || `Attachment ${idx + 1}`}
                        </span>
                        <span className="shrink-0 uppercase tabular-nums">
                            {att.is_pdf ? 'PDF' : 'Image'}
                        </span>
                    </div>
                    <ProtectedImage
                        src={att.url}
                        alt={att.original_name || `Attachment ${idx + 1}`}
                        isPdf={att.is_pdf}
                        fileName={att.original_name}
                        className="w-full max-h-48 object-contain rounded-md border border-gray-200 bg-gray-50"
                    />
                </div>
            ))}
        </div>
    );
}
