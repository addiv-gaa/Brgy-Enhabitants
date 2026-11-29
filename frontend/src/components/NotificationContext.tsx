import {
    useCallback,
    useContext,
    useEffect,
    useRef,
    useState,
    type ReactNode,
} from 'react';
import api from '../api';
import { AuthContext } from './AuthContext';
import { NotificationContext, type NotificationItem } from '../utils/notificationContext';

interface FeedState {
    owner: string;
    notifications: NotificationItem[];
    unreadCount: number;
    toasts: NotificationItem[];
}

const BASE_API_URL = import.meta.env.VITE_API_URL || '';

export function NotificationProvider({ children }: { children: ReactNode }) {
    const auth = useContext(AuthContext);
    const activeUsername = auth?.user?.username || '';
    const isAuthenticated = Boolean(activeUsername);

    const [feed, setFeed] = useState<FeedState>({
        owner: '',
        notifications: [],
        unreadCount: 0,
        toasts: [],
    });

    const maxSeenIdRef = useRef<number>(0);
    const initializedOwnerRef = useRef<string>('');
    const toastTimersRef = useRef<Map<number, number>>(new Map());

    const clearAllToastTimers = useCallback(() => {
        toastTimersRef.current.forEach((timerId) => window.clearTimeout(timerId));
        toastTimersRef.current.clear();
    }, []);

    const dismissToast = useCallback((notifId: number) => {
        const timerId = toastTimersRef.current.get(notifId);
        if (timerId) {
            window.clearTimeout(timerId);
            toastTimersRef.current.delete(notifId);
        }
        setFeed((prev) => ({
            ...prev,
            toasts: prev.toasts.filter((item) => item.id !== notifId),
        }));
    }, []);

    const mergeIncomingList = useCallback(
        (owner: string, items: NotificationItem[], nextUnreadCount?: number, triggerToasts = false) => {
            const safeItems = Array.isArray(items) ? items : [];
            const alreadyInit = initializedOwnerRef.current === owner;
            const prevMax = alreadyInit ? maxSeenIdRef.current : 0;
            const brandNewUnread =
                triggerToasts && alreadyInit
                    ? safeItems.filter((item) => item.id > prevMax && !item.is_read)
                    : [];

            maxSeenIdRef.current = safeItems.reduce((acc, item) => Math.max(acc, item.id), prevMax);
            initializedOwnerRef.current = owner;

            brandNewUnread.forEach((item) => {
                if (!toastTimersRef.current.has(item.id)) {
                    const timerId = window.setTimeout(() => {
                        dismissToast(item.id);
                    }, 6000);
                    toastTimersRef.current.set(item.id, timerId);
                }
            });

            setFeed((prev) => {
                const sameOwner = prev.owner === owner;
                const byId = new Map<number, NotificationItem>();
                const baseList = sameOwner ? prev.notifications : [];
                [...safeItems, ...baseList].forEach((entry) => {
                    if (!byId.has(entry.id)) {
                        byId.set(entry.id, entry);
                    }
                });
                const mergedNotifications = Array.from(byId.values())
                    .sort((a, b) => b.id - a.id)
                    .slice(0, 30);

                const existingToasts = sameOwner ? prev.toasts : [];
                const existingToastIds = new Set(existingToasts.map((t) => t.id));
                const addedToasts = brandNewUnread.filter((t) => !existingToastIds.has(t.id));
                const nextToasts = [...addedToasts.reverse(), ...existingToasts].slice(0, 3);

                return {
                    owner,
                    notifications: mergedNotifications,
                    unreadCount: typeof nextUnreadCount === 'number' ? nextUnreadCount : (sameOwner ? prev.unreadCount : 0),
                    toasts: nextToasts,
                };
            });
        },
        [dismissToast]
    );

    const fetchNotifications = useCallback(
        async (catchup = false, triggerToasts = false) => {
            if (!isAuthenticated) return;
            const targetOwner = activeUsername;
            try {
                const url = catchup ? '/api/notifications/?catchup=1' : '/api/notifications/';
                const res = await api.get(url);
                const list: NotificationItem[] = res.data?.results || [];
                const count: number = res.data?.unread_count ?? 0;
                const shouldToast = triggerToasts && initializedOwnerRef.current === targetOwner;
                mergeIncomingList(targetOwner, list, count, shouldToast);
            } catch {
                // Silent failure; SSE/poll retry handles transient drops cleanly
            }
        },
        [isAuthenticated, activeUsername, mergeIncomingList]
    );

    const markAsRead = useCallback(
        async (notifId: number) => {
            try {
                const res = await api.post(`/api/notifications/${notifId}/mark-read/`);
                const nextUnread = res.data?.unread_count;
                dismissToast(notifId);
                setFeed((prev) => ({
                    ...prev,
                    notifications: prev.notifications.map((item) =>
                        item.id === notifId ? { ...item, is_read: true } : item
                    ),
                    unreadCount: typeof nextUnread === 'number' ? nextUnread : Math.max(prev.unreadCount - 1, 0),
                }));
            } catch {
                // Keep state intact on transient network failure
            }
        },
        [dismissToast]
    );

    const markAllAsRead = useCallback(async () => {
        try {
            await api.post('/api/notifications/mark-all-read/');
            clearAllToastTimers();
            setFeed((prev) => ({
                ...prev,
                notifications: prev.notifications.map((item) => ({ ...item, is_read: true })),
                unreadCount: 0,
                toasts: [],
            }));
        } catch {
            // Ignore transient error
        }
    }, [clearAllToastTimers]);

    useEffect(() => {
        if (!isAuthenticated) {
            clearAllToastTimers();
            maxSeenIdRef.current = 0;
            initializedOwnerRef.current = '';
            return;
        }

        const owner = activeUsername;
        let cancelled = false;
        let activeController: AbortController | null = null;
        let sseHealthy = false;
        let retryMs = 1500;
        let reconnectTimer: number | null = null;

        const connectSse = async () => {
            if (cancelled) return;
            activeController = new AbortController();
            try {
                const token = sessionStorage.getItem('access_token');
                const headers: Record<string, string> = { Accept: 'text/event-stream' };
                if (token) headers.Authorization = `Bearer ${token}`;

                const streamUrl = `${BASE_API_URL}/api/notifications/stream/?after_id=${maxSeenIdRef.current}`;
                const resp = await fetch(streamUrl, {
                    method: 'GET',
                    credentials: 'include',
                    headers,
                    signal: activeController.signal,
                });

                if (resp.status === 401) {
                    const refreshToken = sessionStorage.getItem('refresh_token');
                    await api.post('/api/token/refresh/', refreshToken ? { refresh: refreshToken } : {});
                    if (!cancelled) {
                        reconnectTimer = window.setTimeout(connectSse, 400);
                    }
                    return;
                }

                if (!resp.ok || !resp.body) {
                    throw new Error(`SSE status ${resp.status}`);
                }

                sseHealthy = true;
                retryMs = 1500;
                const reader = resp.body.getReader();
                const decoder = new TextDecoder();
                let buffer = '';

                while (!cancelled) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    buffer += decoder.decode(value, { stream: true });

                    const blocks = buffer.split('\n\n');
                    buffer = blocks.pop() || '';

                    for (const block of blocks) {
                        if (!block.trim() || block.startsWith(':')) continue;
                        let eventName = 'message';
                        let dataStr = '';
                        for (const line of block.split('\n')) {
                            if (line.startsWith('event:')) {
                                eventName = line.slice(6).trim();
                            } else if (line.startsWith('data:')) {
                                dataStr += line.slice(5).trim();
                            }
                        }
                        if (!dataStr) continue;
                        try {
                            const parsed = JSON.parse(dataStr);
                            if (eventName === 'snapshot') {
                                mergeIncomingList(
                                    owner,
                                    parsed.notifications || [],
                                    parsed.unread_count,
                                    initializedOwnerRef.current === owner
                                );
                            } else if (eventName === 'notifications') {
                                mergeIncomingList(owner, parsed.notifications || [], parsed.unread_count, true);
                            } else if (eventName === 'heartbeat' && typeof parsed.unread_count === 'number') {
                                setFeed((prev) =>
                                    prev.owner === owner ? { ...prev, unreadCount: parsed.unread_count } : prev
                                );
                            }
                        } catch {
                            // Ignore malformed keepalive chunk
                        }
                    }
                }

                sseHealthy = false;
                if (!cancelled) {
                    reconnectTimer = window.setTimeout(connectSse, 300);
                }
            } catch {
                sseHealthy = false;
                if (!cancelled) {
                    const delay = retryMs;
                    retryMs = Math.min(retryMs * 2, 15000);
                    reconnectTimer = window.setTimeout(connectSse, delay);
                }
            }
        };

        const boot = async () => {
            await fetchNotifications(true, false);
            if (!cancelled) {
                connectSse();
            }
        };
        boot();

        const pollId = window.setInterval(() => {
            if (!sseHealthy && document.visibilityState === 'visible') {
                fetchNotifications(false, true);
            }
        }, 15000);

        const handleVisibility = () => {
            if (document.visibilityState === 'visible') {
                fetchNotifications(false, true);
            }
        };
        document.addEventListener('visibilitychange', handleVisibility);

        return () => {
            cancelled = true;
            if (reconnectTimer) window.clearTimeout(reconnectTimer);
            if (activeController) activeController.abort();
            window.clearInterval(pollId);
            document.removeEventListener('visibilitychange', handleVisibility);
            clearAllToastTimers();
        };
    }, [activeUsername, isAuthenticated, fetchNotifications, mergeIncomingList, clearAllToastTimers]);

    const visibleNotifications = isAuthenticated && feed.owner === activeUsername ? feed.notifications : [];
    const visibleUnreadCount = isAuthenticated && feed.owner === activeUsername ? feed.unreadCount : 0;
    const visibleToasts = isAuthenticated && feed.owner === activeUsername ? feed.toasts : [];

    return (
        <NotificationContext.Provider
            value={{
                notifications: visibleNotifications,
                unreadCount: visibleUnreadCount,
                toasts: visibleToasts,
                markAsRead,
                markAllAsRead,
                dismissToast,
                refreshNotifications: () => fetchNotifications(false, false),
            }}
        >
            {children}
        </NotificationContext.Provider>
    );
}
