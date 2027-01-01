import { sortByLabelNaturally, sortStringsNaturally } from './sortHelpers';

export interface SelectOption {
    value: string;
    label: string;
}

export const ALLEY_OPTIONS: string[] = sortStringsNaturally(
    Array.from({ length: 12 }, (_, idx) => `Alley ${idx + 1}`)
);

export const INHABITANT_TYPE_OPTIONS: SelectOption[] = sortByLabelNaturally(
    [
        { value: 'NON-MIGRANT', label: 'Non-Migrant' },
        { value: 'MIGRANT', label: 'Migrant' },
        { value: 'TRANSIENT', label: 'Transient' },
    ],
    (opt) => opt.label
);

export const CIVIL_STATUS_OPTIONS: string[] = sortStringsNaturally([
    'Single',
    'Married',
    'Widowed',
    'Separated',
]);

export const SEX_OPTIONS: string[] = sortStringsNaturally(['Male', 'Female']);

export const EMPLOYMENT_STATUS_OPTIONS: string[] = sortStringsNaturally([
    'Employed',
    'Unemployed',
    'Not in Labor Force',
]);

export const NOT_IN_LABOR_FORCE_REASON_OPTIONS: SelectOption[] = sortByLabelNaturally(
    [
        { value: 'Student', label: 'Student' },
        { value: 'Homemaker', label: 'Homemaker' },
        { value: 'Retired', label: 'Retired' },
        { value: 'Unable to Work', label: 'Unable to Work' },
        { value: 'Minor/Dependent', label: 'Minor / Dependent' },
        { value: 'Other', label: 'Other' },
    ],
    (opt) => opt.label
);

/** Strictly the 4 sensitive PII groups masked for non-Admin internal accounts (Welfare statuses remain visible). */
export const SENSITIVE_PII_FIELDS = new Set<string>([
    'contact_number',
    'email_address',
    'birth_date',
    'birth_place',
    'mothers_first_name',
    'mothers_middle_name',
    'mothers_last_name',
]);

export function isRowPiiHidden(
    resident: { pii_redacted?: boolean } | null | undefined,
    isAdmin: boolean,
    showSensitivePii: boolean
): boolean {
    if (!resident) return !isAdmin;
    if (resident.pii_redacted) return true;
    return isAdmin ? !showSensitivePii : false;
}

export function formatUserAttributionLabel(
    displayName?: string | null,
    username?: string | null
): string | null {
    const cleanDisplay = (displayName || '').trim();
    const cleanUsername = (username || '').trim();
    if (cleanDisplay && cleanUsername && cleanDisplay !== cleanUsername) {
        return `${cleanDisplay} (@${cleanUsername})`;
    }
    if (cleanDisplay) return cleanDisplay;
    if (cleanUsername) return `@${cleanUsername}`;
    return null;
}

export function formatDisplayNameOnly(displayName?: string | null): string | null {
    const cleanDisplay = (displayName || '').trim();
    return cleanDisplay || null;
}

export function getLocalTodayIso(): string {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

/** Computes full completed calendar years elapsed since YYYY-MM-DD using local calendar components. */
export function computeYearsOfResidency(startDateStr: string | null | undefined): number | null {
    if (!startDateStr) return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(startDateStr.trim().slice(0, 10));
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (!year || month < 1 || month > 12 || day < 1 || day > 31) return null;

    const today = new Date();
    let years = today.getFullYear() - year;
    const monthDiff = (today.getMonth() + 1) - month;
    if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < day)) {
        years--;
    }
    return years < 0 ? 0 : years;
}

export const RELATIONSHIP_OPTIONS: SelectOption[] = sortByLabelNaturally(
    [
        { value: 'Head', label: 'Head of Household' },
        { value: 'Spouse', label: 'Spouse' },
        { value: 'Child', label: 'Child' },
        { value: 'Parent', label: 'Parent' },
        { value: 'Sibling', label: 'Sibling' },
        { value: 'Other', label: 'Other / Non-Relative' },
    ],
    (opt) => opt.label
);

export const HOUSING_STATUS_OPTIONS: string[] = sortStringsNaturally([
    'Owned',
    'Rented',
    'Informal Settler',
    'Caretaker',
]);

export const DWELLING_TYPE_OPTIONS: SelectOption[] = sortByLabelNaturally(
    [
        { value: 'Concrete', label: 'Concrete' },
        { value: 'Semi-Concrete', label: 'Semi-Concrete' },
        { value: 'Light Materials', label: 'Light Materials (Wood/Nipa)' },
    ],
    (opt) => opt.label
);

export const WELFARE_SECTOR_OPTIONS: readonly [string, string][] = [
    ['is_4ps_beneficiary', '4Ps Beneficiary'],
    ['is_senior_citizen', 'Senior Citizen'],
    ['is_pwd', 'PWD'],
    ['is_solo_parent', 'Solo Parent'],
    ['is_indigenous', 'Indigenous Person'],
    ['is_ofw', 'OFW'],
    ['is_out_of_school', 'Out of School (OSY/OSC)'],
] as const;

export interface ResidentAttachmentItem {
    id: number | null;
    url: string | null;
    original_name: string;
    mime_type: string;
    file_size: number;
    scope: 'APPROVED' | 'PENDING';
    is_pdf: boolean;
    created_at?: string | null;
    is_legacy?: boolean;
}

export const ALLOWED_ID_EXTENSIONS: readonly string[] = ['.jpg', '.jpeg', '.png', '.webp', '.pdf'];
export const ID_FILE_ACCEPT = '.jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf';
export const MAX_ID_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_ID_ATTACHMENTS = 5;

/** Computes completed age in full years on local calendar, or null if invalid/future. */
export function computeAgeYears(birthDateStr: string | null | undefined): number | null {
    if (!birthDateStr) return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDateStr.trim().slice(0, 10));
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (!year || month < 1 || month > 12 || day < 1 || day > 31) return null;

    const parsed = new Date(year, month - 1, day);
    if (parsed.getFullYear() !== year || parsed.getMonth() !== month - 1 || parsed.getDate() !== day) {
        return null;
    }

    const today = new Date();
    const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    if (parsed > todayMidnight) {
        return -1;
    }

    let age = today.getFullYear() - year;
    const monthDiff = (today.getMonth() + 1) - month;
    if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < day)) {
        age--;
    }
    return age;
}

/** Validates DOB for self-registering portal account holders (must not be future and must be >= 18). */
export function validatePortalAdultBirthDate(birthDateStr: string | null | undefined): string | null {
    if (!birthDateStr || !birthDateStr.trim()) {
        return 'Birth date is required.';
    }
    const age = computeAgeYears(birthDateStr);
    if (age === null) {
        return 'Please enter a valid birth date.';
    }
    if (age < 0) {
        return 'Birth date cannot be in the future.';
    }
    if (age < 18) {
        return 'Portal account holders must be at least 18 years old. Minors must be registered by their verified Household Head under My Household.';
    }
    return null;
}

const UNDER15_ALLOWED_OCCUPATIONS = new Set(['', 'n/a', 'none', 'student', 'pupil', 'minor', 'dependent']);

/** Validates age-dependent rules for census & household members (<18 voter/civil status; <15 employment/occupation). */
export function validateAgeConstrainedFields(params: {
    birthDate?: string | null;
    isRegisteredVoter?: boolean;
    employmentStatus?: string | null;
    occupation?: string | null;
    civilStatus?: string | null;
}): string | null {
    const age = computeAgeYears(params.birthDate);
    if (age === null) return null;
    if (age < 0) {
        return 'Birth date cannot be in the future.';
    }
    if (age < 18) {
        if (params.isRegisteredVoter) {
            return 'Residents under 18 years old cannot be marked as registered voters.';
        }
        const civil = (params.civilStatus || '').trim().toLowerCase();
        if (civil && civil !== 'single') {
            return 'Residents under 18 years old must have Civil Status set to Single.';
        }
    }
    if (age < 15) {
        const emp = (params.employmentStatus || '').trim();
        if (emp === 'Employed' || emp === 'Unemployed') {
            return 'Residents under 15 years old cannot be marked as Employed or Unemployed.';
        }
        const occ = (params.occupation || '').trim().toLowerCase();
        if (!UNDER15_ALLOWED_OCCUPATIONS.has(occ)) {
            return 'Residents under 15 years old may only list Student or leave Occupation blank.';
        }
    }
    return null;
}

/** Computes whether a YYYY-MM-DD birthdate is 60+ using local calendar date components (avoids UTC drift). */
export function computeIsSeniorCitizen(birthDateStr: string | null | undefined): boolean {
    const age = computeAgeYears(birthDateStr);
    return age !== null && age >= 60;
}

/** Validates an uploaded ID / supporting document extension and size (<= 10 MB). */
export function validateUploadedIdFile(file: File): string | null {
    const lowerName = (file.name || '').toLowerCase();
    const dotIdx = lowerName.lastIndexOf('.');
    const ext = dotIdx >= 0 ? lowerName.slice(dotIdx) : '';
    if (!ALLOWED_ID_EXTENSIONS.includes(ext)) {
        return 'Unsupported file type. Please upload JPG, JPEG, PNG, WEBP, or PDF files.';
    }
    if (file.size > MAX_ID_FILE_BYTES) {
        return 'Each uploaded file must be 10 MB or smaller.';
    }
    return null;
}

/** Validates a batch of uploaded attachment files against per-file limits and max 5 files. */
export function validateUploadedIdFiles(newFiles: File[], existingCount = 0): string | null {
    if (existingCount + newFiles.length > MAX_ID_ATTACHMENTS) {
        return `You can upload at most ${MAX_ID_ATTACHMENTS} supporting ID or document files.`;
    }
    for (const file of newFiles) {
        const err = validateUploadedIdFile(file);
        if (err) return err;
    }
    return null;
}

export const IDENTITY_FIELD_KEYS = [
    'first_name',
    'middle_name',
    'last_name',
    'suffix',
    'birth_date',
    'sex',
] as const;

export interface IdentityComparableFields {
    first_name?: string | null;
    middle_name?: string | null;
    last_name?: string | null;
    suffix?: string | null;
    birth_date?: string | null;
    sex?: string | null;
}

function normalizeIdentityToken(value: string | null | undefined, caseInsensitive = false): string {
    const collapsed = (value || '').trim().replace(/\s+/g, ' ');
    return caseInsensitive ? collapsed.toLowerCase() : collapsed;
}

export function hasIdentityFieldsChanged(
    live: IdentityComparableFields | null | undefined,
    proposed: IdentityComparableFields | null | undefined
): boolean {
    if (!live || !proposed) return false;
    return IDENTITY_FIELD_KEYS.some((key) => {
        const isSex = key === 'sex';
        return (
            normalizeIdentityToken(live[key], isSex) !==
            normalizeIdentityToken(proposed[key], isSex)
        );
    });
}

const IGNORED_PENDING_UPDATE_KEYS = new Set([
    'remove_attachment_ids',
    'remove_legacy_id_picture',
]);

export function mergePendingUpdatesIntoFields<T extends object>(
    base: T,
    pendingUpdates: Record<string, unknown> | null | undefined,
    normalizePurokFn?: (val?: string | null) => string
): T {
    if (!pendingUpdates) return base;
    const next: Record<string, unknown> = { ...(base as unknown as Record<string, unknown>) };
    for (const [key, rawVal] of Object.entries(pendingUpdates)) {
        if (IGNORED_PENDING_UPDATE_KEYS.has(key) || !(key in next)) continue;
        if (typeof next[key] === 'boolean') {
            next[key] = Boolean(rawVal);
        } else if (key === 'purok' && normalizePurokFn) {
            next[key] = normalizePurokFn(rawVal == null ? '' : String(rawVal));
        } else if (rawVal === null || rawVal === undefined) {
            next[key] = '';
        } else {
            next[key] = String(rawVal);
        }
    }
    if (
        typeof pendingUpdates.birth_date === 'string' &&
        !('is_senior_citizen' in pendingUpdates) &&
        'is_senior_citizen' in next
    ) {
        next.is_senior_citizen = computeIsSeniorCitizen(pendingUpdates.birth_date);
    }
    return next as T;
}
