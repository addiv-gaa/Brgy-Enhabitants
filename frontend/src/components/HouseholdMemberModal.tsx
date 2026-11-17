import React, { useEffect, useState } from 'react';
import api from '../api';
import PhoneCountryInput from './PhoneCountryInput';
import ProtectedImage from './ProtectedImage';
import { extractApiError } from '../utils/errorHelpers';
import { validateContactNumber } from '../utils/phoneHelpers';
import {
    CIVIL_STATUS_OPTIONS,
    EMPLOYMENT_STATUS_OPTIONS,
    ID_FILE_ACCEPT,
    INHABITANT_TYPE_OPTIONS,
    RELATIONSHIP_OPTIONS,
    SEX_OPTIONS,
    WELFARE_SECTOR_OPTIONS,
    computeIsSeniorCitizen,
    validateUploadedIdFile,
} from '../utils/residentOptions';

export interface HouseholdMemberSubmission {
    id: number;
    formatted_id?: string | null;
    inhabitant_type?: string;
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
    highest_education?: string;
    mothers_first_name?: string;
    mothers_middle_name?: string;
    mothers_last_name?: string;
    household?: number | null;
    relationship_to_head: string;
    household_notes?: string;
    id_picture?: string | null;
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
    onClose: () => void;
    onSuccess: (updatedProfile: unknown, isResubmit: boolean) => void;
}

interface MemberFormState {
    inhabitant_type: string;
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
    onClose,
    onSuccess,
}: HouseholdMemberModalProps) {
    const isResubmit = Boolean(initialSubmission?.id);
    const resolvedAlley = normalizeResolvedAlley(householdPurok, headPurok);

    const [formData, setFormData] = useState<MemberFormState>(() => buildInitialMemberForm(initialSubmission));
    const [idFile, setIdFile] = useState<File | null>(null);
    const [idPreviewUrl, setIdPreviewUrl] = useState<string | null>(null);
    const [clearExistingId, setClearExistingId] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);

    useEffect(() => {
        return () => {
            if (idPreviewUrl && idPreviewUrl.startsWith('blob:')) {
                URL.revokeObjectURL(idPreviewUrl);
            }
        };
    }, [idPreviewUrl]);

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
            if (name === 'employment_status' && value === 'Unemployed') {
                next.occupation = '';
            }
            if (name === 'birth_date') {
                next.is_senior_citizen = computeIsSeniorCitizen(value);
            }
            return next;
        });
    };

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const validationErr = validateUploadedIdFile(file);
        if (validationErr) {
            setErrorMsg(validationErr);
            e.target.value = '';
            return;
        }
        setErrorMsg(null);
        setClearExistingId(false);
        if (idPreviewUrl && idPreviewUrl.startsWith('blob:')) {
            URL.revokeObjectURL(idPreviewUrl);
        }
        setIdFile(file);
        setIdPreviewUrl(URL.createObjectURL(file));
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setErrorMsg(null);

        if (!formData.first_name.trim() || !formData.last_name.trim() || !formData.birth_date) {
            setErrorMsg('First Name, Last Name, and Birth Date are required.');
            return;
        }
        if (!formData.relationship_to_head) {
            setErrorMsg('Please select a Relationship to Head of Household.');
            return;
        }
        if (formData.contact_number) {
            const phoneErr = validateContactNumber(formData.contact_number, false);
            if (phoneErr) {
                setErrorMsg(phoneErr);
                return;
            }
        }

        const payload = new FormData();
        Object.entries(formData).forEach(([key, val]) => {
            if (key === 'occupation' && formData.employment_status === 'Unemployed') {
                payload.append(key, '');
                return;
            }
            payload.append(key, typeof val === 'boolean' ? String(val) : String(val ?? ''));
        });
        if (idFile) {
            payload.append('id_picture', idFile);
        } else if (isResubmit && clearExistingId) {
            payload.append('clear_id_picture', 'true');
        }

        setSubmitting(true);
        try {
            const res = isResubmit && initialSubmission
                ? await api.patch(`/api/user/profile/household-members/${initialSubmission.id}/`, payload, {
                    headers: { 'Content-Type': 'multipart/form-data' },
                })
                : await api.post('/api/user/profile/household-members/', payload, {
                    headers: { 'Content-Type': 'multipart/form-data' },
                });
            onSuccess(res.data, isResubmit);
        } catch (err: unknown) {
            setErrorMsg(extractApiError(err, 'Failed to submit household member details. Please review your inputs.'));
        } finally {
            setSubmitting(false);
        }
    };

    const existingImageSrc = !clearExistingId ? initialSubmission?.id_picture : null;
    const previewToShow = idPreviewUrl || existingImageSrc || null;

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
                                {isResubmit ? 'Edit & Resubmit Household Member' : 'Add Household / Family Member'}
                            </h2>
                            {initialSubmission?.formatted_id && (
                                <span className="px-2 py-0.5 rounded bg-gray-900 text-white text-xs font-bold font-mono">
                                    {initialSubmission.formatted_id}
                                </span>
                            )}
                        </div>
                        <p className="text-xs text-gray-600 mt-1">
                            Submitted records enter the Barangay Admin Validation &rarr; Punong Barangay Approval workflow under your household without requiring a separate resident account.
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
                            <span className="font-mono font-bold bg-emerald-700 text-white px-2 py-0.5 rounded mr-2">
                                {householdFormattedId}
                            </span>
                            <strong>{householdAddress}</strong>
                        </div>
                        <span className="px-2.5 py-0.5 rounded-full bg-white border border-emerald-200 font-semibold text-emerald-800">
                            Assigned Alley: {resolvedAlley}
                        </span>
                    </div>

                    {isResubmit && initialSubmission?.rejection_reason && (
                        <div className="bg-red-50 border border-red-200 rounded-lg p-3.5 text-xs text-red-900">
                            <strong className="uppercase tracking-wider block mb-0.5">Returned Reason:</strong>
                            <span>{initialSubmission.rejection_reason}</span>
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
                                    <label className={labelClass}>Civil Status *</label>
                                    <select name="civil_status" value={formData.civil_status} onChange={handleChange} required className={inputClass}>
                                        {CIVIL_STATUS_OPTIONS.map(opt => (
                                            <option key={opt} value={opt}>{opt}</option>
                                        ))}
                                    </select>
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
                                    <input type="date" name="birth_date" value={formData.birth_date} onChange={handleChange} required className={inputClass} />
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
                                    <label className="flex items-center gap-2 cursor-pointer">
                                        <input
                                            type="checkbox"
                                            name="is_registered_voter"
                                            checked={formData.is_registered_voter}
                                            onChange={handleChange}
                                            className="w-4 h-4 text-green-600 rounded"
                                        />
                                        <span className="text-sm font-medium text-gray-700">Registered Voter of Barangay San Gabriel</span>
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
                                    <label className={labelClass}>Contact Number (Optional)</label>
                                    <PhoneCountryInput
                                        value={formData.contact_number}
                                        onChange={(nextVal) => {
                                            setErrorMsg(null);
                                            setFormData(prev => ({ ...prev, contact_number: nextVal }));
                                        }}
                                        required={false}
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
                                            <option key={opt} value={opt}>{opt}</option>
                                        ))}
                                    </select>
                                </div>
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
                                4. Optional ID / Proof (Birth Certificate, School ID, or Valid ID)
                            </h3>
                            <div className="space-y-3">
                                <div className="flex flex-wrap items-center gap-3">
                                    <input
                                        type="file"
                                        accept={ID_FILE_ACCEPT}
                                        onChange={handleFileChange}
                                        className="block text-sm text-gray-600 file:mr-4 file:py-2 file:px-4 file:rounded-lg file:border-0 file:text-xs file:font-bold file:bg-green-50 file:text-green-700 hover:file:bg-green-100 cursor-pointer"
                                    />
                                    {isResubmit && existingImageSrc && !idFile && (
                                        <button
                                            type="button"
                                            onClick={() => setClearExistingId(true)}
                                            className="text-xs font-semibold text-red-600 hover:text-red-800 px-2.5 py-1 rounded border border-red-200 hover:bg-red-50 transition-colors"
                                        >
                                            Remove Existing ID Image
                                        </button>
                                    )}
                                </div>
                                <p className="text-xs text-gray-500">
                                    Optional (recommended for adult members). JPG, JPEG, PNG, or WEBP up to 10 MB.
                                </p>
                                {previewToShow && (
                                    <div className="max-w-sm">
                                        <ProtectedImage src={previewToShow} alt="Member ID Preview" />
                                    </div>
                                )}
                            </div>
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
                            : isResubmit
                            ? 'Resubmit for Validation'
                            : 'Submit Family Member'}
                    </button>
                </div>
            </div>
        </div>
    );
}
