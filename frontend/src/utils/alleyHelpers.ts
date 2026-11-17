import { ALLEY_OPTIONS } from './residentOptions';
import { sortStringsNaturally } from './sortHelpers';

export interface AlleyItem {
    id: number;
    name: string;
    is_active: boolean;
    created_at?: string;
}

export interface HouseholdAlleyLike {
    purok?: string | null;
    primary_alley?: string | null;
    alleys?: string[];
}

/** Converts legacy placeholder 'Unassigned' to empty string for strict Alley dropdowns. */
export function normalizeFormPurok(value: string | null | undefined): string {
    const trimmed = (value ?? '').trim();
    if (!trimmed || trimmed.toLowerCase() === 'unassigned') {
        return '';
    }
    return trimmed;
}

/** Merges base curated Alleys with optional additional legacy values, sorted naturally. */
export function mergeAlleyOptions(
    primaryList: readonly string[] | undefined,
    extraValues: readonly (string | null | undefined)[] = []
): string[] {
    const base = primaryList && primaryList.length > 0 ? primaryList : ALLEY_OPTIONS;
    const seen = new Map<string, string>();

    for (const raw of [...base, ...extraValues]) {
        const cleaned = normalizeFormPurok(raw);
        if (!cleaned) continue;
        const key = cleaned.toLowerCase();
        if (!seen.has(key)) {
            seen.set(key, cleaned);
        }
    }
    return sortStringsNaturally(Array.from(seen.values()));
}

/** Resolves a household's primary Alley from explicit purok or single linked resident alley. */
export function getHouseholdPrimaryAlley(hh: HouseholdAlleyLike | null | undefined): string {
    if (!hh) return '';
    const explicit = normalizeFormPurok(hh.primary_alley) || normalizeFormPurok(hh.purok);
    if (explicit) return explicit;
    const list = (hh.alleys || []).map(normalizeFormPurok).filter(Boolean);
    return list.length === 1 ? list[0] : '';
}

/** Checks whether a household belongs to the selected Alley (case-insensitive). */
export function householdMatchesAlley(hh: HouseholdAlleyLike, selectedAlley: string): boolean {
    const target = normalizeFormPurok(selectedAlley).toLowerCase();
    if (!target) return true;
    const explicit = normalizeFormPurok(hh.purok).toLowerCase();
    if (explicit) {
        return explicit === target;
    }
    const primary = normalizeFormPurok(hh.primary_alley).toLowerCase();
    if (primary === target) return true;
    return (hh.alleys || []).some(a => normalizeFormPurok(a).toLowerCase() === target);
}
