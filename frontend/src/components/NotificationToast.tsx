import { useNavigate } from 'react-router-dom';
import { Bell, X } from 'lucide-react';
import { useNotifications, type NotificationItem } from '../utils/notificationContext';

function toastAccent(severity: NotificationItem['severity']): string {
    switch (severity) {
        case 'urgent':
            return 'border-l-red-600 bg-white';
        case 'warning':
            return 'border-l-amber-500 bg-white';
        case 'success':
            return 'border-l-emerald-600 bg-white';
        default:
            return 'border-l-green-600 bg-white';
    }
}

export default function NotificationToast() {
    const ctx = useNotifications();
    const navigate = useNavigate();

    if (!ctx || ctx.toasts.length === 0) return null;

    const { toasts, markAsRead, dismissToast } = ctx;

    const handleOpen = async (item: NotificationItem) => {
        await markAsRead(item.id);
        if (item.link_url) {
            navigate(item.link_url);
        }
    };

    return (
        <div
            aria-live="polite"
            className="fixed bottom-4 right-4 z-[9998] flex flex-col gap-2.5 w-[calc(100vw-2rem)] sm:w-96 max-w-sm pointer-events-none"
        >
            {toasts.map((item) => (
                <div
                    key={item.id}
                    className={`pointer-events-auto rounded-xl border border-gray-200 border-l-4 ${toastAccent(item.severity)} shadow-xl p-3.5 flex items-start gap-3 transition-all`}
                >
                    <div className="mt-0.5 p-1.5 rounded-lg bg-green-50 text-green-700 shrink-0">
                        <Bell className="w-4 h-4" />
                    </div>
                    <button
                        type="button"
                        onClick={() => handleOpen(item)}
                        className="min-w-0 flex-1 text-left"
                    >
                        <p className="text-xs font-bold text-gray-900 leading-snug">{item.title}</p>
                        <p className="text-xs text-gray-600 mt-0.5 line-clamp-2 leading-relaxed">
                            {item.message}
                        </p>
                    </button>
                    <button
                        type="button"
                        onClick={() => dismissToast(item.id)}
                        aria-label="Dismiss notification"
                        className="text-gray-400 hover:text-gray-700 p-0.5 rounded shrink-0"
                    >
                        <X className="w-4 h-4" />
                    </button>
                </div>
            ))}
        </div>
    );
}
