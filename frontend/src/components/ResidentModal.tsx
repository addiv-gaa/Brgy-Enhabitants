import React, { useMemo, useState } from 'react';
import ProtectedImage from './ProtectedImage';
import { useSettings } from './SettingsContext';
import {
    getHouseholdPrimaryAlley,
    householdMatchesAlley,
    mergeAlleyOptions,
    normalizeFormPurok,
} from '../utils/alleyHelpers';
import { PH_MOBILE_LENGTH, sanitizePhoneInput, validatePhMobile } from '../utils/phoneHelpers';
import {
    CIVIL_STATUS_OPTIONS,
    EMPLOYMENT_STATUS_OPTIONS,
    INHABITANT_TYPE_OPTIONS,
    RELATIONSHIP_OPTIONS,
    SEX_OPTIONS,
} from '../utils/residentOptions';
import { sortByLabelNaturally } from '../utils/sortHelpers';

export interface ResidentProperties {
    id?: number;
    formatted_id?: string | null;
    inhabitant_type: string;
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
    is_approved?: boolean;
    is_validated?: boolean;
    validated_by_username?: string | null;
    approved_by_username?: string | null;
    submitted_by_username?: string | null;
    linked_username?: string | null;
    pending_user_username?: string | null;
    request_status?: string;
    approval_type?: string;
    rejection_reason?: string | null;
    id_picture?: string | null;
    pending_id_picture?: string | null;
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
    onClose: () => void;
    onSave: (data: Partial<ResidentProperties>) => void;
}

const DEFAULT_FORM_STATE: ResidentProperties = {
    inhabitant_type: 'NON-MIGRANT',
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
};

const REQUEST_TYPE_LABELS: Record<string, string> = {
    NEW: 'New Registration',
    CLAIM: 'Account Claim',
    UPDATE: 'Profile Update Request',
    IMPORT: 'Excel Import',
};

const PENDING_FIELD_LABELS: Record<string, string> = {
    inhabitant_type: 'Inhabitant Type',
    civil_status: 'Civil Status',
    occupation: 'Occupation',
    employment_status: 'Employment Status',
    highest_education: 'Highest Education',
    contact_number: 'Contact Number',
    email_address: 'Email Address',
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

export default function ResidentModal({ mode, resident, households, onClose, onSave }: ModalProps) {
    const { activeAlleyNames } = useSettings();
    const [formData, setFormData] = useState<ResidentProperties>(() =>
        resident
            ? { ...DEFAULT_FORM_STATE, ...resident, purok: normalizeFormPurok(resident.purok) }
            : DEFAULT_FORM_STATE
    );
    const [phoneError, setPhoneError] = useState<string | null>(null);
    const isViewOnly = mode === 'view';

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
            const nextValue = name === 'contact_number' ? sanitizePhoneInput(value) : value;
            if (name === 'contact_number') {
                setPhoneError(null);
            }
            setFormData((prev) => {
                const newData: ResidentProperties = {
                    ...prev,
                    [name]: name === 'household' ? (nextValue ? Number(nextValue) : null) : nextValue,
                };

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
                if (name === 'birth_date' && nextValue) {
                    const today = new Date();
                    const birthDate = new Date(nextValue);
                    let age = today.getFullYear() - birthDate.getFullYear();
                    const m = today.getMonth() - birthDate.getMonth();
                    if (m < 0 || (m === 0 && today.getDate() < birthDate.getDate())) {
                        age--;
                    }
                    newData.is_senior_citizen = age >= 60;
                }

                return newData;
            });
        }
    };

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        const phoneChanged = !resident || formData.contact_number !== (resident.contact_number || '');
        if (phoneChanged) {
            const err = validatePhMobile(formData.contact_number, false);
            if (err) {
                setPhoneError(err);
                return;
            }
        }
        setPhoneError(null);
        onSave(formData);
    };

    const displayPk = resident?.formatted_id || (resident?.id ? `RES-${String(resident.id).padStart(5, '0')}` : null);
    const reqType = resident?.approval_type && resident.approval_type !== 'NONE' ? resident.approval_type : null;
    const pendingUpdates = resident?.pending_updates || {};
    const hasPendingUpdates = Boolean(reqType && ['CLAIM', 'UPDATE'].includes(reqType) && Object.keys(pendingUpdates).length > 0);
    const previewIdImage = resident?.pending_id_picture || resident?.id_picture;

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
                    <div>
                        <div className="flex flex-wrap items-center gap-2">
                            <h2 className="text-lg sm:text-xl font-bold text-gray-800">
                                {mode === 'edit' ? 'Edit Resident Profile' : 'Resident Details'}
                            </h2>
                            {displayPk && (
                                <span className="px-2.5 py-0.5 rounded-md bg-gray-900 text-white text-xs font-bold font-mono">
                                    {displayPk}
                                </span>
                            )}
                            {reqType && (
                                <span className="px-2.5 py-0.5 rounded-full bg-indigo-100 text-indigo-800 text-xs font-bold border border-indigo-200">
                                    {REQUEST_TYPE_LABELS[reqType] || reqType}
                                </span>
                            )}
                        </div>
                        {resident && (
                            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600 mt-1.5">
                                <span>
                                    Account: <strong>{resident.linked_username ? `@${resident.linked_username}` : resident.pending_user_username ? `@${resident.pending_user_username} (Claiming)` : 'Unlinked Census'}</strong>
                                </span>
                                <span>
                                    Validated By: <strong>{resident.validated_by_username || 'Pending'}</strong>
                                </span>
                                <span>
                                    Approved By: <strong>{resident.approved_by_username || 'Pending'}</strong>
                                </span>
                            </div>
                        )}
                    </div>
                    <button onClick={onClose} className="text-gray-400 hover:text-gray-600 font-bold text-xl px-2">&times;</button>
                </div>

                <div className="flex-1 overflow-y-auto p-4 sm:p-6 bg-white">
                    {(reqType || previewIdImage) && (
                        <div className="mb-6 bg-indigo-50/80 border border-indigo-200 rounded-xl p-4 space-y-4">
                            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-start">
                                <div className="md:col-span-2">
                                    <h3 className="text-xs font-bold text-indigo-900 uppercase tracking-wider mb-2">
                                        {reqType === 'CLAIM'
                                            ? `Submitted Account Claim Details (Applicant: @${resident?.pending_user_username || 'resident'})`
                                            : reqType === 'UPDATE'
                                            ? 'Proposed Profile Update Changes'
                                            : reqType === 'NEW'
                                            ? 'New Resident Self-Registration Verification'
                                            : 'Uploaded Valid ID / Proof of Residency'}
                                    </h3>
                                    {hasPendingUpdates ? (
                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                                            {Object.entries(pendingUpdates).map(([key, val]) => {
                                                if (val === '' || val === null || val === undefined) return null;
                                                const label = PENDING_FIELD_LABELS[key] || key.replace(/_/g, ' ');
                                                return (
                                                    <div key={key} className="bg-white rounded-md p-2 border border-indigo-100 flex justify-between gap-2">
                                                        <span className="font-bold text-gray-600 capitalize">{label}:</span>
                                                        <span className="font-semibold text-indigo-900 text-right">{formatPendingValue(key, val)}</span>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    ) : (
                                        <p className="text-xs text-indigo-800">
                                            Verify the attached Valid ID / Proof of Residency against the resident information below before validating or approving.
                                        </p>
                                    )}
                                </div>

                                <div className="md:col-span-1 bg-white p-3 rounded-lg border border-indigo-100">
                                    <span className="block text-[11px] font-bold text-indigo-900 uppercase tracking-wider mb-2">
                                        Valid ID / Proof of Residency
                                    </span>
                                    <ProtectedImage
                                        src={previewIdImage}
                                        alt="Resident Valid ID"
                                        className="w-full max-h-48 object-contain rounded-md border border-gray-200 bg-gray-50"
                                    />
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
                                <input type="text" name="birth_place" value={formData.birth_place} onChange={handleChange} disabled={isViewOnly} className={inputClass} />
                            </div>
                            <div className="md:col-span-2">
                                <label className={labelClass}>Birth Date *</label>
                                <input type="date" name="birth_date" value={formData.birth_date} onChange={handleChange} required disabled={isViewOnly} className={inputClass} />
                            </div>
                            <div className="md:col-span-4 flex items-center pt-2">
                                <label className="flex items-center gap-2 cursor-pointer">
                                    <input type="checkbox" name="is_registered_voter" checked={formData.is_registered_voter} onChange={handleChange} disabled={isViewOnly} className="w-4 h-4 text-blue-600 rounded" />
                                    <span className="text-sm font-medium text-gray-700">Registered Voter</span>
                                </label>
                            </div>
                        </div>

                        <h3 className={sectionHeaderClass}>Contact &amp; Demographics</h3>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div>
                                <label className={labelClass}>Contact Number</label>
                                <input
                                    type="tel"
                                    name="contact_number"
                                    value={formData.contact_number}
                                    onChange={handleChange}
                                    disabled={isViewOnly}
                                    inputMode="numeric"
                                    minLength={!isViewOnly && (!resident || formData.contact_number !== (resident.contact_number || '')) && formData.contact_number ? PH_MOBILE_LENGTH : undefined}
                                    maxLength={PH_MOBILE_LENGTH}
                                    pattern={!isViewOnly && (!resident || formData.contact_number !== (resident.contact_number || '')) && formData.contact_number ? '09[0-9]{9}' : undefined}
                                    placeholder="09171234567"
                                    title="Enter an 11-digit mobile number starting with 09 (e.g., 09171234567)"
                                    className={inputClass}
                                />
                                {phoneError && <p className="text-xs text-red-600 mt-1">{phoneError}</p>}
                            </div>
                            <div>
                                <label className={labelClass}>Email Address</label>
                                <input type="email" name="email_address" value={formData.email_address} onChange={handleChange} disabled={isViewOnly} className={inputClass} />
                            </div>
                            <div>
                                <label className={labelClass}>Occupation / Profession</label>
                                <input type="text" name="occupation" value={formData.occupation} onChange={handleChange} disabled={isViewOnly} className={inputClass} />
                            </div>
                            <div>
                                <label className={labelClass}>Employment Status</label>
                                <select name="employment_status" value={formData.employment_status} onChange={handleChange} disabled={isViewOnly} className={inputClass}>
                                    {EMPLOYMENT_STATUS_OPTIONS.map(opt => (
                                        <option key={opt} value={opt}>{opt}</option>
                                    ))}
                                </select>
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
                                <input type="text" name="mothers_first_name" value={formData.mothers_first_name} onChange={handleChange} disabled={isViewOnly} className={inputClass} />
                            </div>
                            <div>
                                <label className={labelClass}>Mother&apos;s Middle Name</label>
                                <input type="text" name="mothers_middle_name" value={formData.mothers_middle_name} onChange={handleChange} disabled={isViewOnly} className={inputClass} />
                            </div>
                            <div>
                                <label className={labelClass}>Mother&apos;s Last/Maiden Name</label>
                                <input type="text" name="mothers_last_name" value={formData.mothers_last_name} onChange={handleChange} disabled={isViewOnly} className={inputClass} />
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
                            <label className="flex items-center gap-2 cursor-pointer">
                                <input type="checkbox" name="is_4ps_beneficiary" checked={formData.is_4ps_beneficiary} onChange={handleChange} disabled={isViewOnly} className="w-4 h-4 text-green-600 rounded" />
                                <span className="text-sm font-medium text-gray-700">4Ps Beneficiary</span>
                            </label>
                            <label className="flex items-center gap-2 cursor-pointer">
                                <input type="checkbox" name="is_senior_citizen" checked={formData.is_senior_citizen} onChange={handleChange} disabled={isViewOnly} className="w-4 h-4 text-green-600 rounded" />
                                <span className="text-sm font-medium text-gray-700">Senior Citizen</span>
                            </label>
                            <label className="flex items-center gap-2 cursor-pointer">
                                <input type="checkbox" name="is_pwd" checked={formData.is_pwd} onChange={handleChange} disabled={isViewOnly} className="w-4 h-4 text-green-600 rounded" />
                                <span className="text-sm font-medium text-gray-700">PWD</span>
                            </label>
                            <label className="flex items-center gap-2 cursor-pointer">
                                <input type="checkbox" name="is_solo_parent" checked={formData.is_solo_parent} onChange={handleChange} disabled={isViewOnly} className="w-4 h-4 text-green-600 rounded" />
                                <span className="text-sm font-medium text-gray-700">Solo Parent</span>
                            </label>
                            <label className="flex items-center gap-2 cursor-pointer">
                                <input type="checkbox" name="is_indigenous" checked={formData.is_indigenous} onChange={handleChange} disabled={isViewOnly} className="w-4 h-4 text-green-600 rounded" />
                                <span className="text-sm font-medium text-gray-700">Indigenous Person</span>
                            </label>
                            <label className="flex items-center gap-2 cursor-pointer">
                                <input type="checkbox" name="is_ofw" checked={formData.is_ofw} onChange={handleChange} disabled={isViewOnly} className="w-4 h-4 text-green-600 rounded" />
                                <span className="text-sm font-medium text-gray-700">OFW</span>
                            </label>
                            <label className="flex items-center gap-2 cursor-pointer">
                                <input type="checkbox" name="is_out_of_school" checked={formData.is_out_of_school} onChange={handleChange} disabled={isViewOnly} className="w-4 h-4 text-green-600 rounded" />
                                <span className="text-sm font-medium text-gray-700">Out of School (OSY/OSC)</span>
                            </label>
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
