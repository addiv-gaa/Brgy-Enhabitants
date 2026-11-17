import { useEffect, useState } from 'react';
import api from '../api';

interface ProtectedImageProps {
    src?: string | null;
    alt?: string;
    className?: string;
    expandable?: boolean;
    emptyText?: string;
}

const API_URL = import.meta.env.VITE_API_URL || '';

function resolveMediaPath(rawSrc: string): string {
    if (rawSrc.startsWith('blob:') || rawSrc.startsWith('data:')) {
        return rawSrc;
    }
    if (rawSrc.startsWith('http://') || rawSrc.startsWith('https://')) {
        try {
            const parsed = new URL(rawSrc);
            // Strip any mismatched scheme/host (e.g. http:// behind HTTPS proxy) so Axios uses api.baseURL + auth headers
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

export default function ProtectedImage({
    src,
    alt = 'Uploaded Document',
    className = 'w-full max-h-60 object-contain rounded-lg border border-gray-200 bg-gray-50',
    expandable = true,
    emptyText = 'No ID or proof of residency image attached.',
}: ProtectedImageProps) {
    const isDirect = Boolean(src && (src.startsWith('blob:') || src.startsWith('data:')));
    const [fetched, setFetched] = useState<{ src: string; url: string | null; error: boolean }>({
        src: '',
        url: null,
        error: false,
    });
    const [isExpanded, setIsExpanded] = useState(false);

    useEffect(() => {
        if (!src || isDirect) {
            return;
        }

        let cancelled = false;
        let createdUrl: string | null = null;

        const fetchImage = async () => {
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

        fetchImage();

        return () => {
            cancelled = true;
            if (createdUrl) {
                URL.revokeObjectURL(createdUrl);
            }
        };
    }, [src, isDirect]);

    if (!src) {
        return (
            <div className="p-4 rounded-lg border border-dashed border-gray-300 bg-gray-50 text-xs text-gray-500 text-center italic">
                {emptyText}
            </div>
        );
    }

    const displayUrl = isDirect ? src : fetched.src === src ? fetched.url : null;
    const isLoading = !isDirect && fetched.src !== src;
    const hasError = !isDirect && fetched.src === src && fetched.error;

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
                Unable to preview protected verification image.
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
