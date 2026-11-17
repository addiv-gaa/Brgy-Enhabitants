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

export const ALLOWED_ID_EXTENSIONS: readonly string[] = ['.jpg', '.jpeg', '.png', '.webp'];
export const ID_FILE_ACCEPT = '.jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp';
export const MAX_ID_FILE_BYTES = 10 * 1024 * 1024;

/** Computes whether a YYYY-MM-DD birthdate is 60+ using local calendar date components (avoids UTC drift). */
export function computeIsSeniorCitizen(birthDateStr: string | null | undefined): boolean {
    if (!birthDateStr) return false;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDateStr.trim().slice(0, 10));
    if (!match) return false;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (!year || month < 1 || month > 12 || day < 1 || day > 31) return false;

    const today = new Date();
    let age = today.getFullYear() - year;
    const monthDiff = (today.getMonth() + 1) - month;
    if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < day)) {
        age--;
    }
    return age >= 60;
}

/** Validates an uploaded ID / Proof of Residency image extension and size (<= 10 MB). */
export function validateUploadedIdFile(file: File): string | null {
    const lowerName = (file.name || '').toLowerCase();
    const dotIdx = lowerName.lastIndexOf('.');
    const ext = dotIdx >= 0 ? lowerName.slice(dotIdx) : '';
    if (!ALLOWED_ID_EXTENSIONS.includes(ext)) {
        return 'Unsupported file type. Please upload a JPG, JPEG, PNG, or WEBP image.';
    }
    if (file.size > MAX_ID_FILE_BYTES) {
        return 'Your Valid ID or Proof of Residency file must be 10 MB or smaller.';
    }
    return null;
}
