import { useState, useEffect, useContext, useMemo, useCallback, useRef } from "react";
import { AuthContext } from "../components/AuthContext";
import api from "../api";
import { isStaffOrAdminRole, type UserRoleLike } from "../utils/menuConfig";
import { formatDisplayNameOnly } from "../utils/residentOptions";
import {
    Ban,
    Clock,
    Trash2,
    Plus,
    X,
    ChevronDown,
    ChevronRight,
    Filter,
} from 'lucide-react';

interface Announcement {
    id: number;
    title: string;
    content: string;
    categories: string[];
    is_urgent: boolean;
    tags: string;
    attachment: string | null;
    linked_event: number | null;
    linked_event_details?: {
        start_time: string;
        end_time: string;
    } | null;
    created_at: string;
    is_archived?: boolean;
    archived_at?: string | null;
    is_cancelled?: boolean;
    cancelled_at?: string | null;
    cancelled_by?: number | null;
    cancelled_by_display_name?: string | null;
    cancellation_reason?: string;
    auto_archive_at?: string | null;
    cancelled_event_start?: string | null;
    cancelled_event_end?: string | null;
    author_name: string;
    author_display_name?: string | null;
}

interface ArchiveFacets {
    years: number[];
    months_by_year: Record<string, number[]>;
    categories: string[];
}

const CATEGORY_OPTIONS = ['Announcement', 'Emergency', 'Event', 'Welfare', 'Services', 'SK', 'PWD'];

const MONTH_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
];

function formatLocalDateYmd(isoString?: string | null): string {
    if (!isoString) return '';
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return String(isoString).slice(0, 10);
    const yr = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${yr}-${mo}-${day}`;
}

export default function Announcements() {
    const auth = useContext(AuthContext);
    
    const [announcements, setAnnouncements] = useState<Announcement[]>([]);
    const [isLoading, setIsLoading] = useState<boolean>(true);
    const canCreate = isStaffOrAdminRole((auth?.user as UserRoleLike | undefined) || null);
    const [activeTab, setActiveTab] = useState<'active' | 'archived'>('active');

    // Archive Filter & Grouping State (Staff/Officials only)
    const [archiveYear, setArchiveYear] = useState<string>('');
    const [archiveMonth, setArchiveMonth] = useState<string>('');
    const [archiveCategory, setArchiveCategory] = useState<string>('');
    const [archiveSort, setArchiveSort] = useState<'newest' | 'oldest'>('newest');
    const [groupArchiveByMonth, setGroupArchiveByMonth] = useState<boolean>(true);
    const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
    const [archiveFacets, setArchiveFacets] = useState<ArchiveFacets>({
        years: [],
        months_by_year: {},
        categories: CATEGORY_OPTIONS,
    });

    // Modal & Form State
    const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
    const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
    
    // Modals & Active Actions
    const [isConfirmingCreate, setIsConfirmingCreate] = useState<boolean>(false);
    const [annToCancel, setAnnToCancel] = useState<Announcement | null>(null);
    const [cancellationReason, setCancellationReason] = useState<string>('');
    const [isCancelling, setIsCancelling] = useState<boolean>(false);
    const [annToDelete, setAnnToDelete] = useState<Announcement | null>(null);

    // Live clock state for Ongoing indicators & silent auto-archive catch-up
    const [nowMs, setNowMs] = useState<number>(() => Date.now());
    const announcementsRef = useRef<Announcement[]>([]);
    const lastExpiryRefreshRef = useRef<number>(0);

    // Core Announcement Data
    const [formData, setFormData] = useState({
        title: "",
        content: "",
        categories: [] as string[],
        is_urgent: false,
        attachment: null as File | null,
    });

    // Tag System State
    const [tagInput, setTagInput] = useState("");
    const [tagsList, setTagsList] = useState<string[]>([]);

    // Inline Event Schedule State
    const [hasEvent, setHasEvent] = useState<boolean>(false);
    const [eventData, setEventData] = useState({
        startDate: "",
        startTime: "",
        endDate: "",
        endTime: ""
    });

    const buildAnnouncementsUrl = useCallback(() => {
        const params = new URLSearchParams();
        if (activeTab === 'archived' && canCreate) {
            params.set('archived', 'true');
            if (archiveYear) params.set('year', archiveYear);
            if (archiveMonth) params.set('month', archiveMonth);
            if (archiveCategory) params.set('category', archiveCategory);
            params.set('sort', archiveSort);
        }
        const queryString = params.toString();
        return `/api/announcements/${queryString ? `?${queryString}` : ''}`;
    }, [activeTab, canCreate, archiveYear, archiveMonth, archiveCategory, archiveSort]);

    const applyArchiveFacetsPayload = useCallback((payload: unknown) => {
        const data = (payload || {}) as Partial<ArchiveFacets>;
        setArchiveFacets({
            years: Array.isArray(data.years) ? data.years : [],
            months_by_year: data.months_by_year || {},
            categories: Array.isArray(data.categories) && data.categories.length > 0
                ? data.categories
                : CATEGORY_OPTIONS,
        });
    }, []);

    const fetchArchiveFacets = useCallback(async () => {
        if (!canCreate) return;
        try {
            const res = await api.get('/api/announcements/archive-facets/');
            if (res.data) {
                applyArchiveFacetsPayload(res.data);
            }
        } catch (error) {
            console.error("Error fetching archive facets:", error);
        }
    }, [canCreate, applyArchiveFacetsPayload]);

    const fetchAnnouncementsPayload = useCallback(async (url: string): Promise<Announcement[] | null> => {
        const res = await api.get(url);
        return res.data ? (res.data.results || res.data) : null;
    }, []);

    const fetchData = useCallback(
        async ({ silent = false }: { silent?: boolean } = {}) => {
            if (!silent) {
                setIsLoading(true);
            }
            try {
                const rows = await fetchAnnouncementsPayload(buildAnnouncementsUrl());
                if (rows) {
                    setAnnouncements(rows);
                }
            } catch (error) {
                if (!silent) {
                    console.error("Error fetching announcements data:", error);
                }
            } finally {
                if (!silent) {
                    setIsLoading(false);
                }
            }
        },
        [buildAnnouncementsUrl, fetchAnnouncementsPayload]
    );

    useEffect(() => {
        announcementsRef.current = announcements;
    }, [announcements]);

    useEffect(() => {
        let cancelled = false;
        const url = buildAnnouncementsUrl();
        fetchAnnouncementsPayload(url)
            .then((rows) => {
                if (!cancelled && rows) {
                    setAnnouncements(rows);
                }
            })
            .catch((error) => {
                console.error("Error fetching announcements data:", error);
            })
            .finally(() => {
                if (!cancelled) {
                    setIsLoading(false);
                }
            });
        return () => {
            cancelled = true;
        };
    }, [buildAnnouncementsUrl, fetchAnnouncementsPayload]);

    useEffect(() => {
        if (activeTab !== 'active') return;
        let cancelled = false;
        const timerId = window.setInterval(() => {
            const currentNow = Date.now();
            setNowMs(currentNow);
            const hasDueItem = announcementsRef.current.some((ann) => {
                const eventEnd = !ann.is_cancelled ? ann.linked_event_details?.end_time : null;
                const cancelEnd = ann.is_cancelled ? ann.auto_archive_at : null;
                const targetIso = eventEnd || cancelEnd;
                if (!targetIso) return false;
                const targetMs = Date.parse(targetIso);
                return Number.isFinite(targetMs) && targetMs <= currentNow;
            });
            if (hasDueItem && currentNow - lastExpiryRefreshRef.current >= 25000) {
                lastExpiryRefreshRef.current = currentNow;
                fetchAnnouncementsPayload(buildAnnouncementsUrl())
                    .then((rows) => {
                        if (!cancelled && rows) {
                            setAnnouncements(rows);
                        }
                    })
                    .catch(() => {
                        // Silent background sync; ignore transient errors
                    });
            }
        }, 30000);
        return () => {
            cancelled = true;
            window.clearInterval(timerId);
        };
    }, [activeTab, buildAnnouncementsUrl, fetchAnnouncementsPayload]);

    useEffect(() => {
        if (activeTab !== 'archived' || !canCreate) return;
        let cancelled = false;
        const loadFacets = async () => {
            try {
                const res = await api.get('/api/announcements/archive-facets/');
                if (!cancelled && res.data) {
                    applyArchiveFacetsPayload(res.data);
                }
            } catch (error) {
                console.error("Error fetching archive facets:", error);
            }
        };
        loadFacets();
        return () => {
            cancelled = true;
        };
    }, [activeTab, canCreate, applyArchiveFacetsPayload]);

    // F-023: Reset form draft state when cancelling or closing modal
    const handleCloseModal = () => {
        setIsModalOpen(false);
        setFormData({ title: "", content: "", categories: [], is_urgent: false, attachment: null });
        setTagsList([]);
        setTagInput("");
        setHasEvent(false);
        setEventData({ startDate: "", startTime: "", endDate: "", endTime: "" });
    };

    // F-027: Format raw event timestamps into human-friendly strings (YYYY-MM-DD HH:mm)
    const formatEventTimestamp = (isoString?: string) => {
        if (!isoString) return "";
        try {
            const d = new Date(isoString);
            if (isNaN(d.getTime())) return isoString.replace('T', ' ').slice(0, 16);
            return d.toLocaleString('en-US', {
                year: 'numeric',
                month: 'short',
                day: 'numeric',
                hour: 'numeric',
                minute: '2-digit',
                hour12: true
            });
        } catch {
            return isoString.replace('T', ' ').slice(0, 16);
        }
    };

    const getTodayDateString = () => {
        const now = new Date();
        const year = now.getFullYear();
        const month = String(now.getMonth() + 1).padStart(2, '0');
        const day = String(now.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    };

    // Cancel Handlers
    const handleOpenCancelModal = (ann: Announcement) => {
        setAnnToCancel(ann);
        setCancellationReason('');
    };

    const executeCancelAnnouncement = async () => {
        if (!annToCancel || isCancelling) return;
        setIsCancelling(true);
        try {
            await api.post(`/api/announcements/${annToCancel.id}/cancel/`, {
                cancellation_reason: cancellationReason.trim(),
            });
            setAnnToCancel(null);
            setCancellationReason('');
            fetchData({ silent: true });
        } catch (error: unknown) {
            console.error("Cancel announcement error:", error);
            const errObj = error as { response?: { data?: { detail?: string; error?: string } } };
            const msg = errObj.response?.data?.detail || errObj.response?.data?.error || "Failed to cancel announcement.";
            alert(msg);
            setAnnToCancel(null);
            setCancellationReason('');
            fetchData({ silent: true });
        } finally {
            setIsCancelling(false);
        }
    };

    // Delete Handler (for Archived Announcements)
    const executeDeleteAnnouncement = async () => {
        if (!annToDelete) return;
        try {
            await api.delete(`/api/announcements/${annToDelete.id}/`);
            fetchData();
            fetchArchiveFacets();
        } catch (error: any) {
            console.error("Delete announcement error:", error);
            const msg = error.response?.data?.detail || error.response?.data?.error || "Failed to delete announcement.";
            alert(msg);
        } finally {
            setAnnToDelete(null);
        }
    };

    // Form Handlers
    const handleCategoryToggle = (category: string) => {
        setFormData(prev => ({
            ...prev,
            categories: prev.categories.includes(category)
                ? prev.categories.filter(c => c !== category)
                : [...prev.categories, category]
        }));
    };

    const handleTagKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            const newTag = tagInput.trim().replace(/^#/, '');
            if (newTag && !tagsList.includes(newTag)) {
                setTagsList([...tagsList, newTag]);
            }
            setTagInput("");
        }
    };

    const removeTag = (tagToRemove: string) => {
        setTagsList(tagsList.filter(tag => tag !== tagToRemove));
    };

    const ALLOWED_MEDIA_IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
    const ALLOWED_MEDIA_VIDEO_EXTS = ['.mp4', '.webm'];
    const MAX_MEDIA_IMAGE_BYTES = 10 * 1024 * 1024;
    const MAX_MEDIA_VIDEO_BYTES = 25 * 1024 * 1024;

    const validateMediaAttachment = (file: File): string | null => {
        const lower = (file.name || '').toLowerCase();
        const dotIdx = lower.lastIndexOf('.');
        const ext = dotIdx >= 0 ? lower.slice(dotIdx) : '';
        const isImg = ALLOWED_MEDIA_IMAGE_EXTS.includes(ext);
        const isVid = ALLOWED_MEDIA_VIDEO_EXTS.includes(ext);
        if (!isImg && !isVid) {
            return 'Unsupported media format. Only JPG, JPEG, PNG, WEBP, GIF images (max 10 MB) and MP4 or WEBM videos (max 25 MB) are allowed.';
        }
        if (file.size <= 0) {
            return 'Selected file is empty.';
        }
        if (isImg && file.size > MAX_MEDIA_IMAGE_BYTES) {
            return 'Image attachment exceeds the 10 MB maximum file size limit.';
        }
        if (isVid && file.size > MAX_MEDIA_VIDEO_BYTES) {
            return 'Video attachment exceeds the 25 MB maximum file size limit.';
        }
        return null;
    };

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        if (e.target.files && e.target.files.length > 0) {
            const file = e.target.files[0];
            const mediaErr = validateMediaAttachment(file);
            if (mediaErr) {
                alert(mediaErr);
                e.target.value = '';
                setFormData(prev => ({ ...prev, attachment: null }));
                return;
            }
            setFormData(prev => ({ ...prev, attachment: file }));
        }
    };

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        if (formData.attachment) {
            const mediaErr = validateMediaAttachment(formData.attachment);
            if (mediaErr) {
                alert(mediaErr);
                return;
            }
        }
        if (hasEvent) {
            if (!eventData.startDate || !eventData.startTime || !eventData.endDate || !eventData.endTime) {
                alert("Please fill in all event date and time fields.");
                return;
            }
            const startDateTime = new Date(`${eventData.startDate}T${eventData.startTime}`);
            const endDateTime = new Date(`${eventData.endDate}T${eventData.endTime}`);

            if (endDateTime < startDateTime) {
                alert("Event end time cannot be before start time.");
                return;
            }
            if (endDateTime <= new Date()) {
                alert("Event end time must be in the future.");
                return;
            }
        }
        setIsConfirmingCreate(true);
    };

    const executeSubmit = async () => {
        setIsConfirmingCreate(false);
        setIsSubmitting(true);
        let createdEventId: number | null = null;

        try {
            if (hasEvent && eventData.startDate && eventData.startTime && eventData.endDate && eventData.endTime) {
                const startDateTime = `${eventData.startDate}T${eventData.startTime}`;
                const endDateTime = `${eventData.endDate}T${eventData.endTime}`;

                const eventPayload = {
                    title: formData.title,
                    event_type: 'ACTIVITY',
                    description: formData.content,
                    start_time: startDateTime,
                    end_time: endDateTime
                };

                const eventRes = await api.post('/api/events/', eventPayload);
                createdEventId = eventRes.data.id;
            }

            const submitData = new FormData();
            submitData.append('title', formData.title);
            submitData.append('content', formData.content);
            submitData.append('categories', JSON.stringify(formData.categories));
            submitData.append('is_urgent', formData.is_urgent ? 'true' : 'false');

            if (tagsList.length > 0) {
                submitData.append('tags', tagsList.join(', '));
            } else {
                submitData.append('tags', '');
            }
            if (hasEvent && createdEventId) {
                submitData.append('linked_event', createdEventId.toString());
            } else {
                submitData.append('linked_event', '');
            }

            if (formData.attachment) {
                submitData.append('attachment', formData.attachment);
            }

            await api.post('/api/announcements/', submitData);

            handleCloseModal();
            fetchData();
        } catch (error: any) {
            if (createdEventId !== null) {
                try {
                    await api.delete(`/api/events/${createdEventId}/`);
                } catch {
                    // Best-effort cleanup of orphan event if announcement creation failed
                }
            }
            console.error("Submit error:", error);
            const errorData = error.response?.data;
            const errDetail = errorData?.error || errorData?.detail ||
                (typeof errorData === 'object' && Object.values(errorData)[0]
                    ? (Array.isArray(Object.values(errorData)[0]) ? (Object.values(errorData)[0] as string[])[0] : Object.values(errorData)[0])
                    : null) ||
                error.message ||
                "Failed to save announcement. Please verify your inputs.";
            alert(typeof errDetail === 'string' ? errDetail : "Failed to save announcement.");
        } finally {
            setIsSubmitting(false);
        }
    };

    const availableArchiveMonths = useMemo(() => {
        if (archiveYear && archiveFacets.months_by_year[archiveYear]) {
            return archiveFacets.months_by_year[archiveYear];
        }
        const union = new Set<number>();
        Object.values(archiveFacets.months_by_year).forEach((months) => {
            if (Array.isArray(months)) {
                months.forEach((m) => union.add(m));
            }
        });
        return Array.from(union).sort((a, b) => a - b);
    }, [archiveYear, archiveFacets.months_by_year]);

    const groupedArchiveYears = useMemo(() => {
        if (activeTab !== 'archived' || !canCreate || !groupArchiveByMonth) {
            return [];
        }
        const yearMap = new Map<
            number,
            {
                year: number;
                totalCount: number;
                months: Map<number, { key: string; month: number; monthName: string; items: Announcement[] }>;
            }
        >();

        announcements.forEach((ann) => {
            const d = new Date(ann.created_at);
            const year = Number.isNaN(d.getTime()) ? new Date().getFullYear() : d.getFullYear();
            const month = Number.isNaN(d.getTime()) ? 1 : d.getMonth() + 1;
            let yearEntry = yearMap.get(year);
            if (!yearEntry) {
                yearEntry = { year, totalCount: 0, months: new Map() };
                yearMap.set(year, yearEntry);
            }
            yearEntry.totalCount += 1;
            const monthKey = `${year}-${String(month).padStart(2, '0')}`;
            let monthEntry = yearEntry.months.get(month);
            if (!monthEntry) {
                monthEntry = {
                    key: monthKey,
                    month,
                    monthName: MONTH_NAMES[month - 1] || `Month ${month}`,
                    items: [],
                };
                yearEntry.months.set(month, monthEntry);
            }
            monthEntry.items.push(ann);
        });

        return Array.from(yearMap.values()).map((y) => ({
            year: y.year,
            totalCount: y.totalCount,
            months: Array.from(y.months.values()),
        }));
    }, [activeTab, canCreate, groupArchiveByMonth, announcements]);

    const toggleCollapseGroup = (groupKey: string) => {
        setCollapsedGroups((prev) => ({
            ...prev,
            [groupKey]: !prev[groupKey],
        }));
    };

    const hasActiveArchiveFilters = Boolean(
        archiveYear || archiveMonth || archiveCategory || archiveSort !== 'newest'
    );

    const clearArchiveFilters = () => {
        setArchiveYear('');
        setArchiveMonth('');
        setArchiveCategory('');
        setArchiveSort('newest');
    };

    const handleTabChange = (nextTab: 'active' | 'archived') => {
        if (nextTab === activeTab) return;
        setIsLoading(true);
        setAnnouncements([]);
        setActiveTab(nextTab);
    };

    const renderAnnouncementCard = (ann: Announcement) => {
        const startMs = ann.linked_event_details?.start_time ? Date.parse(ann.linked_event_details.start_time) : NaN;
        const endMs = ann.linked_event_details?.end_time ? Date.parse(ann.linked_event_details.end_time) : NaN;
        const isOngoing = Boolean(
            !ann.is_archived &&
            !ann.is_cancelled &&
            activeTab === 'active' &&
            Number.isFinite(startMs) &&
            Number.isFinite(endMs) &&
            startMs <= nowMs &&
            nowMs < endMs
        );

        return (
        <div key={ann.id} className={`bg-white rounded-xl shadow-sm border ${ann.is_cancelled ? 'border-red-300 bg-red-50/10' : ann.is_urgent ? 'border-red-400 shadow-red-50' : 'border-gray-200'} overflow-hidden`}>
            <div className="p-4 sm:p-6">
                {/* Category & Tags Row (Displayed Near The Top) */}
                <div className="flex flex-wrap gap-2 mb-3">
                    {ann.categories && ann.categories.map((cat, i) => (
                        <span key={`cat-${i}`} className="px-3 py-1 bg-green-100 text-green-800 text-[11px] font-bold rounded-full uppercase tracking-wider">
                            {cat}
                        </span>
                    ))}
                    {ann.tags && ann.tags.split(',').map((tag, i) => (
                        <span key={`tag-${i}`} className="px-3 py-1 bg-gray-100 text-gray-600 text-[11px] font-semibold rounded-full border border-gray-200">
                            #{tag.trim()}
                        </span>
                    ))}
                </div>

                {/* Title, Cancelled & Urgent Badges */}
                <div className="flex flex-wrap items-center gap-2 mb-3">
                    {ann.is_cancelled && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 bg-red-600 text-white text-[11px] font-bold uppercase rounded-sm tracking-wide">
                            <Ban className="w-3 h-3" />
                            Cancelled
                        </span>
                    )}
                    {ann.is_urgent && (
                        <span className="px-2 py-0.5 bg-red-600 text-white text-[10px] font-bold uppercase rounded-sm tracking-wide">Urgent</span>
                    )}
                    <h2 className={`text-xl sm:text-2xl font-bold break-words ${ann.is_cancelled ? 'text-gray-600 line-through decoration-red-500/60' : 'text-gray-900'}`}>
                        {ann.title}
                    </h2>
                </div>

                {/* Cancelled Notice Banner */}
                {ann.is_cancelled && (
                    <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
                        <p className="font-bold flex items-center gap-1.5 text-red-700">
                            <Ban className="w-4 h-4 shrink-0" />
                            <span>This announcement has been cancelled</span>
                        </p>
                        {ann.cancellation_reason && (
                            <p className="mt-1 text-red-800 break-words">
                                Reason: {ann.cancellation_reason}
                            </p>
                        )}
                        <p className="mt-1 text-xs text-red-700/80">
                            Cancelled on {formatEventTimestamp(ann.cancelled_at || undefined)}
                            {ann.cancelled_by_display_name ? ` by ${formatDisplayNameOnly(ann.cancelled_by_display_name)}` : ''}
                            {!ann.is_archived && ann.auto_archive_at ? ` · Moves to Archive automatically on ${formatEventTimestamp(ann.auto_archive_at)}` : ''}
                        </p>
                    </div>
                )}

                {/* Event Schedule Badges (Uncancelled Event OR Cancelled Historical Snapshot) */}
                {!ann.is_cancelled && ann.linked_event_details && (
                    <div className="flex flex-wrap items-center gap-3 mb-4">
                        <div className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-green-800 text-white text-xs font-semibold rounded-md shadow-sm">
                            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
                            Starts: {formatEventTimestamp(ann.linked_event_details.start_time)}
                        </div>
                        <div className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-green-100 text-green-900 text-xs font-semibold rounded-md border border-green-200">
                            <svg className="w-4 h-4 text-green-700" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                            Ends: {formatEventTimestamp(ann.linked_event_details.end_time)}
                        </div>
                        {isOngoing && (
                            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-amber-100 text-amber-900 text-xs font-bold rounded-md border border-amber-300">
                                <Clock className="w-3.5 h-3.5 text-amber-700" />
                                Event Ongoing
                            </span>
                        )}
                    </div>
                )}

                {ann.is_cancelled && ann.cancelled_event_start && ann.cancelled_event_end && (
                    <div className="flex flex-wrap items-center gap-2 mb-4">
                        <span className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-gray-100 text-gray-500 text-xs font-semibold rounded-md border border-gray-200 line-through">
                            Originally: {formatEventTimestamp(ann.cancelled_event_start)} — {formatEventTimestamp(ann.cancelled_event_end)}
                        </span>
                        <span className="text-xs font-semibold text-red-700">
                            Event removed from Barangay Calendar
                        </span>
                    </div>
                )}

                {/* Content */}
                <p className="text-gray-700 whitespace-pre-wrap mb-6 text-base leading-relaxed break-words">{ann.content}</p>

                {/* Inline Media Rendering (Images/Videos shown directly) */}
                {ann.attachment && (
                    <div className="mb-6 rounded-lg overflow-hidden border border-gray-200 bg-gray-50 max-h-96 flex justify-center">
                        {ann.attachment.match(/\.(jpeg|jpg|gif|png|webp)$/i) ? (
                            <img src={ann.attachment} alt="Announcement Attachment" className="max-h-96 w-auto object-contain" />
                        ) : ann.attachment.match(/\.(mp4|webm|ogg)$/i) ? (
                            <video controls className="max-h-96 w-full">
                                <source src={ann.attachment} />
                                Your browser does not support the video tag.
                            </video>
                        ) : (
                            <a href={ann.attachment} target="_blank" rel="noreferrer" className="p-4 inline-flex items-center gap-2 text-sm text-green-700 hover:text-green-900 font-semibold">
                                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13" /></svg>
                                Download Attached Document
                            </a>
                        )}
                    </div>
                )}

                {/* Footer Info */}
                <div className="pt-4 border-t border-gray-100 flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
                    <span>
                        Posted: {formatLocalDateYmd(ann.created_at)}
                        {activeTab === 'archived' && ann.archived_at ? ` · Archived: ${formatLocalDateYmd(ann.archived_at)}` : ''}
                    </span>
                    <span>By {formatDisplayNameOnly(ann.author_display_name) || ann.author_name}</span>
                </div>
            </div>
            {canCreate && (activeTab === 'archived' || !ann.is_cancelled) && (
                <div className="border-t border-gray-100 bg-gray-50 px-4 sm:px-6 py-3 flex flex-wrap items-center justify-end gap-2">
                    {activeTab === 'active' && !ann.is_cancelled && (
                        <button
                            onClick={() => handleOpenCancelModal(ann)}
                            className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-semibold px-3 py-1.5 rounded border border-red-200 text-red-700 bg-red-50/70 hover:bg-red-100 transition-colors shadow-sm"
                            title="Cancel Announcement"
                        >
                            <Ban className="w-3.5 h-3.5" />
                            <span>Cancel Announcement</span>
                        </button>
                    )}
                    {activeTab === 'archived' && (
                        <button 
                            onClick={() => setAnnToDelete(ann)}
                            className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-semibold px-3 py-1.5 rounded border border-red-200 text-red-600 bg-red-50/50 hover:bg-red-100 transition-colors shadow-sm"
                            title="Delete Announcement Permanently"
                        >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Delete</span>
                        </button>
                    )}
                </div>
            )}
        </div>
        );
    };

    return (
        <div className="h-full w-full flex flex-col bg-gray-100 overflow-hidden text-gray-800 relative">
            
            <div className="flex flex-1 overflow-hidden">
                
                
                <main className="flex-1 w-full overflow-y-auto p-4 sm:p-6 md:p-8 bg-[#f4f7fa] text-gray-800">
                    <div className="max-w-4xl mx-auto">
                        
                        <div className="flex flex-col sm:flex-row justify-between sm:items-center gap-4 mb-6">
                            <div>
                                <h1 className="text-2xl font-bold text-gray-900">Barangay Announcements</h1>
                                <p className="text-gray-500 text-sm mt-1">Stay updated with the latest news, events, and advisories.</p>
                            </div>
                            {canCreate && (
                                <div className="flex flex-wrap items-center gap-2">
                                    <div className="flex bg-gray-200 rounded-md p-1">
                                        <button onClick={() => handleTabChange('active')} className={`px-4 py-1.5 text-sm font-semibold rounded-md ${activeTab === 'active' ? 'bg-white text-green-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>Active</button>
                                        <button onClick={() => handleTabChange('archived')} className={`px-4 py-1.5 text-sm font-semibold rounded-md ${activeTab === 'archived' ? 'bg-white text-gray-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>Archived</button>
                                    </div>
                                    <button 
                                        onClick={() => {
                                            handleCloseModal();
                                            setIsModalOpen(true);
                                        }}
                                        className="px-4 py-2 bg-green-600 text-white text-sm font-medium rounded-md hover:bg-green-700 transition-colors shadow-sm flex items-center gap-2"
                                    >
                                        <Plus className="w-4 h-4" />
                                        <span>Create Announcement</span>
                                    </button>
                                </div>
                            )}
                        </div>

                        {/* Staff Archive Filter & Grouping Controls */}
                        {canCreate && activeTab === 'archived' && (
                            <div className="mb-6 bg-white rounded-xl border border-gray-200 shadow-sm p-4 space-y-3">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex items-center gap-2 text-sm font-bold text-gray-800">
                                        <Filter className="w-4 h-4 text-green-700" />
                                        <span>Archive Filters &amp; Grouping</span>
                                        <span className="text-xs font-medium text-gray-500">(sorted by Post Date)</span>
                                    </div>
                                    <div className="flex items-center gap-3">
                                        <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-gray-700 cursor-pointer select-none">
                                            <input
                                                type="checkbox"
                                                checked={groupArchiveByMonth}
                                                onChange={(e) => setGroupArchiveByMonth(e.target.checked)}
                                                className="w-4 h-4 text-green-600 rounded border-gray-300 focus:ring-green-500"
                                            />
                                            <span>Group by Year &amp; Month</span>
                                        </label>
                                        {hasActiveArchiveFilters && (
                                            <button
                                                type="button"
                                                onClick={clearArchiveFilters}
                                                className="text-xs font-semibold text-green-700 hover:text-green-900 underline"
                                            >
                                                Clear Filters
                                            </button>
                                        )}
                                    </div>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
                                    <div>
                                        <label className="block text-[11px] font-bold uppercase text-gray-500 mb-1">Category</label>
                                        <select
                                            value={archiveCategory}
                                            onChange={(e) => setArchiveCategory(e.target.value)}
                                            aria-label="Filter archive by category"
                                            className="w-full px-3 py-2 text-sm bg-gray-50 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 text-gray-800"
                                        >
                                            <option value="">All Categories</option>
                                            {archiveFacets.categories.map((cat) => (
                                                <option key={cat} value={cat}>{cat}</option>
                                            ))}
                                        </select>
                                    </div>

                                    <div>
                                        <label className="block text-[11px] font-bold uppercase text-gray-500 mb-1">Year</label>
                                        <select
                                            value={archiveYear}
                                            onChange={(e) => {
                                                const nextYear = e.target.value;
                                                setArchiveYear(nextYear);
                                                if (nextYear && archiveMonth) {
                                                    const validMonths = archiveFacets.months_by_year[nextYear] || [];
                                                    if (!validMonths.includes(Number(archiveMonth))) {
                                                        setArchiveMonth('');
                                                    }
                                                }
                                            }}
                                            aria-label="Filter archive by year"
                                            className="w-full px-3 py-2 text-sm bg-gray-50 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 text-gray-800"
                                        >
                                            <option value="">All Years</option>
                                            {archiveFacets.years.map((yr) => (
                                                <option key={yr} value={String(yr)}>{yr}</option>
                                            ))}
                                        </select>
                                    </div>

                                    <div>
                                        <label className="block text-[11px] font-bold uppercase text-gray-500 mb-1">Month</label>
                                        <select
                                            value={archiveMonth}
                                            onChange={(e) => setArchiveMonth(e.target.value)}
                                            aria-label="Filter archive by month"
                                            className="w-full px-3 py-2 text-sm bg-gray-50 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 text-gray-800"
                                        >
                                            <option value="">All Months</option>
                                            {availableArchiveMonths.map((mo) => (
                                                <option key={mo} value={String(mo)}>
                                                    {MONTH_NAMES[mo - 1] || `Month ${mo}`}
                                                </option>
                                            ))}
                                        </select>
                                    </div>

                                    <div>
                                        <label className="block text-[11px] font-bold uppercase text-gray-500 mb-1">Sort Order</label>
                                        <select
                                            value={archiveSort}
                                            onChange={(e) => setArchiveSort(e.target.value === 'oldest' ? 'oldest' : 'newest')}
                                            aria-label="Sort archive"
                                            className="w-full px-3 py-2 text-sm bg-gray-50 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 text-gray-800"
                                        >
                                            <option value="newest">Newest First</option>
                                            <option value="oldest">Oldest First</option>
                                        </select>
                                    </div>
                                </div>
                            </div>
                        )}

                        {/* Announcement Feed */}
                        <div className="space-y-6">
                            {isLoading ? (
                                <div className="text-center py-10 text-gray-500">Loading announcements...</div>
                            ) : announcements.length === 0 ? (
                                <div className="text-center py-10 bg-white rounded-lg shadow-sm border border-gray-200 text-gray-500">
                                    {activeTab === 'archived' && hasActiveArchiveFilters
                                        ? 'No archived announcements match your selected filters.'
                                        : 'No announcements available at this time.'}
                                </div>
                            ) : activeTab === 'archived' && canCreate && groupArchiveByMonth ? (
                                <div className="space-y-6">
                                    {groupedArchiveYears.map((yearGroup) => {
                                        const yearKey = `year-${yearGroup.year}`;
                                        const isYearCollapsed = Boolean(collapsedGroups[yearKey]);
                                        return (
                                            <section key={yearKey} className="space-y-3">
                                                <button
                                                    type="button"
                                                    onClick={() => toggleCollapseGroup(yearKey)}
                                                    className="w-full flex items-center justify-between px-4 py-2.5 bg-white border border-gray-200 rounded-xl shadow-xs hover:bg-gray-50 transition-colors text-left"
                                                >
                                                    <div className="flex items-center gap-2">
                                                        {isYearCollapsed ? (
                                                            <ChevronRight className="w-4 h-4 text-gray-600" />
                                                        ) : (
                                                            <ChevronDown className="w-4 h-4 text-gray-600" />
                                                        )}
                                                        <span className="text-base font-bold text-gray-900">{yearGroup.year}</span>
                                                    </div>
                                                    <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-gray-100 text-gray-700">
                                                        {yearGroup.totalCount} {yearGroup.totalCount === 1 ? 'post' : 'posts'}
                                                    </span>
                                                </button>

                                                {!isYearCollapsed && (
                                                    <div className="space-y-4 pl-2 sm:pl-4 border-l-2 border-green-200">
                                                        {yearGroup.months.map((monthGroup) => {
                                                            const monthKey = `month-${monthGroup.key}`;
                                                            const isMonthCollapsed = Boolean(collapsedGroups[monthKey]);
                                                            return (
                                                                <div key={monthKey} className="space-y-3">
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => toggleCollapseGroup(monthKey)}
                                                                        className="w-full flex items-center justify-between px-3.5 py-2 bg-green-50/70 border border-green-200/80 rounded-lg hover:bg-green-100/70 transition-colors text-left"
                                                                    >
                                                                        <div className="flex items-center gap-2">
                                                                            {isMonthCollapsed ? (
                                                                                <ChevronRight className="w-4 h-4 text-green-700" />
                                                                            ) : (
                                                                                <ChevronDown className="w-4 h-4 text-green-700" />
                                                                            )}
                                                                            <span className="text-sm font-bold text-green-950">
                                                                                {monthGroup.monthName} {yearGroup.year}
                                                                            </span>
                                                                        </div>
                                                                        <span className="text-xs font-semibold text-green-800">
                                                                            {monthGroup.items.length} {monthGroup.items.length === 1 ? 'post' : 'posts'}
                                                                        </span>
                                                                    </button>

                                                                    {!isMonthCollapsed && (
                                                                        <div className="space-y-5">
                                                                            {monthGroup.items.map((ann) => renderAnnouncementCard(ann))}
                                                                        </div>
                                                                    )}
                                                                </div>
                                                            );
                                                        })}
                                                    </div>
                                                )}
                                            </section>
                                        );
                                    })}
                                </div>
                            ) : (
                                announcements.map((ann) => renderAnnouncementCard(ann))
                            )}
                        </div>
                    </div>
                </main>
            </div>

            {/* Create Announcement Modal */}
            {isModalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm px-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden border border-gray-100">
                        
                        <div className="px-8 py-5 border-b border-gray-100 flex justify-between items-center bg-white shrink-0">
                            <div className="flex items-center gap-2">
                                <Plus className="w-5 h-5 text-green-600" />
                                <h3 className="text-xl font-bold text-gray-900">
                                    Post Announcement
                                </h3>
                            </div>
                            <button onClick={handleCloseModal} className="text-gray-400 hover:text-gray-600 transition-colors">
                                <X className="w-5 h-5" />
                            </button>
                        </div>
                        
                        <div className="p-8 overflow-y-auto flex-1 bg-white">
                            <form id="announcement-form" onSubmit={handleSubmit} className="space-y-6">
                                
                                <div>
                                    <label className="block text-sm font-bold text-gray-800 mb-2">Title <span className="text-red-500">*</span></label>
                                    <input type="text" required value={formData.title} onChange={e => setFormData({...formData, title: e.target.value})} className="w-full px-4 py-3 bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 text-gray-800 placeholder-gray-400" placeholder="Announcement title" />
                                </div>

                                <div>
                                    <label className="block text-sm font-bold text-gray-800 mb-2">Content <span className="text-red-500">*</span></label>
                                    <textarea required rows={5} value={formData.content} onChange={e => setFormData({...formData, content: e.target.value})} className="w-full px-4 py-3 bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 text-gray-800 placeholder-gray-400 resize-none" placeholder="Write the announcement details..."></textarea>
                                </div>

                                <div>
                                    <label className="block text-sm font-bold text-gray-800 mb-2">Categories <span className="text-red-500">*</span></label>
                                    <div className="flex flex-wrap gap-2">
                                        {CATEGORY_OPTIONS.map(cat => (
                                            <label key={cat} className={`px-4 py-1.5 border rounded-full text-xs font-semibold cursor-pointer transition-colors ${formData.categories.includes(cat) ? 'bg-green-600 text-white border-green-600' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}`}>
                                                <input type="checkbox" className="hidden" checked={formData.categories.includes(cat)} onChange={() => handleCategoryToggle(cat)} />
                                                {cat}
                                            </label>
                                        ))}
                                    </div>
                                </div>

                                {/* Event Schedule Block */}
                                <div className="bg-gray-50 border border-gray-200 rounded-xl p-5">
                                    <div className="flex items-center gap-2 mb-4">
                                        <input type="checkbox" id="hasEvent" checked={hasEvent} onChange={(e) => setHasEvent(e.target.checked)} className="w-4 h-4 text-green-600 rounded border-gray-300 focus:ring-green-500 cursor-pointer" />
                                        <label htmlFor="hasEvent" className="text-sm font-bold text-gray-700 uppercase tracking-wider cursor-pointer">Event Schedule <span className="text-gray-400 normal-case font-normal tracking-normal">(optional)</span></label>
                                    </div>

                                    {hasEvent && (
                                        <div className="grid grid-cols-2 gap-4">
                                            <div>
                                                <label className="block text-xs font-semibold text-gray-700 mb-1">Start Date</label>
                                                <input 
                                                    type="date" 
                                                    required={hasEvent} 
                                                    min={getTodayDateString()}
                                                    value={eventData.startDate} 
                                                    onChange={e => {
                                                        const newStart = e.target.value;
                                                        setEventData(prev => ({
                                                            ...prev,
                                                            startDate: newStart,
                                                            endDate: prev.endDate && prev.endDate < newStart ? newStart : prev.endDate
                                                        }));
                                                    }} 
                                                    className="w-full px-3 py-2 bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-green-500 text-gray-700" 
                                                />
                                            </div>
                                            <div>
                                                <label className="block text-xs font-semibold text-gray-700 mb-1">Start Time</label>
                                                <input type="time" required={hasEvent} value={eventData.startTime} onChange={e => setEventData({...eventData, startTime: e.target.value})} className="w-full px-3 py-2 bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-green-500 text-gray-700" />
                                            </div>
                                            <div>
                                                <label className="block text-xs font-semibold text-gray-700 mb-1">End Date</label>
                                                <input 
                                                    type="date" 
                                                    required={hasEvent} 
                                                    min={eventData.startDate || getTodayDateString()}
                                                    value={eventData.endDate} 
                                                    onChange={e => setEventData({...eventData, endDate: e.target.value})} 
                                                    className="w-full px-3 py-2 bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-green-500 text-gray-700" 
                                                />
                                            </div>
                                            <div>
                                                <label className="block text-xs font-semibold text-gray-700 mb-1">End Time</label>
                                                <input type="time" required={hasEvent} value={eventData.endTime} onChange={e => setEventData({...eventData, endTime: e.target.value})} className="w-full px-3 py-2 bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-green-500 text-gray-700" />
                                            </div>
                                        </div>
                                    )}
                                </div>

                                {/* Tags */}
                                <div>
                                    <label className="block text-sm font-bold text-gray-800 mb-2">Tags</label>
                                    <div className="flex flex-wrap gap-2 mb-2">
                                        {tagsList.map(tag => (
                                            <span key={tag} className="flex items-center gap-1 px-3 py-1 bg-white border border-gray-200 text-gray-600 rounded-full text-xs font-semibold">
                                                {tag}
                                                <button type="button" onClick={() => removeTag(tag)} className="text-gray-400 hover:text-red-500"><svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" /></svg></button>
                                            </span>
                                        ))}
                                    </div>
                                    <input type="text" value={tagInput} onChange={e => setTagInput(e.target.value)} onKeyDown={handleTagKeyDown} className="w-full px-4 py-2 bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 text-sm" placeholder="Type a tag and press Enter" />
                                </div>

                                {/* Urgent Toggle */}
                                <label className="flex items-center gap-2 cursor-pointer w-fit">
                                    <div className={`w-5 h-5 rounded flex items-center justify-center transition-colors ${formData.is_urgent ? 'bg-red-600' : 'bg-gray-200'}`}>
                                        <input type="checkbox" className="hidden" checked={formData.is_urgent} onChange={e => setFormData({...formData, is_urgent: e.target.checked})} />
                                        {formData.is_urgent && <svg className="w-3 h-3 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" d="M5 13l4 4L19 7" /></svg>}
                                    </div>
                                    <span className="text-sm font-bold text-red-600">Mark as Urgent</span>
                                </label>

                                {/* Attach Media Upload Box */}
                                <div>
                                    <label className="block text-sm font-bold text-gray-800 mb-2">Attach Media <span className="text-gray-400 font-normal text-xs">(JPG/PNG/WEBP/GIF max 10 MB · MP4/WEBM max 25 MB)</span></label>

                                    <div className="relative border-2 border-dashed border-gray-300 rounded-xl bg-white hover:bg-gray-50 transition-colors p-8 text-center cursor-pointer group">
                                        <input type="file" onChange={handleFileChange} className="absolute inset-0 w-full h-full opacity-0 cursor-pointer" accept=".jpg,.jpeg,.png,.webp,.gif,.mp4,.webm,image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm" />
                                        <div className="flex flex-col items-center">
                                            <svg className="w-8 h-8 text-gray-400 mb-2 group-hover:text-green-600 transition-colors" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
                                            <p className="text-sm font-semibold text-gray-700">
                                                Click to upload image, GIF, or video
                                            </p>
                                            <p className="text-xs text-gray-400 mt-1 uppercase tracking-wider">
                                                {formData.attachment ? formData.attachment.name : 'JPG, PNG, WEBP, GIF (10 MB) · MP4, WEBM (25 MB)'}
                                            </p>
                                        </div>
                                    </div>
                                </div>

                            </form>
                        </div>
                        
                        <div className="px-8 py-5 border-t border-gray-100 bg-white flex gap-4 shrink-0 justify-between items-center">
                            <button type="button" onClick={handleCloseModal} className="px-6 py-3 w-1/3 bg-gray-200 text-gray-800 text-sm font-bold rounded-lg hover:bg-gray-300 transition-colors">
                                Cancel
                            </button>
                            <button type="submit" form="announcement-form" disabled={isSubmitting || formData.categories.length === 0} className="px-6 py-3 w-2/3 bg-green-600 text-white text-sm font-bold rounded-lg hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors text-center shadow-md">
                                {isSubmitting ? "Processing..." : "Post Announcement"}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Cancel Announcement Confirmation Modal */}
            {annToCancel && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-md overflow-hidden border border-red-100">
                        <div className="p-6">
                            <div className="w-12 h-12 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto mb-4">
                                <Ban className="w-6 h-6" />
                            </div>
                            <h2 className="text-xl font-bold text-gray-900 mb-2 text-center">Cancel Announcement?</h2>
                            <p className="text-sm text-gray-600 mb-4 text-center">
                                Are you sure you want to cancel <span className="font-semibold text-gray-900">"{annToCancel.title}"</span>? Residents will see a Cancelled notice on the Live Feed and receive a notification
                                {annToCancel.linked_event_details
                                    ? '; its linked Barangay Calendar event will also be removed immediately before auto-archiving.'
                                    : ', and it will move to the Archive automatically after 24 hours.'}
                            </p>
                            <div className="mb-5">
                                <label className="block text-xs font-bold uppercase text-gray-600 mb-1.5">
                                    Cancellation Reason <span className="text-gray-400 font-normal normal-case">(optional)</span>
                                </label>
                                <textarea
                                    rows={3}
                                    maxLength={500}
                                    value={cancellationReason}
                                    onChange={(e) => setCancellationReason(e.target.value)}
                                    placeholder="e.g., Postponed until further notice due to inclement weather."
                                    className="w-full px-3 py-2 text-sm bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-red-500 text-gray-800 resize-none"
                                />
                            </div>
                            <div className="flex gap-3">
                                <button
                                    type="button"
                                    disabled={isCancelling}
                                    onClick={() => {
                                        setAnnToCancel(null);
                                        setCancellationReason('');
                                    }}
                                    className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 font-semibold rounded-lg hover:bg-gray-200 transition-colors disabled:opacity-50"
                                >
                                    Keep Active
                                </button>
                                <button
                                    type="button"
                                    disabled={isCancelling}
                                    onClick={executeCancelAnnouncement}
                                    className="flex-1 px-4 py-2 bg-red-600 text-white font-semibold rounded-lg hover:bg-red-700 transition-colors disabled:opacity-50"
                                >
                                    {isCancelling ? 'Cancelling...' : 'Yes, Cancel Post'}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* Delete Confirmation Modal */}
            {annToDelete && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-red-100">
                        <div className="p-6 text-center">
                            <div className="w-12 h-12 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto mb-4">
                                <Trash2 className="w-6 h-6" />
                            </div>
                            <h2 className="text-xl font-bold text-gray-900 mb-2">Delete Announcement?</h2>
                            <p className="text-sm text-gray-500 mb-6">
                                Are you sure you want to permanently delete <span className="font-semibold text-gray-800">"{annToDelete.title}"</span>? This action cannot be undone.
                            </p>
                            <div className="flex gap-3">
                                <button onClick={() => setAnnToDelete(null)} className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 font-semibold rounded-lg hover:bg-gray-200 transition-colors">
                                    Cancel
                                </button>
                                <button onClick={executeDeleteAnnouncement} className="flex-1 px-4 py-2 bg-red-600 text-white font-semibold rounded-lg hover:bg-red-700 transition-colors">
                                    Yes, Delete
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* Create Confirmation Modal */}
            {isConfirmingCreate && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-green-100">
                        <div className="p-6 text-center">
                            <div className="w-12 h-12 rounded-full bg-green-100 text-green-600 flex items-center justify-center mx-auto mb-4">
                                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M11 5.882V19.24a1.76 1.76 0 01-3.417.592l-2.147-6.15M18 13a3 3 0 100-6M5.436 13.683A4.001 4.001 0 017 6h1.832c4.1 0 7.625-1.234 9.168-3v14c-1.543-1.766-5.067-3-9.168-3H7a3.988 3.988 0 01-1.564-.317z" /></svg>
                            </div>
                            <h2 className="text-xl font-bold text-gray-900 mb-2">
                                Publish Announcement?
                            </h2>
                            <p className="text-sm text-gray-500 mb-6">
                                {hasEvent
                                    ? `You are about to publish this announcement and create a linked Calendar Event on ${eventData.startDate}. Note that posted announcements cannot be edited afterward. Are you sure you want to proceed?`
                                    : 'Are you sure you want to publish this announcement to the live feed? Posted announcements cannot be edited afterward.'}
                            </p>
                            <div className="flex gap-3">
                                <button onClick={() => setIsConfirmingCreate(false)} className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 font-semibold rounded-lg hover:bg-gray-200 transition-colors">
                                    Review
                                </button>
                                <button onClick={executeSubmit} className="flex-1 px-4 py-2 bg-green-600 text-white font-semibold rounded-lg hover:bg-green-700 transition-colors">
                                    Yes, Publish
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
