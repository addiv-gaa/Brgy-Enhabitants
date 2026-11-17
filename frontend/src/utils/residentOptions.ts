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
