import { createContext, useContext } from 'react';

export interface NotificationItem {
    id: number;
    category: string;
    severity: 'info' | 'success' | 'warning' | 'urgent';
    title: string;
    message: string;
    link_url: string;
    metadata?: Record<string, unknown>;
    is_read: boolean;
    read_at?: string | null;
    created_at: string;
}

export interface NotificationContextType {
    notifications: NotificationItem[];
    unreadCount: number;
    toasts: NotificationItem[];
    markAsRead: (notifId: number) => Promise<void>;
    markAllAsRead: () => Promise<void>;
    dismissToast: (notifId: number) => void;
    refreshNotifications: () => Promise<void>;
}

export const NotificationContext = createContext<NotificationContextType | null>(null);

export function useNotifications() {
    return useContext(NotificationContext);
}
