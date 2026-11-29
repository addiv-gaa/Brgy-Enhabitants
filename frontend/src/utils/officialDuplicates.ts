import type { BarangayOfficial, OfficialTab } from './orgChartTree';

export const CAPTAIN_CANONICAL_TITLES = new Set([
    'punong barangay',
    'punong brgy',
    'barangay captain',
    'brgy captain',
    'captain',
    'barangay chairman',
    'brgy chairman',
    'kapitan',
    'barangay kapitan',
    'brgy kapitan',
]);

export const CAPTAIN_QUALIFIER_WORDS = new Set([
    'acting',
    'deputy',
    'vice',
    'assistant',
    'asst',
    'former',
    'oic',
    'officer',
]);

export const RESERVED_OFFICIAL_TAB_NAMES = new Set(['all officials']);

const CAPTAIN_HONORIFIC_RE = /^(?:honorable|hon)\s+/;

export function normalizeWhitespace(value: string | null | undefined): string {
    return (value ?? '').replace(/\s+/g, ' ').trim();
}

export function normalizeOfficialNameKey(value: string | null | undefined): string {
    const text = (value ?? '').normalize('NFC').replace(/[.,]+/g, ' ');
    return normalizeWhitespace(text).toLowerCase();
}

export function normalizeOfficialTitleKey(value: string | null | undefined): string {
    const text = (value ?? '').normalize('NFC').replace(/[.,-]+/g, ' ');
    const cleaned = normalizeWhitespace(text).toLowerCase();
    return cleaned.replace(CAPTAIN_HONORIFIC_RE, '').trim();
}

export function normalizeTabNameKey(value: string | null | undefined): string {
    return normalizeWhitespace((value ?? '').normalize('NFC')).toLowerCase();
}

export function isCaptainPositionTitle(value: string | null | undefined): boolean {
    const raw = (value ?? '').normalize('NFC');
    const fullTokens = normalizeWhitespace(raw.replace(/[.,/\-()|]+/g, ' ').toLowerCase())
        .split(' ')
        .filter(Boolean);

    if (fullTokens.length === 0 || fullTokens.some((tok) => CAPTAIN_QUALIFIER_WORDS.has(tok))) {
        return false;
    }

    const segments = [raw, ...raw.split(/[/|()]/).filter((seg) => seg.trim().length > 0)];
    return segments.some((seg) => CAPTAIN_CANONICAL_TITLES.has(normalizeOfficialTitleKey(seg)));
}

export function getTabNameValidationError(
    tabs: OfficialTab[],
    rawName: string,
    editingTabId?: number | null
): string | null {
    const cleaned = normalizeWhitespace((rawName ?? '').normalize('NFC'));
    if (!cleaned) {
        return 'Tab Name is required.';
    }

    const targetKey = cleaned.toLowerCase();
    if (RESERVED_OFFICIAL_TAB_NAMES.has(targetKey)) {
        return '"All Officials" is reserved for the master council view.';
    }

    const duplicate = tabs.find(
        (tab) => tab.id !== editingTabId && normalizeTabNameKey(tab.name) === targetKey
    );
    if (duplicate) {
        return `Council tab "${duplicate.name}" already exists.`;
    }
    return null;
}

export interface OfficialDuplicateFormInput {
    name: string;
    position: string;
    committee_assignments: { tab: number; position: string }[];
}

export interface OfficialDuplicateCheckResult {
    nameError: string | null;
    positionError: string | null;
    committeeRoleErrors: Record<number, string>;
}

export function getOfficialDuplicateChecks({
    officials,
    formData,
    editingOfficial,
}: {
    officials: BarangayOfficial[];
    formData: OfficialDuplicateFormInput;
    editingOfficial: BarangayOfficial | null;
}): OfficialDuplicateCheckResult {
    const excludeId = editingOfficial?.id ?? null;
    const nameChanged =
        !editingOfficial ||
        normalizeOfficialNameKey(formData.name) !== normalizeOfficialNameKey(editingOfficial.name);
    const targetNameKey = nameChanged ? normalizeOfficialNameKey(formData.name) : '';

    const becamePrimaryCaptain =
        isCaptainPositionTitle(formData.position) &&
        (!editingOfficial || !isCaptainPositionTitle(editingOfficial.position));

    const prevCommitteePositions = new Map<number, string>();
    if (editingOfficial?.committee_memberships) {
        for (const mem of editingOfficial.committee_memberships) {
            prevCommitteePositions.set(mem.tab, mem.position || '');
        }
    }

    const captainCommitteeTabs = new Set<number>();
    for (const assignment of formData.committee_assignments) {
        if (isCaptainPositionTitle(assignment.position)) {
            const prevPos = prevCommitteePositions.get(assignment.tab) ?? '';
            if (!isCaptainPositionTitle(prevPos)) {
                captainCommitteeTabs.add(assignment.tab);
            }
        }
    }

    const wantsCaptainCheck = becamePrimaryCaptain || captainCommitteeTabs.size > 0;
    if (!targetNameKey && !wantsCaptainCheck) {
        return { nameError: null, positionError: null, committeeRoleErrors: {} };
    }

    let duplicateNameOfficial: BarangayOfficial | undefined;
    let existingCaptainOfficial: BarangayOfficial | undefined;

    for (const other of officials) {
        if (excludeId !== null && other.id === excludeId) {
            continue;
        }
        if (targetNameKey && !duplicateNameOfficial) {
            if (normalizeOfficialNameKey(other.name) === targetNameKey) {
                duplicateNameOfficial = other;
            }
        }
        if (wantsCaptainCheck && !existingCaptainOfficial) {
            const holdsCaptain =
                isCaptainPositionTitle(other.position) ||
                (other.committee_memberships ?? []).some((m) => isCaptainPositionTitle(m.position));
            if (holdsCaptain) {
                existingCaptainOfficial = other;
            }
        }
        if ((!targetNameKey || duplicateNameOfficial) && (!wantsCaptainCheck || existingCaptainOfficial)) {
            break;
        }
    }

    const captainMsg = existingCaptainOfficial
        ? `Only one Barangay Captain / Punong Barangay is allowed (${existingCaptainOfficial.name} already holds this role).`
        : null;

    const committeeRoleErrors: Record<number, string> = {};
    if (captainMsg) {
        for (const tabId of captainCommitteeTabs) {
            committeeRoleErrors[tabId] = captainMsg;
        }
    }

    return {
        nameError: duplicateNameOfficial
            ? `An official named "${duplicateNameOfficial.name}" already exists. Edit their existing record or use Committee Assignment to add tabs.`
            : null,
        positionError: becamePrimaryCaptain ? captainMsg : null,
        committeeRoleErrors,
    };
}
