import React, { useMemo, useState } from 'react';
import PhoneCountryInput from './PhoneCountryInput';
import { ProtectedAttachmentGallery } from './ProtectedImage';
import { useSettings } from './SettingsContext';
import {
    getHouseholdPrimaryAlley,
    householdMatchesAlley,
    mergeAlleyOptions,
    normalizeFormPurok,
} from '../utils/alleyHelpers';
import { validateContactNumber } from '../utils/phoneHelpers';
import {
    CIVIL_STATUS_OPTIONS,
    EMPLOYMENT_STATUS_OPTIONS,
    IDENTITY_FIELD_KEYS,
    INHABITANT_TYPE_OPTIONS,
    NOT_IN_LABOR_FORCE_REASON_OPTIONS,
    RELATIONSHIP_OPTIONS,
    SENSITIVE_PII_FIELDS,
    SEX_OPTIONS,
    WELFARE_SECTOR_OPTIONS,
    computeIsSeniorCitizen,
    computeYearsOfResidency,
    formatUserAttributionLabel,
    getLocalTodayIso,
    type ResidentAttachmentItem,
} from '../utils/residentOptions';
import { sortByLabelNaturally } from '../utils/sortHelpers';

export interface ResidentProperties {
    id?: number;
    formatted_id?: string | null;
    inhabitant_type: string;
    residency_start_date?: string | null;
    years_of_residency?: number | null;
    first_name: string;
    last_name: string;
    middle_name: string;
    suffix: string;
    birth_place: string;
    birth_date: string;
    sex: string;
    civil_status: string;
    citizenship: string;
    occupation: string;
    contact_number: string;
    email_address: string;
    highest_education: string;
    mothers_first_name: string;
    mothers_middle_name: string;
    mothers_last_name: string;
    purok: string;
    relationship_to_head: string;
    household: number | null;
    household_notes?: string | null;
    is_registered_voter: boolean;
    is_4ps_beneficiary: boolean;
    is_senior_citizen: boolean;
    is_pwd: boolean;
    is_solo_parent: boolean;
    is_indigenous: boolean;
    is_ofw: boolean;
    is_out_of_school: boolean;
    employment_status: string;
    not_in_labor_force_reason?: string;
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

export interface ResidentHouseholdOption {
    id: number;
    address: string;
    purok?: string | null;
}

interface ModalProps {
    mode: 'edit' | 'view';
    resident: ResidentProperties | null;
    households: ResidentHouseholdOption[];
    piiHidden?: boolean;
    canTogglePii?: boolean;
    onTogglePii?: () => void;
    onClose: () => void;
    onSave: (data: Partial<ResidentProperties>) => void;
}

const DEFAULT_FORM_STATE: ResidentProperties = {
    inhabitant_type: 'NON-MIGRANT',
    residency_start_date: '',
    first_name: '',
    last_name: '',
    middle_name: '',
    suffix: '',
    birth_place: '',
    birth_date: '',
    sex: 'Male',
    civil_status: 'Single',
    citizenship: 'Filipino',
    occupation: '',
    contact_number: '',
    email_address: '',
    highest_education: '',
    mothers_first_name: '',
    mothers_middle_name: '',
    mothers_last_name: '',
    purok: '',
    relationship_to_head: 'Head',
    household: null,
    household_notes: '',
    is_registered_voter: false,
    is_4ps_beneficiary: false,
    is_senior_citizen: false,
    is_pwd: false,
    is_solo_parent: false,
    is_indigenous: false,
    is_ofw: false,
    is_out_of_school: false,
    employment_status: 'Not in Labor Force',
    not_in_labor_force_reason: '',
};

const REQUEST_TYPE_LABELS: Record<string, string> = {
    NEW: 'New Registration',
    CLAIM: 'Account Claim',
    UPDATE: 'Profile Update Request',
    IMPORT: 'Excel Import',
};

const PENDING_FIELD_LABELS: Record<string, string> = {
    inhabitant_type: 'Inhabitant Type',
    residency_start_date: 'Residing Since',
    first_name: 'First Name',
    middle_name: 'Middle Name',
    last_name: 'Last Name',
    suffix: 'Suffix',
    sex: 'Sex',
    birth_date: 'Birth Date',
    birth_place: 'Birth Place',
    civil_status: 'Civil Status',
    citizenship: 'Citizenship',
    occupation: 'Occupation',
    employment_status: 'Employment Status',
    not_in_labor_force_reason: 'Not in Labor Force Reason',
    highest_education: 'Highest Education',
    contact_number: 'Contact Number',
    email_address: 'Email Address',
    mothers_first_name: "Mother's First Name",
    mothers_middle_name: "Mother's Middle Name",
    mothers_last_name: "Mother's Last Name",
    purok: 'Alley',
    household: 'Household ID',
    relationship_to_head: 'Relationship to Head',
    household_notes: 'Household / Address Notes',
    is_registered_voter: 'Registered Voter',
    is_4ps_beneficiary: '4Ps Beneficiary',
    is_senior_citizen: 'Senior Citizen',
    is_pwd: 'PWD',
    is_solo_parent: 'Solo Parent',
    is_indigenous: 'Indigenous Person',
    is_ofw: 'OFW',
    is_out_of_school: 'Out of School',
};

const MaskedPiiValue = () => (
    <div className="w-full border border-gray-200 bg-gray-100 text-gray-500 rounded-md px-3 py-2 text-xs font-medium flex items-center justify-between">
        <span className="tracking-widest font-mono">••••••••</span>
        <span className="text-[11px] bg-gray-200 text-gray-600 px-1.5 py-0.5 rounded font-semibold">Hidden</span>
    </div>
);

export default function ResidentModal({
    mode,
    resident,
    households,
    piiHidden = false,
    canTogglePii = false,
    onTogglePii,
    onClose,
    onSave,
}: ModalProps) {
    const { activeAlleyNames, settings } = useSettings();
    const migrantThresholdYears = settings?.migrant_to_nonmigrant_years || 5;
    const isViewOnly = mode === 'view';
    const maskPii = isViewOnly && Boolean(piiHidden || resident?.pii_redacted);
    const [formData, setFormData] = useState<ResidentProperties>(() =>
        resident
            ? {
                ...DEFAULT_FORM_STATE,
                ...resident,
                birth_date: resident.birth_date ?? '',
                birth_place: resident.birth_place ?? '',
                contact_number: resident.contact_number ?? '',
                email_address: resident.email_address ?? '',
                mothers_first_name: resident.mothers_first_name ?? '',
                mothers_middle_name: resident.mothers_middle_name ?? '',
                mothers_last_name: resident.mothers_last_name ?? '',
                middle_name: resident.middle_name ?? '',
                suffix: resident.suffix ?? '',
                highest_education: resident.highest_education ?? '',
                citizenship: resident.citizenship ?? 'Filipino',
                household_notes: resident.household_notes ?? '',
                residency_start_date: resident.residency_start_date ?? '',
                employment_status: resident.employment_status || 'Not in Labor Force',
                not_in_labor_force_reason:
                    (resident.employment_status || 'Not in Labor Force') === 'Not in Labor Force'
                        ? (resident.not_in_labor_force_reason ?? '')
                        : '',
                purok: normalizeFormPurok(resident.purok),
                occupation: mode === 'edit' && resident.employment_status === 'Unemployed'
                    ? ''
                    : (resident.occupation ?? ''),
            }
            : DEFAULT_FORM_STATE
    );
    const [phoneError, setPhoneError] = useState<string | null>(null);

    const alleyOptions = useMemo(
        () => mergeAlleyOptions(activeAlleyNames, [formData.purok]),
        [activeAlleyNames, formData.purok]
    );

    const sortedHouseholds = useMemo(() => {
        const sorted = sortByLabelNaturally(households, h => `${h.address} HH-${String(h.id).padStart(5, '0')}`);
        if (!normalizeFormPurok(formData.purok)) {
            return sorted;
        }
        return sorted.filter(h => householdMatchesAlley(h, formData.purok));
    }, [households, formData.purok]);

    const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
        const { name, value, type } = e.target;

        if (type === 'checkbox') {
            const checked = (e.target as HTMLInputElement).checked;
            setFormData((prev) => ({ ...prev, [name]: checked }));
        } else {
            const nextValue = value;
            setFormData((prev) => {
                const newData: ResidentProperties = {
                    ...prev,
                    [name]: name === 'household' ? (nextValue ? Number(nextValue) : null) : nextValue,
                };

                if (name === 'employment_status') {
                    if (nextValue === 'Unemployed') {
                        newData.occupation = '';
                    }
                    if (nextValue !== 'Not in Labor Force') {
                        newData.not_in_labor_force_reason = '';
                    }
                }

                // Two-way sync between Alley (purok) and Link to Household
                if (name === 'purok') {
                    const normalizedAlley = normalizeFormPurok(nextValue);
                    newData.purok = normalizedAlley;
                    if (normalizedAlley && prev.household) {
                        const selectedHh = households.find(h => h.id === prev.household);
                        if (selectedHh && !householdMatchesAlley(selectedHh, normalizedAlley)) {
                            newData.household = null;
                        }
                    }
                } else if (name === 'household' && nextValue) {
                    const selectedHh = households.find(h => h.id === Number(nextValue));
                    const hhAlley = getHouseholdPrimaryAlley(selectedHh);
                    if (hhAlley) {
                        newData.purok = hhAlley;
                    }
                }

                // Automatically check Senior Citizen if birthdate makes them 60+
                if (name === 'birth_date') {
                    newData.is_senior_citizen = computeIsSeniorCitizen(nextValue);
                }

                return newData;
            });
        }
    };

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        const phoneChanged = !resident || formData.contact_number !== (resident.contact_number || '');
        if (phoneChanged) {
            const err = validateContactNumber(formData.contact_number, false);
            if (err) {
                setPhoneError(err);
                return;
            }
        }
        setPhoneError(null);
        // Send only editable form fields (never serialized media URLs or server-managed workflow metadata)
        const editablePayload: Partial<ResidentProperties> = {
            inhabitant_type: formData.inhabitant_type,
            residency_start_date: formData.residency_start_date || null,
            first_name: formData.first_name,
            last_name: formData.last_name,
            middle_name: formData.middle_name,
            suffix: formData.suffix,
            birth_place: formData.birth_place,
            ...(formData.birth_date ? { birth_date: formData.birth_date } : {}),
            sex: formData.sex,
            civil_status: formData.civil_status,
            citizenship: formData.citizenship,
            occupation: formData.employment_status === 'Unemployed' ? '' : formData.occupation,
            contact_number: formData.contact_number,
            email_address: formData.email_address,
            highest_education: formData.highest_education,
            mothers_first_name: formData.mothers_first_name,
            mothers_middle_name: formData.mothers_middle_name,
            mothers_last_name: formData.mothers_last_name,
            purok: formData.purok,
            relationship_to_head: formData.relationship_to_head,
            household: formData.household ?? null,
            household_notes: formData.household_notes || '',
            is_registered_voter: Boolean(formData.is_registered_voter),
            is_4ps_beneficiary: Boolean(formData.is_4ps_beneficiary),
            is_senior_citizen: Boolean(formData.is_senior_citizen),
            is_pwd: Boolean(formData.is_pwd),
            is_solo_parent: Boolean(formData.is_solo_parent),
            is_indigenous: Boolean(formData.is_indigenous),
            is_ofw: Boolean(formData.is_ofw),
            is_out_of_school: Boolean(formData.is_out_of_school),
            employment_status: formData.employment_status,
            not_in_labor_force_reason:
                formData.employment_status === 'Not in Labor Force'
                    ? (formData.not_in_labor_force_reason || '')
                    : '',
        };
        onSave(editablePayload);
    };

    const displayPk = resident?.formatted_id || (resident?.id ? `RES-${String(resident.id).padStart(5, '0')}` : null);
    const reqType = resident?.approval_type && resident.approval_type !== 'NONE' ? resident.approval_type : null;
    const pendingUpdates = resident?.pending_updates || {};
    const hasPendingUpdates = Boolean(reqType && ['CLAIM', 'UPDATE'].includes(reqType) && Object.keys(pendingUpdates).length > 0);
    const approvedAttachments = resident?.attachments || [];
    const pendingAttachments = resident?.pending_attachments || [];
    const hasApprovedDocs = Boolean(approvedAttachments.length > 0 || resident?.id_picture);
    const hasPendingDocs = Boolean(pendingAttachments.length > 0 || resident?.pending_id_picture);
    const previewIdImage = resident?.pending_id_picture || resident?.id_picture;
    const hasAnyDocs = hasApprovedDocs || hasPendingDocs;

    const inputClass = `w-full border border-gray-300 rounded-md p-2 text-sm focus:outline-none focus:ring-1 focus:ring-green-500 ${isViewOnly ? 'bg-gray-50 text-gray-500 cursor-not-allowed' : 'bg-white'}`;
    const labelClass = 'block text-xs font-bold text-gray-600 uppercase tracking-wider mb-1';
    const sectionHeaderClass = 'text-sm font-bold text-gray-800 border-b border-gray-200 pb-2 mb-4 mt-6 uppercase tracking-wide';

    const householdMap = new Map(households.map(h => [h.id, h.address]));

    const formatPendingValue = (key: string, val: unknown): string => {
        if (typeof val === 'boolean') return val ? 'Yes' : 'No';
        if (key === 'household') {
            if (!val) return 'None';
            const num = Number(val);
            return `HH-${String(num).padStart(5, '0')} (${householdMap.get(num) || 'Mapped Structure'})`;
        }
        if (val === null || val === undefined || val === '') return '—';
        return String(val);
    };

    return (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
            <div className="bg-white rounded-xl shadow-2xl w-full max-w-4xl max-h-[90dvh] flex flex-col overflow-hidden">

                <div className="px-4 sm:px-6 py-3.5 sm:py-4 border-b border-gray-200 flex justify-between items-start gap-3 bg-gray-50">
                    <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                            <h2 className="text-lg sm:text-xl font-bold text-gray-800">
                                {mode === 'edit' ? 'Edit Resident Profile' : 'Resident Details'}
                            </h2>
                            {displayPk && (
                                <span className="inline-flex items-center justify-center text-center whitespace-nowrap px-2.5 py-0.5 rounded-md bg-gray-900 text-white text-xs font-bold font-mono">
                                    {displayPk}
                                </span>
                            )}
                            {reqType && (
                                <span className="inline-flex items-center justify-center text-center whitespace-nowrap px-2.5 py-0.5 rounded-full bg-indigo-100 text-indigo-800 text-xs font-bold border border-indigo-200">
                                    {REQUEST_TYPE_LABELS[reqType] || reqType}
                                </span>
                            )}
                        </div>
                        {resident && (
                            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600 mt-1.5">
                                <span>
                                    Account:{' '}
                                    <strong>
                                        {resident.linked_username
                                            ? formatUserAttributionLabel(resident.linked_display_name, resident.linked_username)
                                            : resident.pending_user_username
                                            ? `${formatUserAttributionLabel(resident.pending_user_display_name, resident.pending_user_username)} (Claiming)`
                                            : resident.submitted_by_username
                                            ? `Added by Head (${formatUserAttributionLabel(resident.submitted_by_display_name, resident.submitted_by_username)})`
                                            : 'Unlinked Census'}
                                    </strong>
                                </span>
                                <span>
                                    Validated By: <strong>{formatUserAttributionLabel(resident.validated_by_display_name, resident.validated_by_username) || 'Pending'}</strong>
                                </span>
                                <span>
                                    Approved By: <strong>{formatUserAttributionLabel(resident.approved_by_display_name, resident.approved_by_username) || 'Pending'}</strong>
                                </span>
                            </div>
                        )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                        {isViewOnly && canTogglePii && onTogglePii && (
                            <button
                                type="button"
                                onClick={onTogglePii}
                                className="px-2.5 py-1 rounded-md border border-gray-300 bg-white text-gray-700 hover:bg-gray-100 text-xs font-semibold transition-colors"
                            >
                                {piiHidden ? 'Unhide Sensitive Info' : 'Hide Sensitive Info'}
                            </button>
                        )}
                        <button onClick={onClose} className="text-gray-400 hover:text-gray-600 font-bold text-xl px-2">&times;</button>
                    </div>
                </div>

                <div className="flex-1 overflow-y-auto p-4 sm:p-6 bg-white">
                    {(reqType || hasAnyDocs) && (
                        <div className="mb-6 bg-indigo-50/80 border border-indigo-200 rounded-xl p-4 space-y-4">
                            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-start">
                                <div className="md:col-span-2">
                                    <h3 className="text-xs font-bold text-indigo-900 uppercase tracking-wider mb-2">
                                        {reqType === 'CLAIM'
                                            ? `Submitted Account Claim Details (Applicant: ${formatUserAttributionLabel(resident?.pending_user_display_name, resident?.pending_user_username) || 'resident'})`
                                            : reqType === 'UPDATE'
                                            ? resident?.update_requested_by_username && resident.update_requested_by_username !== resident.linked_username
                                                ? `Proposed Profile Update Changes (Requested by Head ${formatUserAttributionLabel(resident?.update_requested_by_display_name, resident?.update_requested_by_username)})`
                                                : 'Proposed Profile Update Changes'
                                            : reqType === 'NEW'
                                            ? resident?.submitted_by_username && !resident?.linked_username
                                                ? `Household Member Submission (Added by Head ${formatUserAttributionLabel(resident?.submitted_by_display_name, resident?.submitted_by_username)})`
                                                : 'New Resident Self-Registration Verification'
                                            : 'Uploaded Valid IDs / Supporting Documents'}
                                    </h3>
                                    {reqType === 'UPDATE' &&
                                        Object.keys(pendingUpdates).some((k) =>
                                            (IDENTITY_FIELD_KEYS as readonly string[]).includes(k)
                                        ) && (
                                            <div className="mb-2.5 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                                                <strong>Identity Change Notice:</strong> Legal name, birth date, or sex was modified. Verify the attached Staged Supporting Documents before validating or approving.
                                            </div>
                                        )}
                                    {hasPendingUpdates ? (
                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                                            {Object.entries(pendingUpdates).map(([key, val]) => {
                                                if (key === 'remove_attachment_ids' || key === 'remove_legacy_id_picture') return null;
                                                const isClearedUpdate = reqType === 'UPDATE' && (val === '' || val === null);
                                                if (!isClearedUpdate && (val === '' || val === null || val === undefined)) return null;
                                                const label = PENDING_FIELD_LABELS[key] || key.replace(/_/g, ' ');
                                                const displayVal = maskPii && SENSITIVE_PII_FIELDS.has(key)
                                                    ? '••••• (Hidden)'
                                                    : isClearedUpdate
                                                    ? '(Cleared)'
                                                    : formatPendingValue(key, val);
                                                return (
                                                    <div key={key} className="bg-white rounded-md p-2 border border-indigo-100 flex justify-between gap-2">
                                                        <span className="font-bold text-gray-600 capitalize">{label}:</span>
                                                        <span className="font-semibold text-indigo-900 text-right">{displayVal}</span>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    ) : (
                                        <p className="text-xs text-indigo-800">
                                            {reqType === 'NEW' && !resident?.linked_username && resident?.submitted_by_username && !hasAnyDocs
                                                ? 'Submitted by a verified Head of Household without optional ID documents. Verify details below against their assigned household.'
                                                : 'Verify the attached Valid IDs / supporting documents against the resident information below before validating or approving.'}
                                        </p>
                                    )}
                                </div>

                                <div className="md:col-span-1 bg-white p-3 rounded-lg border border-indigo-100 space-y-3">
                                    {maskPii ? (
                                        <div className="p-4 rounded-lg border border-dashed border-gray-300 bg-gray-50 text-xs text-gray-500 text-center italic">
                                            Protected ID &amp; supporting documents hidden (Admin / Captain Approval only).
                                        </div>
                                    ) : reqType === 'UPDATE' ? (
                                        <>
                                            <div>
                                                <span className="block text-[11px] font-bold text-indigo-900 uppercase tracking-wider mb-1.5">
                                                    Staged Supporting Documents ({pendingAttachments.length || (resident?.pending_id_picture ? 1 : 0)})
                                                </span>
                                                <ProtectedAttachmentGallery
                                                    compact
                                                    attachments={pendingAttachments}
                                                    fallbackSrc={resident?.pending_id_picture}
                                                    emptyText="No new supporting documents staged in this update request."
                                                />
                                            </div>
                                            {hasApprovedDocs && (
                                                <div className="pt-2 border-t border-gray-100">
                                                    <span className="block text-[11px] font-bold text-gray-600 uppercase tracking-wider mb-1.5">
                                                        Current Verified Documents ({approvedAttachments.length || (resident?.id_picture ? 1 : 0)})
                                                    </span>
                                                    {(Array.isArray(pendingUpdates.remove_attachment_ids) && pendingUpdates.remove_attachment_ids.length > 0) || Boolean(pendingUpdates.remove_legacy_id_picture) ? (
                                                        <p className="text-[11px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1 mb-1.5">
                                                            Includes attachment removal(s) pending Captain approval.
                                                        </p>
                                                    ) : null}
                                                    <ProtectedAttachmentGallery
                                                        compact
                                                        attachments={approvedAttachments}
                                                        fallbackSrc={resident?.id_picture}
                                                    />
                                                </div>
                                            )}
                                        </>
                                    ) : reqType === 'CLAIM' ? (
                                        <>
                                            <span className="block text-[11px] font-bold text-indigo-900 uppercase tracking-wider mb-1.5">
                                                Claim Verification Documents ({pendingAttachments.length || (resident?.pending_id_picture ? 1 : 0)})
                                            </span>
                                            <ProtectedAttachmentGallery
                                                compact
                                                attachments={pendingAttachments}
                                                fallbackSrc={resident?.pending_id_picture}
                                            />
                                        </>
                                    ) : (
                                        <>
                                            <span className="block text-[11px] font-bold text-indigo-900 uppercase tracking-wider mb-1.5">
                                                Valid IDs / Documents ({approvedAttachments.length || (previewIdImage ? 1 : 0)})
                                            </span>
                                            <ProtectedAttachmentGallery
                                                compact
                                                attachments={hasPendingDocs ? pendingAttachments : approvedAttachments}
                                                fallbackSrc={previewIdImage}
                                                emptyText={
                                                    reqType === 'NEW' && !resident?.linked_username && resident?.submitted_by_username
                                                        ? 'No optional Valid ID / Proof of Residency was uploaded for this household member submission.'
                                                        : undefined
                                                }
                                            />
                                        </>
                                    )}
                                </div>
                            </div>
                        </div>
                    )}

                    <form id="resident-form" onSubmit={handleSubmit} className="space-y-4">

                        <h3 className="text-sm font-bold text-gray-800 border-b border-gray-200 pb-2 mb-4 uppercase tracking-wide">Personal Information</h3>
                        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                            <div className="md:col-span-1">
                                <label className={labelClass}>Inhabitant Type *</label>
                                <select name="inhabitant_type" value={formData.inhabitant_type} onChange={handleChange} required disabled={isViewOnly} className={inputClass}>
                                    {INHABITANT_TYPE_OPTIONS.map(opt => (
                                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                                    ))}
                                </select>
                            </div>
                            <div className="md:col-span-1">
                                <label className={labelClass}>Residing Since (Optional)</label>
                                <input
                                    type="date"
                                    name="residency_start_date"
                                    max={getLocalTodayIso()}
                                    value={formData.residency_start_date || ''}
                                    onChange={handleChange}
                                    disabled={isViewOnly}
                                    className={inputClass}
                                />
                                {(() => {
                                    const yrs = computeYearsOfResidency(formData.residency_start_date);
                                    if (yrs === null) return null;
                                    const eligiblePromo =
                                        formData.inhabitant_type.toUpperCase() === 'MIGRANT' &&
                                        yrs >= migrantThresholdYears;
                                    return (
                                        <p className={`text-[11px] mt-1 font-medium ${eligiblePromo ? 'text-emerald-700' : 'text-gray-500'}`}>
                                            {yrs} {yrs === 1 ? 'year' : 'years'} in barangay
                                            {eligiblePromo && !isViewOnly ? ` · Auto-promotes to Non-Migrant (>= ${migrantThresholdYears} yrs)` : ''}
                                        </p>
                                    );
                                })()}
                            </div>
                            <div className="md:col-span-1">
                                <label className={labelClass}>Citizenship *</label>
                                <input type="text" name="citizenship" value={formData.citizenship} onChange={handleChange} required disabled={isViewOnly} className={inputClass} />
                            </div>
                            <div className="md:col-span-1">
                                <label className={labelClass}>Civil Status *</label>
                                <select name="civil_status" value={formData.civil_status} onChange={handleChange} required disabled={isViewOnly} className={inputClass}>
                                    {CIVIL_STATUS_OPTIONS.map(opt => (
                                        <option key={opt} value={opt}>{opt}</option>
                                    ))}
                                </select>
                            </div>
                            <div className="md:col-span-1">
                                <label className={labelClass}>Sex *</label>
                                <select name="sex" value={formData.sex} onChange={handleChange} required disabled={isViewOnly} className={inputClass}>
                                    {SEX_OPTIONS.map(opt => (
                                        <option key={opt} value={opt}>{opt}</option>
                                    ))}
                                </select>
                            </div>
                            <div className="md:col-span-3 flex items-end pb-2">
                                <label className="flex items-center gap-2 cursor-pointer">
                                    <input type="checkbox" name="is_registered_voter" checked={formData.is_registered_voter} onChange={handleChange} disabled={isViewOnly} className="w-4 h-4 text-blue-600 rounded" />
                                    <span className="text-sm font-medium text-gray-700">Registered Voter</span>
                                </label>
                            </div>

                            <div className="md:col-span-1">
                                <label className={labelClass}>Last Name *</label>
                                <input type="text" name="last_name" value={formData.last_name} onChange={handleChange} required disabled={isViewOnly} className={inputClass} />
                            </div>
                            <div className="md:col-span-1">
                                <label className={labelClass}>First Name *</label>
                                <input type="text" name="first_name" value={formData.first_name} onChange={handleChange} required disabled={isViewOnly} className={inputClass} />
                            </div>
                            <div className="md:col-span-1">
                                <label className={labelClass}>Middle Name</label>
                                <input type="text" name="middle_name" value={formData.middle_name} onChange={handleChange} disabled={isViewOnly} className={inputClass} />
                            </div>
                            <div className="md:col-span-1">
                                <label className={labelClass}>Suffix</label>
                                <input type="text" name="suffix" value={formData.suffix} onChange={handleChange} disabled={isViewOnly} placeholder="e.g. Jr, III" className={inputClass} />
                            </div>

                            <div className="md:col-span-2">
                                <label className={labelClass}>Birth Place</label>
                                {maskPii ? (
                                    <MaskedPiiValue />
                                ) : (
                                    <input type="text" name="birth_place" value={formData.birth_place} onChange={handleChange} disabled={isViewOnly} className={inputClass} />
                                )}
                            </div>
                            <div className="md:col-span-2">
                                <label className={labelClass}>Birth Date *</label>
                                {maskPii ? (
                                    <MaskedPiiValue />
                                ) : (
                                    <input type="date" name="birth_date" value={formData.birth_date} onChange={handleChange} required disabled={isViewOnly} className={inputClass} />
                                )}
                            </div>
                        </div>

                        <h3 className={sectionHeaderClass}>Contact &amp; Demographics</h3>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div>
                                <label className={labelClass}>Contact Number</label>
                                {maskPii ? (
                                    <MaskedPiiValue />
                                ) : (
                                    <>
                                        <PhoneCountryInput
                                            value={formData.contact_number}
                                            onChange={(nextVal) => setFormData((prev) => ({ ...prev, contact_number: nextVal }))}
                                            disabled={isViewOnly}
                                            inputClassName={inputClass}
                                            onClearError={() => setPhoneError(null)}
                                        />
                                        {phoneError && <p className="text-xs text-red-600 mt-1">{phoneError}</p>}
                                    </>
                                )}
                            </div>
                            <div>
                                <label className={labelClass}>Email Address</label>
                                {maskPii ? (
                                    <MaskedPiiValue />
                                ) : (
                                    <input type="email" name="email_address" value={formData.email_address} onChange={handleChange} disabled={isViewOnly} className={inputClass} />
                                )}
                            </div>
                            <div>
                                <label className={labelClass}>Employment Status</label>
                                <select name="employment_status" value={formData.employment_status} onChange={handleChange} disabled={isViewOnly} className={inputClass}>
                                    {EMPLOYMENT_STATUS_OPTIONS.map(opt => (
                                        <option key={opt} value={opt}>{opt}</option>
                                    ))}
                                </select>
                            </div>
                            {formData.employment_status === 'Not in Labor Force' && (
                                <div>
                                    <label className={labelClass}>Not in Labor Force Reason (Optional)</label>
                                    <select
                                        name="not_in_labor_force_reason"
                                        value={formData.not_in_labor_force_reason || ''}
                                        onChange={handleChange}
                                        disabled={isViewOnly}
                                        className={inputClass}
                                    >
                                        <option value="">-- Select Reason (Optional) --</option>
                                        {NOT_IN_LABOR_FORCE_REASON_OPTIONS.map(opt => (
                                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                                        ))}
                                    </select>
                                </div>
                            )}
                            <div>
                                <label className={labelClass}>Occupation / Profession</label>
                                <input
                                    type="text"
                                    name="occupation"
                                    value={formData.occupation}
                                    onChange={handleChange}
                                    disabled={isViewOnly || formData.employment_status === 'Unemployed'}
                                    placeholder={formData.employment_status === 'Unemployed' ? 'Not applicable (Unemployed)' : ''}
                                    className={`${inputClass} ${
                                        formData.employment_status === 'Unemployed'
                                            ? 'bg-gray-100 text-gray-500 cursor-not-allowed border-gray-200'
                                            : ''
                                    }`}
                                />
                            </div>
                            <div>
                                <label className={labelClass}>Highest Educational Attainment</label>
                                <input type="text" name="highest_education" value={formData.highest_education} onChange={handleChange} disabled={isViewOnly} className={inputClass} />
                            </div>
                        </div>

                        <h3 className={sectionHeaderClass}>Family Background</h3>
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                            <div>
                                <label className={labelClass}>Mother&apos;s First Name</label>
                                {maskPii ? (
                                    <MaskedPiiValue />
                                ) : (
                                    <input type="text" name="mothers_first_name" value={formData.mothers_first_name} onChange={handleChange} disabled={isViewOnly} className={inputClass} />
                                )}
                            </div>
                            <div>
                                <label className={labelClass}>Mother&apos;s Middle Name</label>
                                {maskPii ? (
                                    <MaskedPiiValue />
                                ) : (
                                    <input type="text" name="mothers_middle_name" value={formData.mothers_middle_name} onChange={handleChange} disabled={isViewOnly} className={inputClass} />
                                )}
                            </div>
                            <div>
                                <label className={labelClass}>Mother&apos;s Last/Maiden Name</label>
                                {maskPii ? (
                                    <MaskedPiiValue />
                                ) : (
                                    <input type="text" name="mothers_last_name" value={formData.mothers_last_name} onChange={handleChange} disabled={isViewOnly} className={inputClass} />
                                )}
                            </div>
                        </div>

                        <h3 className={sectionHeaderClass}>Address &amp; Household</h3>
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                            <div>
                                <label className={labelClass}>Alley *</label>
                                <select name="purok" value={formData.purok} onChange={handleChange} required disabled={isViewOnly} className={inputClass}>
                                    <option value="">-- Select Alley --</option>
                                    {alleyOptions.map(alley => (
                                        <option key={alley} value={alley}>{alley}</option>
                                    ))}
                                </select>
                            </div>
                            <div>
                                <label className={labelClass}>
                                    Link to Household {formData.purok ? `(${formData.purok})` : '(Optional)'}
                                </label>
                                <select name="household" value={formData.household || ''} onChange={handleChange} disabled={isViewOnly} className={inputClass}>
                                    <option value="">-- No Household --</option>
                                    {sortedHouseholds.map(h => (
                                        <option key={h.id} value={h.id}>HH-{String(h.id).padStart(5, '0')} &mdash; {h.address}</option>
                                    ))}
                                </select>
                            </div>
                            <div>
                                <label className={labelClass}>Relationship to Head</label>
                                <select name="relationship_to_head" value={formData.relationship_to_head} onChange={handleChange} disabled={isViewOnly} className={inputClass}>
                                    {RELATIONSHIP_OPTIONS.map(opt => (
                                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                                    ))}
                                </select>
                            </div>
                            <div className="md:col-span-3">
                                <label className={labelClass}>Resident Address / Household Notes</label>
                                <input type="text" name="household_notes" value={formData.household_notes || ''} onChange={handleChange} disabled={isViewOnly} placeholder="Submitted street / house address or head of household reference" className={inputClass} />
                            </div>
                        </div>

                        <h3 className={sectionHeaderClass}>Sector / Vulnerability Group</h3>
                        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4 bg-gray-50 p-3.5 sm:p-4 rounded-lg border border-gray-200">
                            {WELFARE_SECTOR_OPTIONS.map(([field, label]) => (
                                <label key={field} className="flex items-center gap-2 cursor-pointer">
                                    <input
                                        type="checkbox"
                                        name={field}
                                        checked={Boolean(formData[field as keyof ResidentProperties])}
                                        onChange={handleChange}
                                        disabled={isViewOnly}
                                        className="w-4 h-4 text-green-600 rounded"
                                    />
                                    <span className="text-sm font-medium text-gray-700">{label}</span>
                                </label>
                            ))}
                        </div>

                    </form>
                </div>

                <div className="px-4 sm:px-6 py-3.5 sm:py-4 border-t border-gray-200 bg-gray-50 flex justify-end gap-3">
                    <button type="button" onClick={onClose} className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50">
                        {isViewOnly ? 'Close' : 'Cancel'}
                    </button>
                    {!isViewOnly && (
                        <button type="submit" form="resident-form" className="px-5 py-2 text-sm font-bold text-white bg-green-600 rounded-md hover:bg-green-700 shadow-sm">
                            Save Changes
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
}
