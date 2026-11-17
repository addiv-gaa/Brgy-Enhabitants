import React, { useEffect, useMemo, useRef, useState } from 'react';
import api from '../api';
import DialogModal, { type DialogModalProps } from '../components/DialogModal';
import HouseholdMemberModal, { type HouseholdMemberSubmission } from '../components/HouseholdMemberModal';
import PhoneCountryInput from '../components/PhoneCountryInput';
import ProtectedImage from '../components/ProtectedImage';
import { useSettings } from '../components/SettingsContext';
import {
    getHouseholdPrimaryAlley,
    householdMatchesAlley,
    mergeAlleyOptions,
    normalizeFormPurok,
} from '../utils/alleyHelpers';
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
import { sortByLabelNaturally } from '../utils/sortHelpers';

interface HouseholdOption {
    id: number;
    formatted_id: string;
    address: string;
    purok?: string;
    primary_alley?: string;
    alleys?: string[];
    alley_summary?: string;
    member_count?: number;
}

interface HouseholdMember {
    id: number;
    formatted_id: string;
    first_name: string;
    middle_name?: string;
    last_name: string;
    suffix?: string;
    sex: string;
    civil_status: string;
    relationship_to_head: string;
}

interface HouseholdDetails {
    id: number;
    formatted_id: string;
    address: string;
    purok?: string;
    housing_status?: string;
    dwelling_type?: string;
    head_of_household: string;
    member_count: number;
    residents: HouseholdMember[];
}

interface UserProfileResponse {
    id?: number;
    formatted_id?: string | null;
    approval_status: 'UNLINKED' | 'PENDING_VALIDATION' | 'PENDING_APPROVAL' | 'REJECTED' | 'APPROVED';
    is_verified_resident?: boolean;
    is_approved?: boolean;
    is_validated?: boolean;
    request_status?: string;
    approval_type?: string;
    link_mode?: string | null;
    validated_by_username?: string | null;
    request_validated_by_username?: string | null;
    approved_by_username?: string | null;
    rejection_reason?: string | null;
    pending_updates?: Record<string, unknown>;
    id_picture?: string | null;
    pending_id_picture?: string | null;
    household_details?: HouseholdDetails | null;
    household_member_submissions?: HouseholdMemberSubmission[];
    available_households?: HouseholdOption[];
    available_alleys?: string[];

    inhabitant_type?: string;
    first_name?: string;
    middle_name?: string;
    last_name?: string;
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
    relationship_to_head?: string;
    household_notes?: string;
    is_4ps_beneficiary?: boolean;
    is_senior_citizen?: boolean;
    is_pwd?: boolean;
    is_solo_parent?: boolean;
    is_indigenous?: boolean;
    is_ofw?: boolean;
    is_out_of_school?: boolean;
}

interface FormState {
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
    purok: string;
    occupation: string;
    employment_status: string;
    highest_education: string;
    mothers_first_name: string;
    mothers_middle_name: string;
    mothers_last_name: string;
    household: string;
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

const DEFAULT_FORM: FormState = {
    inhabitant_type: 'NON-MIGRANT',
    first_name: '',
    middle_name: '',
    last_name: '',
    suffix: '',
    birth_date: '',
    birth_place: '',
    sex: 'Male',
    civil_status: 'Single',
    citizenship: 'Filipino',
    is_registered_voter: false,
    contact_number: '',
    email_address: '',
    purok: '',
    occupation: '',
    employment_status: 'Not in Labor Force',
    highest_education: '',
    mothers_first_name: '',
    mothers_middle_name: '',
    mothers_last_name: '',
    household: '',
    relationship_to_head: 'Head',
    household_notes: '',
    is_4ps_beneficiary: false,
    is_senior_citizen: false,
    is_pwd: false,
    is_solo_parent: false,
    is_indigenous: false,
    is_ofw: false,
    is_out_of_school: false,
};

function profileToForm(p: UserProfileResponse): FormState {
    return {
        inhabitant_type: p.inhabitant_type || 'NON-MIGRANT',
        first_name: p.first_name || '',
        middle_name: p.middle_name || '',
        last_name: p.last_name || '',
        suffix: p.suffix || '',
        birth_date: p.birth_date || '',
        birth_place: p.birth_place || '',
        sex: p.sex || 'Male',
        civil_status: p.civil_status || 'Single',
        citizenship: p.citizenship || 'Filipino',
        is_registered_voter: Boolean(p.is_registered_voter),
        contact_number: p.contact_number || '',
        email_address: p.email_address || '',
        purok: normalizeFormPurok(p.purok),
        occupation: (p.employment_status || 'Not in Labor Force') === 'Unemployed' ? '' : (p.occupation || ''),
        employment_status: p.employment_status || 'Not in Labor Force',
        highest_education: p.highest_education || '',
        mothers_first_name: p.mothers_first_name || '',
        mothers_middle_name: p.mothers_middle_name || '',
        mothers_last_name: p.mothers_last_name || '',
        household: p.household ? String(p.household) : '',
        relationship_to_head: p.relationship_to_head || 'Head',
        household_notes: p.household_notes || '',
        is_4ps_beneficiary: Boolean(p.is_4ps_beneficiary),
        is_senior_citizen: Boolean(p.is_senior_citizen),
        is_pwd: Boolean(p.is_pwd),
        is_solo_parent: Boolean(p.is_solo_parent),
        is_indigenous: Boolean(p.is_indigenous),
        is_ofw: Boolean(p.is_ofw),
        is_out_of_school: Boolean(p.is_out_of_school),
    };
}

export default function Profile() {
    const [profile, setProfile] = useState<UserProfileResponse | null>(null);
    const [loading, setLoading] = useState(true);
    const [submitting, setSubmitting] = useState(false);

    // Registration / Update Form State
    const [formData, setFormData] = useState<FormState>(DEFAULT_FORM);
    const [householdFilter, setHouseholdFilter] = useState('');
    const [householdDropdownOpen, setHouseholdDropdownOpen] = useState(false);
    const householdBoxRef = useRef<HTMLDivElement | null>(null);
    const [idFile, setIdFile] = useState<File | null>(null);
    const [idPreviewUrl, setIdPreviewUrl] = useState<string | null>(null);

    // Verified Resident View State
    const [verifiedTab, setVerifiedTab] = useState<'profile' | 'household'>('profile');
    const [isEditingUpdate, setIsEditingUpdate] = useState(false);
    const [contactNumber, setContactNumber] = useState('');
    const [emailAddress, setEmailAddress] = useState('');
    const [isMemberModalOpen, setIsMemberModalOpen] = useState(false);
    const [editingMemberSubmission, setEditingMemberSubmission] = useState<HouseholdMemberSubmission | null>(null);

    // Unified In-App Modal State
    const [dialog, setDialog] = useState<Omit<DialogModalProps, 'onClose'>>({
        isOpen: false,
        variant: 'confirm',
        title: '',
        message: '',
    });

    const closeDialog = () => setDialog(prev => ({ ...prev, isOpen: false, loading: false }));

    useEffect(() => {
        let cancelled = false;
        const loadProfile = async () => {
            try {
                const res = await api.get('/api/user/profile/');
                if (cancelled) return;
                const data: UserProfileResponse = res.data;
                setProfile(data);
                setContactNumber(data.contact_number || '');
                setEmailAddress(data.email_address || '');
                if (data.first_name || data.purok) {
                    setFormData(profileToForm(data));
                } else {
                    setFormData(DEFAULT_FORM);
                }
            } catch (err: unknown) {
                if (cancelled) return;
                setDialog({
                    isOpen: true,
                    variant: 'error',
                    title: 'Unable to Load Profile',
                    message: extractApiError(err, 'Failed to fetch your resident profile details.'),
                });
            } finally {
                if (!cancelled) {
                    setLoading(false);
                }
            }
        };
        loadProfile();
        return () => {
            cancelled = true;
        };
    }, []);

    useEffect(() => {
        return () => {
            if (idPreviewUrl && idPreviewUrl.startsWith('blob:')) {
                URL.revokeObjectURL(idPreviewUrl);
            }
        };
    }, [idPreviewUrl]);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (householdBoxRef.current && !householdBoxRef.current.contains(event.target as Node)) {
                setHouseholdDropdownOpen(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    const { activeAlleyNames } = useSettings();

    const alleyOptions = useMemo(
        () => mergeAlleyOptions(
            activeAlleyNames,
            [...(profile?.available_alleys || []), formData.purok]
        ),
        [activeAlleyNames, profile?.available_alleys, formData.purok]
    );

    const sortedAvailableHouseholds = useMemo(() => {
        const list = profile?.available_households || [];
        return sortByLabelNaturally(list, h => `${h.address} ${h.formatted_id}`);
    }, [profile?.available_households]);

    const householdsInSelectedAlley = useMemo(() => {
        const activeAlley = normalizeFormPurok(formData.purok);
        if (!activeAlley) return sortedAvailableHouseholds;
        return sortedAvailableHouseholds.filter(h => householdMatchesAlley(h, activeAlley));
    }, [sortedAvailableHouseholds, formData.purok]);

    const filteredHouseholds = useMemo(() => {
        const q = householdFilter.trim().toLowerCase();
        if (!q) return householdsInSelectedAlley;
        const tokens = q.split(/\s+/).filter(Boolean);
        return householdsInSelectedAlley.filter(h => {
            const combined = `${h.formatted_id} ${h.purok || ''} ${h.alley_summary || ''} ${(h.alleys || []).join(' ')} ${h.address}`.toLowerCase();
            return tokens.every(token => combined.includes(token));
        });
    }, [householdsInSelectedAlley, householdFilter]);

    const selectedHouseholdObj = useMemo(() => {
        if (!formData.household) return null;
        return sortedAvailableHouseholds.find(h => String(h.id) === String(formData.household)) || null;
    }, [sortedAvailableHouseholds, formData.household]);

    const handleFieldChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
        const { name, value, type } = e.target;
        if (type === 'checkbox') {
            const checked = (e.target as HTMLInputElement).checked;
            setFormData(prev => ({ ...prev, [name]: checked }));
            return;
        }
        const nextValue = value;
        setFormData(prev => {
            const next = { ...prev, [name]: nextValue };
            if (name === 'employment_status' && nextValue === 'Unemployed') {
                next.occupation = '';
            }
            if (name === 'purok') {
                const normalizedAlley = normalizeFormPurok(nextValue);
                next.purok = normalizedAlley;
                if (normalizedAlley && prev.household) {
                    const currentHh = sortedAvailableHouseholds.find(h => String(h.id) === String(prev.household));
                    if (currentHh && !householdMatchesAlley(currentHh, normalizedAlley)) {
                        next.household = '';
                    }
                }
            }
            if (name === 'birth_date') {
                next.is_senior_citizen = computeIsSeniorCitizen(nextValue);
            }
            return next;
        });
    };

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const fileError = validateUploadedIdFile(file);
        if (fileError) {
            setDialog({
                isOpen: true,
                variant: 'error',
                title: 'Invalid File',
                message: fileError,
            });
            e.target.value = '';
            return;
        }
        if (idPreviewUrl && idPreviewUrl.startsWith('blob:')) {
            URL.revokeObjectURL(idPreviewUrl);
        }
        setIdFile(file);
        setIdPreviewUrl(URL.createObjectURL(file));
    };

    const buildFormDataPayload = (isUpdateRequest: boolean): FormData => {
        const payload = new FormData();
        Object.entries(formData).forEach(([key, val]) => {
            if (isUpdateRequest && ['first_name', 'middle_name', 'last_name', 'suffix', 'birth_date', 'sex'].includes(key)) {
                return;
            }
            if (key === 'occupation' && formData.employment_status === 'Unemployed') {
                payload.append(key, '');
                return;
            }
            payload.append(key, typeof val === 'boolean' ? String(val) : String(val ?? ''));
        });
        if (isUpdateRequest) {
            payload.append('request_update', 'true');
        }
        if (idFile) {
            payload.append('id_picture', idFile);
        }
        return payload;
    };

    const executeInitialOrClaimSubmit = async () => {
        setSubmitting(true);
        setDialog(prev => ({ ...prev, loading: true }));
        try {
            const payload = buildFormDataPayload(false);
            const res = await api.post('/api/user/profile/', payload, {
                headers: { 'Content-Type': 'multipart/form-data' },
            });
            setProfile(res.data);
            setIdFile(null);
            setIdPreviewUrl(null);
            const isClaim = res.data?.approval_type === 'CLAIM';
            setDialog({
                isOpen: true,
                variant: 'success',
                title: isClaim ? 'Account Claim Submitted!' : 'Registration Submitted!',
                message: isClaim
                    ? `Your details matched existing census record ${res.data.formatted_id}. Your account claim request has been sent to the Barangay Admin's Validation Queue without creating a duplicate record.`
                    : `Your Resident RBI registration (${res.data.formatted_id}) has been submitted to the Barangay Admin's Validation Queue, after which it will be endorsed to the Punong Barangay for final approval.`,
            });
        } catch (err: unknown) {
            setDialog({
                isOpen: true,
                variant: 'error',
                title: 'Submission Failed',
                message: extractApiError(err, 'Could not submit your resident profile. Please review your details and try again.'),
            });
        } finally {
            setSubmitting(false);
        }
    };

    const handleSubmitRegistration = (e: React.FormEvent) => {
        e.preventDefault();
        const phoneError = validateContactNumber(formData.contact_number, true);
        if (phoneError) {
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Invalid Contact Number',
                message: phoneError,
            });
            return;
        }
        const hasExistingId = Boolean(profile?.id_picture || profile?.pending_id_picture);
        if (!idFile && !hasExistingId) {
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Valid ID Required',
                message: 'Please upload a photo of your Valid ID or Proof of Residency before submitting your registration.',
            });
            return;
        }
        setDialog({
            isOpen: true,
            variant: 'confirm',
            title: 'Submit Resident Profile?',
            message: (
                <span>
                    Please confirm that your Full Name (<strong>{formData.first_name} {formData.last_name}</strong>), Birthdate (<strong>{formData.birth_date}</strong>), and uploaded Valid ID are accurate. Your submission will be reviewed by the Barangay Admin and Punong Barangay.
                </span>
            ),
            confirmText: 'Yes, Submit for Validation',
            onConfirm: executeInitialOrClaimSubmit,
        });
    };

    const executeProfileUpdateRequest = async () => {
        setSubmitting(true);
        setDialog(prev => ({ ...prev, loading: true }));
        try {
            const payload = buildFormDataPayload(true);
            const res = await api.patch('/api/user/profile/', payload, {
                headers: { 'Content-Type': 'multipart/form-data' },
            });
            setProfile(res.data);
            setIsEditingUpdate(false);
            setIdFile(null);
            setIdPreviewUrl(null);
            setDialog({
                isOpen: true,
                variant: 'success',
                title: 'Update Request Submitted',
                message: `Your profile update request for ${res.data.formatted_id} has been sent to the Barangay Admin's Validation Queue. Your live record remains active while changes are reviewed.`,
            });
        } catch (err: unknown) {
            setDialog({
                isOpen: true,
                variant: 'error',
                title: 'Update Request Failed',
                message: extractApiError(err, 'Unable to submit your profile update request.'),
            });
        } finally {
            setSubmitting(false);
        }
    };

    const handleUpdateRequestSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        const phoneError = validateContactNumber(formData.contact_number, true);
        if (phoneError) {
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Invalid Contact Number',
                message: phoneError,
            });
            return;
        }
        setDialog({
            isOpen: true,
            variant: 'confirm',
            title: 'Submit Profile Update Request?',
            message: 'Proposed updates to civil status, occupation, alley, household, or sectors require Admin validation and Punong Barangay approval before updating your official record.',
            confirmText: 'Submit Update Request',
            onConfirm: executeProfileUpdateRequest,
        });
    };

    const handleDirectContactSave = async (e: React.FormEvent) => {
        e.preventDefault();
        const phoneError = validateContactNumber(contactNumber, true);
        if (phoneError) {
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Invalid Contact Number',
                message: phoneError,
            });
            return;
        }
        setSubmitting(true);
        try {
            const res = await api.patch('/api/user/profile/', {
                contact_number: contactNumber,
                email_address: emailAddress,
            });
            setProfile(res.data);
            setDialog({
                isOpen: true,
                variant: 'success',
                title: 'Contact Information Saved',
                message: 'Your mobile number and contact email have been updated immediately.',
            });
        } catch (err: unknown) {
            setDialog({
                isOpen: true,
                variant: 'error',
                title: 'Update Failed',
                message: extractApiError(err, 'Failed to save contact information.'),
            });
        } finally {
            setSubmitting(false);
        }
    };

    const executeCancelOrDismiss = async () => {
        setDialog(prev => ({ ...prev, loading: true }));
        try {
            const res = await api.delete('/api/user/profile/');
            setProfile(res.data);
            setIdFile(null);
            setIdPreviewUrl(null);
            if (res.data.first_name) {
                setFormData(profileToForm(res.data));
            } else {
                setFormData(DEFAULT_FORM);
            }
            setDialog({
                isOpen: true,
                variant: 'success',
                title: 'Request Cleared',
                message: 'Your submission or notice has been cleared.',
            });
        } catch (err: unknown) {
            setDialog({
                isOpen: true,
                variant: 'error',
                title: 'Action Failed',
                message: extractApiError(err, 'Could not clear the current request.'),
            });
        }
    };

    const confirmCancelRequest = (title: string, message: string, confirmText: string) => {
        setDialog({
            isOpen: true,
            variant: 'confirm',
            title,
            message,
            confirmText,
            onConfirm: executeCancelOrDismiss,
        });
    };

    const confirmWithdrawMemberSubmission = (submission: HouseholdMemberSubmission) => {
        const memberName = `${submission.first_name} ${submission.last_name}`.trim();
        setDialog({
            isOpen: true,
            variant: 'confirm',
            title: 'Withdraw Family Member Submission?',
            message: `This will cancel and remove the unapproved submission for ${memberName} (${submission.formatted_id || `RES-${submission.id}`}).`,
            confirmText: 'Yes, Withdraw Submission',
            onConfirm: async () => {
                setDialog(prev => ({ ...prev, loading: true }));
                try {
                    const res = await api.delete(`/api/user/profile/household-members/${submission.id}/`);
                    setProfile(res.data);
                    setDialog({
                        isOpen: true,
                        variant: 'success',
                        title: 'Submission Withdrawn',
                        message: `The submission for ${memberName} has been withdrawn.`,
                    });
                } catch (err: unknown) {
                    setDialog({
                        isOpen: true,
                        variant: 'error',
                        title: 'Withdrawal Failed',
                        message: extractApiError(err, 'Could not withdraw this family member submission.'),
                    });
                }
            },
        });
    };

    const isVerified = Boolean(profile?.is_verified_resident);
    const reqStatus = profile?.request_status || 'NONE';
    const appStatus = profile?.approval_status || 'UNLINKED';

    const inputClass =
        'w-full border border-gray-300 rounded-md p-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-green-500';
    const labelClass = 'block text-xs font-bold text-gray-600 uppercase tracking-wider mb-1';

    const renderVerificationStepper = () => {
        if (!profile || appStatus === 'UNLINKED') return null;

        const isPendingVal = reqStatus === 'PENDING_VALIDATION';
        const isPendingApp = reqStatus === 'PENDING_APPROVAL';
        const isRejected = reqStatus === 'REJECTED';
        const isDone = isVerified && reqStatus === 'NONE';

        const step2Complete = isPendingApp || isDone;
        const step3Complete = isDone;
        const validatorName =
            profile.approval_type === 'UPDATE' || profile.approval_type === 'CLAIM'
                ? profile.request_validated_by_username
                : profile.validated_by_username;

        return (
            <div className="bg-gray-50 border border-gray-200 rounded-xl p-4 mb-6">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-3">
                    <span className="text-xs font-bold uppercase tracking-wider text-gray-500">
                        Verification Workflow Progress ({profile.approval_type && profile.approval_type !== 'NONE' ? profile.approval_type : 'VERIFIED'})
                    </span>
                    {profile.formatted_id && (
                        <span className="inline-flex items-center px-2.5 py-0.5 rounded-md text-xs font-bold bg-gray-900 text-white font-mono w-fit">
                            Resident ID: {profile.formatted_id}
                        </span>
                    )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                    <div className="p-3 rounded-lg border bg-emerald-50 border-emerald-200">
                        <p className="font-bold text-emerald-900">1. Profile Submitted</p>
                        <p className="text-emerald-700 mt-0.5">Recorded via Resident Account</p>
                    </div>
                    <div
                        className={`p-3 rounded-lg border ${
                            step2Complete
                                ? 'bg-emerald-50 border-emerald-200'
                                : isPendingVal
                                ? 'bg-amber-50 border-amber-300'
                                : 'bg-white border-gray-200'
                        }`}
                    >
                        <p className={`font-bold ${step2Complete ? 'text-emerald-900' : isPendingVal ? 'text-amber-900' : 'text-gray-700'}`}>
                            2. Admin Validation
                        </p>
                        <p className="text-gray-600 mt-0.5">
                            {step2Complete
                                ? `Validated by: ${validatorName || profile.validated_by_username || 'Admin'}`
                                : isRejected
                                ? 'Returned / Needs revision'
                                : 'Awaiting Admin validation'}
                        </p>
                    </div>
                    <div
                        className={`p-3 rounded-lg border ${
                            step3Complete
                                ? 'bg-emerald-50 border-emerald-200'
                                : isPendingApp
                                ? 'bg-indigo-50 border-indigo-300'
                                : 'bg-white border-gray-200'
                        }`}
                    >
                        <p className={`font-bold ${step3Complete ? 'text-emerald-900' : isPendingApp ? 'text-indigo-900' : 'text-gray-700'}`}>
                            3. Captain Approval
                        </p>
                        <p className="text-gray-600 mt-0.5">
                            {step3Complete
                                ? `Approved by: ${profile.approved_by_username || 'Captain'}`
                                : isPendingApp
                                ? 'Awaiting Punong Barangay approval'
                                : isRejected
                                ? 'Returned / Pending resubmission'
                                : 'Waiting for Step 2 completion'}
                        </p>
                    </div>
                </div>
            </div>
        );
    };

    const renderRbiFormFields = (isUpdateMode: boolean, onSubmitHandler: (e: React.FormEvent) => void, onCancel?: () => void) => (
        <form onSubmit={onSubmitHandler} className="space-y-6">
            {!isUpdateMode && (
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 text-xs sm:text-sm text-blue-900 leading-relaxed">
                    <strong className="block mb-1">Automatic Census Matching (Zero Duplicate Records)</strong>
                    If your Full Name and Birthdate already match an existing Barangay San Gabriel census record, your submission will automatically link as an <strong>Account Claim</strong> to your existing Resident ID (<span className="font-mono font-bold">RES-00000</span>) after Admin validation and Punong Barangay approval.
                </div>
            )}

            <div>
                <h3 className="text-sm font-bold text-gray-800 border-b border-gray-200 pb-2 mb-4 uppercase tracking-wide">
                    1. Personal Information
                </h3>
                <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                    <div>
                        <label className={labelClass}>Inhabitant Type *</label>
                        <select name="inhabitant_type" value={formData.inhabitant_type} onChange={handleFieldChange} required className={inputClass}>
                            {INHABITANT_TYPE_OPTIONS.map(opt => (
                                <option key={opt.value} value={opt.value}>{opt.label}</option>
                            ))}
                        </select>
                    </div>
                    <div>
                        <label className={labelClass}>Citizenship *</label>
                        <input type="text" name="citizenship" value={formData.citizenship} onChange={handleFieldChange} required className={inputClass} />
                    </div>
                    <div>
                        <label className={labelClass}>Civil Status *</label>
                        <select name="civil_status" value={formData.civil_status} onChange={handleFieldChange} required className={inputClass}>
                            {CIVIL_STATUS_OPTIONS.map(opt => (
                                <option key={opt} value={opt}>{opt}</option>
                            ))}
                        </select>
                    </div>
                    <div>
                        <label className={labelClass}>Sex *</label>
                        <select name="sex" value={formData.sex} onChange={handleFieldChange} required disabled={isUpdateMode} className={`${inputClass} ${isUpdateMode ? 'bg-gray-100 text-gray-500' : ''}`}>
                            {SEX_OPTIONS.map(opt => (
                                <option key={opt} value={opt}>{opt}</option>
                            ))}
                        </select>
                    </div>

                    <div>
                        <label className={labelClass}>Last Name *</label>
                        <input type="text" name="last_name" value={formData.last_name} onChange={handleFieldChange} required disabled={isUpdateMode} className={`${inputClass} ${isUpdateMode ? 'bg-gray-100 text-gray-500' : ''}`} />
                    </div>
                    <div>
                        <label className={labelClass}>First Name *</label>
                        <input type="text" name="first_name" value={formData.first_name} onChange={handleFieldChange} required disabled={isUpdateMode} className={`${inputClass} ${isUpdateMode ? 'bg-gray-100 text-gray-500' : ''}`} />
                    </div>
                    <div>
                        <label className={labelClass}>Middle Name</label>
                        <input type="text" name="middle_name" value={formData.middle_name} onChange={handleFieldChange} disabled={isUpdateMode} className={`${inputClass} ${isUpdateMode ? 'bg-gray-100 text-gray-500' : ''}`} />
                    </div>
                    <div>
                        <label className={labelClass}>Suffix</label>
                        <input type="text" name="suffix" value={formData.suffix} onChange={handleFieldChange} placeholder="e.g. Jr, III" disabled={isUpdateMode} className={`${inputClass} ${isUpdateMode ? 'bg-gray-100 text-gray-500' : ''}`} />
                    </div>

                    <div className="md:col-span-2">
                        <label className={labelClass}>Birth Place</label>
                        <input type="text" name="birth_place" value={formData.birth_place} onChange={handleFieldChange} className={inputClass} />
                    </div>
                    <div className="md:col-span-2">
                        <label className={labelClass}>Birth Date *</label>
                        <input type="date" name="birth_date" value={formData.birth_date} onChange={handleFieldChange} required disabled={isUpdateMode} className={`${inputClass} ${isUpdateMode ? 'bg-gray-100 text-gray-500' : ''}`} />
                    </div>

                    <div className="md:col-span-4 flex items-center pt-1">
                        <label className="flex items-center gap-2 cursor-pointer">
                            <input type="checkbox" name="is_registered_voter" checked={formData.is_registered_voter} onChange={handleFieldChange} className="w-4 h-4 text-green-600 rounded" />
                            <span className="text-sm font-medium text-gray-700">Registered Voter of Barangay San Gabriel</span>
                        </label>
                    </div>
                </div>
            </div>

            <div>
                <h3 className="text-sm font-bold text-gray-800 border-b border-gray-200 pb-2 mb-4 uppercase tracking-wide">
                    2. Contact &amp; Socio-Economic Info
                </h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                        <label className={labelClass}>Mobile / Contact Number *</label>
                        <PhoneCountryInput
                            value={formData.contact_number}
                            onChange={(nextVal) => setFormData(prev => ({ ...prev, contact_number: nextVal }))}
                            required
                            inputClassName={inputClass}
                        />
                    </div>
                    <div>
                        <label className={labelClass}>Email Address</label>
                        <input type="email" name="email_address" value={formData.email_address} onChange={handleFieldChange} className={inputClass} />
                    </div>
                    <div>
                        <label className={labelClass}>Occupation / Profession</label>
                        <input
                            type="text"
                            name="occupation"
                            value={formData.occupation}
                            onChange={handleFieldChange}
                            disabled={formData.employment_status === 'Unemployed'}
                            placeholder={formData.employment_status === 'Unemployed' ? 'Not applicable (Unemployed)' : ''}
                            className={`${inputClass} ${
                                formData.employment_status === 'Unemployed'
                                    ? 'bg-gray-100 text-gray-500 cursor-not-allowed'
                                    : ''
                            }`}
                        />
                    </div>
                    <div>
                        <label className={labelClass}>Employment Status</label>
                        <select name="employment_status" value={formData.employment_status} onChange={handleFieldChange} className={inputClass}>
                            {EMPLOYMENT_STATUS_OPTIONS.map(opt => (
                                <option key={opt} value={opt}>{opt}</option>
                            ))}
                        </select>
                    </div>
                    <div className="md:col-span-2">
                        <label className={labelClass}>Highest Educational Attainment</label>
                        <input type="text" name="highest_education" value={formData.highest_education} onChange={handleFieldChange} placeholder="e.g. College Graduate, High School" className={inputClass} />
                    </div>
                </div>
            </div>

            <div>
                <h3 className="text-sm font-bold text-gray-800 border-b border-gray-200 pb-2 mb-4 uppercase tracking-wide">
                    3. Family Background (Mother&apos;s Maiden Name)
                </h3>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div>
                        <label className={labelClass}>Mother&apos;s First Name</label>
                        <input type="text" name="mothers_first_name" value={formData.mothers_first_name} onChange={handleFieldChange} className={inputClass} />
                    </div>
                    <div>
                        <label className={labelClass}>Mother&apos;s Middle Name</label>
                        <input type="text" name="mothers_middle_name" value={formData.mothers_middle_name} onChange={handleFieldChange} className={inputClass} />
                    </div>
                    <div>
                        <label className={labelClass}>Mother&apos;s Last Name</label>
                        <input type="text" name="mothers_last_name" value={formData.mothers_last_name} onChange={handleFieldChange} className={inputClass} />
                    </div>
                </div>
            </div>

            <div>
                <h3 className="text-sm font-bold text-gray-800 border-b border-gray-200 pb-2 mb-4 uppercase tracking-wide">
                    4. Address &amp; Household Connection
                </h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                        <label className={labelClass}>Alley (Purok) *</label>
                        <select name="purok" value={formData.purok} onChange={handleFieldChange} required className={inputClass}>
                            <option value="">-- Select Alley (or pick Household below) --</option>
                            {alleyOptions.map(alley => (
                                <option key={alley} value={alley}>{alley}</option>
                            ))}
                        </select>
                    </div>
                    <div>
                        <label className={labelClass}>Relationship to Head of Household *</label>
                        <select name="relationship_to_head" value={formData.relationship_to_head} onChange={handleFieldChange} required className={inputClass}>
                            {RELATIONSHIP_OPTIONS.map(opt => (
                                <option key={opt.value} value={opt.value}>{opt.label}</option>
                            ))}
                        </select>
                    </div>

                    <div ref={householdBoxRef} className="md:col-span-2 bg-gray-50 p-4 rounded-lg border border-gray-200 space-y-3">
                        <div>
                            <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                                <label className="text-xs font-bold text-gray-600 uppercase">Link to Mapped Household (Optional)</label>
                                <div className="flex items-center gap-2">
                                    {formData.purok && (
                                        <>
                                            <span className="text-[11px] font-semibold px-2.5 py-0.5 rounded-full bg-green-100 text-green-800 border border-green-200">
                                                Filtered by {formData.purok}
                                            </span>
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    setFormData(prev => ({ ...prev, purok: '' }));
                                                    setHouseholdDropdownOpen(true);
                                                }}
                                                className="text-[11px] font-semibold text-green-700 hover:underline"
                                            >
                                                Show all Alleys
                                            </button>
                                        </>
                                    )}
                                    <span className="text-[11px] text-gray-500 font-medium">
                                        {filteredHouseholds.length} of {householdsInSelectedAlley.length} {formData.purok ? `in ${formData.purok}` : 'households'}
                                    </span>
                                </div>
                            </div>

                            {selectedHouseholdObj && (
                                <div className="mb-2 flex items-center justify-between gap-3 px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-200 text-sm">
                                    <div className="min-w-0">
                                        <div className="flex flex-wrap items-center gap-1.5">
                                            <span className="font-mono font-bold text-xs px-1.5 py-0.5 rounded bg-emerald-700 text-white">
                                                {selectedHouseholdObj.formatted_id}
                                            </span>
                                            {selectedHouseholdObj.alley_summary && (
                                                <span className="text-xs font-semibold px-2 py-0.5 rounded bg-emerald-100 text-emerald-800">
                                                    {selectedHouseholdObj.alley_summary}
                                                </span>
                                            )}
                                        </div>
                                        <p className="text-emerald-950 font-medium truncate mt-0.5">
                                            {selectedHouseholdObj.address}
                                        </p>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => setFormData(prev => ({ ...prev, household: '' }))}
                                        className="shrink-0 text-xs font-semibold text-emerald-800 hover:text-red-600 px-2 py-1 rounded hover:bg-white transition-colors"
                                    >
                                        Clear
                                    </button>
                                </div>
                            )}

                            <div className="relative">
                                <div className="flex gap-2">
                                    <input
                                        type="text"
                                        placeholder="Search by Alley (e.g. Alley 1), street address, or HH ID..."
                                        value={householdFilter}
                                        onFocus={() => setHouseholdDropdownOpen(true)}
                                        onChange={(e) => {
                                            setHouseholdFilter(e.target.value);
                                            setHouseholdDropdownOpen(true);
                                        }}
                                        className={inputClass}
                                    />
                                    <button
                                        type="button"
                                        onClick={() => setHouseholdDropdownOpen(prev => !prev)}
                                        className="px-3 py-2 border border-gray-300 bg-white rounded-lg text-xs font-semibold text-gray-700 hover:bg-gray-100 shrink-0"
                                    >
                                        {householdDropdownOpen ? 'Hide List' : 'Browse'}
                                    </button>
                                </div>

                                {householdDropdownOpen && (
                                    <div className="mt-1.5 max-h-60 overflow-y-auto bg-white border border-gray-300 rounded-lg shadow-lg divide-y divide-gray-100">
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setFormData(prev => ({ ...prev, household: '' }));
                                                setHouseholdDropdownOpen(false);
                                            }}
                                            className={`w-full text-left px-3 py-2 text-xs font-semibold transition-colors ${
                                                !formData.household
                                                    ? 'bg-green-50 text-green-800'
                                                    : 'text-gray-600 hover:bg-gray-50'
                                            }`}
                                        >
                                            -- Not listed yet (Staff will link my household) --
                                        </button>
                                        {filteredHouseholds.length === 0 ? (
                                            <div className="px-3 py-4 text-xs text-gray-500 text-center">
                                                No mapped households match &quot;{householdFilter.trim()}&quot;. Leave unselected and describe your address below.
                                            </div>
                                        ) : (
                                            filteredHouseholds.map(hh => {
                                                const isSelected = String(hh.id) === String(formData.household);
                                                return (
                                                    <button
                                                        key={hh.id}
                                                        type="button"
                                                        onClick={() => {
                                                            const hhAlley = getHouseholdPrimaryAlley(hh);
                                                            setFormData(prev => ({
                                                                ...prev,
                                                                household: String(hh.id),
                                                                purok: hhAlley || prev.purok,
                                                            }));
                                                            setHouseholdDropdownOpen(false);
                                                        }}
                                                        className={`w-full text-left px-3 py-2 text-sm transition-colors flex items-start justify-between gap-2 ${
                                                            isSelected ? 'bg-green-50 text-green-900' : 'hover:bg-gray-50 text-gray-800'
                                                        }`}
                                                    >
                                                        <div className="min-w-0">
                                                            <div className="flex flex-wrap items-center gap-1.5">
                                                                <span className="font-mono font-bold text-xs text-emerald-700">
                                                                    {hh.formatted_id}
                                                                </span>
                                                                {hh.alley_summary && (
                                                                    <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800">
                                                                        {hh.alley_summary}
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <p className="text-xs text-gray-700 mt-0.5 break-words">{hh.address}</p>
                                                        </div>
                                                        {typeof hh.member_count === 'number' && hh.member_count > 0 && (
                                                            <span className="shrink-0 text-[11px] text-gray-500 bg-gray-100 px-2 py-0.5 rounded-full">
                                                                {hh.member_count} {hh.member_count === 1 ? 'member' : 'members'}
                                                            </span>
                                                        )}
                                                    </button>
                                                );
                                            })
                                        )}
                                    </div>
                                )}
                            </div>
                        </div>
                        <div>
                            <label className={labelClass}>Street / House Address &amp; Head of Household Name (Notes for Verification)</label>
                            <input
                                type="text"
                                name="household_notes"
                                value={formData.household_notes}
                                onChange={handleFieldChange}
                                placeholder="e.g. Blk 4 Lot 8 Phase 2, Household Head: Roberto Dela Cruz"
                                className={inputClass}
                            />
                        </div>
                    </div>
                </div>
            </div>

            <div>
                <h3 className="text-sm font-bold text-gray-800 border-b border-gray-200 pb-2 mb-4 uppercase tracking-wide">
                    5. Sector / Vulnerability Group
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3 bg-gray-50 p-4 rounded-lg border border-gray-200">
                    {WELFARE_SECTOR_OPTIONS.map(([field, label]) => (
                        <label key={field} className="flex items-center gap-2 cursor-pointer">
                            <input
                                type="checkbox"
                                name={field}
                                checked={Boolean(formData[field as keyof FormState])}
                                onChange={handleFieldChange}
                                className="w-4 h-4 text-green-600 rounded"
                            />
                            <span className="text-sm font-medium text-gray-700">{label}</span>
                        </label>
                    ))}
                </div>
            </div>

            <div>
                <h3 className="text-sm font-bold text-gray-800 border-b border-gray-200 pb-2 mb-4 uppercase tracking-wide">
                    6. Valid ID / Proof of Residency {isUpdateMode ? '(Optional Supporting Document)' : '*'}
                </h3>
                <div className="space-y-3">
                    <input
                        type="file"
                        accept={ID_FILE_ACCEPT}
                        onChange={handleFileChange}
                        className="block w-full text-sm text-gray-600 file:mr-4 file:py-2 file:px-4 file:rounded-lg file:border-0 file:text-xs file:font-bold file:bg-green-50 file:text-green-700 hover:file:bg-green-100 cursor-pointer"
                    />
                    <p className="text-xs text-gray-500">
                        Upload a clear image (JPG, PNG, or WEBP, max 10 MB) showing your name and Barangay San Gabriel address.
                    </p>
                    {(idPreviewUrl || profile?.pending_id_picture || profile?.id_picture) && (
                        <div className="max-w-sm">
                            <ProtectedImage
                                src={idPreviewUrl || profile?.pending_id_picture || profile?.id_picture}
                                alt="Uploaded Valid ID Preview"
                            />
                        </div>
                    )}
                </div>
            </div>

            <div className="pt-4 border-t border-gray-200 flex flex-wrap justify-end gap-3">
                {onCancel && (
                    <button
                        type="button"
                        onClick={onCancel}
                        className="px-5 py-2.5 bg-gray-100 text-gray-700 text-sm font-semibold rounded-lg hover:bg-gray-200 transition-colors"
                    >
                        Cancel
                    </button>
                )}
                <button
                    type="submit"
                    disabled={submitting}
                    className="px-6 py-2.5 bg-green-600 text-white text-sm font-bold rounded-lg hover:bg-green-700 transition-colors shadow-sm disabled:opacity-50"
                >
                    {submitting
                        ? 'Submitting...'
                        : isUpdateMode
                        ? 'Submit Update Request'
                        : 'Submit RBI Profile for Validation'}
                </button>
            </div>
        </form>
    );

    const statusBadge = () => {
        if (isVerified) {
            return (
                <span className="px-3 py-1 bg-green-100 text-green-800 rounded-full text-xs font-bold border border-green-200">
                    Verified Resident
                </span>
            );
        }
        if (appStatus === 'PENDING_VALIDATION') {
            return (
                <span className="px-3 py-1 bg-amber-100 text-amber-800 rounded-full text-xs font-bold border border-amber-200">
                    Pending Admin Validation
                </span>
            );
        }
        if (appStatus === 'PENDING_APPROVAL') {
            return (
                <span className="px-3 py-1 bg-indigo-100 text-indigo-800 rounded-full text-xs font-bold border border-indigo-200">
                    Pending Captain Approval
                </span>
            );
        }
        if (appStatus === 'REJECTED') {
            return (
                <span className="px-3 py-1 bg-red-100 text-red-800 rounded-full text-xs font-bold border border-red-200">
                    Returned for Revision
                </span>
            );
        }
        return (
            <span className="px-3 py-1 bg-gray-100 text-gray-700 rounded-full text-xs font-bold border border-gray-200">
                Unlinked Account
            </span>
        );
    };

    return (
        <div className="h-full w-full flex flex-col bg-gray-100 overflow-hidden text-gray-800">
            <div className="flex flex-1 overflow-hidden">
                <main className="flex-1 w-full overflow-y-auto p-3.5 sm:p-6 md:p-8 bg-[#f4f7fa]">
                    <div className="max-w-4xl mx-auto bg-white border border-gray-200 rounded-xl shadow-sm p-4 sm:p-6 md:p-8">
                        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-6 border-b border-gray-200 pb-4">
                            <div>
                                <div className="flex flex-wrap items-center gap-2.5 mb-1">
                                    <h1 className="text-2xl font-bold text-gray-900">My Profile &amp; Household</h1>
                                    {profile?.formatted_id && (
                                        <span className="px-2.5 py-0.5 rounded-md bg-gray-900 text-white text-xs font-bold font-mono">
                                            {profile.formatted_id}
                                        </span>
                                    )}
                                </div>
                                <p className="text-gray-500 text-sm">
                                    Manage your official Barangay San Gabriel RBI registry record and household link.
                                </p>
                            </div>
                            {statusBadge()}
                        </div>

                        {loading ? (
                            <div className="text-gray-500 text-center py-12 font-medium">Loading your profile...</div>
                        ) : !profile ? (
                            <div className="p-4 bg-red-50 border border-red-200 text-red-700 rounded-lg text-sm">
                                Unable to load profile information. Please refresh the page.
                            </div>
                        ) : (
                            <div>
                                {renderVerificationStepper()}

                                {reqStatus === 'REJECTED' && (
                                    <div className="mb-6 p-4 sm:p-5 bg-red-50 border border-red-200 rounded-xl flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
                                        <div>
                                            <h3 className="text-sm font-bold text-red-900 uppercase tracking-wide">
                                                Submission Returned ({profile.approval_type})
                                            </h3>
                                            <p className="text-sm text-red-800 mt-1">
                                                {profile.rejection_reason || 'Your submission was returned. Please review your details and resubmit.'}
                                            </p>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={() =>
                                                confirmCancelRequest(
                                                    isVerified ? 'Dismiss Update Notice?' : 'Cancel Current Submission?',
                                                    isVerified
                                                        ? 'This will clear the update rejection notice while keeping your verified official census record active.'
                                                        : 'This will withdraw your returned submission so you can start over.',
                                                    isVerified ? 'Dismiss Notice' : 'Yes, Cancel Submission'
                                                )
                                            }
                                            className="px-3.5 py-2 bg-white border border-red-300 text-red-700 text-xs font-bold rounded-lg hover:bg-red-100 shrink-0"
                                        >
                                            {isVerified ? 'Dismiss Notice' : 'Cancel & Start Over'}
                                        </button>
                                    </div>
                                )}

                                {/* STATE A: UNLINKED OR RETURNED REGISTRATION / CLAIM FORM */}
                                {!isVerified && (appStatus === 'UNLINKED' || appStatus === 'REJECTED') && (
                                    renderRbiFormFields(false, handleSubmitRegistration)
                                )}

                                {/* STATE B: PENDING ADMIN VALIDATION OR CAPTAIN APPROVAL */}
                                {!isVerified && (appStatus === 'PENDING_VALIDATION' || appStatus === 'PENDING_APPROVAL') && (
                                    <div className="space-y-6">
                                        <div className="p-5 bg-gray-50 rounded-xl border border-gray-200">
                                            <div className="flex flex-wrap justify-between items-center gap-2 mb-4 border-b border-gray-200 pb-3">
                                                <div>
                                                    <h3 className="text-sm font-bold text-gray-900 uppercase tracking-wider">
                                                        Submitted Information (Locked Pending Verification)
                                                    </h3>
                                                    <p className="text-xs text-gray-500 mt-0.5">
                                                        {profile.approval_type === 'CLAIM'
                                                            ? `Account Claim Request matched to census record ${profile.formatted_id}`
                                                            : `New Resident Registration (${profile.formatted_id})`}
                                                    </p>
                                                </div>
                                                {appStatus === 'PENDING_VALIDATION' && profile.approval_type === 'CLAIM' && (
                                                    <button
                                                        type="button"
                                                        onClick={() =>
                                                            confirmCancelRequest(
                                                                'Cancel Pending Account Claim?',
                                                                `If ${profile.formatted_id} was matched by mistake, you can cancel the claim before validation and re-enter your details.`,
                                                                'Yes, Cancel Claim'
                                                            )
                                                        }
                                                        className="px-3 py-1.5 bg-white border border-gray-300 text-gray-700 text-xs font-semibold rounded-lg hover:bg-gray-100"
                                                    >
                                                        Cancel Claim Request
                                                    </button>
                                                )}
                                            </div>

                                            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4 text-sm">
                                                <div>
                                                    <span className="block text-xs font-bold text-gray-500 uppercase">Full Name</span>
                                                    <span className="font-semibold text-gray-900">
                                                        {profile.first_name} {profile.middle_name} {profile.last_name} {profile.suffix}
                                                    </span>
                                                </div>
                                                <div>
                                                    <span className="block text-xs font-bold text-gray-500 uppercase">Birth Date</span>
                                                    <span className="font-semibold text-gray-900">{profile.birth_date || '—'}</span>
                                                </div>
                                                <div>
                                                    <span className="block text-xs font-bold text-gray-500 uppercase">Sex / Civil Status</span>
                                                    <span className="font-semibold text-gray-900">{profile.sex} &middot; {profile.civil_status}</span>
                                                </div>
                                                <div>
                                                    <span className="block text-xs font-bold text-gray-500 uppercase">Alley (Purok)</span>
                                                    <span className="font-semibold text-gray-900">{profile.purok || '—'}</span>
                                                </div>
                                                <div>
                                                    <span className="block text-xs font-bold text-gray-500 uppercase">Relationship to Head</span>
                                                    <span className="font-semibold text-gray-900">{profile.relationship_to_head || '—'}</span>
                                                </div>
                                                <div>
                                                    <span className="block text-xs font-bold text-gray-500 uppercase">Household Notes</span>
                                                    <span className="font-semibold text-gray-900">{profile.household_notes || '—'}</span>
                                                </div>
                                            </div>

                                            <div className="mt-5 pt-4 border-t border-gray-200 max-w-sm">
                                                <span className="block text-xs font-bold text-gray-500 uppercase mb-2">Uploaded Valid ID</span>
                                                <ProtectedImage src={profile.pending_id_picture || profile.id_picture} alt="Submitted Valid ID" />
                                            </div>
                                        </div>
                                    </div>
                                )}

                                {/* STATE C: VERIFIED RESIDENT (RBI PROFILE + MY HOUSEHOLD + UPDATE REQUEST) */}
                                {isVerified && (
                                    <div className="space-y-6">
                                        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-200 pb-1">
                                            <div className="flex gap-2">
                                                <button
                                                    type="button"
                                                    onClick={() => { setVerifiedTab('profile'); setIsEditingUpdate(false); }}
                                                    className={`py-2 px-4 text-sm font-bold border-b-2 transition-colors ${
                                                        verifiedTab === 'profile'
                                                            ? 'border-green-600 text-green-700'
                                                            : 'border-transparent text-gray-500 hover:text-gray-700'
                                                    }`}
                                                >
                                                    Official RBI Profile
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => { setVerifiedTab('household'); setIsEditingUpdate(false); }}
                                                    className={`py-2 px-4 text-sm font-bold border-b-2 transition-colors ${
                                                        verifiedTab === 'household'
                                                            ? 'border-green-600 text-green-700'
                                                            : 'border-transparent text-gray-500 hover:text-gray-700'
                                                    }`}
                                                >
                                                    My Household {profile.household_details ? `(${profile.household_details.member_count})` : ''}
                                                </button>
                                            </div>

                                            {verifiedTab === 'profile' && !isEditingUpdate && reqStatus !== 'PENDING_VALIDATION' && reqStatus !== 'PENDING_APPROVAL' && (
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        setFormData(profileToForm(profile));
                                                        setIsEditingUpdate(true);
                                                    }}
                                                    className="px-4 py-1.5 bg-green-50 text-green-700 border border-green-200 rounded-lg text-xs font-bold hover:bg-green-100 transition-colors"
                                                >
                                                    Request Profile Update
                                                </button>
                                            )}
                                        </div>

                                        {verifiedTab === 'profile' && !isEditingUpdate && (
                                            <div className="space-y-6">
                                                <div className="bg-gray-50 p-5 rounded-xl border border-gray-200">
                                                    <div className="flex flex-wrap justify-between items-center gap-2 mb-4">
                                                        <h3 className="text-xs font-bold text-gray-500 uppercase tracking-wider">
                                                            Verified Barangay Census Record
                                                        </h3>
                                                        <div className="text-xs text-gray-600">
                                                            Validated by <span className="font-bold text-gray-900">{profile.validated_by_username || 'Admin'}</span> &middot; Approved by <span className="font-bold text-gray-900">{profile.approved_by_username || 'Captain'}</span>
                                                        </div>
                                                    </div>

                                                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4 text-sm">
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-500 uppercase">Resident ID</label>
                                                            <p className="mt-0.5 font-bold font-mono text-gray-900">{profile.formatted_id}</p>
                                                        </div>
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-500 uppercase">Full Name</label>
                                                            <p className="mt-0.5 font-semibold text-gray-900">
                                                                {profile.first_name} {profile.middle_name} {profile.last_name} {profile.suffix}
                                                            </p>
                                                        </div>
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-500 uppercase">Inhabitant Type</label>
                                                            <p className="mt-0.5 font-semibold text-gray-900">{profile.inhabitant_type || 'NON-MIGRANT'}</p>
                                                        </div>
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-500 uppercase">Birth Date</label>
                                                            <p className="mt-0.5 font-semibold text-gray-900">{profile.birth_date || '—'}</p>
                                                        </div>
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-500 uppercase">Birth Place</label>
                                                            <p className="mt-0.5 font-semibold text-gray-900">{profile.birth_place || '—'}</p>
                                                        </div>
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-500 uppercase">Sex / Civil Status</label>
                                                            <p className="mt-0.5 font-semibold text-gray-900">{profile.sex} &middot; {profile.civil_status}</p>
                                                        </div>
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-500 uppercase">Citizenship</label>
                                                            <p className="mt-0.5 font-semibold text-gray-900">{profile.citizenship || 'Filipino'}</p>
                                                        </div>
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-500 uppercase">Alley / Relationship</label>
                                                            <p className="mt-0.5 font-semibold text-gray-900">{profile.purok || '—'} ({profile.relationship_to_head || '—'})</p>
                                                        </div>
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-500 uppercase">Voter Status</label>
                                                            <p className="mt-0.5 font-semibold text-gray-900">{profile.is_registered_voter ? 'Registered Voter' : 'Not Registered'}</p>
                                                        </div>
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-500 uppercase">Occupation &amp; Employment</label>
                                                            <p className="mt-0.5 font-semibold text-gray-900">
                                                                {profile.occupation || '—'} {profile.employment_status ? `(${profile.employment_status})` : ''}
                                                            </p>
                                                        </div>
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-500 uppercase">Education</label>
                                                            <p className="mt-0.5 font-semibold text-gray-900">{profile.highest_education || '—'}</p>
                                                        </div>
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-500 uppercase">Mother&apos;s Maiden Name</label>
                                                            <p className="mt-0.5 font-semibold text-gray-900">
                                                                {[profile.mothers_first_name, profile.mothers_middle_name, profile.mothers_last_name].filter(Boolean).join(' ') || '—'}
                                                            </p>
                                                        </div>
                                                    </div>

                                                    <div className="mt-4 pt-4 border-t border-gray-200 flex flex-wrap gap-1.5">
                                                        {profile.is_4ps_beneficiary && <span className="bg-purple-100 text-purple-800 px-2.5 py-0.5 rounded text-xs font-bold">4Ps Beneficiary</span>}
                                                        {profile.is_senior_citizen && <span className="bg-orange-100 text-orange-800 px-2.5 py-0.5 rounded text-xs font-bold">Senior Citizen</span>}
                                                        {profile.is_pwd && <span className="bg-blue-100 text-blue-800 px-2.5 py-0.5 rounded text-xs font-bold">PWD</span>}
                                                        {profile.is_solo_parent && <span className="bg-pink-100 text-pink-800 px-2.5 py-0.5 rounded text-xs font-bold">Solo Parent</span>}
                                                        {profile.is_indigenous && <span className="bg-yellow-100 text-yellow-800 px-2.5 py-0.5 rounded text-xs font-bold">Indigenous (IP)</span>}
                                                        {profile.is_ofw && <span className="bg-cyan-100 text-cyan-800 px-2.5 py-0.5 rounded text-xs font-bold">OFW</span>}
                                                        {profile.is_out_of_school && <span className="bg-red-100 text-red-800 px-2.5 py-0.5 rounded text-xs font-bold">Out of School</span>}
                                                    </div>

                                                    {profile.id_picture && (
                                                        <div className="mt-4 pt-4 border-t border-gray-200 max-w-xs">
                                                            <span className="block text-xs font-bold text-gray-500 uppercase mb-2">Verified ID on File</span>
                                                            <ProtectedImage src={profile.id_picture} alt="Verified Resident ID" />
                                                        </div>
                                                    )}
                                                </div>

                                                <form onSubmit={handleDirectContactSave} className="pt-4 border-t border-gray-200 space-y-4">
                                                    <h3 className="text-sm font-bold uppercase tracking-wider text-green-700">
                                                        Quick Contact Information Update
                                                    </h3>
                                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-600 uppercase mb-1">Active Mobile Number *</label>
                                                            <PhoneCountryInput
                                                                value={contactNumber}
                                                                onChange={setContactNumber}
                                                                required
                                                                inputClassName={inputClass}
                                                            />
                                                        </div>
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-600 uppercase mb-1">Contact Email Address</label>
                                                            <input
                                                                type="email"
                                                                value={emailAddress}
                                                                onChange={(e) => setEmailAddress(e.target.value)}
                                                                placeholder="resident@example.com"
                                                                className={inputClass}
                                                            />
                                                        </div>
                                                    </div>
                                                    <div className="flex justify-end">
                                                        <button
                                                            type="submit"
                                                            disabled={submitting}
                                                            className="px-6 py-2.5 bg-green-600 text-white text-sm font-semibold rounded-lg hover:bg-green-700 transition-colors disabled:opacity-50 shadow-sm"
                                                        >
                                                            {submitting ? 'Saving...' : 'Update Contact Info'}
                                                        </button>
                                                    </div>
                                                </form>
                                            </div>
                                        )}

                                        {verifiedTab === 'profile' && isEditingUpdate && (
                                            renderRbiFormFields(true, handleUpdateRequestSubmit, () => setIsEditingUpdate(false))
                                        )}

                                        {verifiedTab === 'household' && (
                                            <div className="space-y-5">
                                                {profile.household_details ? (
                                                    <div className="space-y-5">
                                                        <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-5">
                                                            <div className="flex flex-wrap justify-between items-start gap-3 mb-4">
                                                                <div>
                                                                    <span className="inline-block px-2.5 py-0.5 rounded bg-emerald-700 text-white text-xs font-bold font-mono mb-1.5">
                                                                        {profile.household_details.formatted_id}
                                                                    </span>
                                                                    <h3 className="text-lg font-bold text-emerald-950">
                                                                        {profile.household_details.address}
                                                                    </h3>
                                                                    <p className="text-xs text-emerald-800 mt-0.5">
                                                                        Head of Household: <strong>{profile.household_details.head_of_household}</strong> &middot; Your Role: <strong>{profile.relationship_to_head}</strong>
                                                                    </p>
                                                                </div>
                                                                <div className="flex flex-wrap items-center gap-2 text-xs">
                                                                    <span className="px-2.5 py-1 bg-white border border-emerald-200 rounded-lg font-semibold text-emerald-900">
                                                                        {profile.household_details.housing_status || 'N/A'}
                                                                    </span>
                                                                    <span className="px-2.5 py-1 bg-white border border-emerald-200 rounded-lg font-semibold text-emerald-900">
                                                                        {profile.household_details.dwelling_type || 'N/A'}
                                                                    </span>
                                                                    {isVerified && profile.relationship_to_head === 'Head' && (
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => {
                                                                                setEditingMemberSubmission(null);
                                                                                setIsMemberModalOpen(true);
                                                                            }}
                                                                            className="px-3.5 py-1.5 bg-green-600 text-white rounded-lg font-bold hover:bg-green-700 transition-colors shadow-xs"
                                                                        >
                                                                            + Add Household Member
                                                                        </button>
                                                                    )}
                                                                </div>
                                                            </div>

                                                            <div className="bg-white rounded-lg border border-emerald-100 overflow-x-auto">
                                                                <table className="w-full text-left text-sm">
                                                                    <thead className="bg-gray-50 border-b border-gray-200 text-xs uppercase text-gray-500">
                                                                        <tr>
                                                                            <th className="px-4 py-3">Resident ID</th>
                                                                            <th className="px-4 py-3">Member Name</th>
                                                                            <th className="px-4 py-3">Relationship</th>
                                                                            <th className="px-4 py-3">Sex</th>
                                                                            <th className="px-4 py-3">Civil Status</th>
                                                                        </tr>
                                                                    </thead>
                                                                    <tbody className="divide-y divide-gray-100">
                                                                        {profile.household_details.residents.map(member => (
                                                                            <tr key={member.id} className={member.id === profile.id ? 'bg-green-50/70' : ''}>
                                                                                <td className="px-4 py-3 font-mono font-bold text-xs text-gray-800">
                                                                                    {member.formatted_id}
                                                                                </td>
                                                                                <td className="px-4 py-3 font-semibold text-gray-900">
                                                                                    {member.first_name} {member.last_name} {member.suffix}
                                                                                    {member.id === profile.id && (
                                                                                        <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-green-600 text-white font-bold uppercase">
                                                                                            You
                                                                                        </span>
                                                                                    )}
                                                                                </td>
                                                                                <td className="px-4 py-3">
                                                                                    <span className={`px-2 py-0.5 rounded text-xs font-bold ${member.relationship_to_head === 'Head' ? 'bg-emerald-100 text-emerald-800' : 'bg-gray-100 text-gray-700'}`}>
                                                                                        {member.relationship_to_head}
                                                                                    </span>
                                                                                </td>
                                                                                <td className="px-4 py-3 text-gray-600">{member.sex}</td>
                                                                                <td className="px-4 py-3 text-gray-600">{member.civil_status}</td>
                                                                            </tr>
                                                                        ))}
                                                                    </tbody>
                                                                </table>
                                                            </div>
                                                        </div>
                                                    </div>
                                                ) : (
                                                    <div className="p-6 bg-gray-50 border border-dashed border-gray-300 rounded-xl text-center space-y-2">
                                                        <h3 className="font-bold text-gray-800 text-base">Not Yet Linked to a Mapped Household Structure</h3>
                                                        <p className="text-sm text-gray-600 max-w-lg mx-auto">
                                                            Recorded Alley: <strong>{profile.purok || 'Unassigned'}</strong>
                                                            {profile.household_notes ? ` — Notes: "${profile.household_notes}"` : ''}.
                                                        </p>
                                                        <p className="text-xs text-gray-500">
                                                            You can submit a Profile Update Request to pick an existing household, or Barangay Staff will connect your profile in Geo-Mapping.
                                                        </p>
                                                        {isVerified && profile.relationship_to_head === 'Head' && (
                                                            <p className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 max-w-lg mx-auto mt-2">
                                                                Your profile must be linked to a mapped Household structure before adding household members.
                                                            </p>
                                                        )}
                                                    </div>
                                                )}

                                                {(profile.household_member_submissions?.length ?? 0) > 0 && (() => {
                                                    const canManageHeadResubmit =
                                                        isVerified && profile.relationship_to_head === 'Head' && Boolean(profile.household_details);
                                                    return (
                                                        <div className="bg-white border border-gray-200 rounded-xl p-5 space-y-3">
                                                            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3">
                                                                <div>
                                                                    <h3 className="text-sm font-bold text-gray-900 uppercase tracking-wider">
                                                                        Family Member Submissions (Pending / Returned)
                                                                    </h3>
                                                                    <p className="text-xs text-gray-500 mt-0.5">
                                                                        Members appear in the verified household roster after Barangay Admin validation and Punong Barangay approval.
                                                                    </p>
                                                                </div>
                                                            </div>

                                                            {!canManageHeadResubmit && (
                                                                <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                                                                    Only a verified Head of Household linked to a mapped Household can edit or resubmit returned drafts. You may still withdraw pending or returned drafts below.
                                                                </p>
                                                            )}

                                                            <div className="space-y-3">
                                                                {profile.household_member_submissions?.map(sub => {
                                                                    const isSubRejected = sub.request_status === 'REJECTED';
                                                                    const isSubPendingVal = sub.request_status === 'PENDING_VALIDATION';
                                                                    const canWithdraw = isSubPendingVal || isSubRejected;

                                                                    return (
                                                                        <div
                                                                            key={sub.id}
                                                                            className={`rounded-lg border p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                                                                                isSubRejected
                                                                                    ? 'border-red-200 bg-red-50/70'
                                                                                    : sub.request_status === 'PENDING_APPROVAL'
                                                                                    ? 'border-indigo-200 bg-indigo-50/60'
                                                                                    : 'border-amber-200 bg-amber-50/60'
                                                                            }`}
                                                                        >
                                                                            <div className="space-y-1 min-w-0">
                                                                                <div className="flex flex-wrap items-center gap-2">
                                                                                    <span className="px-2 py-0.5 rounded bg-gray-900 text-white text-[11px] font-bold font-mono">
                                                                                        {sub.formatted_id || `RES-${sub.id}`}
                                                                                    </span>
                                                                                    <span className="font-bold text-sm text-gray-900">
                                                                                        {sub.first_name} {sub.middle_name} {sub.last_name} {sub.suffix}
                                                                                    </span>
                                                                                    <span className="px-2 py-0.5 rounded bg-white border border-gray-200 text-xs font-semibold text-gray-700">
                                                                                        {sub.relationship_to_head}
                                                                                    </span>
                                                                                    <span
                                                                                        className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
                                                                                            isSubRejected
                                                                                                ? 'bg-red-100 text-red-800 border border-red-200'
                                                                                                : sub.request_status === 'PENDING_APPROVAL'
                                                                                                ? 'bg-indigo-100 text-indigo-800 border border-indigo-200'
                                                                                                : 'bg-amber-100 text-amber-800 border border-amber-200'
                                                                                        }`}
                                                                                    >
                                                                                        {isSubRejected
                                                                                            ? 'Returned — Needs Revision'
                                                                                            : sub.request_status === 'PENDING_APPROVAL'
                                                                                            ? `Validated${sub.validated_by_username ? ` by ${sub.validated_by_username}` : ''} • Awaiting Captain Approval`
                                                                                            : 'Pending Admin Validation'}
                                                                                    </span>
                                                                                </div>
                                                                                <p className="text-xs text-gray-600">
                                                                                    Birth Date: <strong>{sub.birth_date || '—'}</strong> &middot; Sex: <strong>{sub.sex || '—'}</strong>
                                                                                    {sub.contact_number ? ` · Contact: ${sub.contact_number}` : ''}
                                                                                </p>
                                                                                {isSubRejected && sub.rejection_reason && (
                                                                                    <p className="text-xs text-red-800 font-medium">
                                                                                        Return Reason: {sub.rejection_reason}
                                                                                    </p>
                                                                                )}
                                                                            </div>

                                                                            <div className="flex flex-wrap items-center gap-2 shrink-0">
                                                                                {isSubRejected && (
                                                                                    <button
                                                                                        type="button"
                                                                                        disabled={!canManageHeadResubmit}
                                                                                        onClick={() => {
                                                                                            setEditingMemberSubmission(sub);
                                                                                            setIsMemberModalOpen(true);
                                                                                        }}
                                                                                        title={canManageHeadResubmit ? 'Edit and resubmit this draft' : 'Requires an active linked Head of Household profile'}
                                                                                        className="px-3 py-1.5 text-xs font-bold rounded-lg bg-green-600 text-white hover:bg-green-700 disabled:bg-gray-200 disabled:text-gray-500 disabled:cursor-not-allowed transition-colors"
                                                                                    >
                                                                                        Edit &amp; Resubmit
                                                                                    </button>
                                                                                )}
                                                                                {canWithdraw && (
                                                                                    <button
                                                                                        type="button"
                                                                                        onClick={() => confirmWithdrawMemberSubmission(sub)}
                                                                                        className="px-3 py-1.5 text-xs font-bold rounded-lg bg-white border border-red-300 text-red-700 hover:bg-red-100 transition-colors"
                                                                                    >
                                                                                        Withdraw
                                                                                    </button>
                                                                                )}
                                                                            </div>
                                                                        </div>
                                                                    );
                                                                })}
                                                            </div>
                                                        </div>
                                                    );
                                                })()}
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                </main>
            </div>

            {isMemberModalOpen && profile?.household_details && (
                <HouseholdMemberModal
                    householdId={profile.household_details.id}
                    householdFormattedId={profile.household_details.formatted_id}
                    householdAddress={profile.household_details.address}
                    householdPurok={profile.household_details.purok}
                    headPurok={profile.purok}
                    initialSubmission={editingMemberSubmission}
                    onClose={() => {
                        setIsMemberModalOpen(false);
                        setEditingMemberSubmission(null);
                    }}
                    onSuccess={(updatedProfile, isResubmit) => {
                        setProfile(updatedProfile as UserProfileResponse);
                        setIsMemberModalOpen(false);
                        setEditingMemberSubmission(null);
                        setDialog({
                            isOpen: true,
                            variant: 'success',
                            title: isResubmit ? 'Member Resubmitted' : 'Family Member Submitted',
                            message: isResubmit
                                ? 'Your updated household member record has been sent back to the Barangay Admin Validation Queue.'
                                : 'Your household member record has been submitted to the Barangay Admin Validation Queue for verification and Punong Barangay approval.',
                        });
                    }}
                />
            )}

            <DialogModal {...dialog} onClose={closeDialog} />
        </div>
    );
}
