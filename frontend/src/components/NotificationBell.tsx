import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bell, CheckCheck } from 'lucide-react';
import { useNotifications, type NotificationItem } from '../utils/notificationContext';

function formatRelativeTime(isoDate: string): string {
    const dt = new Date(isoDate);
    if (Number.isNaN(dt.getTime())) return '';
    const diffSec = Math.max(Math.floor((Date.now() - dt.getTime()) / 1000), 0);
    if (diffSec < 60) return 'Just now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 7) return `${diffDay}d ago`;
    return dt.toLocaleDateString();
}

function severityDotClass(severity: NotificationItem['severity']): string {
    switch (severity) {
        case 'urgent':
            return 'bg-red-500';
        case 'warning':
            return 'bg-amber-500';
        case 'success':
            return 'bg-emerald-500';
        default:
            return 'bg-blue-500';
    }
}

export default function NotificationBell() {
    const ctx = useNotifications();
    const navigate = useNavigate();
    const [isOpen, setIsOpen] = useState(false);
    const containerRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
        const handleOutsideClick = (e: MouseEvent) => {
            if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
                setIsOpen(false);
            }
        };
        const handleEscape = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setIsOpen(false);
        };
        if (isOpen) {
            document.addEventListener('mousedown', handleOutsideClick);
            window.addEventListener('keydown', handleEscape);
        }
        return () => {
            document.removeEventListener('mousedown', handleOutsideClick);
            window.removeEventListener('keydown', handleEscape);
        };
    }, [isOpen]);

    if (!ctx) return null;
    const { notifications, unreadCount, markAsRead, markAllAsRead } = ctx;

    const handleSelectNotification = async (item: NotificationItem) => {
        if (!item.is_read) {
            await markAsRead(item.id);
        }
        setIsOpen(false);
        if (item.link_url) {
            navigate(item.link_url);
        }
    };

    return (
        <div className="relative" ref={containerRef}>
            <button
                type="button"
                onClick={() => setIsOpen((prev) => !prev)}
                aria-label={`Notifications${unreadCount > 0 ? ` (${unreadCount} unread)` : ''}`}
                aria-expanded={isOpen}
                className="relative inline-flex items-center justify-center p-2 rounded-md border border-gray-200 bg-white text-gray-700 hover:bg-gray-100 transition-colors min-h-[36px] min-w-[36px]"
            >
                <Bell className="w-4 h-4" />
                {unreadCount > 0 && (
                    <span className="absolute -top-1.5 -right-1.5 min-w-[18px] h-[18px] px-1 rounded-full bg-red-600 text-white text-[10px] font-bold inline-flex items-center justify-center text-center leading-none shadow-sm">
                        {unreadCount > 99 ? '99+' : unreadCount}
                    </span>
                )}
            </button>

            {isOpen && (
                <div className="fixed sm:absolute right-3 sm:right-0 top-16 sm:top-full sm:mt-2 w-[calc(100vw-1.5rem)] sm:w-96 max-w-md bg-white rounded-xl shadow-2xl border border-gray-200 z-[9995] overflow-hidden">
                    <div className="px-4 py-3 bg-gray-50 border-b border-gray-200 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                            <h3 className="text-sm font-bold text-gray-900">Notifications</h3>
                            {unreadCount > 0 && (
                                <span className="inline-flex items-center justify-center text-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-green-100 text-green-800 border border-green-200">
                                    {unreadCount} new
                                </span>
                            )}
                        </div>
                        {unreadCount > 0 && (
                            <button
                                type="button"
                                onClick={markAllAsRead}
                                className="inline-flex items-center gap-1 text-xs font-semibold text-green-700 hover:text-green-800 hover:underline whitespace-nowrap"
                            >
                                <CheckCheck className="w-3.5 h-3.5" />
                                Mark all read
                            </button>
                        )}
                    </div>

                    <div className="max-h-96 overflow-y-auto divide-y divide-gray-100">
                        {notifications.length === 0 ? (
                            <div className="py-10 px-4 text-center text-xs text-gray-500">
                                You have no notifications yet.
                            </div>
                        ) : (
                            notifications.map((item) => (
                                <button
                                    key={item.id}
                                    type="button"
                                    onClick={() => handleSelectNotification(item)}
                                    className={`w-full text-left px-4 py-3 flex items-start gap-3 transition-colors hover:bg-gray-50 ${
                                        !item.is_read ? 'bg-green-50/40' : 'bg-white'
                                    }`}
                                >
                                    <span
                                        className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${severityDotClass(item.severity)}`}
                                    />
                                    <div className="min-w-0 flex-1 space-y-0.5">
                                        <div className="flex items-start justify-between gap-2">
                                            <p
                                                className={`text-xs leading-snug ${
                                                    !item.is_read ? 'font-bold text-gray-900' : 'font-semibold text-gray-700'
                                                }`}
                                            >
                                                {item.title}
                                            </p>
                                            <span className="text-[10px] text-gray-400 whitespace-nowrap shrink-0">
                                                {formatRelativeTime(item.created_at)}
                                            </span>
                                        </div>
                                        <p className="text-xs text-gray-600 line-clamp-2 leading-relaxed">
                                            {item.message}
                                        </p>
                                    </div>
                                </button>
                            ))
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}
