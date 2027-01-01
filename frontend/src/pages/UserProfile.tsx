import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Check, Copy, Lock, Mail, UserCheck } from 'lucide-react';
import api from '../api';
import { AuthContext } from '../components/AuthContext';
import DialogModal, { type DialogModalProps } from '../components/DialogModal';
import HouseholdMemberModal, {
    type HouseholdMemberSubmission,
    type MemberModalActionKind,
} from '../components/HouseholdMemberModal';
import PasswordInput from '../components/PasswordInput';
import PhoneCountryInput from '../components/PhoneCountryInput';
import { ProtectedAttachmentGallery } from '../components/ProtectedImage';
import ResidentAttachmentsUploader from '../components/ResidentAttachmentsUploader';
import { useSettings } from '../components/SettingsContext';
import {
    getHouseholdPrimaryAlley,
    householdMatchesAlley,
    mergeAlleyOptions,
    normalizeFormPurok,
} from '../utils/alleyHelpers';
import { extractApiError } from '../utils/errorHelpers';
import {
    DISPLAY_NAME_MAX_LENGTH,
    DISPLAY_NAME_MIN_LENGTH,
    PASSWORD_MIN_LENGTH,
    validateDisplayNameInput,
    validatePasswordStrength,
} from '../utils/identityValidation';
import { extractPrimaryRole, isStaffOrAdminRole } from '../utils/menuConfig';
import { validateContactNumber } from '../utils/phoneHelpers';
import {
    CIVIL_STATUS_OPTIONS,
    EMPLOYMENT_STATUS_OPTIONS,
    INHABITANT_TYPE_OPTIONS,
    NOT_IN_LABOR_FORCE_REASON_OPTIONS,
    RELATIONSHIP_OPTIONS,
    SEX_OPTIONS,
    WELFARE_SECTOR_OPTIONS,
    computeIsSeniorCitizen,
    computeYearsOfResidency,
    formatDisplayNameOnly,
    getLocalTodayIso,
    hasIdentityFieldsChanged,
    mergePendingUpdatesIntoFields,
    validateAgeConstrainedFields,
    validatePortalAdultBirthDate,
    type ResidentAttachmentItem,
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
    inhabitant_type?: string;
    residency_start_date?: string | null;
    years_of_residency?: number | null;
    first_name: string;
    middle_name?: string;
    last_name: string;
    suffix?: string;
    birth_date?: string;
    birth_place?: string;
    sex: string;
    civil_status: string;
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
    is_4ps_beneficiary?: boolean;
    is_senior_citizen?: boolean;
    is_pwd?: boolean;
    is_solo_parent?: boolean;
    is_indigenous?: boolean;
    is_ofw?: boolean;
    is_out_of_school?: boolean;
    has_user_account?: boolean;
    has_pending_claim?: boolean;
    is_adult?: boolean;
    request_status?: string;
    approval_type?: string;
    rejection_reason?: string | null;
    pending_updates?: Record<string, unknown>;
    pending_attachments?: ResidentAttachmentItem[];
    update_requested_by?: number | null;
    update_requested_by_username?: string | null;
    update_requested_by_display_name?: string | null;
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
    validated_by_display_name?: string | null;
    request_validated_by_username?: string | null;
    request_validated_by_display_name?: string | null;
    approved_by_username?: string | null;
    approved_by_display_name?: string | null;
    rejection_reason?: string | null;
    pending_updates?: Record<string, unknown>;
    id_picture?: string | null;
    pending_id_picture?: string | null;
    attachments?: ResidentAttachmentItem[];
    pending_attachments?: ResidentAttachmentItem[];
    household_details?: HouseholdDetails | null;
    household_member_submissions?: HouseholdMemberSubmission[];
    available_households?: HouseholdOption[];
    available_alleys?: string[];

    inhabitant_type?: string;
    residency_start_date?: string | null;
    years_of_residency?: number | null;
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
    not_in_labor_force_reason?: string;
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
    purok: string;
    occupation: string;
    employment_status: string;
    not_in_labor_force_reason: string;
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
    residency_start_date: '',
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
    not_in_labor_force_reason: '',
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
    const empStatus = p.employment_status || 'Not in Labor Force';
    return {
        inhabitant_type: p.inhabitant_type || 'NON-MIGRANT',
        residency_start_date: p.residency_start_date || '',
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
        occupation: empStatus === 'Unemployed' ? '' : (p.occupation || ''),
        employment_status: empStatus,
        not_in_labor_force_reason:
            empStatus === 'Not in Labor Force' ? (p.not_in_labor_force_reason || '') : '',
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
    const auth = useContext(AuthContext);
    const isInternalAccount = isStaffOrAdminRole(auth?.user);
    const accountRoleLabel = (extractPrimaryRole(auth?.user) || 'RESIDENT').toUpperCase();
    const [accountDisplayName, setAccountDisplayName] = useState(
        auth?.user?.custom_display_name ?? auth?.user?.display_name ?? ''
    );
    const [savingAccountName, setSavingAccountName] = useState(false);

    // Account Security: Change Password & Change Login Email
    const [showSecurityPanel, setShowSecurityPanel] = useState(false);
    const [pwdForm, setPwdForm] = useState({ currentPassword: '', newPassword: '', confirmPassword: '' });
    const [savingPassword, setSavingPassword] = useState(false);

    const [emailCurrentPassword, setEmailCurrentPassword] = useState('');
    const [newLoginEmail, setNewLoginEmail] = useState('');
    const [emailChallengeToken, setEmailChallengeToken] = useState<string | null>(null);
    const [maskedTargetEmail, setMaskedTargetEmail] = useState('');
    const [emailOtp, setEmailOtp] = useState('');
    const [emailOtpCooldown, setEmailOtpCooldown] = useState(0);
    const [savingEmail, setSavingEmail] = useState(false);

    const [profile, setProfile] = useState<UserProfileResponse | null>(null);
    const [loading, setLoading] = useState(true);
    const [submitting, setSubmitting] = useState(false);

    // Registration / Update Form State
    const [formData, setFormData] = useState<FormState>(DEFAULT_FORM);
    const [householdFilter, setHouseholdFilter] = useState('');
    const [householdDropdownOpen, setHouseholdDropdownOpen] = useState(false);
    const householdBoxRef = useRef<HTMLDivElement | null>(null);
    const [newIdFiles, setNewIdFiles] = useState<File[]>([]);
    const [removedAttachmentIds, setRemovedAttachmentIds] = useState<number[]>([]);
    const [clearLegacyId, setClearLegacyId] = useState(false);
    const [copiedInviteId, setCopiedInviteId] = useState<number | null>(null);

    // Verified Resident View State synced with URL query (?tab=household)
    const [searchParams, setSearchParams] = useSearchParams();
    const verifiedTab: 'profile' | 'household' =
        searchParams.get('tab') === 'household' ? 'household' : 'profile';
    const setVerifiedTab = (tab: 'profile' | 'household') => {
        const next = new URLSearchParams(searchParams);
        if (tab === 'household') {
            next.set('tab', 'household');
        } else {
            next.delete('tab');
        }
        setSearchParams(next, { replace: true });
    };
    const [isEditingUpdate, setIsEditingUpdate] = useState(false);
    const [contactNumber, setContactNumber] = useState('');
    const [emailAddress, setEmailAddress] = useState('');
    const [isMemberModalOpen, setIsMemberModalOpen] = useState(false);
    const [editingMemberSubmission, setEditingMemberSubmission] = useState<HouseholdMemberSubmission | null>(null);
    const [editingApprovedMember, setEditingApprovedMember] = useState<HouseholdMember | null>(null);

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
        const handleClickOutside = (event: MouseEvent) => {
            if (householdBoxRef.current && !householdBoxRef.current.contains(event.target as Node)) {
                setHouseholdDropdownOpen(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    const { activeAlleyNames, settings } = useSettings();
    const migrantThresholdYears = settings?.migrant_to_nonmigrant_years || 5;

    useEffect(() => {
        setAccountDisplayName(auth?.user?.custom_display_name ?? auth?.user?.display_name ?? '');
    }, [auth?.user?.custom_display_name, auth?.user?.display_name]);

    useEffect(() => {
        if (emailOtpCooldown <= 0) return;
        const timer = window.setTimeout(() => setEmailOtpCooldown((prev) => Math.max(0, prev - 1)), 1000);
        return () => window.clearTimeout(timer);
    }, [emailOtpCooldown]);

    const handleChangePassword = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!pwdForm.currentPassword) {
            setDialog({ isOpen: true, variant: 'warning', title: 'Current Password Required', message: 'Please enter your current password.' });
            return;
        }
        const pwdErr = validatePasswordStrength(pwdForm.newPassword, auth?.user?.username);
        if (pwdErr) {
            setDialog({ isOpen: true, variant: 'warning', title: 'Weak New Password', message: pwdErr });
            return;
        }
        if (pwdForm.newPassword !== pwdForm.confirmPassword) {
            setDialog({ isOpen: true, variant: 'warning', title: 'Passwords Do Not Match', message: 'New password and confirmation must match.' });
            return;
        }
        setSavingPassword(true);
        try {
            await api.post('/api/auth/change-password/', {
                current_password: pwdForm.currentPassword,
                new_password: pwdForm.newPassword,
                confirm_password: pwdForm.confirmPassword,
            });
            setPwdForm({ currentPassword: '', newPassword: '', confirmPassword: '' });
            setDialog({
                isOpen: true,
                variant: 'success',
                title: 'Password Updated',
                message: 'Your account password has been changed successfully.',
            });
        } catch (err: unknown) {
            setDialog({
                isOpen: true,
                variant: 'error',
                title: 'Password Change Failed',
                message: extractApiError(err, 'Unable to change your password. Please verify your current password.'),
            });
        } finally {
            setSavingPassword(false);
        }
    };

    const handleRequestEmailChange = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!emailCurrentPassword || !newLoginEmail.trim()) {
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Missing Information',
                message: 'Please enter your current password and new email address.',
            });
            return;
        }
        setSavingEmail(true);
        try {
            const res = await api.post('/api/auth/change-email/request/', {
                current_password: emailCurrentPassword,
                new_email: newLoginEmail.trim(),
            });
            setEmailChallengeToken(res.data.challenge_token);
            setMaskedTargetEmail(res.data.masked_email || newLoginEmail.trim());
            setEmailOtp('');
            setEmailOtpCooldown(res.data?.resend_after ?? 60);
            setDialog({
                isOpen: true,
                variant: 'success',
                title: 'Verification Code Sent',
                message: `We sent a 6-digit verification code to ${res.data.masked_email || newLoginEmail.trim()}. Enter it below to complete your login email update.`,
            });
        } catch (err: unknown) {
            setDialog({
                isOpen: true,
                variant: 'error',
                title: 'Email Change Request Failed',
                message: extractApiError(err, 'Unable to start login email verification.'),
            });
        } finally {
            setSavingEmail(false);
        }
    };

    const handleResendEmailChangeOtp = async () => {
        if (!emailChallengeToken || emailOtpCooldown > 0 || savingEmail) return;
        setSavingEmail(true);
        try {
            const res = await api.post('/api/auth/resend-otp/', { challenge_token: emailChallengeToken });
            if (res.data?.challenge_token) {
                setEmailChallengeToken(res.data.challenge_token);
            }
            setEmailOtpCooldown(res.data?.resend_after ?? 60);
        } catch (err: unknown) {
            setDialog({
                isOpen: true,
                variant: 'error',
                title: 'Resend Failed',
                message: extractApiError(err, 'Unable to resend verification code right now.'),
            });
        } finally {
            setSavingEmail(false);
        }
    };

    const handleConfirmEmailChange = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!emailChallengeToken || emailOtp.trim().length < 6) {
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Invalid Code',
                message: 'Please enter the 6-digit verification code sent to your new email.',
            });
            return;
        }
        setSavingEmail(true);
        try {
            await api.post('/api/auth/change-email/confirm/', {
                challenge_token: emailChallengeToken,
                otp: emailOtp.trim(),
            });
            await auth?.refreshUser();
            setEmailChallengeToken(null);
            setMaskedTargetEmail('');
            setEmailOtp('');
            setEmailCurrentPassword('');
            setNewLoginEmail('');
            setEmailOtpCooldown(0);
            setDialog({
                isOpen: true,
                variant: 'success',
                title: 'Login Email Updated',
                message: 'Your login email address has been updated successfully.',
            });
        } catch (err: unknown) {
            setDialog({
                isOpen: true,
                variant: 'error',
                title: 'Email Verification Failed',
                message: extractApiError(err, 'Invalid or expired verification code.'),
            });
        } finally {
            setSavingEmail(false);
        }
    };

    const handleSaveDisplayName = async (e: React.FormEvent) => {
        e.preventDefault();
        const dnCheck = validateDisplayNameInput(accountDisplayName, {
            allowReservedTitles: isInternalAccount,
        });
        if (dnCheck.error) {
            setDialog({
                isOpen: true,
                variant: 'error',
                title: 'Invalid Display Name',
                message: dnCheck.error,
            });
            return;
        }
        setSavingAccountName(true);
        try {
            await api.patch('/api/auth/me/', { display_name: dnCheck.value });
            await auth?.refreshUser();
            setDialog({
                isOpen: true,
                variant: 'success',
                title: 'Display Name Updated',
                message: 'Your portal display name has been updated.',
            });
        } catch (err: unknown) {
            setDialog({
                isOpen: true,
                variant: 'error',
                title: 'Update Failed',
                message: extractApiError(err, 'Unable to update your display name.'),
            });
        } finally {
            setSavingAccountName(false);
        }
    };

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
            if (name === 'employment_status') {
                if (nextValue === 'Unemployed') {
                    next.occupation = '';
                }
                if (nextValue !== 'Not in Labor Force') {
                    next.not_in_labor_force_reason = '';
                }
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

    const resetAttachmentDraft = () => {
        setNewIdFiles([]);
        setRemovedAttachmentIds([]);
        setClearLegacyId(false);
    };

    const getExistingAttachmentsForEditor = (isUpdateMode: boolean): ResidentAttachmentItem[] => {
        if (!profile) return [];
        if (isUpdateMode) {
            const staged = profile.pending_attachments || [];
            const verified = profile.attachments || [];
            const combined = [...staged, ...verified];
            if (verified.length === 0 && profile.id_picture) {
                const isPdf = profile.id_picture.toLowerCase().split('?')[0].endsWith('.pdf');
                combined.push({
                    id: null,
                    url: profile.id_picture,
                    original_name: 'Verified ID on File',
                    mime_type: isPdf ? 'application/pdf' : 'image/jpeg',
                    file_size: 0,
                    scope: 'APPROVED',
                    is_pdf: isPdf,
                    is_legacy: true,
                });
            }
            return combined;
        }
        if (profile.pending_attachments && profile.pending_attachments.length > 0) {
            return profile.pending_attachments;
        }
        if (profile.attachments && profile.attachments.length > 0) {
            return profile.attachments;
        }
        const legacySrc = profile.pending_id_picture || profile.id_picture;
        if (legacySrc) {
            const isPdf = legacySrc.toLowerCase().split('?')[0].endsWith('.pdf');
            return [
                {
                    id: null,
                    url: legacySrc,
                    original_name: 'Uploaded Valid ID',
                    mime_type: isPdf ? 'application/pdf' : 'image/jpeg',
                    file_size: 0,
                    scope: profile.pending_id_picture ? 'PENDING' : 'APPROVED',
                    is_pdf: isPdf,
                    is_legacy: true,
                },
            ];
        }
        return [];
    };

    const handleToggleRemoveExistingAttachment = (att: ResidentAttachmentItem) => {
        if (att.id !== null) {
            const idVal = att.id;
            setRemovedAttachmentIds(prev =>
                prev.includes(idVal) ? prev.filter(id => id !== idVal) : [...prev, idVal]
            );
        } else {
            setClearLegacyId(prev => !prev);
        }
    };

    const handleCopyInvite = async (member: HouseholdMember) => {
        const registerUrl = `${window.location.origin}/register`;
        const inviteText = `Hi ${member.first_name}, you are already listed in our Barangay San Gabriel census record (${member.formatted_id}). Since you are 18 or older, please create your own resident portal account at ${registerUrl} using your exact full name and birthdate to link your record.`;
        try {
            await navigator.clipboard.writeText(inviteText);
            setCopiedInviteId(member.id);
            window.setTimeout(() => {
                setCopiedInviteId(prev => (prev === member.id ? null : prev));
            }, 2500);
        } catch {
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Copy Registration Invite',
                message: inviteText,
            });
        }
    };

    const openProfileUpdateEditor = (sourceProfile: UserProfileResponse) => {
        const base = profileToForm(sourceProfile);
        const shouldOverlayRejected =
            sourceProfile.request_status === 'REJECTED' &&
            sourceProfile.approval_type === 'UPDATE' &&
            sourceProfile.pending_updates;
        setFormData(
            shouldOverlayRejected
                ? mergePendingUpdatesIntoFields(base, sourceProfile.pending_updates, normalizeFormPurok)
                : base
        );
        resetAttachmentDraft();
        setIsEditingUpdate(true);
    };

    const buildFormDataPayload = (isUpdateRequest: boolean): FormData => {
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
        if (isUpdateRequest) {
            payload.append('request_update', 'true');
        }
        newIdFiles.forEach(file => {
            payload.append('id_documents', file);
        });
        if (removedAttachmentIds.length > 0) {
            payload.append('remove_attachment_ids', JSON.stringify(removedAttachmentIds));
        }
        if (clearLegacyId) {
            payload.append(isUpdateRequest ? 'clear_legacy_id_picture' : 'clear_id_picture', 'true');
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
            resetAttachmentDraft();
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
        const adultDobErr = validatePortalAdultBirthDate(formData.birth_date);
        if (adultDobErr) {
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Age Requirement (18+)',
                message: adultDobErr,
            });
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
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Invalid Profile Details',
                message: ageGuardErr,
            });
            return;
        }
        const phoneError = validateContactNumber(formData.contact_number, true, {
            originalValue: profile?.contact_number,
        });
        if (phoneError) {
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Invalid Contact Number',
                message: phoneError,
            });
            return;
        }
        const existingDocs = getExistingAttachmentsForEditor(false);
        const retainedCount = existingDocs.filter(att =>
            att.id !== null ? !removedAttachmentIds.includes(att.id) : !clearLegacyId
        ).length;
        if (newIdFiles.length === 0 && retainedCount === 0) {
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Valid ID / Document Required',
                message: 'Please attach at least one Valid ID or Proof of Residency before submitting your registration.',
            });
            return;
        }
        setDialog({
            isOpen: true,
            variant: 'confirm',
            title: 'Submit Resident Profile?',
            message: (
                <span>
                    Please confirm that your Full Name (<strong>{formData.first_name} {formData.last_name}</strong>), Birthdate (<strong>{formData.birth_date}</strong>), and uploaded Valid ID / Documents are accurate. Your submission will be reviewed by the Barangay Admin and Punong Barangay.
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
            resetAttachmentDraft();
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
        if (!formData.first_name.trim() || !formData.last_name.trim() || !formData.birth_date) {
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Required Identity Fields',
                message: 'First Name, Last Name, and Birth Date are required.',
            });
            return;
        }
        const adultDobErr = validatePortalAdultBirthDate(formData.birth_date);
        if (adultDobErr) {
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Invalid Birth Date',
                message: adultDobErr,
            });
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
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Invalid Profile Details',
                message: ageGuardErr,
            });
            return;
        }
        const phoneError = validateContactNumber(formData.contact_number, true, {
            originalValue: profile?.contact_number,
        });
        if (phoneError) {
            setDialog({
                isOpen: true,
                variant: 'warning',
                title: 'Invalid Contact Number',
                message: phoneError,
            });
            return;
        }
        const identityChanged = hasIdentityFieldsChanged(profile, formData);
        if (identityChanged) {
            const retainedPendingCount = (profile?.pending_attachments || []).filter(
                (att) => att.id === null || !removedAttachmentIds.includes(att.id)
            ).length;
            if (retainedPendingCount + newIdFiles.length === 0) {
                setDialog({
                    isOpen: true,
                    variant: 'warning',
                    title: 'Supporting ID / Document Required',
                    message:
                        'Changing your legal name, birth date, or sex requires attaching at least one supporting document (e.g., Valid ID, Birth Certificate, or Marriage Certificate).',
                });
                return;
            }
        }
        setDialog({
            isOpen: true,
            variant: 'confirm',
            title: 'Submit Profile Update Request?',
            message: identityChanged
                ? 'Your proposed changes (including legal name, birth date, or sex updates and supporting document) require Admin validation and Punong Barangay approval before updating your official record.'
                : 'Your proposed RBI profile updates require Admin validation and Punong Barangay approval before updating your official record.',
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
            resetAttachmentDraft();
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

    const confirmCancelOrDismissMemberUpdate = (member: HouseholdMember) => {
        const memberName = `${member.first_name} ${member.last_name}`.trim();
        const isRejectedUpdate = member.request_status === 'REJECTED';
        setDialog({
            isOpen: true,
            variant: 'confirm',
            title: isRejectedUpdate ? 'Dismiss Returned Update Notice?' : 'Withdraw Member Update Request?',
            message: isRejectedUpdate
                ? `This will clear the returned update notice for ${memberName} (${member.formatted_id}) while keeping their official record unchanged.`
                : `This will withdraw the pending update request for ${memberName} (${member.formatted_id}). Their live census record remains intact.`,
            confirmText: isRejectedUpdate ? 'Yes, Dismiss Notice' : 'Yes, Withdraw Request',
            onConfirm: async () => {
                setDialog(prev => ({ ...prev, loading: true }));
                try {
                    const res = await api.delete(`/api/user/profile/household-members/${member.id}/`);
                    setProfile(res.data);
                    setDialog({
                        isOpen: true,
                        variant: 'success',
                        title: isRejectedUpdate ? 'Notice Dismissed' : 'Update Request Withdrawn',
                        message: isRejectedUpdate
                            ? `Returned update notice for ${memberName} has been dismissed.`
                            : `Pending update request for ${memberName} has been withdrawn.`,
                    });
                } catch (err: unknown) {
                    setDialog({
                        isOpen: true,
                        variant: 'error',
                        title: 'Action Failed',
                        message: extractApiError(err, 'Could not update the household member request status.'),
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
    const pillBaseClass = 'inline-flex items-center justify-center text-center whitespace-nowrap';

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
                ? formatDisplayNameOnly(profile.request_validated_by_display_name)
                : formatDisplayNameOnly(profile.validated_by_display_name);

        return (
            <div className="bg-gray-50 border border-gray-200 rounded-xl p-4 mb-6">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-3">
                    <span className="text-xs font-bold uppercase tracking-wider text-gray-500">
                        Verification Workflow Progress ({profile.approval_type && profile.approval_type !== 'NONE' ? profile.approval_type : 'VERIFIED'})
                    </span>
                    {profile.formatted_id && (
                        <span className="inline-flex items-center px-2.5 py-0.5 rounded-md text-xs font-bold bg-gray-900 text-white tabular-nums w-fit">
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
                                ? `Validated by: ${validatorName || formatDisplayNameOnly(profile.validated_by_display_name) || 'Admin'}`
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
                                ? `Approved by: ${formatDisplayNameOnly(profile.approved_by_display_name) || 'Captain'}`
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
                    If your Full Name and Birthdate already match an existing Barangay San Gabriel census record, your submission will automatically link as an <strong>Account Claim</strong> to your existing Resident ID (<span className="tabular-nums font-bold">RES-00000</span>) after Admin validation and Punong Barangay approval.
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
                        <label className={labelClass}>Residing Since (Optional)</label>
                        <input
                            type="date"
                            name="residency_start_date"
                            max={getLocalTodayIso()}
                            value={formData.residency_start_date}
                            onChange={handleFieldChange}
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
                                    {eligiblePromo ? ` · Eligible for Non-Migrant promotion (>= ${migrantThresholdYears} yrs)` : ''}
                                </p>
                            );
                        })()}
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
                        <select name="sex" value={formData.sex} onChange={handleFieldChange} required className={inputClass}>
                            {SEX_OPTIONS.map(opt => (
                                <option key={opt} value={opt}>{opt}</option>
                            ))}
                        </select>
                    </div>
                    <div className="md:col-span-3 flex items-end pb-2">
                        <label className="flex items-center gap-2 cursor-pointer">
                            <input type="checkbox" name="is_registered_voter" checked={formData.is_registered_voter} onChange={handleFieldChange} className="w-4 h-4 text-green-600 rounded" />
                            <span className="text-sm font-medium text-gray-700">Registered Voter of Barangay San Gabriel</span>
                        </label>
                    </div>

                    <div>
                        <label className={labelClass}>Last Name *</label>
                        <input type="text" name="last_name" value={formData.last_name} onChange={handleFieldChange} required className={inputClass} />
                    </div>
                    <div>
                        <label className={labelClass}>First Name *</label>
                        <input type="text" name="first_name" value={formData.first_name} onChange={handleFieldChange} required className={inputClass} />
                    </div>
                    <div>
                        <label className={labelClass}>Middle Name</label>
                        <input type="text" name="middle_name" value={formData.middle_name} onChange={handleFieldChange} className={inputClass} />
                    </div>
                    <div>
                        <label className={labelClass}>Suffix</label>
                        <input type="text" name="suffix" value={formData.suffix} onChange={handleFieldChange} placeholder="e.g. Jr, III" className={inputClass} />
                    </div>

                    <div className="md:col-span-2">
                        <label className={labelClass}>Birth Place</label>
                        <input type="text" name="birth_place" value={formData.birth_place} onChange={handleFieldChange} className={inputClass} />
                    </div>
                    <div className="md:col-span-2">
                        <label className={labelClass}>Birth Date * (Must be 18+)</label>
                        <input type="date" name="birth_date" max={getLocalTodayIso()} value={formData.birth_date} onChange={handleFieldChange} required className={inputClass} />
                        <p className="mt-1 text-[11px] text-gray-500">Portal account holders must be 18 years old or older.</p>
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
                    {formData.employment_status === 'Not in Labor Force' && (
                        <div>
                            <label className={labelClass}>Not in Labor Force Reason (Optional)</label>
                            <select
                                name="not_in_labor_force_reason"
                                value={formData.not_in_labor_force_reason}
                                onChange={handleFieldChange}
                                className={inputClass}
                            >
                                <option value="">-- Select Reason (Optional) --</option>
                                {NOT_IN_LABOR_FORCE_REASON_OPTIONS.map(opt => (
                                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                                ))}
                            </select>
                        </div>
                    )}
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
                                <div className="flex flex-wrap items-center gap-2">
                                    {formData.purok && (
                                        <>
                                            <span className={`${pillBaseClass} text-[11px] font-semibold px-2.5 py-0.5 rounded-full bg-green-100 text-green-800 border border-green-200`}>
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
                                            <span className="tabular-nums font-bold text-xs px-1.5 py-0.5 rounded bg-emerald-700 text-white">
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
                                <div className="flex gap-2 items-center">
                                    <input
                                        type="text"
                                        placeholder="Search by Alley (e.g. Alley 1), street address, or HH ID..."
                                        value={householdFilter}
                                        onFocus={() => setHouseholdDropdownOpen(true)}
                                        onChange={(e) => {
                                            setHouseholdFilter(e.target.value);
                                            setHouseholdDropdownOpen(true);
                                        }}
                                        className={`${inputClass} flex-1 min-w-0`}
                                    />
                                    <button
                                        type="button"
                                        onClick={() => setHouseholdDropdownOpen(prev => !prev)}
                                        className="px-3 py-2 border border-gray-300 bg-white rounded-md text-xs sm:text-sm font-semibold text-gray-700 hover:bg-gray-100 shrink-0 inline-flex items-center justify-center whitespace-nowrap"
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
                                                                <span className="tabular-nums font-bold text-xs text-emerald-700">
                                                                    {hh.formatted_id}
                                                                </span>
                                                                {hh.alley_summary && (
                                                                    <span className={`${pillBaseClass} text-[11px] font-semibold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800`}>
                                                                        {hh.alley_summary}
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <p className="text-xs text-gray-700 mt-0.5 break-words">{hh.address}</p>
                                                        </div>
                                                        {typeof hh.member_count === 'number' && hh.member_count > 0 && (
                                                            <span className={`${pillBaseClass} shrink-0 text-[11px] text-gray-500 bg-gray-100 px-2 py-0.5 rounded-full`}>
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

            {(() => {
                const selfIdentityChanged = isUpdateMode && hasIdentityFieldsChanged(profile, formData);
                return (
                    <div>
                        <h3 className="text-sm font-bold text-gray-800 border-b border-gray-200 pb-2 mb-4 uppercase tracking-wide">
                            6. Valid ID / Proof of Residency Documents{' '}
                            {!isUpdateMode
                                ? '*'
                                : selfIdentityChanged
                                ? '(Required for Name, Birthdate, or Sex Changes) *'
                                : '(Optional Supporting Documents)'}
                        </h3>
                        {selfIdentityChanged && (
                            <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                                <strong>Supporting Document Required:</strong> Because you modified your legal name, birth date, or sex, attach at least one Valid ID or civil registry document before submitting.
                            </div>
                        )}
                        <ResidentAttachmentsUploader
                            existingAttachments={getExistingAttachmentsForEditor(isUpdateMode)}
                            removedAttachmentIds={removedAttachmentIds}
                            legacyRemoved={clearLegacyId}
                            onToggleRemoveExisting={handleToggleRemoveExistingAttachment}
                            newFiles={newIdFiles}
                            onAddFiles={(files) => setNewIdFiles(prev => [...prev, ...files])}
                            onRemoveNewFile={(idx) => setNewIdFiles(prev => prev.filter((_, i) => i !== idx))}
                            onValidationError={(msg) =>
                                setDialog({
                                    isOpen: true,
                                    variant: 'error',
                                    title: 'Invalid File',
                                    message: msg,
                                })
                            }
                            required={!isUpdateMode || selfIdentityChanged}
                            disabled={submitting}
                        />
                    </div>
                );
            })()}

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
        const badge = isVerified
            ? { label: 'Verified Resident', tone: 'bg-green-100 text-green-800 border-green-200' }
            : appStatus === 'PENDING_VALIDATION'
            ? { label: 'Pending Admin Validation', tone: 'bg-amber-100 text-amber-800 border-amber-200' }
            : appStatus === 'PENDING_APPROVAL'
            ? { label: 'Pending Captain Approval', tone: 'bg-indigo-100 text-indigo-800 border-indigo-200' }
            : appStatus === 'REJECTED'
            ? { label: 'Returned for Revision', tone: 'bg-red-100 text-red-800 border-red-200' }
            : { label: 'Unlinked Account', tone: 'bg-gray-100 text-gray-700 border-gray-200' };

        return (
            <span className={`${pillBaseClass} shrink-0 px-3 py-1.5 rounded-full text-xs font-bold leading-none border ${badge.tone}`}>
                {badge.label}
            </span>
        );
    };

    return (
        <div className="h-full w-full flex flex-col bg-gray-100 overflow-hidden text-gray-800">
            <div className="flex flex-1 overflow-hidden">
                <main className="flex-1 w-full overflow-y-auto p-3.5 sm:p-6 md:p-8 bg-[#f4f7fa]">
                    <div className="max-w-4xl mx-auto bg-white border border-gray-200 rounded-xl shadow-sm p-4 sm:p-6 md:p-8">
                        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-6 border-b border-gray-200 pb-4">
                                <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-2.5 mb-1">
                                        <h1 className="text-2xl font-bold text-gray-900">
                                            {isInternalAccount ? 'Account Settings & Identity' : 'My Profile & Household'}
                                        </h1>
                                        {profile?.formatted_id && (
                                            <span className={`${pillBaseClass} shrink-0 px-2.5 py-0.5 rounded-md bg-gray-900 text-white text-xs font-bold tabular-nums`}>
                                                {profile.formatted_id}
                                            </span>
                                        )}
                                    </div>
                                    <p className="text-gray-500 text-sm">
                                        {isInternalAccount
                                            ? 'Manage your portal display name, login email, and account password.'
                                            : 'Manage your portal display name, account security, official Barangay San Gabriel RBI registry record, and household link.'}
                                    </p>
                                </div>
                                {(!isInternalAccount || appStatus !== 'UNLINKED') && statusBadge()}
                            </div>

                            {auth?.user && (
                                <div className="mb-6 space-y-4">
                                    <form
                                        onSubmit={handleSaveDisplayName}
                                        className="bg-gray-50 border border-gray-200 rounded-xl p-4 sm:p-5 space-y-3"
                                    >
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <div className="min-w-0 flex-1">
                                                <h2 className="text-sm font-bold text-gray-900 uppercase tracking-wide">
                                                    Account Identity
                                                </h2>
                                                <p className="text-xs text-gray-500 mt-0.5">
                                                    Your login handle (<span className="tabular-nums font-semibold text-gray-700">@{auth.user.username}</span>) is permanent; your Display Name updates how your name appears in the portal.
                                                </p>
                                            </div>
                                            <span className={`${pillBaseClass} shrink-0 px-2.5 py-1 rounded-full text-[11px] font-bold leading-none bg-green-100 text-green-800 border border-green-200`}>
                                                {accountRoleLabel}
                                            </span>
                                        </div>
                                        <div>
                                            <label htmlFor="portal-display-name" className={labelClass}>Portal Display Name (Optional)</label>
                                            <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1.5 items-center">
                                                <input
                                                    id="portal-display-name"
                                                    type="text"
                                                    maxLength={DISPLAY_NAME_MAX_LENGTH}
                                                    placeholder={auth.user.username || 'Enter display name'}
                                                    value={accountDisplayName}
                                                    onChange={(e) => setAccountDisplayName(e.target.value)}
                                                    className={`${inputClass} sm:col-start-1 sm:row-start-1`}
                                                />
                                                <p className="text-[11px] text-gray-500 sm:col-start-1 sm:row-start-2">
                                                    {DISPLAY_NAME_MIN_LENGTH}–{DISPLAY_NAME_MAX_LENGTH} characters
                                                </p>
                                                <button
                                                    type="submit"
                                                    disabled={savingAccountName}
                                                    className="mt-1 sm:mt-0 sm:col-start-2 sm:row-start-1 px-4 py-2 border border-transparent bg-green-600 hover:bg-green-700 text-white text-sm font-semibold rounded-md shadow-sm transition-colors disabled:opacity-50 shrink-0 inline-flex items-center justify-center whitespace-nowrap"
                                                >
                                                    {savingAccountName ? 'Saving...' : 'Save Display Name'}
                                                </button>
                                            </div>
                                        </div>
                                    </form>

                                    <div className="bg-gray-50 border border-gray-200 rounded-xl p-4 sm:p-5">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <div>
                                                <h2 className="text-sm font-bold text-gray-900 uppercase tracking-wide flex items-center gap-1.5">
                                                    <Lock className="w-4 h-4 text-green-700" aria-hidden="true" />
                                                    <span>Account Security</span>
                                                </h2>
                                                <p className="text-xs text-gray-500 mt-0.5">
                                                    Login Email:{' '}
                                                    <span className="font-semibold text-gray-800">{auth.user.email || 'Not set'}</span>
                                                </p>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => setShowSecurityPanel((prev) => !prev)}
                                                className="px-3 py-1.5 rounded-lg border border-gray-300 bg-white text-xs font-semibold text-gray-700 hover:bg-gray-100 transition-colors cursor-pointer"
                                            >
                                                {showSecurityPanel ? 'Hide Security Settings' : 'Manage Password & Email'}
                                            </button>
                                        </div>

                                        {showSecurityPanel && (
                                            <div className="mt-4 pt-4 border-t border-gray-200 grid grid-cols-1 lg:grid-cols-2 gap-5">
                                                {/* Change Password */}
                                                <form onSubmit={handleChangePassword} className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
                                                    <h3 className="text-xs font-bold text-gray-900 uppercase tracking-wider flex items-center gap-1.5">
                                                        <Lock className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                                                        <span>Change Password</span>
                                                    </h3>
                                                    <div>
                                                        <label htmlFor="sec-current-pwd" className={labelClass}>Current Password *</label>
                                                        <PasswordInput
                                                            id="sec-current-pwd"
                                                            required
                                                            autoComplete="current-password"
                                                            value={pwdForm.currentPassword}
                                                            onChange={(e) => setPwdForm((p) => ({ ...p, currentPassword: e.target.value }))}
                                                            className={inputClass}
                                                        />
                                                    </div>
                                                    <div>
                                                        <label htmlFor="sec-new-pwd" className={labelClass}>New Password *</label>
                                                        <PasswordInput
                                                            id="sec-new-pwd"
                                                            required
                                                            minLength={PASSWORD_MIN_LENGTH}
                                                            autoComplete="new-password"
                                                            value={pwdForm.newPassword}
                                                            onChange={(e) => setPwdForm((p) => ({ ...p, newPassword: e.target.value }))}
                                                            placeholder="Min. 8 chars (upper, lower, number, symbol)"
                                                            className={inputClass}
                                                        />
                                                    </div>
                                                    <div>
                                                        <label htmlFor="sec-confirm-pwd" className={labelClass}>Confirm New Password *</label>
                                                        <PasswordInput
                                                            id="sec-confirm-pwd"
                                                            required
                                                            minLength={PASSWORD_MIN_LENGTH}
                                                            autoComplete="new-password"
                                                            value={pwdForm.confirmPassword}
                                                            onChange={(e) => setPwdForm((p) => ({ ...p, confirmPassword: e.target.value }))}
                                                            className={inputClass}
                                                        />
                                                    </div>
                                                    <button
                                                        type="submit"
                                                        disabled={savingPassword}
                                                        className="w-full py-2 px-4 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition-colors disabled:opacity-50 cursor-pointer"
                                                    >
                                                        {savingPassword ? 'Updating Password...' : 'Update Password'}
                                                    </button>
                                                </form>

                                                {/* Change Login Email */}
                                                {!emailChallengeToken ? (
                                                    <form onSubmit={handleRequestEmailChange} className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
                                                        <h3 className="text-xs font-bold text-gray-900 uppercase tracking-wider flex items-center gap-1.5">
                                                            <Mail className="w-3.5 h-3.5 text-blue-600" aria-hidden="true" />
                                                            <span>Change Login Email</span>
                                                        </h3>
                                                        <p className="text-[11px] text-gray-500">
                                                            Verify your current password and confirm the 6-digit code sent to your new login email.
                                                        </p>
                                                        <div>
                                                            <label htmlFor="sec-email-pwd" className={labelClass}>Current Password *</label>
                                                            <PasswordInput
                                                                id="sec-email-pwd"
                                                                required
                                                                autoComplete="current-password"
                                                                value={emailCurrentPassword}
                                                                onChange={(e) => setEmailCurrentPassword(e.target.value)}
                                                                className={inputClass}
                                                            />
                                                        </div>
                                                        <div>
                                                            <label htmlFor="sec-new-email" className={labelClass}>New Login Email *</label>
                                                            <input
                                                                id="sec-new-email"
                                                                type="email"
                                                                required
                                                                value={newLoginEmail}
                                                                onChange={(e) => setNewLoginEmail(e.target.value)}
                                                                placeholder="new.email@example.com"
                                                                className={inputClass}
                                                            />
                                                        </div>
                                                        <button
                                                            type="submit"
                                                            disabled={savingEmail}
                                                            className="w-full py-2 px-4 rounded-md bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold transition-colors disabled:opacity-50 cursor-pointer"
                                                        >
                                                            {savingEmail ? 'Sending Code...' : 'Send Verification Code'}
                                                        </button>
                                                    </form>
                                                ) : (
                                                    <form onSubmit={handleConfirmEmailChange} className="bg-white border border-blue-200 rounded-xl p-4 space-y-3">
                                                        <h3 className="text-xs font-bold text-gray-900 uppercase tracking-wider flex items-center gap-1.5">
                                                            <Mail className="w-3.5 h-3.5 text-blue-600" aria-hidden="true" />
                                                            <span>Confirm New Login Email</span>
                                                        </h3>
                                                        <div className="rounded-md bg-blue-50 border border-blue-100 px-3 py-2 text-xs text-blue-900">
                                                            Code sent to <strong>{maskedTargetEmail}</strong>
                                                        </div>
                                                        <div>
                                                            <label htmlFor="sec-email-otp" className={labelClass}>6-Digit OTP Code *</label>
                                                            <input
                                                                id="sec-email-otp"
                                                                type="text"
                                                                inputMode="numeric"
                                                                pattern="[0-9]{6}"
                                                                autoComplete="one-time-code"
                                                                maxLength={6}
                                                                required
                                                                value={emailOtp}
                                                                onChange={(e) => setEmailOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                                                                placeholder="123456"
                                                                className={`${inputClass} text-center tracking-widest tabular-nums font-bold`}
                                                            />
                                                        </div>
                                                        <div className="flex gap-2">
                                                            <button
                                                                type="submit"
                                                                disabled={savingEmail || emailOtp.length < 6}
                                                                className="flex-1 py-2 px-3 rounded-md bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold transition-colors disabled:opacity-50 cursor-pointer"
                                                            >
                                                                {savingEmail ? 'Confirming...' : 'Confirm Email'}
                                                            </button>
                                                            <button
                                                                type="button"
                                                                onClick={() => {
                                                                    setEmailChallengeToken(null);
                                                                    setEmailOtp('');
                                                                }}
                                                                className="px-3 py-2 rounded-md border border-gray-300 bg-white text-xs font-semibold text-gray-700 hover:bg-gray-50 cursor-pointer"
                                                            >
                                                                Cancel
                                                            </button>
                                                        </div>
                                                        <div className="text-center text-xs text-gray-500">
                                                            {emailOtpCooldown > 0 ? (
                                                                <span>Resend available in {emailOtpCooldown}s</span>
                                                            ) : (
                                                                <button
                                                                    type="button"
                                                                    disabled={savingEmail}
                                                                    onClick={handleResendEmailChangeOtp}
                                                                    className="font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
                                                                >
                                                                    Resend Verification Code
                                                                </button>
                                                            )}
                                                        </div>
                                                    </form>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                </div>
                            )}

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
                                        <div className="min-w-0 flex-1">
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
                                            className="px-3.5 py-2 bg-white border border-red-300 text-red-700 text-xs font-bold rounded-lg hover:bg-red-100 shrink-0 inline-flex items-center justify-center whitespace-nowrap"
                                        >
                                            {isVerified ? 'Dismiss Notice' : 'Cancel & Start Over'}
                                        </button>
                                    </div>
                                )}

                                {/* STATE A: UNLINKED OR RETURNED REGISTRATION / CLAIM FORM */}
                                {(!isInternalAccount || appStatus !== 'UNLINKED') && !isVerified && (appStatus === 'UNLINKED' || appStatus === 'REJECTED') && (
                                    renderRbiFormFields(false, handleSubmitRegistration)
                                )}

                                {/* STATE B: PENDING ADMIN VALIDATION OR CAPTAIN APPROVAL */}
                                {!isVerified && (appStatus === 'PENDING_VALIDATION' || appStatus === 'PENDING_APPROVAL') && (
                                    <div className="space-y-6">
                                        <div className="p-5 bg-gray-50 rounded-xl border border-gray-200">
                                            <div className="flex flex-wrap justify-between items-center gap-2 mb-4 border-b border-gray-200 pb-3">
                                                <div className="min-w-0 flex-1">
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
                                                <div>
                                                    <span className="block text-xs font-bold text-gray-500 uppercase">Residing Since</span>
                                                    <span className="font-semibold text-gray-900">
                                                        {profile.residency_start_date
                                                            ? `${profile.residency_start_date}${profile.years_of_residency !== null && profile.years_of_residency !== undefined ? ` (${profile.years_of_residency} yrs)` : ''}`
                                                            : '—'}
                                                    </span>
                                                </div>
                                                <div>
                                                    <span className="block text-xs font-bold text-gray-500 uppercase">Employment Status</span>
                                                    <span className="font-semibold text-gray-900">
                                                        {profile.employment_status || '—'}
                                                        {profile.employment_status === 'Not in Labor Force' && profile.not_in_labor_force_reason
                                                            ? ` (${profile.not_in_labor_force_reason})`
                                                            : ''}
                                                    </span>
                                                </div>
                                            </div>

                                            <div className="mt-5 pt-4 border-t border-gray-200">
                                                <span className="block text-xs font-bold text-gray-500 uppercase mb-2">Uploaded Valid ID / Documents</span>
                                                <ProtectedAttachmentGallery
                                                    attachments={
                                                        (profile.pending_attachments?.length ?? 0) > 0
                                                            ? profile.pending_attachments
                                                            : profile.attachments
                                                    }
                                                    fallbackSrc={profile.pending_id_picture || profile.id_picture}
                                                    emptyText="No ID or proof of residency attached."
                                                />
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
                                                    onClick={() => { setVerifiedTab('profile'); setIsEditingUpdate(false); resetAttachmentDraft(); }}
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
                                                    onClick={() => { setVerifiedTab('household'); setIsEditingUpdate(false); resetAttachmentDraft(); }}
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
                                                    onClick={() => openProfileUpdateEditor(profile)}
                                                    className="px-4 py-1.5 bg-green-50 text-green-700 border border-green-200 rounded-lg text-xs font-bold hover:bg-green-100 transition-colors"
                                                >
                                                    {reqStatus === 'REJECTED' && profile.approval_type === 'UPDATE'
                                                        ? 'Edit & Resubmit Profile Update'
                                                        : 'Request Profile Update'}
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
                                                            Validated by <span className="font-bold text-gray-900">{formatDisplayNameOnly(profile.validated_by_display_name) || 'Admin'}</span> &middot; Approved by <span className="font-bold text-gray-900">{formatDisplayNameOnly(profile.approved_by_display_name) || 'Captain'}</span>
                                                        </div>
                                                    </div>

                                                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4 text-sm">
                                                        <div>
                                                            <label className="block text-xs font-bold text-gray-500 uppercase">Resident ID</label>
                                                            <p className="mt-0.5 font-bold tabular-nums text-gray-900">{profile.formatted_id}</p>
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
                                                            <label className="block text-xs font-bold text-gray-500 uppercase">Residing Since &amp; Duration</label>
                                                            <p className="mt-0.5 font-semibold text-gray-900">
                                                                {profile.residency_start_date
                                                                    ? `${profile.residency_start_date}${profile.years_of_residency !== null && profile.years_of_residency !== undefined ? ` (${profile.years_of_residency} yrs)` : ''}`
                                                                    : '—'}
                                                            </p>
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
                                                                {profile.occupation || '—'}{' '}
                                                                {profile.employment_status
                                                                    ? `(${profile.employment_status}${profile.employment_status === 'Not in Labor Force' && profile.not_in_labor_force_reason ? ` — ${profile.not_in_labor_force_reason}` : ''})`
                                                                    : ''}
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
                                                        {profile.is_4ps_beneficiary && <span className={`${pillBaseClass} bg-purple-100 text-purple-800 px-2.5 py-0.5 rounded text-xs font-bold`}>4Ps Beneficiary</span>}
                                                        {profile.is_senior_citizen && <span className={`${pillBaseClass} bg-orange-100 text-orange-800 px-2.5 py-0.5 rounded text-xs font-bold`}>Senior Citizen</span>}
                                                        {profile.is_pwd && <span className={`${pillBaseClass} bg-blue-100 text-blue-800 px-2.5 py-0.5 rounded text-xs font-bold`}>PWD</span>}
                                                        {profile.is_solo_parent && <span className={`${pillBaseClass} bg-pink-100 text-pink-800 px-2.5 py-0.5 rounded text-xs font-bold`}>Solo Parent</span>}
                                                        {profile.is_indigenous && <span className={`${pillBaseClass} bg-yellow-100 text-yellow-800 px-2.5 py-0.5 rounded text-xs font-bold`}>Indigenous (IP)</span>}
                                                        {profile.is_ofw && <span className={`${pillBaseClass} bg-cyan-100 text-cyan-800 px-2.5 py-0.5 rounded text-xs font-bold`}>OFW</span>}
                                                        {profile.is_out_of_school && <span className={`${pillBaseClass} bg-red-100 text-red-800 px-2.5 py-0.5 rounded text-xs font-bold`}>Out of School</span>}
                                                    </div>

                                                    {((profile.attachments?.length ?? 0) > 0 || profile.id_picture) && (
                                                        <div className="mt-4 pt-4 border-t border-gray-200">
                                                            <span className="block text-xs font-bold text-gray-500 uppercase mb-2">Verified ID / Documents on File</span>
                                                            <ProtectedAttachmentGallery
                                                                attachments={profile.attachments}
                                                                fallbackSrc={profile.id_picture}
                                                                compact
                                                            />
                                                        </div>
                                                    )}
                                                    {(reqStatus === 'PENDING_VALIDATION' || reqStatus === 'PENDING_APPROVAL') &&
                                                        ((profile.pending_attachments?.length ?? 0) > 0 || profile.pending_id_picture) && (
                                                            <div className="mt-4 pt-4 border-t border-amber-200 bg-amber-50/40 rounded-lg p-3">
                                                                <span className="block text-xs font-bold text-amber-800 uppercase mb-2">
                                                                    Pending Update Supporting Documents
                                                                </span>
                                                                <ProtectedAttachmentGallery
                                                                    attachments={profile.pending_attachments}
                                                                    fallbackSrc={profile.pending_id_picture}
                                                                    compact
                                                                />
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
                                            renderRbiFormFields(true, handleUpdateRequestSubmit, () => {
                                                setIsEditingUpdate(false);
                                                resetAttachmentDraft();
                                            })
                                        )}

                                        {verifiedTab === 'household' && (() => {
                                            const isVerifiedHead = isVerified && profile.relationship_to_head === 'Head';
                                            const adultMembersNeedingAccount = isVerifiedHead && profile.household_details
                                                ? profile.household_details.residents.filter(
                                                    m => m.id !== profile.id && m.is_adult && !m.has_user_account && !m.has_pending_claim
                                                )
                                                : [];

                                            return (
                                            <div className="space-y-5">
                                                {profile.household_details ? (
                                                    <div className="space-y-5">
                                                        {adultMembersNeedingAccount.length > 0 && (
                                                            <div className="bg-amber-50 border border-amber-300 rounded-xl p-4 sm:p-5 space-y-3 shadow-xs">
                                                                <div className="flex items-start gap-3">
                                                                    <div className="p-2 rounded-lg bg-amber-100 text-amber-800 shrink-0">
                                                                        <UserCheck className="w-5 h-5" />
                                                                    </div>
                                                                    <div className="min-w-0 flex-1">
                                                                        <h3 className="text-sm font-bold text-amber-950">
                                                                            Adult Household Members — Account Registration Needed
                                                                        </h3>
                                                                        <p className="text-xs text-amber-900 mt-1 leading-relaxed">
                                                                            The following household {adultMembersNeedingAccount.length === 1 ? 'member is' : 'members are'} now 18 years or older and should register and verify their own barangay portal account so their profile links to their existing census record:
                                                                        </p>
                                                                    </div>
                                                                </div>
                                                                <div className="space-y-2 pl-0 sm:pl-12">
                                                                    {adultMembersNeedingAccount.map(adult => {
                                                                        const isCopied = copiedInviteId === adult.id;
                                                                        return (
                                                                            <div
                                                                                key={adult.id}
                                                                                className="flex flex-wrap items-center justify-between gap-2 bg-white border border-amber-200 rounded-lg px-3 py-2"
                                                                            >
                                                                                <div className="min-w-0">
                                                                                    <span className="text-sm font-bold text-gray-900">
                                                                                        {adult.first_name} {adult.middle_name ? `${adult.middle_name} ` : ''}{adult.last_name}{adult.suffix ? ` ${adult.suffix}` : ''}
                                                                                    </span>
                                                                                    <span className="ml-2 text-[11px] tabular-nums font-semibold text-gray-500">
                                                                                        {adult.formatted_id} · {adult.relationship_to_head}
                                                                                    </span>
                                                                                </div>
                                                                                <button
                                                                                    type="button"
                                                                                    onClick={() => handleCopyInvite(adult)}
                                                                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-bold bg-amber-600 text-white hover:bg-amber-700 transition-colors shrink-0"
                                                                                >
                                                                                    {isCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                                                                                    <span>{isCopied ? 'Invite Copied!' : 'Copy Registration Invite'}</span>
                                                                                </button>
                                                                            </div>
                                                                        );
                                                                    })}
                                                                </div>
                                                            </div>
                                                        )}

                                                        <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-5">
                                                            <div className="flex flex-wrap justify-between items-start gap-3 mb-4">
                                                                <div className="min-w-0 flex-1">
                                                                    <span className={`${pillBaseClass} px-2.5 py-0.5 rounded bg-emerald-700 text-white text-xs font-bold tabular-nums mb-1.5`}>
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
                                                                    <span className={`${pillBaseClass} px-2.5 py-1 bg-white border border-emerald-200 rounded-lg font-semibold text-emerald-900`}>
                                                                        {profile.household_details.housing_status || 'N/A'}
                                                                    </span>
                                                                    <span className={`${pillBaseClass} px-2.5 py-1 bg-white border border-emerald-200 rounded-lg font-semibold text-emerald-900`}>
                                                                        {profile.household_details.dwelling_type || 'N/A'}
                                                                    </span>
                                                                    {isVerified && profile.relationship_to_head === 'Head' && (
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => {
                                                                                setEditingApprovedMember(null);
                                                                                setEditingMemberSubmission(null);
                                                                                setIsMemberModalOpen(true);
                                                                            }}
                                                                            className="px-3.5 py-1.5 bg-green-600 text-white rounded-lg font-bold hover:bg-green-700 transition-colors shadow-xs inline-flex items-center justify-center whitespace-nowrap shrink-0"
                                                                        >
                                                                            + Add Household Member
                                                                        </button>
                                                                    )}
                                                                </div>
                                                            </div>

                                                            <div className="bg-white rounded-lg border border-emerald-100 overflow-x-auto">
                                                                <table className="w-full text-left text-sm">
                                                                    <thead className="bg-gray-50 border-b border-gray-200 text-xs uppercase text-gray-500 whitespace-nowrap">
                                                                        <tr>
                                                                            <th className="px-4 py-3">Resident ID</th>
                                                                            <th className="px-4 py-3">Member Name</th>
                                                                            <th className="px-4 py-3">Relationship</th>
                                                                            <th className="px-4 py-3">Sex</th>
                                                                            <th className="px-4 py-3">Civil Status</th>
                                                                            {isVerifiedHead && <th className="px-4 py-3">Portal Account</th>}
                                                                            {isVerifiedHead && <th className="px-4 py-3">Actions / Updates</th>}
                                                                        </tr>
                                                                    </thead>
                                                                    <tbody className="divide-y divide-gray-100">
                                                                        {profile.household_details.residents.map(member => {
                                                                            const isSelfRow = member.id === profile.id;
                                                                            const isMemberUpdate = member.approval_type === 'UPDATE';
                                                                            const isUpdatePendingVal = isMemberUpdate && member.request_status === 'PENDING_VALIDATION';
                                                                            const isUpdatePendingApp = isMemberUpdate && member.request_status === 'PENDING_APPROVAL';
                                                                            const isUpdateRejected = isMemberUpdate && member.request_status === 'REJECTED';
                                                                            const isOwnedByHead =
                                                                                (Boolean(auth?.user?.username) && member.update_requested_by_username === auth?.user?.username) ||
                                                                                (member.update_requested_by == null && !member.has_user_account);

                                                                            return (
                                                                                <tr key={member.id} className={isSelfRow ? 'bg-green-50/70' : ''}>
                                                                                    <td className="px-4 py-3 tabular-nums font-bold text-xs text-gray-800 whitespace-nowrap">
                                                                                        {member.formatted_id}
                                                                                    </td>
                                                                                    <td className="px-4 py-3 font-semibold text-gray-900 whitespace-nowrap">
                                                                                        {member.first_name} {member.last_name} {member.suffix}
                                                                                        {isSelfRow && (
                                                                                            <span className={`${pillBaseClass} ml-2 text-[10px] px-1.5 py-0.5 rounded bg-green-600 text-white font-bold uppercase align-middle`}>
                                                                                                You
                                                                                            </span>
                                                                                        )}
                                                                                    </td>
                                                                                    <td className="px-4 py-3">
                                                                                        <span className={`${pillBaseClass} px-2 py-0.5 rounded text-xs font-bold ${member.relationship_to_head === 'Head' ? 'bg-emerald-100 text-emerald-800' : 'bg-gray-100 text-gray-700'}`}>
                                                                                            {member.relationship_to_head}
                                                                                        </span>
                                                                                    </td>
                                                                                    <td className="px-4 py-3 text-gray-600">{member.sex}</td>
                                                                                    <td className="px-4 py-3 text-gray-600">{member.civil_status}</td>
                                                                                    {isVerifiedHead && (
                                                                                        <td className="px-4 py-3 whitespace-nowrap">
                                                                                            {member.has_user_account ? (
                                                                                                <span className={`${pillBaseClass} px-2 py-0.5 rounded text-[11px] font-bold bg-green-100 text-green-800`}>
                                                                                                    Account Active
                                                                                                </span>
                                                                                            ) : member.has_pending_claim ? (
                                                                                                <span className={`${pillBaseClass} px-2 py-0.5 rounded text-[11px] font-bold bg-indigo-100 text-indigo-800`}>
                                                                                                    Claim Pending
                                                                                                </span>
                                                                                            ) : member.is_adult ? (
                                                                                                <span className={`${pillBaseClass} px-2 py-0.5 rounded text-[11px] font-bold bg-amber-100 text-amber-800 border border-amber-300`}>
                                                                                                    Age 18+ · Register Account
                                                                                                </span>
                                                                                            ) : (
                                                                                                <span className={`${pillBaseClass} px-2 py-0.5 rounded text-[11px] font-semibold bg-gray-100 text-gray-500`}>
                                                                                                    Minor
                                                                                                </span>
                                                                                            )}
                                                                                        </td>
                                                                                    )}
                                                                                    {isVerifiedHead && (
                                                                                        <td className="px-4 py-3 whitespace-nowrap">
                                                                                            {isSelfRow ? (
                                                                                                reqStatus === 'PENDING_VALIDATION' || reqStatus === 'PENDING_APPROVAL' ? (
                                                                                                    <button
                                                                                                        type="button"
                                                                                                        onClick={() => setVerifiedTab('profile')}
                                                                                                        className="px-2.5 py-1 rounded text-xs font-bold bg-amber-100 text-amber-800 hover:bg-amber-200 transition-colors"
                                                                                                    >
                                                                                                        View Self Update
                                                                                                    </button>
                                                                                                ) : (
                                                                                                    <button
                                                                                                        type="button"
                                                                                                        onClick={() => {
                                                                                                            setVerifiedTab('profile');
                                                                                                            openProfileUpdateEditor(profile);
                                                                                                        }}
                                                                                                        className="px-2.5 py-1 rounded text-xs font-bold bg-green-50 text-green-700 border border-green-200 hover:bg-green-100 transition-colors"
                                                                                                    >
                                                                                                        Update My Profile
                                                                                                    </button>
                                                                                                )
                                                                                            ) : member.has_pending_claim ? (
                                                                                                <span className={`${pillBaseClass} px-2 py-0.5 rounded text-[11px] font-semibold bg-gray-100 text-gray-500`}>
                                                                                                    Claim Under Review
                                                                                                </span>
                                                                                            ) : isUpdatePendingVal ? (
                                                                                                <div className="flex items-center gap-1.5">
                                                                                                    <span className={`${pillBaseClass} px-2 py-0.5 rounded text-[11px] font-bold bg-amber-100 text-amber-800`}>
                                                                                                        {isOwnedByHead ? 'Update: Pending Validation' : 'Member Update Pending'}
                                                                                                    </span>
                                                                                                    {isOwnedByHead && (
                                                                                                        <button
                                                                                                            type="button"
                                                                                                            onClick={() => confirmCancelOrDismissMemberUpdate(member)}
                                                                                                            className="px-2 py-0.5 rounded text-[11px] font-bold border border-red-200 text-red-700 bg-white hover:bg-red-50 transition-colors"
                                                                                                        >
                                                                                                            Withdraw
                                                                                                        </button>
                                                                                                    )}
                                                                                                </div>
                                                                                            ) : isUpdatePendingApp ? (
                                                                                                <span className={`${pillBaseClass} px-2 py-0.5 rounded text-[11px] font-bold bg-indigo-100 text-indigo-800`}>
                                                                                                    {isOwnedByHead ? 'Update: Pending Approval' : 'Member Update Pending'}
                                                                                                </span>
                                                                                            ) : isUpdateRejected && isOwnedByHead ? (
                                                                                                <div className="flex items-center gap-1.5">
                                                                                                    <span className={`${pillBaseClass} px-2 py-0.5 rounded text-[11px] font-bold bg-red-100 text-red-800`}>
                                                                                                        Returned
                                                                                                    </span>
                                                                                                    <button
                                                                                                        type="button"
                                                                                                        onClick={() => {
                                                                                                            setEditingMemberSubmission(null);
                                                                                                            setEditingApprovedMember(member);
                                                                                                            setIsMemberModalOpen(true);
                                                                                                        }}
                                                                                                        className="px-2.5 py-1 rounded text-xs font-bold bg-green-600 text-white hover:bg-green-700 transition-colors"
                                                                                                    >
                                                                                                        Edit &amp; Resubmit
                                                                                                    </button>
                                                                                                    <button
                                                                                                        type="button"
                                                                                                        onClick={() => confirmCancelOrDismissMemberUpdate(member)}
                                                                                                        className="px-2 py-1 rounded text-xs font-bold bg-white border border-red-300 text-red-700 hover:bg-red-50 transition-colors"
                                                                                                    >
                                                                                                        Dismiss
                                                                                                    </button>
                                                                                                </div>
                                                                                            ) : (
                                                                                                <button
                                                                                                    type="button"
                                                                                                    onClick={() => {
                                                                                                        setEditingMemberSubmission(null);
                                                                                                        setEditingApprovedMember(member);
                                                                                                        setIsMemberModalOpen(true);
                                                                                                    }}
                                                                                                    className="px-2.5 py-1 rounded text-xs font-bold bg-green-50 text-green-700 border border-green-200 hover:bg-green-100 transition-colors"
                                                                                                >
                                                                                                    Request Update
                                                                                                </button>
                                                                                            )}
                                                                                        </td>
                                                                                    )}
                                                                                </tr>
                                                                            );
                                                                        })}
                                                                    </tbody>
                                                                </table>
                                                            </div>
                                                            {isVerifiedHead && (() => {
                                                                const memberUpdateItems = profile.household_details.residents.filter(
                                                                    (m) =>
                                                                        m.id !== profile.id &&
                                                                        m.approval_type === 'UPDATE' &&
                                                                        ['PENDING_VALIDATION', 'PENDING_APPROVAL', 'REJECTED'].includes(m.request_status || '') &&
                                                                        ((Boolean(auth?.user?.username) && m.update_requested_by_username === auth?.user?.username) || (m.update_requested_by == null && !m.has_user_account))
                                                                );
                                                                if (memberUpdateItems.length === 0) return null;
                                                                return (
                                                                    <div className="bg-white rounded-lg border border-gray-200 p-4 space-y-2.5">
                                                                        <h4 className="text-xs font-bold uppercase tracking-wider text-gray-600">
                                                                            Household Member Update Requests ({memberUpdateItems.length})
                                                                        </h4>
                                                                        <div className="space-y-2">
                                                                            {memberUpdateItems.map((m) => (
                                                                                <div
                                                                                    key={`upd-${m.id}`}
                                                                                    className={`p-3 rounded-lg border flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs ${
                                                                                        m.request_status === 'REJECTED'
                                                                                            ? 'bg-red-50 border-red-200'
                                                                                            : m.request_status === 'PENDING_APPROVAL'
                                                                                            ? 'bg-indigo-50 border-indigo-200'
                                                                                            : 'bg-amber-50 border-amber-200'
                                                                                    }`}
                                                                                >
                                                                                    <div className="space-y-0.5">
                                                                                        <p className="font-bold text-gray-900">
                                                                                            {m.first_name} {m.last_name}{' '}
                                                                                            <span className="tabular-nums text-gray-600">({m.formatted_id})</span>
                                                                                        </p>
                                                                                        {m.request_status === 'REJECTED' && m.rejection_reason && (
                                                                                            <p className="text-red-800 font-medium">
                                                                                                Return Reason: {m.rejection_reason}
                                                                                            </p>
                                                                                        )}
                                                                                    </div>
                                                                                    <div className="flex items-center gap-2 shrink-0">
                                                                                        {m.request_status === 'REJECTED' && (
                                                                                            <button
                                                                                                type="button"
                                                                                                onClick={() => {
                                                                                                    setEditingMemberSubmission(null);
                                                                                                    setEditingApprovedMember(m);
                                                                                                    setIsMemberModalOpen(true);
                                                                                                }}
                                                                                                className="px-2.5 py-1 rounded font-bold bg-green-600 text-white hover:bg-green-700"
                                                                                            >
                                                                                                Edit &amp; Resubmit
                                                                                            </button>
                                                                                        )}
                                                                                        {(m.request_status === 'PENDING_VALIDATION' || m.request_status === 'REJECTED') && (
                                                                                            <button
                                                                                                type="button"
                                                                                                onClick={() => confirmCancelOrDismissMemberUpdate(m)}
                                                                                                className="px-2.5 py-1 rounded font-bold bg-white border border-red-300 text-red-700 hover:bg-red-100"
                                                                                            >
                                                                                                {m.request_status === 'REJECTED' ? 'Dismiss' : 'Withdraw'}
                                                                                            </button>
                                                                                        )}
                                                                                    </div>
                                                                                </div>
                                                                            ))}
                                                                        </div>
                                                                    </div>
                                                                );
                                                            })()}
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
                                                                            <div className="space-y-1 min-w-0 flex-1">
                                                                                <div className="flex flex-wrap items-center gap-2">
                                                                                    <span className={`${pillBaseClass} shrink-0 px-2 py-0.5 rounded bg-gray-900 text-white text-[11px] font-bold tabular-nums`}>
                                                                                        {sub.formatted_id || `RES-${sub.id}`}
                                                                                    </span>
                                                                                    <span className="font-bold text-sm text-gray-900">
                                                                                        {sub.first_name} {sub.middle_name} {sub.last_name} {sub.suffix}
                                                                                    </span>
                                                                                    <span className={`${pillBaseClass} shrink-0 px-2 py-0.5 rounded bg-white border border-gray-200 text-xs font-semibold text-gray-700`}>
                                                                                        {sub.relationship_to_head}
                                                                                    </span>
                                                                                    <span
                                                                                        className={`inline-flex items-center justify-center text-center px-2.5 py-0.5 rounded-full text-[11px] font-bold ${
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
                                                                                            ? `Validated${formatDisplayNameOnly(sub.validated_by_display_name) ? ` by ${formatDisplayNameOnly(sub.validated_by_display_name)}` : ''} • Awaiting Captain Approval`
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
                                                                                            setEditingApprovedMember(null);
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
                                            );
                                        })()}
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
                    targetMember={editingApprovedMember}
                    onClose={() => {
                        setIsMemberModalOpen(false);
                        setEditingMemberSubmission(null);
                        setEditingApprovedMember(null);
                    }}
                    onSuccess={(updatedProfile, actionKind: MemberModalActionKind) => {
                        setProfile(updatedProfile as UserProfileResponse);
                        setIsMemberModalOpen(false);
                        setEditingMemberSubmission(null);
                        setEditingApprovedMember(null);
                        const copyByKind: Record<MemberModalActionKind, { title: string; message: string }> = {
                            create: {
                                title: 'Family Member Submitted',
                                message:
                                    'Your household member record has been submitted to the Barangay Admin Validation Queue for verification and Punong Barangay approval.',
                            },
                            resubmit_draft: {
                                title: 'Member Resubmitted',
                                message:
                                    'Your updated household member record has been sent back to the Barangay Admin Validation Queue.',
                            },
                            update_member: {
                                title: 'Member Update Submitted',
                                message:
                                    'Your household member update request has been sent to the Barangay Admin Validation Queue. Their live record stays active until approved.',
                            },
                            resubmit_update: {
                                title: 'Member Update Resubmitted',
                                message:
                                    'Your revised household member update request has been sent back to the Barangay Admin Validation Queue.',
                            },
                        };
                        setDialog({
                            isOpen: true,
                            variant: 'success',
                            ...copyByKind[actionKind],
                        });
                    }}
                />
            )}

            <DialogModal {...dialog} onClose={closeDialog} />
        </div>
    );
}
