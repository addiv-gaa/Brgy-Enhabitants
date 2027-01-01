import api from '../api';
import React, { useState, useEffect, useRef, useContext, useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AuthContext } from '../components/AuthContext';
import ResidentModal, { type ResidentHouseholdOption, type ResidentProperties } from '../components/ResidentModal';
import ExportFieldsModal from '../components/ExportFieldsModal';
import DialogModal, { type DialogModalProps } from '../components/DialogModal';
import { useSettings } from '../components/SettingsContext';
import { extractApiError, extractBlobApiError } from '../utils/errorHelpers';
import { mergeAlleyOptions } from '../utils/alleyHelpers';
import {
    CIVIL_STATUS_OPTIONS,
    SEX_OPTIONS,
    formatUserAttributionLabel,
    isRowPiiHidden,
    type ResidentAttachmentItem,
} from '../utils/residentOptions';
import {
    DEFAULT_COLUMN_ORDER,
    REGISTRY_COLUMN_MAP,
    REGISTRY_COLUMNS,
    loadColumnPreferences,
    moveColumnInOrder,
    saveColumnPreferences,
    stepColumnAmongVisible,
    type RegistryColumnPrefs,
} from '../utils/registryColumns';

export interface ResidentData {
    id: number;
    formatted_id?: string | null;
    inhabitant_type: string;
    residency_start_date?: string | null;
    years_of_residency?: number | null;
    first_name: string;
    last_name: string;
    middle_name?: string;
    suffix?: string;
    birth_place?: string;
    birth_date: string | null;
    sex: string;
    civil_status: string;
    citizenship: string;
    employment_status?: string;
    not_in_labor_force_reason?: string | null;
    occupation?: string;
    contact_number?: string;
    email_address?: string;
    highest_education?: string;
    mothers_first_name?: string;
    mothers_middle_name?: string;
    mothers_last_name?: string;
    purok: string;
    is_registered_voter: boolean;
    relationship_to_head: string;
    household?: number | null;
    household_notes?: string | null;
    is_4ps_beneficiary: boolean;
    is_senior_citizen: boolean;
    is_pwd: boolean;
    is_solo_parent: boolean;
    is_indigenous: boolean;
    is_ofw: boolean;
    is_out_of_school: boolean;
    is_approved?: boolean;
    is_validated?: boolean;
    pii_redacted?: boolean;
    validated_by_username?: string | null;
    validated_by_display_name?: string | null;
    approved_by_username?: string | null;
    approved_by_display_name?: string | null;
    submitted_by_username?: string | null;
    submitted_by_display_name?: string | null;
    update_requested_by_username?: string | null;
    update_requested_by_display_name?: string | null;
    linked_username?: string | null;
    linked_display_name?: string | null;
    pending_user_username?: string | null;
    pending_user_display_name?: string | null;
    request_status?: string;
    approval_type?: string;
    rejection_reason?: string | null;
    id_picture?: string | null;
    pending_id_picture?: string | null;
    attachments?: ResidentAttachmentItem[];
    pending_attachments?: ResidentAttachmentItem[];
    pending_updates?: Record<string, unknown>;
}

const REQUEST_BADGE_MAP: Record<string, { label: string; classes: string }> = {
    NEW: { label: 'New Registration', classes: 'bg-blue-100 text-blue-800 border-blue-200' },
    CLAIM: { label: 'Account Claim', classes: 'bg-purple-100 text-purple-800 border-purple-200' },
    UPDATE: { label: 'Profile Update', classes: 'bg-amber-100 text-amber-800 border-amber-200' },
    IMPORT: { label: 'Excel Import', classes: 'bg-teal-100 text-teal-800 border-teal-200' },
};

export default function ResidentPage() {
    const authContext = useContext(AuthContext);
    const currentUsername = authContext?.user?.username;
    const userRole = String(authContext?.user?.role || (authContext?.user?.roles && authContext?.user?.roles[0]) || '').toUpperCase();
    const isAdmin = userRole === 'ADMIN';
    const isCaptain = userRole === 'CAPTAIN';

    // Sensitive PII Visibility Toggle (Admin-only, always masked by default)
    const [showSensitivePii, setShowSensitivePii] = useState(false);

    // Custom Registry Columns & Drag-and-Drop State
    const [columnPrefs, setColumnPrefs] = useState<RegistryColumnPrefs>(() => loadColumnPreferences(currentUsername));
    const [showColumnsPopover, setShowColumnsPopover] = useState(false);
    const columnsPopoverRef = useRef<HTMLDivElement>(null);
    const [draggedColKey, setDraggedColKey] = useState<string | null>(null);
    const [dragOverColKey, setDragOverColKey] = useState<string | null>(null);

    const [residents, setResidents] = useState<ResidentData[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    const { activeAlleyNames } = useSettings();
    const [householdOptions, setHouseholdOptions] = useState<ResidentHouseholdOption[]>([]);

    // Search & Filter State
    const [searchQuery, setSearchQuery] = useState('');
    const [showFilters, setShowFilters] = useState(false);
    const [filters, setFilters] = useState({
        purok: '',
        sex: '',
        civil_status: '',
        is_registered_voter: false,
        is_4ps_beneficiary: false,
        is_senior_citizen: false,
        is_pwd: false,
        is_solo_parent: false,
        is_indigenous: false,
        is_ofw: false,
        is_out_of_school: false,
    });

    // Pagination & Sorting State
    const [page, setPage] = useState(1);
    const [totalPages, setTotalPages] = useState(1);
    const [totalCount, setTotalCount] = useState(0);
    const [ordering, setOrdering] = useState('-id');

    // Tab State synced with ?tab=validation | ?tab=approval | directory
    const [searchParams, setSearchParams] = useSearchParams();
    const rawTabParam = (searchParams.get('tab') || '').toLowerCase();
    const activeTab: 'directory' | 'validation' | 'approval' =
        rawTabParam === 'validation' ? 'validation' : rawTabParam === 'approval' ? 'approval' : 'directory';

    // Modal State
    const [isModalOpen, setIsModalOpen] = useState(false);
    const [modalMode, setModalMode] = useState<'edit' | 'view'>('view');
    const [selectedResident, setSelectedResident] = useState<ResidentProperties | null>(null);
    const [isConfirmingSave, setIsConfirmingSave] = useState(false);
    const [isConfirmingBulkDelete, setIsConfirmingBulkDelete] = useState(false);
    const [isConfirmingBulkUpdate, setIsConfirmingBulkUpdate] = useState(false);
    const [pendingResidentData, setPendingResidentData] = useState<Partial<ResidentProperties> | null>(null);
    const [residentToDelete, setResidentToDelete] = useState<number | null>(null);

    // Upload & Export State
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [isUploading, setIsUploading] = useState(false);
    const [isExporting, setIsExporting] = useState(false);
    const [showExportModal, setShowExportModal] = useState(false);
    const [importResults, setImportResults] = useState<{ message: string; errors: string[] } | null>(null);

    // Bulk Selection & Update State
    const [selectedRows, setSelectedRows] = useState<number[]>([]);
    const [isBulkDeleting, setIsBulkDeleting] = useState(false);
    const [showBulkUpdateModal, setShowBulkUpdateModal] = useState(false);
    const [isBulkUpdating, setIsBulkUpdating] = useState(false);
    const [bulkUpdateFlags, setBulkUpdateFlags] = useState<{
        is_4ps_beneficiary: boolean | null;
        is_senior_citizen: boolean | null;
        is_pwd: boolean | null;
        is_solo_parent: boolean | null;
        is_registered_voter: boolean | null;
        is_indigenous: boolean | null;
        is_ofw: boolean | null;
        is_out_of_school: boolean | null;
    }>({
        is_4ps_beneficiary: null,
        is_senior_citizen: null,
        is_pwd: null,
        is_solo_parent: null,
        is_registered_voter: null,
        is_indigenous: null,
        is_ofw: null,
        is_out_of_school: null,
    });

    // Unified DialogModal (Confirmations, Prompt Reason, Errors, Success Feedback)
    const [dialog, setDialog] = useState<Omit<DialogModalProps, 'onClose'>>({
        isOpen: false,
        variant: 'confirm',
        title: '',
        message: '',
    });

    const closeDialog = () => setDialog(prev => ({ ...prev, isOpen: false, loading: false }));

    const showFeedbackModal = (variant: 'success' | 'error' | 'warning', title: string, message: React.ReactNode) => {
        setDialog({
            isOpen: true,
            variant,
            title,
            message,
            confirmText: 'OK',
        });
    };

    const fetchResidents = useCallback(async () => {
        setIsLoading(true);
        try {
            const queryParams = new URLSearchParams({
                page: page.toString(),
                page_size: '50',
                ordering,
            });

            if (activeTab === 'validation') {
                queryParams.append('queue', 'validation');
            } else if (activeTab === 'approval') {
                queryParams.append('queue', 'approval');
            }

            if (searchQuery) queryParams.append('search', searchQuery);
            if (filters.purok) queryParams.append('purok', filters.purok);
            if (filters.sex) queryParams.append('sex', filters.sex);
            if (filters.civil_status) queryParams.append('civil_status', filters.civil_status);
            if (filters.is_4ps_beneficiary) queryParams.append('is_4ps_beneficiary', 'True');
            if (filters.is_senior_citizen) queryParams.append('is_senior_citizen', 'True');
            if (filters.is_pwd) queryParams.append('is_pwd', 'True');
            if (filters.is_solo_parent) queryParams.append('is_solo_parent', 'True');
            if (filters.is_indigenous) queryParams.append('is_indigenous', 'True');
            if (filters.is_ofw) queryParams.append('is_ofw', 'True');
            if (filters.is_out_of_school) queryParams.append('is_out_of_school', 'True');

            const response = await api.get(`/api/residents/?${queryParams.toString()}`);
            if (response.status >= 200 && response.status < 300) {
                const data = response.data;
                if (data.results) {
                    setResidents(data.results);
                    setTotalPages(Math.ceil(data.count / 50));
                    setTotalCount(data.count);
                } else {
                    setResidents(data);
                    setTotalPages(1);
                    setTotalCount(data.length);
                }
            }
        } catch (error) {
            console.error('Network error fetching residents:', error);
        } finally {
            setIsLoading(false);
        }
    }, [page, filters, searchQuery, ordering, activeTab]);

    useEffect(() => {
        let cancelled = false;
        const loadHouseholds = async () => {
            try {
                const response = await api.get('/api/households/');
                if (!cancelled && response.status >= 200 && response.status < 300) {
                    const data = response.data as { features?: { id: number; properties: { address: string; purok?: string } }[] };
                    const formatted = (data.features || []).map((f) => ({
                        id: f.id,
                        address: f.properties.address,
                        purok: f.properties.purok || '',
                    }));
                    setHouseholdOptions(formatted);
                }
            } catch (error) {
                console.error('Error fetching households:', error);
            }
        };
        loadHouseholds();
        return () => {
            cancelled = true;
        };
    }, []);

    useEffect(() => {
        setColumnPrefs(loadColumnPreferences(currentUsername));
    }, [currentUsername]);

    useEffect(() => {
        const handleOutside = (e: MouseEvent) => {
            if (columnsPopoverRef.current && !columnsPopoverRef.current.contains(e.target as Node)) {
                setShowColumnsPopover(false);
            }
        };
        const handleEscape = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setShowColumnsPopover(false);
        };
        if (showColumnsPopover) {
            document.addEventListener('mousedown', handleOutside);
            window.addEventListener('keydown', handleEscape);
        }
        return () => {
            document.removeEventListener('mousedown', handleOutside);
            window.removeEventListener('keydown', handleEscape);
        };
    }, [showColumnsPopover]);

    const updateAndPersistColumnPrefs = (updater: (prev: RegistryColumnPrefs) => RegistryColumnPrefs) => {
        setColumnPrefs((prev) => {
            const next = updater(prev);
            saveColumnPreferences(currentUsername, next);
            return next;
        });
    };

    const handleToggleColumnVisibility = (key: string) => {
        if (key === 'formatted_id') return;
        updateAndPersistColumnPrefs((prev) => {
            const isHidden = prev.hidden.includes(key);
            const nextHidden = isHidden
                ? prev.hidden.filter((k) => k !== key)
                : [...prev.hidden, key];
            return { ...prev, hidden: nextHidden };
        });
    };

    const handleStepColumn = (key: string, delta: -1 | 1) => {
        updateAndPersistColumnPrefs((prev) => ({
            ...prev,
            order: stepColumnAmongVisible(prev.order, applicableColumnKeys, key, delta),
        }));
    };

    const handleResetColumnPrefs = () => {
        const resetPrefs: RegistryColumnPrefs = { order: [...DEFAULT_COLUMN_ORDER], hidden: [] };
        setColumnPrefs(resetPrefs);
        saveColumnPreferences(currentUsername, resetPrefs);
    };

    const handleHeaderDrop = (targetKey: string) => {
        if (draggedColKey && draggedColKey !== targetKey) {
            updateAndPersistColumnPrefs((prev) => ({
                ...prev,
                order: moveColumnInOrder(prev.order, draggedColKey, targetKey),
            }));
        }
        setDraggedColKey(null);
        setDragOverColKey(null);
    };

    useEffect(() => {
        const delayDebounceFn = setTimeout(() => {
            fetchResidents();
        }, 300);
        return () => clearTimeout(delayDebounceFn);
    }, [fetchResidents]);

    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && showBulkUpdateModal) {
                setShowBulkUpdateModal(false);
            }
        };
        if (showBulkUpdateModal) {
            window.addEventListener('keydown', handleKeyDown);
            document.body.style.overflow = 'hidden';
        }
        return () => {
            window.removeEventListener('keydown', handleKeyDown);
            document.body.style.overflow = 'unset';
        };
    }, [showBulkUpdateModal]);

    // --- Two-Step Validation & Approval Handlers ---
    const triggerQueueAction = (
        action: 'validate' | 'reject_validation' | 'approve' | 'deny',
        isBulk: boolean,
        targetId?: number
    ) => {
        const ids = isBulk ? selectedRows : targetId ? [targetId] : [];
        if (ids.length === 0) return;
        const countText = isBulk ? `${ids.length} selected record${ids.length > 1 ? 's' : ''}` : `RES-${String(ids[0]).padStart(5, '0')}`;

        if (action === 'validate') {
            setDialog({
                isOpen: true,
                variant: 'confirm',
                title: 'Approve Resident Submission(s)?',
                message: (
                    <span>
                        Confirm Admin approval for <strong>{countText}</strong>? Your username will be recorded under <strong>Validated By</strong> and the record will move to the Captain&apos;s Approval Queue.
                    </span>
                ),
                confirmText: 'Yes, Approve',
                onConfirm: async () => {
                    setDialog(prev => ({ ...prev, loading: true }));
                    try {
                        const res = await api.patch('/api/residents/bulk-validate/', { ids });
                        if (isBulk) setSelectedRows([]);
                        fetchResidents();
                        showFeedbackModal('success', 'Validation Complete', res.data?.message || 'Validated successfully.');
                    } catch (err: unknown) {
                        showFeedbackModal('error', 'Validation Failed', extractApiError(err, 'Could not validate selected record(s).'));
                    }
                },
            });
            return;
        }

        if (action === 'approve') {
            setDialog({
                isOpen: true,
                variant: 'confirm',
                title: 'Approve Resident(s)?',
                message: (
                    <span>
                        Confirm Punong Barangay approval for <strong>{countText}</strong>? Your username will be recorded under <strong>Approved By</strong> and the resident record or account link will go live in the Resident Directory.
                    </span>
                ),
                confirmText: 'Yes, Approve',
                onConfirm: async () => {
                    setDialog(prev => ({ ...prev, loading: true }));
                    try {
                        const res = await api.patch('/api/residents/bulk-approve/', { ids });
                        if (isBulk) setSelectedRows([]);
                        fetchResidents();
                        showFeedbackModal('success', 'Approval Complete', res.data?.message || 'Approved successfully.');
                    } catch (err: unknown) {
                        showFeedbackModal('error', 'Approval Failed', extractApiError(err, 'Could not approve selected record(s).'));
                    }
                },
            });
            return;
        }

        const isValStage = action === 'reject_validation';
        setDialog({
            isOpen: true,
            variant: 'prompt',
            title: isValStage ? 'Deny / Return Submission(s)?' : 'Deny Approval Request(s)?',
            message: (
                <span>
                    You are about to deny <strong>{countText}</strong>. Resident self-registrations, account claims, and update requests will be returned with your reason so the resident can revise and resubmit. Unlinked Excel import rows will be removed.
                </span>
            ),
            promptLabel: 'Rejection / Return Reason',
            promptPlaceholder: 'e.g., Uploaded ID image is blurry or address does not match Barangay San Gabriel.',
            promptRequired: true,
            confirmText: 'Confirm Deny',
            onConfirm: async (reason) => {
                setDialog(prev => ({ ...prev, loading: true }));
                const endpoint = isValStage ? '/api/residents/bulk-reject-validation/' : '/api/residents/bulk-deny/';
                try {
                    const res = await api.post(endpoint, { ids, reason });
                    if (isBulk) setSelectedRows([]);
                    fetchResidents();
                    showFeedbackModal('success', 'Submission(s) Returned / Denied', res.data?.message || 'Processed successfully.');
                } catch (err: unknown) {
                    showFeedbackModal('error', 'Deny Failed', extractApiError(err, 'Could not deny selected record(s).'));
                }
            },
        });
    };

    // --- Bulk Selection Handlers ---
    const isAllCurrentPageSelected = residents.length > 0 && residents.every(res => selectedRows.includes(res.id));
    const showCheckboxes =
        activeTab === 'directory' ||
        (activeTab === 'validation' && isAdmin) ||
        (activeTab === 'approval' && isCaptain);

    const handleSelectAll = (e: React.ChangeEvent<HTMLInputElement>) => {
        const currentPageIds = residents.map(res => res.id);
        if (e.target.checked) {
            setSelectedRows(prev => Array.from(new Set([...prev, ...currentPageIds])));
        } else {
            setSelectedRows(prev => prev.filter(id => !currentPageIds.includes(id)));
        }
    };

    const handleSelectRow = (id: number) => {
        setSelectedRows(prev => (prev.includes(id) ? prev.filter(rowId => rowId !== id) : [...prev, id]));
    };

    // Bulk Delete
    const handleBulkDelete = () => {
        if (selectedRows.length === 0) return;
        setIsConfirmingBulkDelete(true);
    };

    const executeBulkDelete = async () => {
        setIsBulkDeleting(true);
        try {
            const response = await api.post('/api/residents/bulk_delete/', { ids: selectedRows });
            if (response.status >= 200 && response.status < 300) {
                setSelectedRows([]);
                fetchResidents();
                showFeedbackModal('success', 'Bulk Delete Complete', 'Selected resident records have been permanently deleted.');
            } else {
                showFeedbackModal('error', 'Bulk Delete Failed', 'Failed to bulk delete residents.');
            }
        } catch (error: unknown) {
            showFeedbackModal('error', 'Bulk Delete Failed', extractApiError(error, 'A network error occurred during bulk deletion.'));
        } finally {
            setIsBulkDeleting(false);
            setIsConfirmingBulkDelete(false);
        }
    };

    // Bulk Update Welfare
    const handleBulkUpdateSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        if (selectedRows.length === 0) return;
        setIsConfirmingBulkUpdate(true);
    };

    const executeBulkUpdate = async () => {
        setIsBulkUpdating(true);
        try {
            const response = await api.post('/api/residents/bulk_update_welfare/', { ids: selectedRows, flags: bulkUpdateFlags });
            if (response.status >= 200 && response.status < 300) {
                setShowBulkUpdateModal(false);
                setSelectedRows([]);
                setBulkUpdateFlags({
                    is_4ps_beneficiary: null,
                    is_senior_citizen: null,
                    is_pwd: null,
                    is_solo_parent: null,
                    is_registered_voter: null,
                    is_indigenous: null,
                    is_ofw: null,
                    is_out_of_school: null,
                });
                fetchResidents();
                showFeedbackModal('success', 'Welfare Statuses Updated', response.data?.message || 'Successfully updated welfare statuses.');
            } else {
                showFeedbackModal('error', 'Update Failed', 'Failed to update welfare statuses.');
            }
        } catch (error: unknown) {
            showFeedbackModal('error', 'Update Failed', extractApiError(error, 'A network error occurred during bulk update.'));
        } finally {
            setIsBulkUpdating(false);
            setIsConfirmingBulkUpdate(false);
        }
    };

    // Excel Upload Handler
    const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        if (!file) return;

        const uploadForm = new FormData();
        uploadForm.append('file', file);
        setIsUploading(true);

        try {
            const response = await api.post('/api/residents/import-excel/', uploadForm, {
                headers: { 'Content-Type': 'multipart/form-data' },
            });
            const data = response.data;
            if (response.status >= 200 && response.status < 300) {
                setImportResults({ message: data.message, errors: data.errors || [] });
                fetchResidents();
            } else {
                setImportResults({ message: 'Import Failed', errors: [data.error || 'An unknown error occurred.'] });
            }
        } catch (error: unknown) {
            setImportResults({ message: 'Import Failed', errors: [extractApiError(error, 'A network error occurred during upload.')] });
        } finally {
            setIsUploading(false);
            if (fileInputRef.current) fileInputRef.current.value = '';
        }
    };

    // Excel Export Handler (Triggered after user confirms fields in ExportFieldsModal)
    const executeExportExcel = async (selectedFieldKeys: string[]) => {
        setIsExporting(true);
        try {
            const isSelective = selectedRows.length > 0;
            const payload: Record<string, unknown> = { fields: selectedFieldKeys };
            if (isSelective) {
                payload.ids = selectedRows;
            } else {
                if (searchQuery) payload.search = searchQuery;
                if (ordering) payload.ordering = ordering;
                if (filters.purok) payload.purok = filters.purok;
                if (filters.sex) payload.sex = filters.sex;
                if (filters.civil_status) payload.civil_status = filters.civil_status;
                if (filters.is_4ps_beneficiary) payload.is_4ps_beneficiary = true;
                if (filters.is_senior_citizen) payload.is_senior_citizen = true;
                if (filters.is_pwd) payload.is_pwd = true;
                if (filters.is_solo_parent) payload.is_solo_parent = true;
                if (filters.is_indigenous) payload.is_indigenous = true;
                if (filters.is_ofw) payload.is_ofw = true;
                if (filters.is_out_of_school) payload.is_out_of_school = true;
                if (filters.is_registered_voter) payload.is_registered_voter = true;
            }

            const response = await api.post('/api/residents/export_excel/', payload, { responseType: 'blob' });

            if (!(response.status >= 200 && response.status < 300)) throw new Error('Failed to export registry');

            const blob = response.data;
            const url = window.URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;

            const timestamp = new Date().toISOString().split('T')[0];
            const filename = isSelective
                ? `Selected_Residents_Export_${selectedRows.length}_${timestamp}.xlsx`
                : `Resident_Registry_Export_${timestamp}.xlsx`;
            link.setAttribute('download', filename);
            document.body.appendChild(link);
            link.click();
            link.parentNode?.removeChild(link);
            window.URL.revokeObjectURL(url);

            setShowExportModal(false);
            showFeedbackModal(
                'success',
                'Registry Exported',
                isSelective
                    ? `${selectedRows.length} selected resident(s) exported successfully and automatically archived to Documents & Records.`
                    : 'Resident registry exported successfully and automatically archived to Documents & Records.'
            );
        } catch (error: unknown) {
            const errMessage = await extractBlobApiError(error, 'An error occurred while exporting the resident registry.');
            showFeedbackModal('error', 'Export Failed', errMessage);
        } finally {
            setIsExporting(false);
        }
    };

    const executeSaveResident = async () => {
        if (!pendingResidentData || !selectedResident?.id) return;
        try {
            const response = await api.put(`/api/residents/${selectedResident.id}/`, pendingResidentData);
            if (response.status >= 200 && response.status < 300) {
                setIsModalOpen(false);
                setIsConfirmingSave(false);
                setPendingResidentData(null);
                fetchResidents();
                showFeedbackModal(
                    'success',
                    'Resident Updated',
                    `${response.data.formatted_id || `RES-${String(selectedResident.id).padStart(5, '0')}`} has been updated successfully.`
                );
            } else {
                setIsConfirmingSave(false);
                showFeedbackModal('error', 'Save Failed', 'Failed to save resident record.');
            }
        } catch (error: unknown) {
            setIsConfirmingSave(false);
            showFeedbackModal('error', 'Unable to Save Resident', extractApiError(error, 'Duplicate record or validation error detected.'));
        }
    };

    const executeDeleteResident = async () => {
        if (!residentToDelete) return;
        try {
            const response = await api.delete(`/api/residents/${residentToDelete}/`);
            if ((response.status >= 200 && response.status < 300) || response.status === 204) {
                setResidentToDelete(null);
                fetchResidents();
                showFeedbackModal('success', 'Resident Deleted', 'The resident record was permanently removed.');
            } else {
                setResidentToDelete(null);
                showFeedbackModal('error', 'Delete Failed', 'Failed to delete resident.');
            }
        } catch (error: unknown) {
            setResidentToDelete(null);
            showFeedbackModal('error', 'Delete Failed', extractApiError(error, 'Network error deleting resident.'));
        }
    };

    const uniquePuroks = mergeAlleyOptions(
        activeAlleyNames,
        residents.map(r => r.purok)
    );

    const handleFilterChange = (e: React.ChangeEvent<HTMLSelectElement | HTMLInputElement>) => {
        const { name, value, type } = e.target;
        setPage(1);
        if (type === 'checkbox') {
            const checked = (e.target as HTMLInputElement).checked;
            setFilters(prev => ({ ...prev, [name]: checked }));
        } else {
            setFilters(prev => ({ ...prev, [name]: value }));
        }
    };

    const clearFilters = () => {
        setFilters({
            purok: '',
            sex: '',
            civil_status: '',
            is_4ps_beneficiary: false,
            is_senior_citizen: false,
            is_pwd: false,
            is_solo_parent: false,
            is_registered_voter: false,
            is_indigenous: false,
            is_ofw: false,
            is_out_of_school: false,
        });
        setSearchQuery('');
        setPage(1);
    };

    const activeFilterCount = Object.values(filters).filter(val => val === true || (typeof val === 'string' && val !== '')).length;
    const isQueueTab = activeTab === 'validation' || activeTab === 'approval';
    const canQueryDob = isAdmin || (isCaptain && activeTab === 'approval');

    const applicableColumnKeys = useMemo(
        () =>
            columnPrefs.order.filter((key) => {
                const def = REGISTRY_COLUMN_MAP[key];
                return Boolean(def && (!def.queueOnly || isQueueTab));
            }),
        [columnPrefs.order, isQueueTab]
    );

    const visibleColumns = useMemo(
        () =>
            applicableColumnKeys
                .filter((key) => key === 'formatted_id' || !columnPrefs.hidden.includes(key))
                .map((key) => REGISTRY_COLUMN_MAP[key] || REGISTRY_COLUMNS[0]),
        [applicableColumnKeys, columnPrefs.hidden]
    );

    const emptyColSpan = visibleColumns.length + (showCheckboxes ? 1 : 0) + 1;

    const handleTabChange = (nextTab: 'directory' | 'validation' | 'approval') => {
        if (nextTab === activeTab) return;
        setResidents([]);
        setSelectedRows([]);
        setPage(1);
        if (!isAdmin && ordering.replace('-', '') === 'birth_date') {
            setOrdering('-id');
        }
        setSearchParams(nextTab === 'directory' ? {} : { tab: nextTab }, { replace: false });
    };

    const renderMaskedPill = () => (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-gray-100 text-gray-500 border border-gray-200 text-[11px] tabular-nums">
            ••••• <span className="text-[10px] text-gray-400">Hidden</span>
        </span>
    );

    const renderResidentCell = (colKey: string, resident: ResidentData) => {
        const pkLabel = resident.formatted_id || `RES-${String(resident.id).padStart(5, '0')}`;
        const reqMeta = resident.approval_type ? REQUEST_BADGE_MAP[resident.approval_type] : null;
        const hidePii = isRowPiiHidden(resident, isAdmin, showSensitivePii);

        switch (colKey) {
            case 'formatted_id':
                return (
                    <span className="inline-block px-2 py-0.5 rounded bg-gray-900 text-white text-xs font-bold tabular-nums">
                        {pkLabel}
                    </span>
                );
            case 'request_type':
                return (
                    <div className="flex flex-col gap-0.5">
                        {reqMeta ? (
                            <span className={`px-2 py-0.5 rounded text-[11px] font-bold border w-fit ${reqMeta.classes}`}>
                                {reqMeta.label}
                            </span>
                        ) : (
                            <span className="text-gray-400 text-xs">—</span>
                        )}
                        {resident.pending_user_username && (
                            <span className="text-[11px] text-purple-700 font-medium">
                                Claimant: {formatUserAttributionLabel(resident.pending_user_display_name, resident.pending_user_username)}
                            </span>
                        )}
                        {resident.approval_type === 'NEW' && !resident.linked_username && resident.submitted_by_username && (
                            <span className="text-[11px] text-emerald-700 font-medium">
                                By Head: {formatUserAttributionLabel(resident.submitted_by_display_name, resident.submitted_by_username)}
                            </span>
                        )}
                        {resident.approval_type === 'UPDATE' &&
                            resident.update_requested_by_username &&
                            resident.update_requested_by_username !== resident.linked_username && (
                                <span className="text-[11px] text-amber-800 font-medium">
                                    By Head: {formatUserAttributionLabel(resident.update_requested_by_display_name, resident.update_requested_by_username)}
                                </span>
                            )}
                    </div>
                );
            case 'inhabitant_type':
                return <span className="font-medium text-gray-900">{resident.inhabitant_type}</span>;
            case 'last_name':
                return <span className="font-bold text-gray-900">{resident.last_name}</span>;
            case 'first_name':
                return <span className="font-medium text-gray-900">{resident.first_name}</span>;
            case 'middle_name':
                return <span className="text-gray-600">{resident.middle_name || '-'}</span>;
            case 'suffix':
                return <span className="text-gray-600">{resident.suffix || '-'}</span>;
            case 'residency_start_date':
                return <span className="text-gray-600">{resident.residency_start_date || '—'}</span>;
            case 'years_of_residency':
                return (
                    <span className="text-gray-700 font-medium">
                        {resident.years_of_residency !== null && resident.years_of_residency !== undefined
                            ? `${resident.years_of_residency} yr${resident.years_of_residency === 1 ? '' : 's'}`
                            : '—'}
                    </span>
                );
            case 'birth_place':
                return hidePii ? renderMaskedPill() : <span className="text-gray-600">{resident.birth_place || '-'}</span>;
            case 'birth_date':
                return hidePii
                    ? renderMaskedPill()
                    : <span className="text-gray-600">{resident.birth_date ? new Date(resident.birth_date).toLocaleDateString() : '-'}</span>;
            case 'sex':
                return <span className="text-gray-600">{resident.sex}</span>;
            case 'civil_status':
                return <span className="text-gray-600">{resident.civil_status}</span>;
            case 'citizenship':
                return <span className="text-gray-600">{resident.citizenship}</span>;
            case 'employment_status':
                return <span className="text-gray-700 font-medium">{resident.employment_status || '-'}</span>;
            case 'not_in_labor_force_reason':
                return (
                    <span className="text-gray-600">
                        {resident.employment_status === 'Not in Labor Force' && resident.not_in_labor_force_reason
                            ? resident.not_in_labor_force_reason
                            : '—'}
                    </span>
                );
            case 'occupation':
                return <span className="text-gray-600">{resident.occupation || '-'}</span>;
            case 'contact_number':
                return hidePii ? renderMaskedPill() : <span className="text-gray-600">{resident.contact_number || '-'}</span>;
            case 'email_address':
                return hidePii ? renderMaskedPill() : <span className="text-gray-600">{resident.email_address || '-'}</span>;
            case 'highest_education':
                return <span className="text-gray-600">{resident.highest_education || '-'}</span>;
            case 'mothers_first_name':
                return hidePii ? renderMaskedPill() : <span className="text-gray-600">{resident.mothers_first_name || '-'}</span>;
            case 'mothers_middle_name':
                return hidePii ? renderMaskedPill() : <span className="text-gray-600">{resident.mothers_middle_name || '-'}</span>;
            case 'mothers_last_name':
                return hidePii ? renderMaskedPill() : <span className="text-gray-600">{resident.mothers_last_name || '-'}</span>;
            case 'purok':
                return <span className="font-medium text-gray-900">{resident.purok}</span>;
            case 'is_registered_voter':
                return resident.is_registered_voter ? (
                    <span className="bg-emerald-100 text-emerald-700 px-2 py-0.5 rounded text-[10px] font-bold border border-emerald-200">Registered</span>
                ) : (
                    <span className="bg-gray-100 text-gray-600 px-2 py-0.5 rounded text-[10px] font-bold border border-gray-200">Not Registered</span>
                );
            case 'welfare_sectors':
                return (
                    <div className="flex gap-1.5 flex-wrap w-48">
                        {resident.is_4ps_beneficiary && <span className="bg-purple-100 text-purple-700 px-2 py-0.5 rounded text-[10px] font-bold border border-purple-200">4Ps</span>}
                        {resident.is_senior_citizen && <span className="bg-orange-100 text-orange-700 px-2 py-0.5 rounded text-[10px] font-bold border border-orange-200">Senior</span>}
                        {resident.is_pwd && <span className="bg-blue-100 text-blue-700 px-2 py-0.5 rounded text-[10px] font-bold border border-blue-200">PWD</span>}
                        {resident.is_solo_parent && <span className="bg-pink-100 text-pink-700 px-2 py-0.5 rounded text-[10px] font-bold border border-pink-200">Solo Parent</span>}
                        {resident.is_indigenous && <span className="bg-yellow-100 text-yellow-700 px-2 py-0.5 rounded text-[10px] font-bold border border-yellow-200">IP</span>}
                        {resident.is_ofw && <span className="bg-cyan-100 text-cyan-700 px-2 py-0.5 rounded text-[10px] font-bold border border-cyan-200">OFW</span>}
                        {resident.is_out_of_school && <span className="bg-red-100 text-red-700 px-2 py-0.5 rounded text-[10px] font-bold border border-red-200">OSC/OSY</span>}
                        {!resident.is_4ps_beneficiary && !resident.is_senior_citizen && !resident.is_pwd && !resident.is_solo_parent && !resident.is_indigenous && !resident.is_ofw && !resident.is_out_of_school && (
                            <span className="text-gray-400 text-xs italic">None</span>
                        )}
                    </div>
                );
            case 'validated_by':
                return (
                    <span className="text-xs">
                        {activeTab === 'validation' ? (
                            <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-bold border border-amber-200">
                                Pending Validation
                            </span>
                        ) : resident.validated_by_username ? (
                            <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 font-bold border border-emerald-200">
                                {formatUserAttributionLabel(resident.validated_by_display_name, resident.validated_by_username)}
                            </span>
                        ) : (
                            <span className="text-gray-400 italic">Legacy Record</span>
                        )}
                    </span>
                );
            case 'approved_by':
                return (
                    <span className="text-xs">
                        {activeTab === 'approval' ? (
                            <span className="px-2 py-0.5 rounded bg-indigo-100 text-indigo-800 font-bold border border-indigo-200">
                                Pending Approval
                            </span>
                        ) : resident.approved_by_username ? (
                            <span className="px-2 py-0.5 rounded bg-blue-50 text-blue-800 font-bold border border-blue-200">
                                {formatUserAttributionLabel(resident.approved_by_display_name, resident.approved_by_username)}
                            </span>
                        ) : activeTab === 'validation' ? (
                            <span className="text-gray-400 italic">Awaiting Validation</span>
                        ) : (
                            <span className="text-gray-400 italic">Legacy Record</span>
                        )}
                    </span>
                );
            default:
                return <span className="text-gray-400">—</span>;
        }
    };

    return (
        <div className="h-full w-full flex flex-col bg-gray-100 overflow-hidden text-gray-800">
            <div className="flex flex-1 overflow-hidden">
                <main className="flex-1 overflow-y-auto p-3.5 sm:p-6 md:p-8 bg-[#f4f7fa]">

                    <div className="mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
                        <div>
                            <h1 className="text-xl sm:text-2xl font-bold text-gray-900">Resident Information</h1>
                            <p className="text-gray-500 text-xs sm:text-sm">
                                Barangay Census Database &middot; New records enter via Resident Account Registration or Excel Import
                            </p>
                        </div>

                        <div className="flex flex-wrap gap-2 sm:gap-3 w-full sm:w-auto">
                            {activeTab === 'directory' && (
                                <>
                                    {isAdmin && (
                                        <>
                                            <input type="file" ref={fileInputRef} onChange={handleFileUpload} accept=".xlsx, .xls" className="hidden" />
                                            <button
                                                onClick={() => fileInputRef.current?.click()}
                                                disabled={isUploading}
                                                className="flex-1 sm:flex-initial justify-center bg-emerald-600 text-white px-3 sm:px-5 py-2 rounded-lg text-xs sm:text-sm font-semibold hover:bg-emerald-700 shadow-sm transition-colors flex items-center gap-1.5 sm:gap-2 disabled:opacity-50 min-h-[38px]"
                                            >
                                                {isUploading ? 'Importing...' : <span>Import Excel</span>}
                                            </button>
                                        </>
                                    )}
                                    <button
                                        onClick={() => setShowExportModal(true)}
                                        disabled={isExporting}
                                        className="flex-1 sm:flex-initial justify-center bg-teal-600 text-white px-3 sm:px-5 py-2 rounded-lg text-xs sm:text-sm font-semibold hover:bg-teal-700 shadow-sm transition-colors flex items-center gap-1.5 sm:gap-2 disabled:opacity-50 min-h-[38px]"
                                    >
                                        {isExporting ? 'Exporting...' : <span>{selectedRows.length > 0 ? `Export Selected (${selectedRows.length})` : 'Export Excel'}</span>}
                                    </button>
                                </>
                            )}
                        </div>
                    </div>

                    {/* TABS: DIRECTORY | VALIDATION QUEUE | APPROVAL QUEUE */}
                    <div className="flex flex-wrap gap-1 border-b border-gray-200 mb-6">
                        <button
                            onClick={() => handleTabChange('directory')}
                            className={`py-2 px-4 text-sm font-semibold border-b-2 transition-colors ${
                                activeTab === 'directory'
                                    ? 'border-green-600 text-green-700'
                                    : 'border-transparent text-gray-500 hover:text-gray-700'
                            }`}
                        >
                            Resident Directory
                        </button>
                        <button
                            onClick={() => handleTabChange('validation')}
                            className={`py-2 px-4 text-sm font-semibold border-b-2 transition-colors ${
                                activeTab === 'validation'
                                    ? 'border-amber-500 text-amber-700'
                                    : 'border-transparent text-gray-500 hover:text-gray-700'
                            }`}
                        >
                            Validation Queue (Admin)
                        </button>
                        <button
                            onClick={() => handleTabChange('approval')}
                            className={`py-2 px-4 text-sm font-semibold border-b-2 transition-colors ${
                                activeTab === 'approval'
                                    ? 'border-indigo-600 text-indigo-700'
                                    : 'border-transparent text-gray-500 hover:text-gray-700'
                            }`}
                        >
                            Approval Queue (Captain)
                        </button>
                    </div>

                    <div className="bg-white rounded-xl shadow-sm border border-gray-200 mb-6 relative">

                        {/* FLOATING BULK ACTION BAR */}
                        {selectedRows.length > 0 && (
                            <div className="rounded-t-xl absolute top-0 left-0 w-full bg-green-600 text-white px-3 sm:px-6 py-2.5 sm:py-3 flex flex-wrap gap-2 justify-between items-center z-20 shadow-md">
                                <div className="font-semibold flex items-center gap-2">
                                    <span className="bg-white text-green-700 px-2 py-0.5 rounded-md text-xs">{selectedRows.length}</span>
                                    Residents Selected
                                </div>
                                <div className="flex flex-wrap gap-2 sm:gap-3 items-center">
                                    {activeTab === 'directory' && (
                                        <button
                                            onClick={() => setShowExportModal(true)}
                                            disabled={isExporting}
                                            className="bg-white text-teal-700 hover:bg-teal-50 px-3 sm:px-4 py-1.5 rounded-md text-xs sm:text-sm font-bold shadow-sm transition-colors flex items-center gap-1.5 sm:gap-2 disabled:opacity-50"
                                        >
                                            {isExporting ? 'Exporting...' : 'Export Selected'}
                                        </button>
                                    )}
                                    {activeTab === 'directory' && isAdmin && (
                                        <>
                                            <button
                                                onClick={() => setShowBulkUpdateModal(true)}
                                                className="bg-white text-green-700 hover:bg-green-50 px-3 sm:px-4 py-1.5 rounded-md text-xs sm:text-sm font-bold shadow-sm transition-colors"
                                            >
                                                Update Welfare
                                            </button>
                                            <button
                                                onClick={handleBulkDelete}
                                                disabled={isBulkDeleting}
                                                className="bg-white text-red-600 hover:bg-red-50 px-3 sm:px-4 py-1.5 rounded-md text-xs sm:text-sm font-bold shadow-sm transition-colors disabled:opacity-50"
                                            >
                                                {isBulkDeleting ? 'Deleting...' : 'Delete Selected'}
                                            </button>
                                        </>
                                    )}
                                    {activeTab === 'validation' && isAdmin && (
                                        <>
                                            <button
                                                onClick={() => triggerQueueAction('validate', true)}
                                                className="bg-white text-green-700 hover:bg-green-50 px-3 sm:px-4 py-1.5 rounded-md text-xs sm:text-sm font-bold shadow-sm transition-colors"
                                            >
                                                Approve Selected
                                            </button>
                                            <button
                                                onClick={() => triggerQueueAction('reject_validation', true)}
                                                className="bg-white text-red-600 hover:bg-red-50 px-3 sm:px-4 py-1.5 rounded-md text-xs sm:text-sm font-bold shadow-sm transition-colors"
                                            >
                                                Deny Selected
                                            </button>
                                        </>
                                    )}
                                    {activeTab === 'approval' && isCaptain && (
                                        <>
                                            <button
                                                onClick={() => triggerQueueAction('approve', true)}
                                                className="bg-white text-green-700 hover:bg-green-50 px-3 sm:px-4 py-1.5 rounded-md text-xs sm:text-sm font-bold shadow-sm transition-colors"
                                            >
                                                Approve Selected
                                            </button>
                                            <button
                                                onClick={() => triggerQueueAction('deny', true)}
                                                className="bg-white text-red-600 hover:bg-red-50 px-3 sm:px-4 py-1.5 rounded-md text-xs sm:text-sm font-bold shadow-sm transition-colors"
                                            >
                                                Deny Selected
                                            </button>
                                        </>
                                    )}
                                    <div className="w-px h-6 bg-green-400 mx-1 hidden sm:block"></div>
                                    <button onClick={() => setSelectedRows([])} className="text-white hover:text-green-200 text-xs sm:text-sm font-medium transition-colors">
                                        Clear Selection
                                    </button>
                                </div>
                            </div>
                        )}

                        {/* Search & Filter Trigger Bar */}
                        <div className="rounded-t-xl p-4 border-b border-gray-200 flex flex-wrap gap-3 justify-between items-center bg-white">
                            <div className="relative flex-1 min-w-[220px] max-w-2xl">
                                <svg className="w-4 h-4 absolute left-3 top-3 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" /></svg>
                                <input
                                    type="text"
                                    placeholder={
                                        canQueryDob
                                            ? "Search by ID, name, alley, household, occupation, welfare, phone, email, birthplace, or birthdate..."
                                            : "Search by ID, name, alley, household, occupation, education, residency, or welfare..."
                                    }
                                    value={searchQuery}
                                    onChange={(e) => { setSearchQuery(e.target.value); setPage(1); }}
                                    className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-1 focus:ring-green-500 transition-colors"
                                />
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                                {isAdmin && (
                                    <button
                                        type="button"
                                        onClick={() => setShowSensitivePii(v => !v)}
                                        className={`px-3.5 py-2 rounded-lg text-sm font-semibold border flex items-center gap-2 transition-colors ${
                                            showSensitivePii
                                                ? 'bg-amber-50 border-amber-300 text-amber-800 hover:bg-amber-100'
                                                : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-50'
                                        }`}
                                        title={showSensitivePii ? 'Mask sensitive PII columns' : 'Reveal sensitive PII columns (Contact, Email, Birth Date/Place, Mother\'s Name)'}
                                    >
                                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                            {showSensitivePii ? (
                                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                                            ) : (
                                                <>
                                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                                                </>
                                            )}
                                        </svg>
                                        <span>{showSensitivePii ? 'Hide Sensitive Info' : 'Unhide Sensitive Info'}</span>
                                    </button>
                                )}

                                <div className="relative" ref={columnsPopoverRef}>
                                    <button
                                        type="button"
                                        onClick={() => setShowColumnsPopover(v => !v)}
                                        className={`px-3.5 py-2 rounded-lg text-sm font-semibold border flex items-center gap-2 transition-colors ${
                                            showColumnsPopover
                                                ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                                                : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-50'
                                        }`}
                                    >
                                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 17V7m0 10a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2h2a2 2 0 012 2m0 10a2 2 0 002 2h2a2 2 0 002-2M9 7a2 2 0 012-2h2a2 2 0 012 2m0 10V7m0 10a2 2 0 002 2h2a2 2 0 002-2V7a2 2 0 00-2-2h-2a2 2 0 00-2 2" />
                                        </svg>
                                        <span>Columns</span>
                                    </button>

                                    {showColumnsPopover && (
                                        <div className="absolute right-0 mt-2 w-80 bg-white rounded-xl shadow-xl border border-gray-200 z-40 overflow-hidden">
                                            <div className="px-4 py-3 bg-gray-50 border-b border-gray-200 flex items-center justify-between">
                                                <div>
                                                    <h4 className="text-xs font-bold text-gray-800 uppercase tracking-wider">Customize Columns</h4>
                                                    <p className="text-[11px] text-gray-500">Drag headers or reorder below</p>
                                                </div>
                                                <button
                                                    type="button"
                                                    onClick={handleResetColumnPrefs}
                                                    className="text-xs font-semibold text-blue-600 hover:underline"
                                                >
                                                    Reset to Default
                                                </button>
                                            </div>
                                            <div className="max-h-72 overflow-y-auto divide-y divide-gray-100 p-2">
                                                {applicableColumnKeys.map((key, idx) => {
                                                    const def = REGISTRY_COLUMN_MAP[key];
                                                    if (!def) return null;
                                                    const isVisible = key === 'formatted_id' || !columnPrefs.hidden.includes(key);
                                                    return (
                                                        <div key={key} className="flex items-center justify-between gap-2 px-2 py-1.5 rounded hover:bg-gray-50">
                                                            <label className="flex items-center gap-2 text-xs font-medium text-gray-700 cursor-pointer min-w-0 flex-1">
                                                                <input
                                                                    type="checkbox"
                                                                    checked={isVisible}
                                                                    disabled={def.core}
                                                                    onChange={() => handleToggleColumnVisibility(key)}
                                                                    className="w-3.5 h-3.5 rounded text-green-600 disabled:opacity-50"
                                                                />
                                                                <span className="truncate">{def.label}</span>
                                                            </label>
                                                            <div className="flex items-center gap-1 shrink-0">
                                                                <button
                                                                    type="button"
                                                                    disabled={idx === 0}
                                                                    onClick={() => handleStepColumn(key, -1)}
                                                                    className="px-1.5 py-0.5 text-[11px] font-bold border border-gray-200 rounded bg-white hover:bg-gray-100 disabled:opacity-30"
                                                                    title="Move Up"
                                                                >
                                                                    ↑
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    disabled={idx === applicableColumnKeys.length - 1}
                                                                    onClick={() => handleStepColumn(key, 1)}
                                                                    className="px-1.5 py-0.5 text-[11px] font-bold border border-gray-200 rounded bg-white hover:bg-gray-100 disabled:opacity-30"
                                                                    title="Move Down"
                                                                >
                                                                    ↓
                                                                </button>
                                                            </div>
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                    )}
                                </div>

                                <button
                                    onClick={() => setShowFilters(!showFilters)}
                                    className={`px-4 py-2 rounded-lg text-sm font-semibold border flex items-center gap-2 transition-colors ${
                                        showFilters || activeFilterCount > 0
                                            ? 'bg-green-50 border-green-200 text-green-700'
                                            : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-50'
                                    }`}
                                >
                                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z" /></svg>
                                    Filters {activeFilterCount > 0 && <span className="bg-green-600 text-white rounded-full px-2 py-0.5 text-xs">{activeFilterCount}</span>}
                                </button>
                            </div>
                        </div>

                        {/* Expandable Filter Panel */}
                        {showFilters && (
                            <div className="bg-gray-50 p-5 border-b border-gray-200">
                                <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
                                    <div>
                                        <label className="block text-xs font-bold text-gray-600 uppercase tracking-wider mb-1">Alley</label>
                                        <select name="purok" value={filters.purok} onChange={handleFilterChange} className="w-full border border-gray-300 rounded-md p-2 text-sm bg-white">
                                            <option value="">All Alleys</option>
                                            {uniquePuroks.map(p => <option key={p} value={p}>{p}</option>)}
                                        </select>
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-600 uppercase tracking-wider mb-1">Sex</label>
                                        <select name="sex" value={filters.sex} onChange={handleFilterChange} className="w-full border border-gray-300 rounded-md p-2 text-sm bg-white">
                                            <option value="">All</option>
                                            {SEX_OPTIONS.map(opt => <option key={opt} value={opt}>{opt}</option>)}
                                        </select>
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-600 uppercase tracking-wider mb-1">Civil Status</label>
                                        <select name="civil_status" value={filters.civil_status} onChange={handleFilterChange} className="w-full border border-gray-300 rounded-md p-2 text-sm bg-white">
                                            <option value="">All</option>
                                            {CIVIL_STATUS_OPTIONS.map(opt => <option key={opt} value={opt}>{opt}</option>)}
                                        </select>
                                    </div>
                                </div>

                                <div className="flex flex-wrap items-center justify-between border-t border-gray-200 pt-4">
                                    <div className="flex flex-wrap gap-4">
                                        {[
                                            ['is_4ps_beneficiary', '4Ps Beneficiary', 'text-purple-600 hover:bg-purple-50 hover:border-purple-200'],
                                            ['is_senior_citizen', 'Senior Citizen', 'text-orange-600 hover:bg-orange-50 hover:border-orange-200'],
                                            ['is_pwd', 'PWD', 'text-blue-600 hover:bg-blue-50 hover:border-blue-200'],
                                            ['is_solo_parent', 'Solo Parent', 'text-pink-600 hover:bg-pink-50 hover:border-pink-200'],
                                            ['is_indigenous', 'Indigenous (IP)', 'text-yellow-600 hover:bg-yellow-50 hover:border-yellow-200'],
                                            ['is_ofw', 'OFW', 'text-cyan-600 hover:bg-cyan-50 hover:border-cyan-200'],
                                            ['is_out_of_school', 'Out of School', 'text-red-600 hover:bg-red-50 hover:border-red-200'],
                                        ].map(([field, label, hoverCls]) => (
                                            <label key={field} className={`flex items-center gap-2 cursor-pointer bg-white px-3 py-1.5 rounded-full border border-gray-200 text-sm transition-colors ${hoverCls}`}>
                                                <input
                                                    type="checkbox"
                                                    name={field}
                                                    checked={Boolean(filters[field as keyof typeof filters])}
                                                    onChange={handleFilterChange}
                                                    className="w-4 h-4 rounded"
                                                />
                                                <span className="font-medium text-gray-700">{label}</span>
                                            </label>
                                        ))}
                                    </div>
                                    <button onClick={clearFilters} className="text-sm text-gray-500 hover:text-red-600 font-semibold transition-colors mt-2 md:mt-0">
                                        Clear Filters
                                    </button>
                                </div>
                            </div>
                        )}

                        {/* Active Filters Display */}
                        {activeFilterCount > 0 && (
                            <div className="bg-green-50 px-5 py-3 border-b border-gray-200 flex flex-wrap gap-2 items-center">
                                <span className="text-xs font-bold text-gray-500 uppercase tracking-wider mr-2">Active Filters:</span>
                                {filters.purok && <span className="bg-white border border-green-200 text-green-700 px-2 py-1 rounded-full text-xs font-medium">Alley: {filters.purok}</span>}
                                {filters.sex && <span className="bg-white border border-green-200 text-green-700 px-2 py-1 rounded-full text-xs font-medium">Sex: {filters.sex}</span>}
                                {filters.civil_status && <span className="bg-white border border-green-200 text-green-700 px-2 py-1 rounded-full text-xs font-medium">Civil Status: {filters.civil_status}</span>}
                                {filters.is_4ps_beneficiary && <span className="bg-purple-100 border border-purple-200 text-purple-700 px-2 py-1 rounded-full text-xs font-bold">4Ps Only</span>}
                                {filters.is_senior_citizen && <span className="bg-orange-100 border border-orange-200 text-orange-700 px-2 py-1 rounded-full text-xs font-bold">Seniors Only</span>}
                                {filters.is_pwd && <span className="bg-blue-100 border border-blue-200 text-blue-700 px-2 py-1 rounded-full text-xs font-bold">PWD Only</span>}
                                {filters.is_solo_parent && <span className="bg-pink-100 border border-pink-200 text-pink-700 px-2 py-1 rounded-full text-xs font-bold">Solo Parents Only</span>}
                                <span className="ml-auto text-green-600 font-bold text-xs">{totalCount} Results</span>
                            </div>
                        )}

                        {/* Result Table */}
                        <div className="overflow-x-auto">
                            <table className="w-full text-left border-collapse whitespace-nowrap min-w-max">
                                <thead>
                                    <tr className="bg-gray-50 border-b border-gray-200 text-xs text-gray-600 font-bold uppercase tracking-wider">
                                        {showCheckboxes && (
                                            <th className="px-6 py-4 w-10 sticky left-0 bg-gray-50 z-10">
                                                <input
                                                    type="checkbox"
                                                    className="w-4 h-4 rounded text-green-600 cursor-pointer"
                                                    checked={isAllCurrentPageSelected}
                                                    onChange={handleSelectAll}
                                                />
                                            </th>
                                        )}
                                        {visibleColumns.map((col) => {
                                            const canSort = Boolean(col.sortField && (col.sortField !== 'birth_date' || canQueryDob));
                                            const isDragOver = dragOverColKey === col.key && draggedColKey !== col.key;
                                            return (
                                                <th
                                                    key={col.key}
                                                    draggable
                                                    onDragStart={(e) => {
                                                        setDraggedColKey(col.key);
                                                        e.dataTransfer.effectAllowed = 'move';
                                                        e.dataTransfer.setData('text/plain', col.key);
                                                    }}
                                                    onDragOver={(e) => {
                                                        e.preventDefault();
                                                        if (dragOverColKey !== col.key) setDragOverColKey(col.key);
                                                    }}
                                                    onDragLeave={() => {
                                                        if (dragOverColKey === col.key) setDragOverColKey(null);
                                                    }}
                                                    onDrop={(e) => {
                                                        e.preventDefault();
                                                        handleHeaderDrop(col.key);
                                                    }}
                                                    onDragEnd={() => {
                                                        setDraggedColKey(null);
                                                        setDragOverColKey(null);
                                                    }}
                                                    title="Drag column header to reorder"
                                                    className={`px-6 py-4 select-none transition-colors cursor-grab active:cursor-grabbing ${
                                                        isDragOver ? 'bg-green-100 border-l-2 border-l-green-600' : 'hover:bg-gray-100'
                                                    }`}
                                                >
                                                    <div className="flex items-center gap-1.5">
                                                        <span className="text-gray-400 text-[11px] leading-none" aria-hidden="true">⋮⋮</span>
                                                        {canSort && col.sortField ? (
                                                            <button
                                                                type="button"
                                                                onClick={(e) => {
                                                                    e.stopPropagation();
                                                                    const sf = col.sortField!;
                                                                    setOrdering(ordering === sf ? `-${sf}` : sf);
                                                                    setPage(1);
                                                                }}
                                                                className="flex items-center gap-1 font-bold uppercase tracking-wider hover:text-green-700"
                                                            >
                                                                <span>{col.label}</span>
                                                                <span>{ordering === col.sortField ? '↑' : ordering === `-${col.sortField}` ? '↓' : ''}</span>
                                                            </button>
                                                        ) : (
                                                            <span>{col.label}</span>
                                                        )}
                                                    </div>
                                                </th>
                                            );
                                        })}
                                        <th className="px-6 py-4 text-center sticky right-0 bg-gray-50 shadow-[-4px_0_10px_-4px_rgba(0,0,0,0.1)] z-10">Actions</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-100 bg-white">
                                    {residents.length > 0 ? residents.map((resident) => {
                                        const isSelected = selectedRows.includes(resident.id);
                                        return (
                                            <tr key={resident.id} className={`group hover:bg-gray-50 transition-colors ${isSelected ? 'bg-green-50' : 'bg-white'}`}>
                                                {showCheckboxes && (
                                                    <td className={`px-6 py-4 sticky left-0 z-10 transition-colors ${isSelected ? 'bg-green-50 group-hover:bg-gray-50' : 'bg-white group-hover:bg-gray-50'}`}>
                                                        <input
                                                            type="checkbox"
                                                            className="w-4 h-4 rounded text-green-600 cursor-pointer"
                                                            checked={isSelected}
                                                            onChange={() => handleSelectRow(resident.id)}
                                                        />
                                                    </td>
                                                )}
                                                {visibleColumns.map((col) => (
                                                    <td key={col.key} className="px-6 py-4">
                                                        {renderResidentCell(col.key, resident)}
                                                    </td>
                                                ))}

                                                <td className={`px-6 py-4 text-center sticky right-0 z-10 shadow-[-4px_0_10px_-4px_rgba(0,0,0,0.1)] transition-colors ${isSelected ? 'bg-green-50 group-hover:bg-gray-50' : 'bg-white group-hover:bg-gray-50'}`}>
                                                    <div className="flex gap-2 justify-center">
                                                        <button
                                                            onClick={() => { setModalMode('view'); setSelectedResident(resident as unknown as ResidentProperties); setIsModalOpen(true); }}
                                                            className="text-blue-600 hover:text-blue-800 bg-blue-50 p-2 rounded-lg transition-colors"
                                                            aria-label={`View details for ${resident.first_name} ${resident.last_name}`}
                                                            title="View Details"
                                                        >
                                                            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" /></svg>
                                                        </button>
                                                        {activeTab === 'directory' && isAdmin && (
                                                            <>
                                                                <button
                                                                    onClick={() => { setModalMode('edit'); setSelectedResident(resident as unknown as ResidentProperties); setIsModalOpen(true); }}
                                                                    className="text-emerald-600 hover:text-emerald-800 bg-emerald-50 p-2 rounded-lg transition-colors"
                                                                    aria-label={`Edit ${resident.first_name} ${resident.last_name}`}
                                                                    title="Edit Resident"
                                                                >
                                                                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" /></svg>
                                                                </button>
                                                                <button
                                                                    onClick={() => setResidentToDelete(resident.id)}
                                                                    className="text-red-600 hover:text-red-800 bg-red-50 p-2 rounded-lg transition-colors"
                                                                    aria-label={`Delete ${resident.first_name} ${resident.last_name}`}
                                                                    title="Delete Resident"
                                                                >
                                                                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                                                                </button>
                                                            </>
                                                        )}
                                                        {activeTab === 'validation' && isAdmin && (
                                                            <>
                                                                <button
                                                                    onClick={() => triggerQueueAction('validate', false, resident.id)}
                                                                    className="text-green-700 hover:text-green-900 bg-green-50 px-2.5 py-1.5 rounded-lg border border-green-200 transition-colors font-bold text-xs"
                                                                >
                                                                    Approve
                                                                </button>
                                                                <button
                                                                    onClick={() => triggerQueueAction('reject_validation', false, resident.id)}
                                                                    className="text-red-600 hover:text-red-800 bg-red-50 px-2.5 py-1.5 rounded-lg border border-red-200 transition-colors font-bold text-xs"
                                                                >
                                                                    Deny
                                                                </button>
                                                            </>
                                                        )}
                                                        {activeTab === 'approval' && isCaptain && (
                                                            <>
                                                                <button
                                                                    onClick={() => triggerQueueAction('approve', false, resident.id)}
                                                                    className="text-green-700 hover:text-green-900 bg-green-50 px-2.5 py-1.5 rounded-lg border border-green-200 transition-colors font-bold text-xs"
                                                                >
                                                                    Approve
                                                                </button>
                                                                <button
                                                                    onClick={() => triggerQueueAction('deny', false, resident.id)}
                                                                    className="text-red-600 hover:text-red-800 bg-red-50 px-2.5 py-1.5 rounded-lg border border-red-200 transition-colors font-bold text-xs"
                                                                >
                                                                    Deny
                                                                </button>
                                                            </>
                                                        )}
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    }) : isLoading ? (
                                        <tr>
                                            <td colSpan={emptyColSpan} className="px-6 py-12 text-center text-gray-500 font-medium">
                                                <div className="flex flex-col items-center justify-center gap-2">
                                                    <div className="w-6 h-6 border-2 border-gray-200 border-t-green-600 rounded-full animate-spin" />
                                                    <span>Loading residents...</span>
                                                </div>
                                            </td>
                                        </tr>
                                    ) : (
                                        <tr>
                                            <td colSpan={emptyColSpan} className="px-6 py-12 text-center text-gray-500 font-medium">
                                                <div className="flex flex-col items-center justify-center">
                                                    <svg className="w-12 h-12 text-gray-300 mb-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z" /></svg>
                                                    No residents found in {activeTab === 'validation' ? 'Validation Queue' : activeTab === 'approval' ? 'Approval Queue' : 'Resident Directory'}.
                                                </div>
                                            </td>
                                        </tr>
                                    )}
                                </tbody>
                            </table>
                        </div>

                        {/* Pagination Controls */}
                        <div className="px-6 py-4 bg-white border-t border-gray-200 flex justify-between items-center rounded-b-xl">
                            <button
                                onClick={() => setPage(p => Math.max(1, p - 1))}
                                disabled={page === 1}
                                className="px-4 py-2 text-sm font-semibold text-gray-700 bg-white border border-gray-300 hover:bg-gray-50 rounded-lg shadow-sm disabled:opacity-50 transition-colors"
                            >
                                Previous
                            </button>
                            <span className="text-sm font-medium text-gray-600">
                                Page <strong className="text-gray-900">{page}</strong> of <strong className="text-gray-900">{totalPages || 1}</strong>
                            </span>
                            <button
                                onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                                disabled={page >= totalPages || totalPages === 0}
                                className="px-4 py-2 text-sm font-semibold text-gray-700 bg-white border border-gray-300 hover:bg-gray-50 rounded-lg shadow-sm disabled:opacity-50 transition-colors"
                            >
                                Next
                            </button>
                        </div>
                    </div>
                </main>
            </div>

            {/* BULK UPDATE WELFARE MODAL */}
            {showBulkUpdateModal && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-3 sm:p-4"
                    onClick={(e) => { if (e.target === e.currentTarget) setShowBulkUpdateModal(false); }}
                >
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg max-h-[90dvh] flex flex-col overflow-hidden border border-gray-100 animate-fade-in-up">
                        <div className="px-5 sm:px-6 py-4 border-b border-gray-100 flex justify-between items-center bg-white shrink-0">
                            <div className="flex items-center gap-2.5">
                                <div className="w-8 h-8 rounded-lg bg-green-50 text-green-700 flex items-center justify-center font-bold">
                                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2.5 2.5 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                                    </svg>
                                </div>
                                <div>
                                    <h3 className="text-base sm:text-lg font-bold text-gray-900 leading-none">Bulk Update Welfare</h3>
                                    <p className="text-xs text-gray-500 mt-1">Batch status modifications</p>
                                </div>
                            </div>
                            <button
                                type="button"
                                onClick={() => setShowBulkUpdateModal(false)}
                                className="text-gray-400 hover:text-gray-600 p-1.5 rounded-lg hover:bg-gray-100 transition-colors"
                                aria-label="Close modal"
                            >
                                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" /></svg>
                            </button>
                        </div>
                        <form onSubmit={handleBulkUpdateSubmit} className="flex flex-col flex-1 overflow-hidden min-h-0">
                            <div className="p-4 sm:p-6 overflow-y-auto flex-1 min-h-0 space-y-4">
                                <div className="bg-green-50/80 border border-green-200/70 rounded-lg p-3 sm:p-3.5 text-xs sm:text-sm text-green-900 leading-relaxed">
                                    Updating welfare statuses for <strong className="font-bold text-green-800">{selectedRows.length} selected resident{selectedRows.length > 1 ? 's' : ''}</strong>. Flags left as <span className="font-semibold underline decoration-green-400">&quot;Unchanged&quot;</span> will retain their current values.
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4 pt-1">
                                    {Object.entries({
                                        is_registered_voter: 'Registered Voter',
                                        is_4ps_beneficiary: '4Ps Beneficiary',
                                        is_senior_citizen: 'Senior Citizen',
                                        is_pwd: 'PWD',
                                        is_solo_parent: 'Solo Parent',
                                        is_indigenous: 'Indigenous (IP)',
                                        is_ofw: 'OFW',
                                        is_out_of_school: 'Out of School',
                                    }).map(([key, label]) => (
                                        <div key={key} className="flex flex-col gap-1.5">
                                            <label className="text-xs font-bold text-gray-700">{label}</label>
                                            <select
                                                value={bulkUpdateFlags[key as keyof typeof bulkUpdateFlags] === null ? 'null' : bulkUpdateFlags[key as keyof typeof bulkUpdateFlags]?.toString()}
                                                onChange={(e) => {
                                                    const val = e.target.value === 'null' ? null : e.target.value === 'true';
                                                    setBulkUpdateFlags(prev => ({ ...prev, [key]: val }));
                                                }}
                                                className="w-full border border-gray-300 rounded-lg p-2 text-xs sm:text-sm focus:ring-2 focus:ring-green-500 focus:border-green-500 bg-gray-50 focus:bg-white transition-colors"
                                            >
                                                <option value="null">Unchanged</option>
                                                <option value="false">Set to False (Remove)</option>
                                                <option value="true">Set to True (Add)</option>
                                            </select>
                                        </div>
                                    ))}
                                </div>
                            </div>
                            <div className="px-5 sm:px-6 py-3.5 sm:py-4 bg-gray-50 border-t border-gray-100 flex flex-col-reverse sm:flex-row justify-end gap-2.5 sm:gap-3 shrink-0">
                                <button
                                    type="button"
                                    onClick={() => setShowBulkUpdateModal(false)}
                                    className="w-full sm:w-auto px-4 py-2 bg-white border border-gray-300 text-gray-700 text-sm font-semibold rounded-lg hover:bg-gray-100 transition-colors text-center"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="submit"
                                    disabled={isBulkUpdating}
                                    className="w-full sm:w-auto px-5 py-2 bg-green-600 text-white text-sm font-semibold rounded-lg hover:bg-green-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-2 shadow-sm"
                                >
                                    {isBulkUpdating ? 'Updating...' : `Apply to ${selectedRows.length} Resident${selectedRows.length > 1 ? 's' : ''}`}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {importResults && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm px-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg overflow-hidden border border-gray-100 flex flex-col max-h-[80vh]">
                        <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center bg-white shrink-0">
                            <h3 className="text-lg font-bold text-gray-900">Import Results</h3>
                            <button onClick={() => setImportResults(null)} className="text-gray-400 hover:text-gray-600 transition-colors">
                                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" /></svg>
                            </button>
                        </div>
                        <div className="p-6 overflow-y-auto flex-1">
                            <div className="mb-4 text-green-700 font-semibold bg-green-50 p-3 rounded-lg border border-green-200">
                                {importResults.message}
                            </div>
                            {importResults.errors && importResults.errors.length > 0 && (
                                <div>
                                    <h4 className="font-bold text-red-600 mb-2">
                                        {importResults.errors.length} Notice(s) / Error(s)
                                    </h4>
                                    <ul className="text-xs text-red-600 space-y-1 bg-red-50 p-3 rounded-lg border border-red-100">
                                        {importResults.errors.map((err, i) => (
                                            <li key={i}>{err}</li>
                                        ))}
                                    </ul>
                                </div>
                            )}
                        </div>
                        <div className="px-6 py-4 bg-gray-50 border-t border-gray-100 flex justify-end shrink-0">
                            <button onClick={() => setImportResults(null)} className="px-5 py-2 bg-gray-900 text-white text-sm font-bold rounded-lg hover:bg-gray-800 transition-colors">
                                Close
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {isModalOpen && (
                <ResidentModal
                    key={selectedResident?.id ?? 'view'}
                    mode={modalMode}
                    resident={selectedResident}
                    households={householdOptions}
                    piiHidden={isRowPiiHidden(selectedResident, isAdmin, showSensitivePii)}
                    canTogglePii={isAdmin && modalMode === 'view'}
                    onTogglePii={() => setShowSensitivePii((v) => !v)}
                    onSwitchToEdit={() => setModalMode('edit')}
                    onClose={() => {
                        setIsModalOpen(false);
                        setIsConfirmingSave(false);
                        setPendingResidentData(null);
                    }}
                    onSave={(formData) => {
                        setPendingResidentData(formData);
                        setIsConfirmingSave(true);
                    }}
                />
            )}

            <ExportFieldsModal
                isOpen={showExportModal}
                isAdmin={isAdmin}
                selectedRowCount={selectedRows.length}
                isExporting={isExporting}
                onClose={() => setShowExportModal(false)}
                onConfirmExport={executeExportExcel}
            />

            {isConfirmingSave && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-blue-100">
                        <div className="p-6 text-center">
                            <div className="w-12 h-12 rounded-full bg-blue-100 text-blue-600 flex items-center justify-center mx-auto mb-4">
                                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4" /></svg>
                            </div>
                            <h2 className="text-xl font-bold text-gray-900 mb-2">Save Resident Changes?</h2>
                            <p className="text-sm text-gray-500 mb-6">
                                Are you sure you want to update {selectedResident?.formatted_id || 'this resident'}?
                            </p>
                            <div className="flex gap-3">
                                <button onClick={() => setIsConfirmingSave(false)} className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 font-semibold rounded-lg hover:bg-gray-200 transition-colors">
                                    Cancel
                                </button>
                                <button onClick={executeSaveResident} className="flex-1 px-4 py-2 bg-blue-600 text-white font-semibold rounded-lg hover:bg-blue-700 transition-colors">
                                    Yes, Save
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {isConfirmingBulkDelete && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-red-100">
                        <div className="p-6 text-center">
                            <div className="w-12 h-12 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto mb-4">
                                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg>
                            </div>
                            <h2 className="text-xl font-bold text-gray-900 mb-2">Delete {selectedRows.length} Residents?</h2>
                            <p className="text-sm text-gray-500 mb-6">
                                Are you sure you want to permanently delete these {selectedRows.length} residents from the registry? This action cannot be undone.
                            </p>
                            <div className="flex gap-3">
                                <button onClick={() => setIsConfirmingBulkDelete(false)} className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 font-semibold rounded-lg hover:bg-gray-200 transition-colors">
                                    Cancel
                                </button>
                                <button onClick={executeBulkDelete} className="flex-1 px-4 py-2 bg-red-600 text-white font-semibold rounded-lg hover:bg-red-700 transition-colors">
                                    Yes, Delete All
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {isConfirmingBulkUpdate && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-blue-100">
                        <div className="p-6 text-center">
                            <div className="w-12 h-12 rounded-full bg-blue-100 text-blue-600 flex items-center justify-center mx-auto mb-4">
                                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M13 10V3L4 14h7v7l9-11h-7z" /></svg>
                            </div>
                            <h2 className="text-xl font-bold text-gray-900 mb-2">Update Welfare?</h2>
                            <p className="text-sm text-gray-500 mb-6">
                                Are you sure you want to apply these welfare updates to {selectedRows.length} residents?
                            </p>
                            <div className="flex gap-3">
                                <button onClick={() => setIsConfirmingBulkUpdate(false)} className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 font-semibold rounded-lg hover:bg-gray-200 transition-colors">
                                    Cancel
                                </button>
                                <button onClick={executeBulkUpdate} className="flex-1 px-4 py-2 bg-blue-600 text-white font-semibold rounded-lg hover:bg-blue-700 transition-colors">
                                    Yes, Apply Updates
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {residentToDelete && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-red-100">
                        <div className="p-6 text-center">
                            <div className="w-12 h-12 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto mb-4">
                                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg>
                            </div>
                            <h2 className="text-xl font-bold text-gray-900 mb-2">Delete Resident?</h2>
                            <p className="text-sm text-gray-500 mb-6">
                                Are you sure you want to permanently delete RES-{String(residentToDelete).padStart(5, '0')} from the registry? This action cannot be undone.
                            </p>
                            <div className="flex gap-3">
                                <button onClick={() => setResidentToDelete(null)} className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 font-semibold rounded-lg hover:bg-gray-200 transition-colors">
                                    Cancel
                                </button>
                                <button onClick={executeDeleteResident} className="flex-1 px-4 py-2 bg-red-600 text-white font-semibold rounded-lg hover:bg-red-700 transition-colors">
                                    Yes, Delete
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            <DialogModal {...dialog} onClose={closeDialog} />
        </div>
    );
}
