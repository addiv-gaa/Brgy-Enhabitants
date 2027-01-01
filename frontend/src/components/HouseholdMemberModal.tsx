import React, { useMemo, useState } from 'react';
import api from '../api';
import PhoneCountryInput from './PhoneCountryInput';
import ResidentAttachmentsUploader from './ResidentAttachmentsUploader';
import { useSettings } from './SettingsContext';
import { extractApiError } from '../utils/errorHelpers';
import { validateContactNumber } from '../utils/phoneHelpers';
import {
    CIVIL_STATUS_OPTIONS,
    EMPLOYMENT_STATUS_OPTIONS,
    INHABITANT_TYPE_OPTIONS,
    NOT_IN_LABOR_FORCE_REASON_OPTIONS,
    RELATIONSHIP_OPTIONS,
    SEX_OPTIONS,
    WELFARE_SECTOR_OPTIONS,
    computeAgeYears,
    computeIsSeniorCitizen,
    computeYearsOfResidency,
    getLocalTodayIso,
    hasIdentityFieldsChanged,
    mergePendingUpdatesIntoFields,
    validateAgeConstrainedFields,
    type ResidentAttachmentItem,
} from '../utils/residentOptions';

export type MemberModalActionKind = 'create' | 'resubmit_draft' | 'update_member' | 'resubmit_update';

export interface HouseholdMemberSubmission {
    id: number;
    formatted_id?: string | null;
    inhabitant_type?: string;
    residency_start_date?: string | null;
    years_of_residency?: number | null;
    first_name: string;
    middle_name?: string;
    last_name: string;
    suffix?: string;
    birth_date?: string;
    birth_place?: string;
    sex?: string;
    civil_status?: string;
    citizenship?: string;
    is_registered_voter?: boolean;
    contact_number?: string;
    email_address?: string;
    purok?: string;
    occupation?: string;
    employment_status?: string;
    not_in_labor_force_reason?: string;
    highest_education?: string;
    mothers_first_name?: string;
    mothers_middle_name?: string;
    mothers_last_name?: string;
    household?: number | null;
    relationship_to_head: string;
    household_notes?: string;
    id_picture?: string | null;
    attachments?: ResidentAttachmentItem[];
    pending_attachments?: ResidentAttachmentItem[];
    pending_updates?: Record<string, unknown>;
    update_requested_by?: number | null;
    update_requested_by_username?: string | null;
    update_requested_by_display_name?: string | null;
    is_4ps_beneficiary?: boolean;
    is_senior_citizen?: boolean;
    is_pwd?: boolean;
    is_solo_parent?: boolean;
    is_indigenous?: boolean;
    is_ofw?: boolean;
    is_out_of_school?: boolean;
    is_approved?: boolean;
    is_validated?: boolean;
    validated_by_username?: string | null;
    validated_by_display_name?: string | null;
    request_status?: string;
    approval_type?: string;
    rejection_reason?: string | null;
    created_at?: string;
    updated_at?: string;
}

interface HouseholdMemberModalProps {
    householdId: number;
    householdFormattedId: string;
    householdAddress: string;
    householdPurok?: string;
    headPurok?: string;
    initialSubmission?: HouseholdMemberSubmission | null;
    targetMember?: HouseholdMemberSubmission | null;
    onClose: () => void;
    onSuccess: (updatedProfile: unknown, actionKind: MemberModalActionKind) => void;
}

interface MemberFormState {
    inhabitant_type: string;
    residency_start_date: string;
    first_name: string;
    middle_name: string;
    last_name: string;
    suffix: string;
    birth_date: string;
    birth_place: string;
    sex: string;
    civil_status: string;
    citizenship: string;
    is_registered_voter: boolean;
    contact_number: string;
    email_address: string;
    occupation: string;
    employment_status: string;
    not_in_labor_force_reason: string;
    highest_education: string;
    mothers_first_name: string;
    mothers_middle_name: string;
    mothers_last_name: string;
    relationship_to_head: string;
    household_notes: string;
    is_4ps_beneficiary: boolean;
    is_senior_citizen: boolean;
    is_pwd: boolean;
    is_solo_parent: boolean;
    is_indigenous: boolean;
    is_ofw: boolean;
    is_out_of_school: boolean;
}

const NON_HEAD_RELATIONSHIP_OPTIONS = RELATIONSHIP_OPTIONS.filter(opt => opt.value !== 'Head');

function normalizeResolvedAlley(householdPurok?: string, headPurok?: string): string {
    const cleanHh = (householdPurok || '').trim();
    const resolvedHh = cleanHh.toLowerCase() === 'unassigned' ? '' : cleanHh;
    const cleanHead = (headPurok || '').trim();
    const resolvedHead = cleanHead.toLowerCase() === 'unassigned' ? '' : cleanHead;
    return resolvedHh || resolvedHead || 'Unassigned';
}

function buildInitialMemberForm(submission?: HouseholdMemberSubmission | null): MemberFormState {
    const empStatus = submission?.employment_status || 'Not in Labor Force';
    const rawRel = (submission?.relationship_to_head || '').trim();
    const safeRel = rawRel.toLowerCase() === 'head' ? '' : rawRel;

    return {
        inhabitant_type: submission?.inhabitant_type || 'NON-MIGRANT',
        residency_start_date: submission?.residency_start_date || '',
        first_name: submission?.first_name || '',
        middle_name: submission?.middle_name || '',
        last_name: submission?.last_name || '',
        suffix: submission?.suffix || '',
        birth_date: submission?.birth_date || '',
        birth_place: submission?.birth_place || '',
        sex: submission?.sex || 'Male',
        civil_status: submission?.civil_status || 'Single',
        citizenship: submission?.citizenship || 'Filipino',
        is_registered_voter: Boolean(submission?.is_registered_voter),
        contact_number: submission?.contact_number || '',
        email_address: submission?.email_address || '',
        occupation: empStatus === 'Unemployed' ? '' : (submission?.occupation || ''),
        employment_status: empStatus,
        not_in_labor_force_reason:
            empStatus === 'Not in Labor Force' ? (submission?.not_in_labor_force_reason || '') : '',
        highest_education: submission?.highest_education || '',
        mothers_first_name: submission?.mothers_first_name || '',
        mothers_middle_name: submission?.mothers_middle_name || '',
        mothers_last_name: submission?.mothers_last_name || '',
        relationship_to_head: safeRel,
        household_notes: submission?.household_notes || '',
        is_4ps_beneficiary: Boolean(submission?.is_4ps_beneficiary),
        is_senior_citizen: Boolean(submission?.is_senior_citizen),
        is_pwd: Boolean(submission?.is_pwd),
        is_solo_parent: Boolean(submission?.is_solo_parent),
        is_indigenous: Boolean(submission?.is_indigenous),
        is_ofw: Boolean(submission?.is_ofw),
        is_out_of_school: Boolean(submission?.is_out_of_school),
    };
}

export default function HouseholdMemberModal({
    householdFormattedId,
    householdAddress,
    householdPurok,
    headPurok,
    initialSubmission,
    targetMember,
    onClose,
    onSuccess,
}: HouseholdMemberModalProps) {
    const { settings } = useSettings();
    const migrantThresholdYears = settings?.migrant_to_nonmigrant_years || 5;
    const isMemberUpdate = Boolean(targetMember?.id);
    const isMemberUpdateResubmit = Boolean(
        isMemberUpdate &&
        targetMember?.request_status === 'REJECTED' &&
        targetMember?.approval_type === 'UPDATE'
    );
    const isDraftResubmit = Boolean(!isMemberUpdate && initialSubmission?.id);
    const isPatchMode = isMemberUpdate || isDraftResubmit;
    const sourceRecord = targetMember || initialSubmission;
    const actionKind: MemberModalActionKind = isMemberUpdate
        ? isMemberUpdateResubmit
            ? 'resubmit_update'
            : 'update_member'
        : isDraftResubmit
        ? 'resubmit_draft'
        : 'create';
    const resolvedAlley = normalizeResolvedAlley(householdPurok, headPurok);

    const [formData, setFormData] = useState<MemberFormState>(() => {
        const base = buildInitialMemberForm(sourceRecord);
        if (isMemberUpdateResubmit && targetMember?.pending_updates) {
            return mergePendingUpdatesIntoFields(base, targetMember.pending_updates);
        }
        return base;
    });
    const [newFiles, setNewFiles] = useState<File[]>([]);
    const [removedAttachmentIds, setRemovedAttachmentIds] = useState<number[]>([]);
    const [clearLegacyId, setClearLegacyId] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);

    const existingAttachments: ResidentAttachmentItem[] = useMemo(() => {
        if (isMemberUpdate && targetMember) {
            return targetMember.pending_attachments || [];
        }
        if (!isDraftResubmit || !initialSubmission) return [];
        if (initialSubmission.attachments && initialSubmission.attachments.length > 0) {
            return initialSubmission.attachments;
        }
        if (initialSubmission.id_picture) {
            return [
                {
                    id: null,
                    url: initialSubmission.id_picture,
                    original_name: 'Uploaded Document',
                    mime_type: initialSubmission.id_picture.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/jpeg',
                    file_size: 0,
                    scope: 'APPROVED',
                    is_pdf: initialSubmission.id_picture.toLowerCase().endsWith('.pdf'),
                    is_legacy: true,
                },
            ];
        }
        return [];
    }, [isMemberUpdate, targetMember, isDraftResubmit, initialSubmission]);

    const identityChanged = useMemo(
        () => (isMemberUpdate && targetMember ? hasIdentityFieldsChanged(targetMember, formData) : false),
        [isMemberUpdate, targetMember, formData]
    );

    const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
        const { name, value, type } = e.target;
        setErrorMsg(null);
        if (type === 'checkbox') {
            const checked = (e.target as HTMLInputElement).checked;
            setFormData(prev => ({ ...prev, [name]: checked }));
            return;
        }
        setFormData(prev => {
            const next: MemberFormState = { ...prev, [name]: value };
            if (name === 'employment_status') {
                if (value === 'Unemployed') {
                    next.occupation = '';
                }
                if (value !== 'Not in Labor Force') {
                    next.not_in_labor_force_reason = '';
                }
            }
            if (name === 'birth_date') {
                next.is_senior_citizen = computeIsSeniorCitizen(value);
                const age = computeAgeYears(value);
                if (age !== null && age >= 0 && age < 18) {
                    next.is_registered_voter = false;
                    next.civil_status = 'Single';
                }
                if (age !== null && age >= 0 && age < 15) {
                    if (next.employment_status === 'Employed' || next.employment_status === 'Unemployed') {
                        next.employment_status = 'Not in Labor Force';
                    }
                    const occ = (next.occupation || '').trim().toLowerCase();
                    if (occ && !['n/a', 'none', 'student', 'pupil', 'minor', 'dependent'].includes(occ)) {
                        next.occupation = '';
                    }
                }
            }
            return next;
        });
    };

    const memberAge = computeAgeYears(formData.birth_date);
    const isUnder18 = memberAge !== null && memberAge >= 0 && memberAge < 18;
    const isUnder15 = memberAge !== null && memberAge >= 0 && memberAge < 15;
    const isAdultPhoneRequired = memberAge === null ? !isUnder18 : memberAge >= 18;

    const handleToggleRemoveExisting = (att: ResidentAttachmentItem) => {
        setErrorMsg(null);
        if (att.id !== null) {
            const idVal = att.id;
            setRemovedAttachmentIds((prev) =>
                prev.includes(idVal) ? prev.filter((id) => id !== idVal) : [...prev, idVal]
            );
        } else {
            setClearLegacyId((prev) => !prev);
        }
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setErrorMsg(null);

        if (!formData.first_name.trim() || !formData.last_name.trim() || !formData.birth_date) {
            setErrorMsg('First Name, Last Name, and Birth Date are required.');
            return;
        }
        if (formData.birth_date > getLocalTodayIso()) {
            setErrorMsg('Birth Date cannot be in the future.');
            return;
        }
        const ageGuardErr = validateAgeConstrainedFields({
            birthDate: formData.birth_date,
            isRegisteredVoter: formData.is_registered_voter,
            employmentStatus: formData.employment_status,
            occupation: formData.occupation,
            civilStatus: formData.civil_status,
        });
        if (ageGuardErr) {
            setErrorMsg(ageGuardErr);
            return;
        }
        if (!formData.relationship_to_head) {
            setErrorMsg('Please select a Relationship to Head of Household.');
            return;
        }
        const phoneErr = validateContactNumber(formData.contact_number, isAdultPhoneRequired, {
            originalValue: sourceRecord?.contact_number,
        });
        if (phoneErr) {
            setErrorMsg(phoneErr);
            return;
        }
        if (isMemberUpdate && identityChanged) {
            const retainedPendingCount = existingAttachments.filter((att) =>
                att.id !== null ? !removedAttachmentIds.includes(att.id) : !clearLegacyId
            ).length;
            if (retainedPendingCount + newFiles.length === 0) {
                setErrorMsg(
                    'Changing legal name, birth date, or sex requires uploading at least one supporting document or Valid ID.'
                );
                return;
            }
        }

        const payload = new FormData();
        Object.entries(formData).forEach(([key, val]) => {
            if (key === 'occupation' && formData.employment_status === 'Unemployed') {
                payload.append(key, '');
                return;
            }
            if (key === 'not_in_labor_force_reason' && formData.employment_status !== 'Not in Labor Force') {
                payload.append(key, '');
                return;
            }
            payload.append(key, typeof val === 'boolean' ? String(val) : String(val ?? ''));
        });
        newFiles.forEach((file) => {
            payload.append('id_documents', file);
        });
        if (isPatchMode) {
            if (removedAttachmentIds.length > 0) {
                payload.append('remove_attachment_ids', JSON.stringify(removedAttachmentIds));
            }
            if (clearLegacyId) {
                payload.append('clear_id_picture', 'true');
            }
        }

        setSubmitting(true);
        try {
            const res = isPatchMode && sourceRecord
                ? await api.patch(`/api/user/profile/household-members/${sourceRecord.id}/`, payload, {
                    headers: { 'Content-Type': 'multipart/form-data' },
                })
                : await api.post('/api/user/profile/household-members/', payload, {
                    headers: { 'Content-Type': 'multipart/form-data' },
                });
            onSuccess(res.data, actionKind);
        } catch (err: unknown) {
            setErrorMsg(extractApiError(err, 'Failed to submit household member details. Please review your inputs.'));
        } finally {
            setSubmitting(false);
        }
    };

    const inputClass =
        'w-full border border-gray-300 rounded-md p-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-green-500';
    const labelClass = 'block text-xs font-bold text-gray-600 uppercase tracking-wider mb-1';

    return (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
            <div className="bg-white rounded-xl shadow-2xl w-full max-w-4xl max-h-[90dvh] flex flex-col overflow-hidden">
                <div className="px-5 py-4 border-b border-gray-200 bg-gray-50 flex justify-between items-start gap-3">
                    <div>
                        <div className="flex flex-wrap items-center gap-2">
                            <h2 className="text-lg font-bold text-gray-900">
                                {isMemberUpdate
                                    ? isMemberUpdateResubmit
                                        ? 'Edit & Resubmit Household Member Update'
                                        : 'Request Household Member Update'
                                    : isDraftResubmit
                                    ? 'Edit & Resubmit Household Member'
                                    : 'Add Household / Family Member'}
                            </h2>
                            {sourceRecord?.formatted_id && (
                                <span className="px-2 py-0.5 rounded bg-gray-900 text-white text-xs font-bold tabular-nums">
                                    {sourceRecord.formatted_id}
                                </span>
                            )}
                        </div>
                        <p className="text-xs text-gray-600 mt-1">
                            {isMemberUpdate
                                ? 'Proposed updates enter the Barangay Admin Validation -> Punong Barangay Approval workflow. The live official RBI record remains active until approved.'
                                : 'Submitted records enter the Barangay Admin Validation -> Punong Barangay Approval workflow under your household without requiring a separate resident account.'}
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={submitting}
                        className="text-gray-400 hover:text-gray-600 font-bold text-xl px-2"
                        aria-label="Close modal"
                    >
                        &times;
                    </button>
                </div>

                <div className="flex-1 overflow-y-auto p-5 space-y-5 bg-white">
                    <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-3.5 text-xs text-emerald-950 flex flex-wrap items-center justify-between gap-2">
                        <div>
                            <span className="tabular-nums font-bold bg-emerald-700 text-white px-2 py-0.5 rounded mr-2">
                                {householdFormattedId}
                            </span>
                            <strong>{householdAddress}</strong>
                        </div>
                        <span className="inline-flex items-center justify-center text-center whitespace-nowrap shrink-0 px-2.5 py-0.5 rounded-full bg-white border border-emerald-200 font-semibold text-emerald-800">
                            Assigned Alley: {resolvedAlley}
                        </span>
                    </div>

                    {(isDraftResubmit || isMemberUpdateResubmit) && sourceRecord?.rejection_reason && (
                        <div className="bg-red-50 border border-red-200 rounded-lg p-3.5 text-xs text-red-900">
                            <strong className="uppercase tracking-wider block mb-0.5">Returned Reason:</strong>
                            <span>{sourceRecord.rejection_reason}</span>
                        </div>
                    )}

                    {errorMsg && (
                        <div className="bg-red-50 border border-red-300 text-red-800 rounded-lg p-3.5 text-xs sm:text-sm font-medium">
                            {errorMsg}
                        </div>
                    )}

                    <form id="household-member-form" onSubmit={handleSubmit} className="space-y-5">
                        <div>
                            <h3 className="text-xs font-bold text-gray-800 border-b border-gray-200 pb-1.5 mb-3 uppercase tracking-wider">
                                1. Personal Information &amp; Relationship
                            </h3>
                            <div className="grid grid-cols-1 md:grid-cols-4 gap-3.5">
                                <div>
                                    <label className={labelClass}>Relationship to Head *</label>
                                    <select
                                        name="relationship_to_head"
                                        value={formData.relationship_to_head}
                                        onChange={handleChange}
                                        required
                                        className={inputClass}
                                    >
                                        <option value="">-- Select Relationship --</option>
                                        {NON_HEAD_RELATIONSHIP_OPTIONS.map(opt => (
                                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                                        ))}
                                    </select>
                                </div>
                                <div>
                                    <label className={labelClass}>Inhabitant Type *</label>
                                    <select name="inhabitant_type" value={formData.inhabitant_type} onChange={handleChange} required className={inputClass}>
                                        {INHABITANT_TYPE_OPTIONS.map(opt => (
                                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                                        ))}
                                    </select>
                                </div>
                                <div>
                                    <label className={labelClass}>Residing Since (Optional)</label>
                                    <input
                                        type="date"
                                        name="residency_start_date"
                                        max={getLocalTodayIso()}
                                        value={formData.residency_start_date}
                                        onChange={handleChange}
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
                                                {eligiblePromo ? ` · Auto-promotes to Non-Migrant upon approval (>= ${migrantThresholdYears} yrs)` : ''}
                                            </p>
                                        );
                                    })()}
                                </div>
                                <div>
                                    <label className={labelClass}>Civil Status *</label>
                                    <select name="civil_status" value={formData.civil_status} onChange={handleChange} required className={inputClass}>
                                        {CIVIL_STATUS_OPTIONS.map(opt => (
                                            <option key={opt} value={opt} disabled={isUnder18 && opt !== 'Single'}>
                                                {opt}
                                            </option>
                                        ))}
                                    </select>
                                    {isUnder18 && (
                                        <p className="text-[11px] text-amber-700 mt-0.5">Minors under 18 remain Single.</p>
                                    )}
                                </div>
                                <div>
                                    <label className={labelClass}>Sex *</label>
                                    <select name="sex" value={formData.sex} onChange={handleChange} required className={inputClass}>
                                        {SEX_OPTIONS.map(opt => (
                                            <option key={opt} value={opt}>{opt}</option>
                                        ))}
                                    </select>
                                </div>

                                <div>
                                    <label className={labelClass}>Last Name *</label>
                                    <input type="text" name="last_name" value={formData.last_name} onChange={handleChange} required className={inputClass} />
                                </div>
                                <div>
                                    <label className={labelClass}>First Name *</label>
                                    <input type="text" name="first_name" value={formData.first_name} onChange={handleChange} required className={inputClass} />
                                </div>
                                <div>
                                    <label className={labelClass}>Middle Name</label>
                                    <input type="text" name="middle_name" value={formData.middle_name} onChange={handleChange} className={inputClass} />
                                </div>
                                <div>
                                    <label className={labelClass}>Suffix</label>
                                    <input type="text" name="suffix" value={formData.suffix} onChange={handleChange} placeholder="e.g. Jr, III" className={inputClass} />
                                </div>

                                <div className="md:col-span-2">
                                    <label className={labelClass}>Birth Date *</label>
                                    <input type="date" name="birth_date" max={getLocalTodayIso()} value={formData.birth_date} onChange={handleChange} required className={inputClass} />
                                </div>
                                <div className="md:col-span-2">
                                    <label className={labelClass}>Birth Place</label>
                                    <input type="text" name="birth_place" value={formData.birth_place} onChange={handleChange} className={inputClass} />
                                </div>
                                <div>
                                    <label className={labelClass}>Citizenship *</label>
                                    <input type="text" name="citizenship" value={formData.citizenship} onChange={handleChange} required className={inputClass} />
                                </div>
                                <div className="md:col-span-3 flex items-end pb-2">
                                    <label className={`flex items-center gap-2 ${isUnder18 ? 'cursor-not-allowed opacity-70' : 'cursor-pointer'}`}>
                                        <input
                                            type="checkbox"
                                            name="is_registered_voter"
                                            checked={formData.is_registered_voter}
                                            onChange={handleChange}
                                            disabled={isUnder18}
                                            className="w-4 h-4 text-green-600 rounded disabled:opacity-50"
                                        />
                                        <span className="text-sm font-medium text-gray-700">
                                            Registered Voter of Barangay San Gabriel
                                            {isUnder18 && <span className="text-xs text-gray-500 ml-1.5">(Must be 18+)</span>}
                                        </span>
                                    </label>
                                </div>
                            </div>
                        </div>

                        <div>
                            <h3 className="text-xs font-bold text-gray-800 border-b border-gray-200 pb-1.5 mb-3 uppercase tracking-wider">
                                2. Contact &amp; Socio-Economic Info
                            </h3>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                                <div>
                                    <label className={labelClass}>
                                        Contact Number {isAdultPhoneRequired ? '*' : '(Optional for Minors <18)'}
                                    </label>
                                    <PhoneCountryInput
                                        value={formData.contact_number}
                                        onChange={(nextVal) => {
                                            setErrorMsg(null);
                                            setFormData(prev => ({ ...prev, contact_number: nextVal }));
                                        }}
                                        required={isAdultPhoneRequired}
                                        inputClassName={inputClass}
                                        onClearError={() => setErrorMsg(null)}
                                    />
                                </div>
                                <div>
                                    <label className={labelClass}>Email Address (Optional)</label>
                                    <input type="email" name="email_address" value={formData.email_address} onChange={handleChange} className={inputClass} />
                                </div>
                                <div>
                                    <label className={labelClass}>Employment Status</label>
                                    <select name="employment_status" value={formData.employment_status} onChange={handleChange} className={inputClass}>
                                        {EMPLOYMENT_STATUS_OPTIONS.map(opt => (
                                            <option
                                                key={opt}
                                                value={opt}
                                                disabled={isUnder15 && (opt === 'Employed' || opt === 'Unemployed')}
                                            >
                                                {opt}
                                            </option>
                                        ))}
                                    </select>
                                    {isUnder15 && (
                                        <p className="text-[11px] text-amber-700 mt-0.5">Under 15 must remain Not in Labor Force.</p>
                                    )}
                                </div>
                                {formData.employment_status === 'Not in Labor Force' && (
                                    <div>
                                        <label className={labelClass}>Not in Labor Force Reason (Optional)</label>
                                        <select
                                            name="not_in_labor_force_reason"
                                            value={formData.not_in_labor_force_reason}
                                            onChange={handleChange}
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
                                        disabled={formData.employment_status === 'Unemployed'}
                                        placeholder={formData.employment_status === 'Unemployed' ? 'Not applicable (Unemployed)' : ''}
                                        className={`${inputClass} ${
                                            formData.employment_status === 'Unemployed'
                                                ? 'bg-gray-100 text-gray-500 cursor-not-allowed'
                                                : ''
                                        }`}
                                    />
                                </div>
                                <div className="md:col-span-2">
                                    <label className={labelClass}>Highest Educational Attainment</label>
                                    <input
                                        type="text"
                                        name="highest_education"
                                        value={formData.highest_education}
                                        onChange={handleChange}
                                        placeholder="e.g. Elementary, High School, College Graduate"
                                        className={inputClass}
                                    />
                                </div>
                                <div className="md:col-span-2">
                                    <label className={labelClass}>Household / Member Notes (Optional)</label>
                                    <input
                                        type="text"
                                        name="household_notes"
                                        value={formData.household_notes}
                                        onChange={handleChange}
                                        placeholder="e.g. Living status, school/guardian note"
                                        className={inputClass}
                                    />
                                </div>
                            </div>
                        </div>

                        <div>
                            <h3 className="text-xs font-bold text-gray-800 border-b border-gray-200 pb-1.5 mb-3 uppercase tracking-wider">
                                3. Family Background &amp; Sector Group
                            </h3>
                            <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5 mb-4">
                                <div>
                                    <label className={labelClass}>Mother&apos;s First Name</label>
                                    <input type="text" name="mothers_first_name" value={formData.mothers_first_name} onChange={handleChange} className={inputClass} />
                                </div>
                                <div>
                                    <label className={labelClass}>Mother&apos;s Middle Name</label>
                                    <input type="text" name="mothers_middle_name" value={formData.mothers_middle_name} onChange={handleChange} className={inputClass} />
                                </div>
                                <div>
                                    <label className={labelClass}>Mother&apos;s Last Name</label>
                                    <input type="text" name="mothers_last_name" value={formData.mothers_last_name} onChange={handleChange} className={inputClass} />
                                </div>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3 bg-gray-50 p-3.5 rounded-lg border border-gray-200">
                                {WELFARE_SECTOR_OPTIONS.map(([field, label]) => (
                                    <label key={field} className="flex items-center gap-2 cursor-pointer">
                                        <input
                                            type="checkbox"
                                            name={field}
                                            checked={Boolean(formData[field as keyof MemberFormState])}
                                            onChange={handleChange}
                                            className="w-4 h-4 text-green-600 rounded"
                                        />
                                        <span className="text-sm font-medium text-gray-700">{label}</span>
                                    </label>
                                ))}
                            </div>
                        </div>

                        <div>
                            <h3 className="text-xs font-bold text-gray-800 border-b border-gray-200 pb-1.5 mb-3 uppercase tracking-wider">
                                4. {isMemberUpdate && identityChanged
                                    ? 'Required Supporting Documents (Birth Certificate / Valid ID for Name, Birthdate, or Sex Change) *'
                                    : 'Optional Supporting Documents (Birth Certificate, School ID, or Valid ID — up to 5 files)'}
                            </h3>
                            {isMemberUpdate && identityChanged && (
                                <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                                    <strong>Supporting Document Required:</strong> Because you modified the member&apos;s legal name, birth date, or sex, attach at least one Valid ID or civil registry document before submitting.
                                </div>
                            )}
                            <ResidentAttachmentsUploader
                                existingAttachments={existingAttachments}
                                removedAttachmentIds={removedAttachmentIds}
                                legacyRemoved={clearLegacyId}
                                onToggleRemoveExisting={handleToggleRemoveExisting}
                                newFiles={newFiles}
                                onAddFiles={(files) => {
                                    setErrorMsg(null);
                                    setNewFiles((prev) => [...prev, ...files]);
                                }}
                                onRemoveNewFile={(idx) => {
                                    setNewFiles((prev) => prev.filter((_, i) => i !== idx));
                                }}
                                onValidationError={(msg) => setErrorMsg(msg)}
                                required={isMemberUpdate && identityChanged}
                                disabled={submitting}
                            />
                        </div>
                    </form>
                </div>

                <div className="px-5 py-3.5 border-t border-gray-200 bg-gray-50 flex justify-end gap-3 shrink-0">
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={submitting}
                        className="px-4 py-2 text-sm font-semibold text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-100 transition-colors"
                    >
                        Cancel
                    </button>
                    <button
                        type="submit"
                        form="household-member-form"
                        disabled={submitting}
                        className="px-5 py-2 text-sm font-bold text-white bg-green-600 hover:bg-green-700 rounded-lg transition-colors shadow-sm disabled:opacity-50"
                    >
                        {submitting
                            ? 'Submitting...'
                            : isMemberUpdate
                            ? isMemberUpdateResubmit
                                ? 'Resubmit Update Request'
                                : 'Submit Update Request'
                            : isDraftResubmit
                            ? 'Resubmit for Validation'
                            : 'Submit Family Member'}
                    </button>
                </div>
            </div>
        </div>
    );
}
