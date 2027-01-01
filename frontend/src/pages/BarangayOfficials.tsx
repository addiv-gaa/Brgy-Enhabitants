import React, { useState, useEffect, useContext, useRef, useCallback, useMemo } from 'react';
import { AuthContext } from '../components/AuthContext';
import OrgChartCanvas from '../components/OrgChartCanvas';
import PhoneCountryInput from '../components/PhoneCountryInput';
import { User, Plus, Pencil, Trash2, X, Image as ImageIcon, Upload, Users, Layers, AlertCircle, ChevronLeft, ChevronRight, Phone, Award, GitBranch } from 'lucide-react';
import api from '../api';
import { extractApiError } from '../utils/errorHelpers';
import {
    buildMasterOrgTree,
    buildTabOrgTree,
    getDescendantIdsForCycleGuard,
    getEffectiveOrder,
    getEffectivePosition,
    getEffectiveReportsTo,
    getOfficialImageUrl,
    isOfficialInTab,
    type BarangayOfficial,
    type OfficialTab,
    type OrgChartRole,
} from '../utils/orgChartTree';
import { validateContactNumber } from '../utils/phoneHelpers';
import { getOfficialDuplicateChecks, getTabNameValidationError } from '../utils/officialDuplicates';
import { sortByLabelNaturally } from '../utils/sortHelpers';

export type { OfficialTab, CommitteeTabSummary, CommitteeMembership, BarangayOfficial } from '../utils/orgChartTree';

function InlineFormAlert({
    message,
    variant = 'error',
}: {
    message: string;
    variant?: 'error' | 'warning';
}) {
    const isError = variant === 'error';
    return (
        <div
            role={isError ? 'alert' : 'status'}
            className={
                isError
                    ? 'p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 flex items-start gap-2'
                    : 'mt-1.5 p-2 bg-amber-50 border border-amber-200 rounded-md text-[11px] text-amber-800 flex items-start gap-1.5'
            }
        >
            <AlertCircle
                className={
                    isError
                        ? 'w-4 h-4 shrink-0 mt-0.5 text-red-600'
                        : 'w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600'
                }
            />
            <span>{message}</span>
        </div>
    );
}

export default function BarangayOfficials() {
    const auth = useContext(AuthContext);
    
    // Check if the user is an admin
    const userRole = auth?.user?.role || (auth?.user?.roles && auth?.user?.roles[0]) || '';
    const canEdit = userRole.toUpperCase() === 'ADMIN';

    // Data States
    const [tabs, setTabs] = useState<OfficialTab[]>([]);
    const [activeTabId, setActiveTabId] = useState<number | 'all'>('all');
    const hasInitializedTabRef = useRef(false);
    const [officials, setOfficials] = useState<BarangayOfficial[]>([]);
    const [loading, setLoading] = useState(true);

    // Scroll and Wheel Navigation for Tabs
    const tabContainerRef = useRef<HTMLDivElement>(null);
    const [showLeftArrow, setShowLeftArrow] = useState(false);
    const [showRightArrow, setShowRightArrow] = useState(false);

    const checkScrollButtons = useCallback(() => {
        const el = tabContainerRef.current;
        if (el) {
            const { scrollLeft, scrollWidth, clientWidth } = el;
            setShowLeftArrow(scrollLeft > 6);
            setShowRightArrow(scrollLeft + clientWidth < scrollWidth - 6);
        }
    }, []);

    useEffect(() => {
        const timer = setTimeout(checkScrollButtons, 100);
        window.addEventListener('resize', checkScrollButtons);
        return () => {
            clearTimeout(timer);
            window.removeEventListener('resize', checkScrollButtons);
        };
    }, [tabs, checkScrollButtons]);

    const handleTabWheel = (e: React.WheelEvent<HTMLDivElement>) => {
        const el = tabContainerRef.current;
        if (!el) return;
        // Translate vertical mouse wheel to horizontal scroll without needing mouse drag or middle click
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            const { scrollWidth, clientWidth } = el;
            if (scrollWidth > clientWidth) {
                el.scrollLeft += e.deltaY;
                checkScrollButtons();
            }
        }
    };

    const scrollTabs = (direction: 'left' | 'right') => {
        const el = tabContainerRef.current;
        if (!el) return;
        const offset = direction === 'left' ? -220 : 220;
        el.scrollBy({ left: offset, behavior: 'smooth' });
        setTimeout(checkScrollButtons, 300);
    };

    const handleSelectTab = (tabId: number | 'all', event?: React.MouseEvent<HTMLElement>) => {
        setActiveTabId(tabId);
        if (event?.currentTarget) {
            event.currentTarget.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        }
    };

    // Official Modal States
    const [isModalOpen, setIsModalOpen] = useState(false);
    const [editingOfficial, setEditingOfficial] = useState<BarangayOfficial | null>(null);
    const [formData, setFormData] = useState<{
        tab: string;
        reports_to: string;
        org_chart_role: OrgChartRole;
        committee_assignments: { tab: number; order: string; position: string; reports_to: string }[];
        name: string;
        position: string;
        contact_number: string;
        order: string;
    }>({
        tab: '',
        reports_to: '',
        org_chart_role: 'LINE',
        committee_assignments: [],
        name: '',
        position: 'Kagawad',
        contact_number: '',
        order: '2',
    });
    const [formError, setFormError] = useState<string | null>(null);
    const officialModalBodyRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (formError) {
            officialModalBodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
        }
    }, [formError]);

    const duplicateChecks = useMemo(
        () =>
            getOfficialDuplicateChecks({
                officials,
                formData,
                editingOfficial,
            }),
        [officials, formData, editingOfficial]
    );

    const sortedTabsForDropdown = useMemo(
        () => sortByLabelNaturally(tabs, t => t.name),
        [tabs]
    );

    const selectedCommitteeRows = useMemo(() => {
        const tabMap = new Map(tabs.map(t => [t.id, t]));
        const mapped = formData.committee_assignments
            .map(a => ({ ...a, tabObj: tabMap.get(a.tab) }))
            .filter((item): item is { tab: number; order: string; position: string; reports_to: string; tabObj: OfficialTab } => Boolean(item.tabObj));
        return sortByLabelNaturally(mapped, item => item.tabObj.name);
    }, [tabs, formData.committee_assignments]);
    
    const [imageFile, setImageFile] = useState<File | null>(null);
    const [imagePreview, setImagePreview] = useState<string | null>(null);
    const [officialToDelete, setOfficialToDelete] = useState<BarangayOfficial | null>(null);
    const [selectedOfficial, setSelectedOfficial] = useState<BarangayOfficial | null>(null);
    const [isDeleting, setIsDeleting] = useState(false);

    useEffect(() => {
        if (!selectedOfficial) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                setSelectedOfficial(null);
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [selectedOfficial]);
    const [isConfirmingSave, setIsConfirmingSave] = useState(false);
    const [isSaving, setIsSaving] = useState(false);

    // Tab Management Modal States
    const [isTabModalOpen, setIsTabModalOpen] = useState(false);
    const [editingTab, setEditingTab] = useState<OfficialTab | null>(null);
    const [tabFormData, setTabFormData] = useState<{
        name: string;
        description: string;
        order: string;
    }>({
        name: '', description: '', order: '0'
    });
    const [tabToDelete, setTabToDelete] = useState<OfficialTab | null>(null);
    const [tabFormError, setTabFormError] = useState<string | null>(null);
    const [isSavingTab, setIsSavingTab] = useState(false);
    const [isDeletingTab, setIsDeletingTab] = useState(false);

    const liveTabNameWarning = useMemo(
        () =>
            tabFormData.name.trim()
                ? getTabNameValidationError(tabs, tabFormData.name, editingTab?.id)
                : null,
        [tabs, tabFormData.name, editingTab]
    );

    // Fetch Tabs
    const fetchTabs = async () => {
        try {
            const res = await api.get('/api/official-tabs/');
            const tabList = res.data.results || res.data;
            setTabs(tabList);
            // Default to 'All Officials' on initial mount when multiple tabs exist, or the sole tab otherwise
            if (!hasInitializedTabRef.current && tabList.length > 0) {
                hasInitializedTabRef.current = true;
                setActiveTabId(tabList.length > 1 ? 'all' : tabList[0].id);
            }
            return tabList;
        } catch (error) {
            console.error("Error fetching tabs:", error);
            return [];
        }
    };

    // Fetch Officials
    const fetchOfficials = async () => {
        try {
            const res = await api.get('/api/barangay-officials/');
            setOfficials(res.data.results || res.data);
        } catch (error) {
            console.error("Error fetching officials:", error);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        const initData = async () => {
            setLoading(true);
            await fetchTabs();
            await fetchOfficials();
            setLoading(false);
        };
        initData();
    }, []);

    // --- Tab Modal Handlers ---
    const openTabModal = (tab: OfficialTab | null = null) => {
        setEditingTab(tab);
        setTabFormError(null);
        if (tab) {
            setTabFormData({
                name: tab.name,
                description: tab.description || '',
                order: tab.order.toString()
            });
        } else {
            setTabFormData({
                name: '',
                description: '',
                order: (tabs.length).toString()
            });
        }
        setIsTabModalOpen(true);
    };

    const closeTabModal = () => {
        setIsTabModalOpen(false);
        setEditingTab(null);
        setTabFormError(null);
    };

    const executeSaveTab = async (e: React.FormEvent) => {
        e.preventDefault();
        const nameErr = getTabNameValidationError(tabs, tabFormData.name, editingTab?.id);
        if (nameErr) {
            setTabFormError(nameErr);
            return;
        }

        setTabFormError(null);
        setIsSavingTab(true);
        try {
            const payload = {
                name: tabFormData.name.trim(),
                description: tabFormData.description.trim(),
                order: parseInt(tabFormData.order) || 0
            };

            let savedTab: OfficialTab;
            if (editingTab) {
                const res = await api.put(`/api/official-tabs/${editingTab.id}/`, payload);
                savedTab = res.data;
            } else {
                const res = await api.post('/api/official-tabs/', payload);
                savedTab = res.data;
            }

            await fetchTabs();
            await fetchOfficials();
            setActiveTabId(savedTab.id);
            closeTabModal();
        } catch (error: unknown) {
            console.error("Error saving tab:", error);
            setTabFormError(extractApiError(error, 'Failed to save tab. Please try again.'));
        } finally {
            setIsSavingTab(false);
        }
    };

    const executeDeleteTab = async () => {
        if (!tabToDelete) return;
        setIsDeletingTab(true);
        try {
            await api.delete(`/api/official-tabs/${tabToDelete.id}/`);
            const updatedTabs = await fetchTabs();
            await fetchOfficials();
            
            // If the deleted tab was active, switch to 'All Officials' (or the sole remaining tab)
            if (activeTabId === tabToDelete.id) {
                setActiveTabId(updatedTabs.length === 1 ? updatedTabs[0].id : 'all');
            }
            setTabToDelete(null);
        } catch (error) {
            console.error("Error deleting tab:", error);
            alert("Failed to delete tab. Please try again.");
        } finally {
            setIsDeletingTab(false);
        }
    };

    // --- Official Modal Handlers ---
    const openModal = (official: BarangayOfficial | null = null) => {
        setEditingOfficial(official);
        setFormError(null);
        if (official) {
            const existingPrimaryId = official.tab ?? null;
            const initialAssignments =
                official.committee_memberships && official.committee_memberships.length > 0
                    ? official.committee_memberships
                        .filter(m => m.tab !== existingPrimaryId)
                        .map(m => ({
                            tab: m.tab,
                            order: String(m.order ?? 1),
                            position: m.position || '',
                            reports_to: m.reports_to ? String(m.reports_to) : '',
                        }))
                    : (official.committee_tabs || [])
                        .filter(tabId => tabId !== existingPrimaryId)
                        .map(tabId => ({ tab: tabId, order: '1', position: '', reports_to: '' }));

            setFormData({
                tab: official.tab ? official.tab.toString() : (tabs[0]?.id ? tabs[0].id.toString() : ''),
                reports_to: official.reports_to ? official.reports_to.toString() : '',
                org_chart_role: official.org_chart_role === 'STAFF' ? 'STAFF' : 'LINE',
                committee_assignments: initialAssignments,
                name: official.name,
                position: official.position,
                contact_number: official.contact_number || '',
                order: official.order.toString()
            });
            setImagePreview(getOfficialImageUrl(official.image));
        } else {
            // Default to currently active tab if on a specific tab, or first tab
            const defaultTabId = activeTabId !== 'all' ? activeTabId.toString() : (tabs[0]?.id ? tabs[0].id.toString() : '');
            setFormData({
                tab: defaultTabId,
                reports_to: '',
                org_chart_role: 'LINE',
                committee_assignments: [],
                name: '',
                position: 'Kagawad',
                contact_number: '',
                order: '2'
            });
            setImagePreview(null);
        }
        setImageFile(null);
        setIsModalOpen(true);
    };

    const closeModal = () => {
        setIsModalOpen(false);
        setEditingOfficial(null);
        setFormError(null);
    };

    const executeSave = async () => {
        setIsSaving(true);
        setFormError(null);
        const method = editingOfficial ? 'put' : 'post';
        const url = editingOfficial 
            ? `/api/barangay-officials/${editingOfficial.id}/`
            : `/api/barangay-officials/`;

        const data = new FormData();
        data.append('name', formData.name);
        data.append('position', formData.position);
        data.append('contact_number', formData.contact_number);
        data.append('order', formData.order);
        data.append('org_chart_role', formData.org_chart_role);
        data.append('reports_to', formData.reports_to ? formData.reports_to : '');
        if (formData.tab) {
            data.append('tab', formData.tab);
        }
        const normalizedAssignments = formData.committee_assignments.map(a => {
            const parsedOrder = Number.parseInt(a.order, 10);
            const parsedSubParent = a.reports_to ? Number.parseInt(a.reports_to, 10) : null;
            return {
                tab: a.tab,
                order: Number.isNaN(parsedOrder) ? 1 : Math.max(0, parsedOrder),
                position: a.position.trim(),
                reports_to: parsedSubParent && !Number.isNaN(parsedSubParent) ? parsedSubParent : null,
            };
        });
        data.append('committee_tabs_submitted', '1');
        normalizedAssignments.forEach(a => {
            data.append('committee_tabs', a.tab.toString());
        });
        data.append('committee_assignments', JSON.stringify(normalizedAssignments));
        
        if (imageFile) {
            data.append('image', imageFile);
        }

        try {
            const res = await api({
                method,
                url,
                data
            });

            if (res.status >= 200 && res.status < 300) {
                await fetchOfficials();
                await fetchTabs();
                closeModal();
                setIsConfirmingSave(false);
            } else {
                setFormError('Failed to save official.');
                setIsConfirmingSave(false);
            }
        } catch (error: unknown) {
            console.error("Error saving official:", error);
            setFormError(extractApiError(error, 'Error saving official. Please verify the input.'));
            setIsConfirmingSave(false);
        } finally {
            setIsSaving(false);
        }
    };

    const handleSave = (e: React.FormEvent) => {
        e.preventDefault();
        if (!formData.name.trim()) {
            setFormError('Official Full Name is required.');
            return;
        }
        if (!formData.position.trim()) {
            setFormError('Primary Position is required.');
            return;
        }
        const firstDuplicateErr =
            duplicateChecks.nameError ||
            duplicateChecks.positionError ||
            Object.values(duplicateChecks.committeeRoleErrors)[0];
        if (firstDuplicateErr) {
            setFormError(firstDuplicateErr);
            return;
        }
        const phoneChanged = !editingOfficial || formData.contact_number !== (editingOfficial.contact_number || '');
        if (phoneChanged) {
            const phoneErr = validateContactNumber(formData.contact_number, false, {
                originalValue: editingOfficial?.contact_number,
            });
            if (phoneErr) {
                setFormError(phoneErr);
                return;
            }
        }
        for (const assignment of formData.committee_assignments) {
            const parsedOrder = Number(assignment.order);
            if (assignment.order.trim() === '' || !Number.isInteger(parsedOrder) || parsedOrder < 0) {
                setFormError('Each committee assignment hierarchy order must be a non-negative whole number (e.g. 1, 2, 3).');
                return;
            }
        }
        setFormError(null);
        setIsConfirmingSave(true);
    };

    const executeDelete = async () => {
        if (!officialToDelete) return;
        setIsDeleting(true);
        try {
            const res = await api.delete(`/api/barangay-officials/${officialToDelete.id}/`);
            if (res.status >= 200 && res.status < 300) {
                await fetchOfficials();
                await fetchTabs();
                setOfficialToDelete(null);
            } else {
                alert("Failed to delete official.");
            }
        } catch (error) {
            console.error("Error deleting official:", error);
        } finally {
            setIsDeleting(false);
        }
    };

    const handleImageChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        if (e.target.files && e.target.files[0]) {
            const file = e.target.files[0];
            setImageFile(file);
            setImagePreview(URL.createObjectURL(file));
        }
    };

    // Compute eligible primary-tab supervisors cleanly (cross-tab Committee Chairs included, cycles blocked)
    const primarySupervisorOptions = useMemo(() => {
        const selectedTabNum = Number(formData.tab);
        const blockedIds = editingOfficial
            ? getDescendantIdsForCycleGuard(officials, editingOfficial.id)
            : new Set<number>();

        const candidates = selectedTabNum
            ? officials.filter((o) => isOfficialInTab(o, selectedTabNum) && !blockedIds.has(o.id))
            : officials.filter((o) => !blockedIds.has(o.id));

        return [...candidates].sort((a, b) => {
            const oa = selectedTabNum ? getEffectiveOrder(a, selectedTabNum) : a.order;
            const ob = selectedTabNum ? getEffectiveOrder(b, selectedTabNum) : b.order;
            if (oa !== ob) return oa - ob;
            return a.name.localeCompare(b.name);
        });
    }, [officials, formData.tab, editingOfficial]);

    // Filter and Sort Officials using effective hierarchy order per active tab
    const displayedOfficials = useMemo(
        () =>
            (activeTabId === 'all'
                ? [...officials]
                : officials.filter(o => isOfficialInTab(o, activeTabId))
            ).sort((a, b) => (getEffectiveOrder(a, activeTabId) - getEffectiveOrder(b, activeTabId)) || (a.id - b.id)),
        [officials, activeTabId]
    );

    const activeTab = tabs.find(t => t.id === activeTabId);

    const orgTreeRoot = useMemo(() => {
        if (activeTabId === 'all') {
            return buildMasterOrgTree(displayedOfficials, tabs);
        }
        if (!activeTab) return null;
        return buildTabOrgTree(officials, activeTab);
    }, [activeTabId, activeTab, displayedOfficials, officials, tabs]);

    return (
        <div className="h-full w-full flex flex-col bg-[#f4f7fa] overflow-y-auto text-gray-800 p-4 sm:p-6 md:p-8">
            <div className="max-w-7xl w-full mx-auto">
                {/* Header */}
                <div className="flex flex-col sm:flex-row justify-between sm:items-end gap-4 mb-6">
                    <div>
                        <h1 className="text-2xl font-bold text-gray-900 mb-1">Barangay Officials</h1>
                        <p className="text-gray-600 text-sm">Directory of current barangay officials, council members, and committees</p>
                    </div>
                    {canEdit && (
                        <div className="flex flex-wrap items-center gap-2">
                            <button 
                                onClick={() => openTabModal()} 
                                className="bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 px-3.5 py-2 rounded-lg text-sm font-semibold flex items-center gap-1.5 transition-colors shadow-sm"
                            >
                                <Layers className="w-4 h-4 text-green-700" />
                                + New Tab
                            </button>
                            <button 
                                onClick={() => openModal()} 
                                className="bg-green-600 hover:bg-green-700 text-white px-4 py-2 rounded-lg text-sm font-semibold flex items-center gap-2 transition-colors shadow-sm"
                            >
                                <Plus className="w-4 h-4" />
                                Add Official
                            </button>
                        </div>
                    )}
                </div>

                {/* Tabs Navigation Bar + Accessible Committee Filter Dropdown */}
                <div className="bg-white p-2.5 sm:p-3 rounded-xl border border-gray-200 shadow-sm mb-8 flex flex-col sm:flex-row sm:items-center gap-3">
                    {tabs.length > 0 && (
                        <div className="flex items-center gap-2 shrink-0 px-1">
                            <label htmlFor="committee-filter-select" className="text-xs font-bold text-gray-500 uppercase tracking-wider whitespace-nowrap">
                                Filter View:
                            </label>
                            <select
                                id="committee-filter-select"
                                aria-label="Filter officials by committee"
                                value={String(activeTabId)}
                                onChange={(e) => {
                                    const val = e.target.value;
                                    const nextTab = val === 'all' ? 'all' : Number(val);
                                    setActiveTabId(nextTab);
                                }}
                                className="px-3 py-1.5 bg-gray-50 border border-gray-300 rounded-lg text-sm font-semibold text-gray-800 focus:outline-none focus:ring-2 focus:ring-green-600 focus:border-green-600"
                            >
                                {tabs.length > 1 && (
                                    <option value="all">All Officials ({officials.length})</option>
                                )}
                                {tabs.map((tab) => {
                                    const count = officials.filter(o => isOfficialInTab(o, tab.id)).length;
                                    return (
                                        <option key={tab.id} value={String(tab.id)}>
                                            {tab.name} ({count})
                                        </option>
                                    );
                                })}
                            </select>
                        </div>
                    )}

                    <div className="relative flex items-center flex-1 min-w-0 border-t sm:border-t-0 sm:border-l border-gray-100 pt-2 sm:pt-0 sm:pl-2">
                        {/* Left Scroll Button */}
                        {showLeftArrow && (
                            <button
                                type="button"
                                onClick={() => scrollTabs('left')}
                                aria-label="Scroll tabs left"
                                className="absolute left-2 z-10 p-1.5 rounded-lg bg-white/95 hover:bg-gray-100 text-gray-700 shadow-md border border-gray-200 transition-all flex items-center justify-center backdrop-blur-sm"
                            >
                                <ChevronLeft className="w-4 h-4" />
                            </button>
                        )}

                        {/* Scrollable Tabs List */}
                        <div
                            ref={tabContainerRef}
                            onWheel={handleTabWheel}
                            onScroll={checkScrollButtons}
                            className="flex items-center gap-2 overflow-x-auto w-full max-w-full pb-1 sm:pb-0 scrollbar-none scroll-smooth px-1"
                        >
                            {tabs.length > 1 && (
                                <button
                                    onClick={(e) => handleSelectTab('all', e)}
                                    className={`px-4 py-2 rounded-lg text-sm font-semibold transition-all shrink-0 inline-flex items-center justify-center gap-2 ${
                                        activeTabId === 'all'
                                            ? 'bg-green-700 text-white shadow-sm'
                                            : 'text-gray-700 hover:bg-gray-100'
                                    }`}
                                >
                                    <span>All Officials</span>
                                    <span className={`inline-flex items-center justify-center text-center text-xs px-2 py-0.5 rounded-full font-bold ${
                                        activeTabId === 'all' ? 'bg-green-800 text-green-100' : 'bg-gray-100 text-gray-600'
                                    }`}>
                                        {officials.length}
                                    </span>
                                </button>
                            )}
                            {tabs.map((tab) => {
                                const count = officials.filter(o => isOfficialInTab(o, tab.id)).length;
                                const isActive = activeTabId === tab.id;
                                return (
                                    <div key={tab.id} className="relative group flex items-center shrink-0">
                                        <button
                                            onClick={(e) => handleSelectTab(tab.id, e)}
                                            className={`px-4 py-2 rounded-lg text-sm font-semibold transition-all flex items-center gap-2 ${
                                                isActive
                                                    ? 'bg-green-700 text-white shadow-sm'
                                                    : 'text-gray-700 hover:bg-gray-100'
                                            }`}
                                        >
                                            <span>{tab.name}</span>
                                            <span className={`inline-flex items-center justify-center text-center text-xs px-2 py-0.5 rounded-full font-bold ${
                                                isActive ? 'bg-green-800 text-green-100' : 'bg-gray-100 text-gray-600'
                                            }`}>
                                                {count}
                                            </span>
                                        </button>
                                        {canEdit && (
                                            <div className="hidden group-hover:flex items-center gap-0.5 ml-1 bg-white border border-gray-200 rounded-md p-0.5 shadow-sm">
                                                <button
                                                    onClick={(e) => { e.stopPropagation(); openTabModal(tab); }}
                                                    aria-label={`Edit tab ${tab.name}`}
                                                    className="p-1 text-gray-500 hover:text-blue-600 hover:bg-blue-50 rounded"
                                                    title="Edit Tab Name"
                                                >
                                                    <Pencil className="w-3 h-3" />
                                                </button>
                                                {tabs.length > 1 && (
                                                    <button
                                                        onClick={(e) => { e.stopPropagation(); setTabToDelete(tab); }}
                                                        aria-label={`Delete tab ${tab.name}`}
                                                        className="p-1 text-gray-500 hover:text-red-600 hover:bg-red-50 rounded"
                                                        title="Delete Tab"
                                                    >
                                                        <Trash2 className="w-3 h-3" />
                                                    </button>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>

                        {/* Right Scroll Button */}
                        {showRightArrow && (
                            <button
                                type="button"
                                onClick={() => scrollTabs('right')}
                                aria-label="Scroll tabs right"
                                className="absolute right-2 z-10 p-1.5 rounded-lg bg-white/95 hover:bg-gray-100 text-gray-700 shadow-md border border-gray-200 transition-all flex items-center justify-center backdrop-blur-sm"
                            >
                                <ChevronRight className="w-4 h-4" />
                            </button>
                        )}
                    </div>
                </div>

                {loading ? (
                    <div className="flex justify-center items-center h-64 text-gray-400">Loading directory...</div>
                ) : displayedOfficials.length === 0 ? (
                    <div className="bg-white rounded-xl border border-dashed border-gray-300 p-12 text-center shadow-sm">
                        <Users className="w-12 h-12 text-gray-300 mx-auto mb-3" />
                        <h3 className="text-gray-900 font-bold mb-1">
                            {activeTab ? `No Officials in "${activeTab.name}"` : 'No Officials Found'}
                        </h3>
                        <p className="text-gray-500 text-sm max-w-sm mx-auto">
                            {activeTab ? `No barangay officials have been assigned to the ${activeTab.name} tab yet.` : 'There are no barangay officials recorded yet.'}
                        </p>
                        {canEdit && (
                            <button 
                                onClick={() => openModal()} 
                                className="mt-4 px-4 py-2 bg-green-600 text-white rounded-lg text-sm font-semibold hover:bg-green-700 transition-colors shadow-sm"
                            >
                                + Add Official to {activeTab ? activeTab.name : 'Directory'}
                            </button>
                        )}
                    </div>
                ) : (
                    <OrgChartCanvas
                        root={orgTreeRoot}
                        mode={activeTabId === 'all' ? 'master' : 'tab'}
                        activeTabId={activeTabId}
                        activeTabTitle={activeTab ? activeTab.name : 'Barangay Council (All Officials)'}
                        displayedOfficials={displayedOfficials}
                        canEdit={canEdit}
                        onSelectOfficial={setSelectedOfficial}
                        onEditOfficial={(o) => openModal(o)}
                        onDeleteOfficial={(o) => setOfficialToDelete(o)}
                        onFocusTab={(tid) => setActiveTabId(tid)}
                    />
                )}
            </div>

            {/* TAB MANAGEMENT MODAL (Create / Edit Tab) */}
            {isTabModalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-md overflow-hidden border border-gray-100 flex flex-col">
                        <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center bg-white shrink-0">
                            <h3 className="text-lg font-bold text-gray-900">
                                {editingTab ? 'Edit Council Tab' : 'Create New Council Tab'}
                            </h3>
                            <button onClick={closeTabModal} className="text-gray-400 hover:text-gray-600 transition-colors">
                                <X className="w-5 h-5" />
                            </button>
                        </div>
                        <form onSubmit={executeSaveTab} className="p-6 space-y-4">
                            {tabFormError && <InlineFormAlert message={tabFormError} variant="error" />}
                            <div>
                                <label className="block text-xs font-bold text-gray-700 mb-1.5">
                                    Tab Name <span className="text-red-500">*</span>
                                </label>
                                <input
                                    type="text"
                                    required
                                    value={tabFormData.name}
                                    onChange={e => {
                                        setTabFormError(null);
                                        setTabFormData({ ...tabFormData, name: e.target.value });
                                    }}
                                    placeholder="e.g. Sangguniang Barangay, SK Council, Tanod"
                                    className="w-full border border-gray-300 rounded-lg p-2.5 text-sm focus:ring-green-500 focus:border-green-500"
                                />
                                {liveTabNameWarning && liveTabNameWarning !== tabFormError && (
                                    <InlineFormAlert message={liveTabNameWarning} variant="warning" />
                                )}
                            </div>
                            <div>
                                <label className="block text-xs font-bold text-gray-700 mb-1.5">Description (Optional)</label>
                                <textarea
                                    rows={2}
                                    value={tabFormData.description}
                                    onChange={e => setTabFormData({ ...tabFormData, description: e.target.value })}
                                    placeholder="Brief note or committee summary..."
                                    className="w-full border border-gray-300 rounded-lg p-2.5 text-sm focus:ring-green-500 focus:border-green-500 resize-none"
                                />
                            </div>
                            <div>
                                <label className="block text-xs font-bold text-gray-700 mb-1.5">Display Order</label>
                                <input
                                    type="number"
                                    value={tabFormData.order}
                                    onChange={e => setTabFormData({ ...tabFormData, order: e.target.value })}
                                    className="w-full border border-gray-300 rounded-lg p-2.5 text-sm focus:ring-green-500 focus:border-green-500"
                                />
                                <p className="text-[10px] text-gray-500 mt-1">Lower numbers appear first in the tab bar.</p>
                            </div>
                            <div className="pt-4 border-t border-gray-100 flex justify-end gap-3">
                                <button
                                    type="button"
                                    onClick={closeTabModal}
                                    className="px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-100 rounded-lg transition-colors"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="submit"
                                    disabled={isSavingTab}
                                    className="px-4 py-2 text-sm font-semibold text-white bg-green-600 hover:bg-green-700 rounded-lg shadow-sm transition-colors flex items-center justify-center min-w-[90px]"
                                >
                                    {isSavingTab ? 'Saving...' : (editingTab ? 'Save Changes' : 'Create Tab')}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* TAB DELETE CONFIRMATION MODAL */}
            {tabToDelete && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-gray-100 flex flex-col">
                        <div className="p-6 text-center">
                            <div className="w-16 h-16 bg-red-100 rounded-full flex items-center justify-center mx-auto mb-4">
                                <AlertCircle className="w-8 h-8 text-red-600" />
                            </div>
                            <h3 className="text-lg font-bold text-gray-900 mb-2">Delete "{tabToDelete.name}" Tab?</h3>
                            <p className="text-gray-500 text-sm">
                                {officials.filter(o => o.tab === tabToDelete.id).length > 0 ? (
                                    <>
                                        This tab currently contains <strong className="text-gray-800">{officials.filter(o => o.tab === tabToDelete.id).length} official(s)</strong>. Officials will remain in the database and can be reassigned to other tabs.
                                    </>
                                ) : (
                                    'Are you sure you want to delete this tab? This action cannot be undone.'
                                )}
                            </p>
                        </div>
                        <div className="bg-gray-50 px-6 py-4 flex gap-3 justify-end border-t border-gray-100">
                            <button
                                onClick={() => setTabToDelete(null)}
                                disabled={isDeletingTab}
                                className="px-4 py-2 text-sm font-semibold text-gray-600 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors"
                            >
                                Cancel
                            </button>
                            <button
                                onClick={executeDeleteTab}
                                disabled={isDeletingTab}
                                className="px-4 py-2 text-sm font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors flex items-center justify-center min-w-[90px]"
                            >
                                {isDeletingTab ? 'Deleting...' : 'Delete Tab'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* OFFICIAL MODAL (Add / Edit Official) */}
            {isModalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg overflow-hidden border border-gray-100 flex flex-col max-h-[90vh]">
                        <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center bg-white shrink-0">
                            <h3 className="text-lg font-bold text-gray-900">{editingOfficial ? 'Edit Official' : 'Add New Official'}</h3>
                            <button onClick={closeModal} className="text-gray-400 hover:text-gray-600 transition-colors">
                                <X className="w-5 h-5" />
                            </button>
                        </div>
                        <div ref={officialModalBodyRef} className="p-6 overflow-y-auto">
                            <form id="officialForm" onSubmit={handleSave} className="space-y-4">
                                {formError && <InlineFormAlert message={formError} variant="error" />}
                                <div className="flex items-center gap-4 mb-6">
                                    <div className="w-20 h-20 rounded-full bg-gray-100 flex flex-col items-center justify-center overflow-hidden border border-gray-200 relative group cursor-pointer shrink-0">
                                        {imagePreview ? (
                                            <img src={imagePreview} alt="Preview" className="w-full h-full object-cover" />
                                        ) : (
                                            <ImageIcon className="w-8 h-8 text-gray-400" />
                                        )}
                                        <div className="absolute inset-0 bg-black/50 flex flex-col items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                                            <Upload className="w-5 h-5 text-white mb-1" />
                                            <span className="text-[9px] text-white font-bold uppercase">Upload</span>
                                        </div>
                                        <input type="file" accept="image/*" onChange={handleImageChange} className="absolute inset-0 opacity-0 cursor-pointer" />
                                    </div>
                                    <div>
                                        <h4 className="font-bold text-gray-900 text-sm">Profile Picture</h4>
                                        <p className="text-xs text-gray-500">Upload a clear photo.</p>
                                    </div>
                                </div>

                                <div className="grid grid-cols-2 gap-4">
                                    {/* Tab Assignment Dropdown */}
                                    <div className="col-span-2">
                                        <label className="block text-xs font-bold text-gray-700 mb-1.5">
                                            Primary Council / Committee Tab <span className="text-red-500">*</span>
                                        </label>
                                        <select
                                            value={formData.tab}
                                            onChange={e => {
                                                const newPrimaryId = Number(e.target.value);
                                                setFormError(null);
                                                setFormData(prev => {
                                                    const currentSup = officials.find(o => String(o.id) === prev.reports_to);
                                                    const keepSup = currentSup && newPrimaryId ? isOfficialInTab(currentSup, newPrimaryId) : false;
                                                    return {
                                                        ...prev,
                                                        tab: e.target.value,
                                                        reports_to: keepSup ? prev.reports_to : '',
                                                        committee_assignments: prev.committee_assignments.filter(a => a.tab !== newPrimaryId),
                                                    };
                                                });
                                            }}
                                            className="w-full border border-gray-300 rounded-lg p-2.5 text-sm focus:ring-green-500 focus:border-green-500 bg-white"
                                            required
                                        >
                                            <option value="" disabled>Select a Tab</option>
                                            {sortedTabsForDropdown.map(tab => (
                                                <option key={tab.id} value={tab.id.toString()}>{tab.name}</option>
                                            ))}
                                        </select>
                                        <p className="text-[10px] text-gray-500 mt-1">Organizes this official under the chosen primary tab (and determines rank in All Officials).</p>
                                    </div>

                                    <div className="col-span-2">
                                        <label className="block text-xs font-bold text-gray-700 mb-1.5">Full Name</label>
                                        <input 
                                            type="text" 
                                            value={formData.name} 
                                            onChange={e => {
                                                setFormError(null);
                                                setFormData({...formData, name: e.target.value});
                                            }}
                                            className="w-full border border-gray-300 rounded-lg p-2.5 text-sm focus:ring-green-500 focus:border-green-500" 
                                            required 
                                            placeholder="e.g. Juan Dela Cruz"
                                        />
                                        {duplicateChecks.nameError && duplicateChecks.nameError !== formError && (
                                            <InlineFormAlert message={duplicateChecks.nameError} variant="warning" />
                                        )}
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1.5">Primary Position</label>
                                        <input 
                                            type="text" 
                                            value={formData.position} 
                                            onChange={e => {
                                                setFormError(null);
                                                setFormData({...formData, position: e.target.value});
                                            }}
                                            className="w-full border border-gray-300 rounded-lg p-2.5 text-sm focus:ring-green-500 focus:border-green-500" 
                                            required 
                                            placeholder="e.g. Kagawad"
                                        />
                                        {duplicateChecks.positionError && duplicateChecks.positionError !== formError && (
                                            <InlineFormAlert message={duplicateChecks.positionError} variant="warning" />
                                        )}
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1.5">Primary Tab Hierarchy</label>
                                        <input 
                                            type="number" 
                                            min="0"
                                            value={formData.order} 
                                            onChange={e => setFormData({...formData, order: e.target.value})}
                                            className="w-full border border-gray-300 rounded-lg p-2.5 text-sm focus:ring-green-500 focus:border-green-500" 
                                            required 
                                        />
                                        <p className="text-[10px] text-gray-500 mt-1">0 or 1 = Top/Head, 2 = Tier 2, 3+ = Other</p>
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1.5">Org Chart Role</label>
                                        <select
                                            value={formData.org_chart_role}
                                            onChange={e => setFormData({ ...formData, org_chart_role: e.target.value === 'STAFF' ? 'STAFF' : 'LINE' })}
                                            className="w-full border border-gray-300 rounded-lg p-2.5 text-sm focus:ring-green-500 focus:border-green-500 bg-white"
                                        >
                                            <option value="LINE">Line / Council Member</option>
                                            <option value="STAFF">Executive Staff / Secretariat Side-Branch</option>
                                        </select>
                                        <p className="text-[10px] text-gray-500 mt-1">Side-branch puts Secretary/Treasurer beside the leader trunk.</p>
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1.5">Reports To (Supervisor)</label>
                                        <select
                                            value={formData.reports_to}
                                            onChange={e => setFormData({ ...formData, reports_to: e.target.value })}
                                            className="w-full border border-gray-300 rounded-lg p-2.5 text-sm focus:ring-green-500 focus:border-green-500 bg-white"
                                        >
                                            <option value="">Auto (By Hierarchy Rank)</option>
                                            {primarySupervisorOptions.map(sup => (
                                                <option key={sup.id} value={String(sup.id)}>
                                                    {sup.name} ({formData.tab ? getEffectivePosition(sup, Number(formData.tab)) : sup.position})
                                                </option>
                                            ))}
                                        </select>
                                        <p className="text-[10px] text-gray-500 mt-1">Optional direct parent node inside this primary tab.</p>
                                    </div>
                                    <div className="col-span-2">
                                        <label className="block text-xs font-bold text-gray-700 mb-1.5">
                                            Committee Assignment (Optional &mdash; Per-Tab Hierarchy &amp; Role)
                                        </label>
                                        <select
                                            value=""
                                            onChange={e => {
                                                const selectedId = Number(e.target.value);
                                                if (!selectedId) return;
                                                setFormData(prev => (
                                                    prev.committee_assignments.some(a => a.tab === selectedId)
                                                        ? prev
                                                        : {
                                                            ...prev,
                                                            committee_assignments: [
                                                                ...prev.committee_assignments,
                                                                { tab: selectedId, order: '1', position: '', reports_to: '' },
                                                            ],
                                                        }
                                                ));
                                            }}
                                            className="w-full border border-gray-300 rounded-lg p-2.5 text-sm focus:ring-green-500 focus:border-green-500 bg-white"
                                        >
                                            <option value="">Select a tab to add official to that committee...</option>
                                            {sortedTabsForDropdown
                                                .filter(tab => (
                                                    String(tab.id) !== formData.tab
                                                    && !formData.committee_assignments.some(a => a.tab === tab.id)
                                                ))
                                                .map(tab => (
                                                    <option key={tab.id} value={tab.id.toString()}>{tab.name}</option>
                                                ))}
                                        </select>
                                        {selectedCommitteeRows.length > 0 ? (
                                            <div className="space-y-2 mt-2.5">
                                                {selectedCommitteeRows.map(item => {
                                                    const commSupervisorOptions = officials
                                                        .filter(c => c.id !== editingOfficial?.id && isOfficialInTab(c, item.tab))
                                                        .sort((a, b) => getEffectiveOrder(a, item.tab) - getEffectiveOrder(b, item.tab) || a.name.localeCompare(b.name));
                                                    return (
                                                    <div
                                                        key={item.tab}
                                                        className="p-2.5 rounded-lg bg-emerald-50/70 border border-emerald-200 space-y-2"
                                                    >
                                                        <div className="flex items-center justify-between gap-2">
                                                            <span className="text-xs font-bold text-emerald-900 truncate">
                                                                {item.tabObj.name}
                                                            </span>
                                                            <button
                                                                type="button"
                                                                onClick={() => setFormData(prev => ({
                                                                    ...prev,
                                                                    committee_assignments: prev.committee_assignments.filter(a => a.tab !== item.tab),
                                                                }))}
                                                                className="text-xs font-bold text-emerald-700 hover:text-red-600 px-1.5 py-0.5 rounded hover:bg-white transition-colors shrink-0"
                                                                aria-label={`Remove ${item.tabObj.name}`}
                                                            >
                                                                &times; Remove
                                                            </button>
                                                        </div>
                                                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                                            <div>
                                                                <label className="block text-[10px] font-bold uppercase text-emerald-800 mb-0.5">
                                                                    Tab Hierarchy *
                                                                </label>
                                                                <input
                                                                    type="number"
                                                                    min="0"
                                                                    required
                                                                    value={item.order}
                                                                    onChange={e => {
                                                                        setFormError(null);
                                                                        const nextOrder = e.target.value;
                                                                        setFormData(prev => ({
                                                                            ...prev,
                                                                            committee_assignments: prev.committee_assignments.map(a =>
                                                                                a.tab === item.tab ? { ...a, order: nextOrder } : a
                                                                            ),
                                                                        }));
                                                                    }}
                                                                    className="w-full border border-emerald-300 rounded-md px-2 py-1.5 text-xs bg-white focus:ring-green-500 focus:border-green-500"
                                                                />
                                                            </div>
                                                            <div className="sm:col-span-2">
                                                                <label className="block text-[10px] font-bold uppercase text-emerald-800 mb-0.5">
                                                                    Committee Role (Optional)
                                                                </label>
                                                                <input
                                                                    type="text"
                                                                    maxLength={100}
                                                                    value={item.position}
                                                                    onChange={e => {
                                                                        setFormError(null);
                                                                        const nextPos = e.target.value;
                                                                        setFormData(prev => ({
                                                                            ...prev,
                                                                            committee_assignments: prev.committee_assignments.map(a =>
                                                                                a.tab === item.tab ? { ...a, position: nextPos } : a
                                                                            ),
                                                                        }));
                                                                    }}
                                                                    placeholder={`Defaults to "${formData.position || 'Main Position'}"`}
                                                                    className="w-full border border-emerald-300 rounded-md px-2 py-1.5 text-xs bg-white focus:ring-green-500 focus:border-green-500"
                                                                />
                                                                {duplicateChecks.committeeRoleErrors[item.tab] &&
                                                                    duplicateChecks.committeeRoleErrors[item.tab] !== formError && (
                                                                        <InlineFormAlert
                                                                            message={duplicateChecks.committeeRoleErrors[item.tab]}
                                                                            variant="warning"
                                                                        />
                                                                    )}
                                                            </div>
                                                            <div className="sm:col-span-3">
                                                                <label className="block text-[10px] font-bold uppercase text-emerald-800 mb-0.5">
                                                                    Committee Supervisor (Optional)
                                                                </label>
                                                                <select
                                                                    value={item.reports_to}
                                                                    onChange={e => {
                                                                        const nextSup = e.target.value;
                                                                        setFormData(prev => ({
                                                                            ...prev,
                                                                            committee_assignments: prev.committee_assignments.map(a =>
                                                                                a.tab === item.tab ? { ...a, reports_to: nextSup } : a
                                                                            ),
                                                                        }));
                                                                    }}
                                                                    className="w-full border border-emerald-300 rounded-md px-2 py-1.5 text-xs bg-white focus:ring-green-500 focus:border-green-500"
                                                                >
                                                                    <option value="">Auto (By Committee Rank)</option>
                                                                    {commSupervisorOptions.map(sup => (
                                                                        <option key={sup.id} value={String(sup.id)}>
                                                                            {sup.name} ({getEffectivePosition(sup, item.tab)})
                                                                        </option>
                                                                    ))}
                                                                </select>
                                                            </div>
                                                        </div>
                                                    </div>
                                                    );
                                                })}
                                            </div>
                                        ) : (
                                            <p className="text-[10px] text-gray-500 mt-1">
                                                Selecting a committee adds this official to that tab automatically (defaulting to Hierarchy 1 there).
                                            </p>
                                        )}
                                    </div>
                                    <div className="col-span-2">
                                        <label className="block text-xs font-bold text-gray-700 mb-1.5">Contact Number (Optional)</label>
                                        <PhoneCountryInput
                                            value={formData.contact_number}
                                            onChange={(nextVal) => {
                                                setFormError(null);
                                                setFormData({ ...formData, contact_number: nextVal });
                                            }}
                                            inputClassName="w-full border border-gray-300 rounded-lg p-2.5 text-sm focus:ring-green-500 focus:border-green-500"
                                            onClearError={() => setFormError(null)}
                                        />
                                    </div>
                                </div>
                            </form>
                        </div>
                        <div className="px-6 py-4 border-t border-gray-100 bg-gray-50 flex justify-end gap-3 shrink-0">
                            <button type="button" onClick={closeModal} className="px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-200 rounded-lg transition-colors">
                                Cancel
                            </button>
                            <button type="submit" form="officialForm" className="px-4 py-2 text-sm font-semibold text-white bg-green-600 hover:bg-green-700 rounded-lg shadow-sm transition-colors">
                                {editingOfficial ? 'Save Changes' : 'Add Official'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* DELETE OFFICIAL MODAL */}
            {officialToDelete && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-gray-100 flex flex-col animate-fade-in-down">
                        <div className="p-6 text-center">
                            <div className="w-16 h-16 bg-red-100 rounded-full flex items-center justify-center mx-auto mb-4">
                                <Trash2 className="w-8 h-8 text-red-600" />
                            </div>
                            <h3 className="text-lg font-bold text-gray-900 mb-2">Delete Official</h3>
                            <p className="text-gray-500 text-sm">
                                Are you sure you want to delete <span className="font-bold text-gray-800">{officialToDelete.name}</span>? This action cannot be undone.
                            </p>
                        </div>
                        <div className="bg-gray-50 px-6 py-4 flex gap-3 justify-end border-t border-gray-100">
                            <button 
                                onClick={() => setOfficialToDelete(null)}
                                disabled={isDeleting}
                                className="px-4 py-2 text-sm font-semibold text-gray-600 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors"
                            >
                                Cancel
                            </button>
                            <button 
                                onClick={executeDelete}
                                disabled={isDeleting}
                                className="px-4 py-2 text-sm font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors flex items-center justify-center min-w-[90px]"
                            >
                                {isDeleting ? 'Deleting...' : 'Delete'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* SAVE OFFICIAL CONFIRMATION MODAL */}
            {isConfirmingSave && (
                <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-gray-100 flex flex-col animate-fade-in-down">
                        <div className="p-6 text-center">
                            <div className="w-16 h-16 bg-blue-100 rounded-full flex items-center justify-center mx-auto mb-4">
                                <Users className="w-8 h-8 text-blue-600" />
                            </div>
                            <h3 className="text-lg font-bold text-gray-900 mb-2">Confirm Save</h3>
                            <p className="text-gray-500 text-sm">
                                Are you sure you want to save {editingOfficial ? 'these changes' : 'this new official'}?
                            </p>
                        </div>
                        <div className="bg-gray-50 px-6 py-4 flex gap-3 justify-end border-t border-gray-100">
                            <button 
                                onClick={() => setIsConfirmingSave(false)}
                                disabled={isSaving}
                                className="px-4 py-2 text-sm font-semibold text-gray-600 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors"
                            >
                                Cancel
                            </button>
                            <button 
                                onClick={executeSave}
                                disabled={isSaving}
                                className="px-4 py-2 text-sm font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors flex items-center justify-center min-w-[90px]"
                            >
                                {isSaving ? 'Saving...' : 'Confirm'}
                            </button>
                        </div>
                    </div>
                </div>
            )}
            {/* FOCUSED OFFICIAL DETAIL MODAL */}
            {selectedOfficial && (() => {
                const detailPosition = getEffectivePosition(selectedOfficial, activeTabId);
                const detailRank = getEffectiveOrder(selectedOfficial, activeTabId);
                const primaryTabName = selectedOfficial.tab_name
                    || tabs.find(t => t.id === selectedOfficial.tab)?.name
                    || 'General Council';
                const detailImageUrl = getOfficialImageUrl(selectedOfficial.image);
                const effectiveSupId = getEffectiveReportsTo(selectedOfficial, activeTabId);
                const supervisorOfficial = effectiveSupId ? officials.find(o => o.id === effectiveSupId) : undefined;
                const directReportCount = officials.filter(o =>
                    o.id !== selectedOfficial.id &&
                    (o.reports_to === selectedOfficial.id ||
                        (o.committee_memberships ?? []).some(m => m.reports_to === selectedOfficial.id))
                ).length;

                const committeeAssignmentsList: { name: string; position: string; order: number | null; reportsToName?: string | null }[] =
                    selectedOfficial.committee_memberships && selectedOfficial.committee_memberships.length > 0
                        ? sortByLabelNaturally(
                              selectedOfficial.committee_memberships.map(m => ({
                                  name: m.tab_name || tabs.find(t => t.id === m.tab)?.name || `Committee #${m.tab}`,
                                  position: m.position?.trim() || selectedOfficial.position,
                                  order: m.order,
                                  reportsToName: m.reports_to_name,
                              })),
                              item => item.name
                          )
                        : selectedOfficial.committee_tab_names && selectedOfficial.committee_tab_names.length > 0
                        ? selectedOfficial.committee_tab_names.map(ct => ({
                              name: ct.name,
                              position: selectedOfficial.position,
                              order: null,
                          }))
                        : selectedOfficial.committee
                        ? [{ name: selectedOfficial.committee, position: selectedOfficial.position, order: null }]
                        : [];

                return (
                    <div
                        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4"
                        onClick={() => setSelectedOfficial(null)}
                    >
                        <div
                            className="bg-white rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden border border-gray-100 flex flex-col max-h-[90vh]"
                            onClick={(e) => e.stopPropagation()}
                        >
                            <div className="bg-gradient-to-r from-green-700 to-emerald-600 px-6 py-5 text-white relative">
                                <button
                                    type="button"
                                    onClick={() => setSelectedOfficial(null)}
                                    aria-label="Close official details"
                                    className="absolute top-4 right-4 text-white/80 hover:text-white hover:bg-white/15 rounded-lg p-1.5 transition-colors"
                                >
                                    <X className="w-5 h-5" />
                                </button>
                                <div className="flex flex-col sm:flex-row items-center gap-4">
                                    <div className="w-24 h-24 sm:w-28 sm:h-28 rounded-full bg-white/15 border-4 border-white/80 shadow-lg overflow-hidden shrink-0 flex items-center justify-center">
                                        {detailImageUrl ? (
                                            <img
                                                src={detailImageUrl}
                                                alt={selectedOfficial.name}
                                                className="w-full h-full object-cover"
                                            />
                                        ) : (
                                            <User className="w-12 h-12 text-white/80" />
                                        )}
                                    </div>
                                    <div className="text-center sm:text-left min-w-0">
                                        <div className="flex flex-wrap items-center justify-center sm:justify-start gap-1.5 mb-1.5">
                                            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-white/20 text-[11px] font-semibold uppercase tracking-wide">
                                                <Award className="w-3 h-3" />
                                                {detailRank <= 1 ? 'Head / Leadership' : `Hierarchy Rank ${detailRank}`}
                                            </span>
                                            {selectedOfficial.org_chart_role === 'STAFF' && (
                                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-teal-900/50 text-teal-100 text-[10px] font-bold uppercase tracking-wide">
                                                    Secretariat / Staff
                                                </span>
                                            )}
                                        </div>
                                        <h3 className="text-xl sm:text-2xl font-bold leading-tight break-words">
                                            {selectedOfficial.name}
                                        </h3>
                                        <p className="text-sm sm:text-base font-medium text-emerald-100 mt-0.5">
                                            {detailPosition}
                                        </p>
                                        {activeTabId !== 'all' && detailPosition !== selectedOfficial.position && (
                                            <p className="text-xs text-emerald-50/90 mt-0.5">
                                                Primary Position: {selectedOfficial.position}
                                            </p>
                                        )}
                                    </div>
                                </div>
                            </div>

                            <div className="p-6 overflow-y-auto space-y-5">
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                                    <div className="rounded-xl border border-gray-200 bg-gray-50 p-3.5">
                                        <p className="text-[11px] font-bold uppercase tracking-wider text-gray-500 mb-1">
                                            Primary Council / Tab
                                        </p>
                                        <p className="text-sm font-semibold text-gray-900">{primaryTabName}</p>
                                        <p className="text-xs text-gray-500 mt-0.5">
                                            Main Rank: {selectedOfficial.order <= 1 ? 'Top / Head' : `Rank ${selectedOfficial.order}`}
                                        </p>
                                    </div>
                                    <div className="rounded-xl border border-gray-200 bg-gray-50 p-3.5">
                                        <p className="text-[11px] font-bold uppercase tracking-wider text-gray-500 mb-1">
                                            Contact Number
                                        </p>
                                        {selectedOfficial.contact_number ? (
                                            <a
                                                href={`tel:${selectedOfficial.contact_number}`}
                                                className="inline-flex items-center gap-1.5 text-sm font-semibold text-green-700 hover:text-green-800 hover:underline break-all"
                                            >
                                                <Phone className="w-4 h-4 shrink-0" />
                                                {selectedOfficial.contact_number}
                                            </a>
                                        ) : (
                                            <p className="text-sm text-gray-400 italic">Not provided</p>
                                        )}
                                    </div>
                                    <div className="rounded-xl border border-gray-200 bg-gray-50 p-3.5 sm:col-span-2 flex flex-wrap items-center justify-between gap-2">
                                        <div>
                                            <p className="text-[11px] font-bold uppercase tracking-wider text-gray-500 mb-0.5 flex items-center gap-1">
                                                <GitBranch className="w-3.5 h-3.5 text-green-700" />
                                                Reporting Line
                                            </p>
                                            {supervisorOfficial ? (
                                                <button
                                                    type="button"
                                                    onClick={() => setSelectedOfficial(supervisorOfficial)}
                                                    className="text-sm font-semibold text-green-700 hover:text-green-900 hover:underline text-left"
                                                >
                                                    Reports to {supervisorOfficial.name} ({supervisorOfficial.position})
                                                </button>
                                            ) : (
                                                <p className="text-sm font-medium text-gray-600">
                                                    {selectedOfficial.order <= 1 ? 'Top-level Presiding / Root Official' : 'Auto (Follows Hierarchy Rank)'}
                                                </p>
                                            )}
                                        </div>
                                        <span className="px-2.5 py-1 rounded-full bg-white border border-gray-200 text-xs font-bold text-gray-700 shrink-0">
                                            {directReportCount} Direct {directReportCount === 1 ? 'Report' : 'Reports'}
                                        </span>
                                    </div>
                                </div>

                                <div>
                                    <p className="text-xs font-bold uppercase tracking-wider text-gray-500 mb-2">
                                        Committees &amp; Assignments
                                    </p>
                                    {committeeAssignmentsList.length > 0 ? (
                                        <div className="space-y-2">
                                            {committeeAssignmentsList.map((item) => (
                                                <div
                                                    key={item.name}
                                                    className="flex items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50/70 px-3.5 py-2.5"
                                                >
                                                    <div className="min-w-0">
                                                        <p className="text-sm font-semibold text-emerald-950 truncate">{item.name}</p>
                                                        <p className="text-xs text-emerald-800">{item.position}</p>
                                                        {item.reportsToName && (
                                                            <p className="text-[11px] text-emerald-700 mt-0.5 truncate">
                                                                Reports to: {item.reportsToName}
                                                            </p>
                                                        )}
                                                    </div>
                                                    {item.order !== null && (
                                                        <span className="shrink-0 px-2 py-0.5 rounded-full bg-white border border-emerald-200 text-[11px] font-bold text-emerald-800">
                                                            {item.order <= 1 ? 'Head (1)' : `Rank ${item.order}`}
                                                        </span>
                                                    )}
                                                </div>
                                            ))}
                                        </div>
                                    ) : (
                                        <p className="text-sm text-gray-500 italic bg-gray-50 border border-gray-200 rounded-xl p-3">
                                            No committee assignments recorded.
                                        </p>
                                    )}
                                </div>
                            </div>

                            <div className="px-6 py-4 border-t border-gray-100 bg-gray-50 flex justify-end gap-3 shrink-0">
                                {canEdit && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            const target = selectedOfficial;
                                            setSelectedOfficial(null);
                                            openModal(target);
                                        }}
                                        className="px-4 py-2 text-sm font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg transition-colors flex items-center gap-1.5"
                                    >
                                        <Pencil className="w-3.5 h-3.5" />
                                        Edit Official
                                    </button>
                                )}
                                <button
                                    type="button"
                                    onClick={() => setSelectedOfficial(null)}
                                    className="px-4 py-2 text-sm font-semibold text-gray-700 bg-white border border-gray-300 hover:bg-gray-100 rounded-lg transition-colors"
                                >
                                    Close
                                </button>
                            </div>
                        </div>
                    </div>
                );
            })()}
        </div>
    );
}