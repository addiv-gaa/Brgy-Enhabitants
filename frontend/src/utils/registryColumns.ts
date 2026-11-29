export interface RegistryColumnDef {
    key: string;
    label: string;
    sortField?: string;
    isPii?: boolean;
    queueOnly?: boolean;
    core?: boolean;
}

export interface RegistryColumnPrefs {
    order: string[];
    hidden: string[];
}

export const REGISTRY_COLUMNS: readonly RegistryColumnDef[] = [
    { key: 'formatted_id', label: 'Resident ID', sortField: 'id', core: true },
    { key: 'request_type', label: 'Request Type', queueOnly: true },
    { key: 'inhabitant_type', label: 'Inhabitant Type' },
    { key: 'last_name', label: 'Last Name', sortField: 'last_name' },
    { key: 'first_name', label: 'First Name', sortField: 'first_name' },
    { key: 'middle_name', label: 'Middle Name' },
    { key: 'suffix', label: 'Suffix' },
    { key: 'residency_start_date', label: 'Residing Since' },
    { key: 'years_of_residency', label: 'Years of Residency' },
    { key: 'birth_place', label: 'Birth Place', isPii: true },
    { key: 'birth_date', label: 'Birthdate', sortField: 'birth_date', isPii: true },
    { key: 'sex', label: 'Sex' },
    { key: 'civil_status', label: 'Civil Status' },
    { key: 'citizenship', label: 'Citizenship' },
    { key: 'employment_status', label: 'Employment Status' },
    { key: 'not_in_labor_force_reason', label: 'Labor Force Reason' },
    { key: 'occupation', label: 'Occupation' },
    { key: 'contact_number', label: 'Contact Number', isPii: true },
    { key: 'email_address', label: 'Email Address', isPii: true },
    { key: 'highest_education', label: 'Highest Education' },
    { key: 'mothers_first_name', label: "Mother's First Name", isPii: true },
    { key: 'mothers_middle_name', label: "Mother's Middle Name", isPii: true },
    { key: 'mothers_last_name', label: "Mother's Last Name", isPii: true },
    { key: 'purok', label: 'Alley', sortField: 'purok' },
    { key: 'is_registered_voter', label: 'Voter Status' },
    { key: 'welfare_sectors', label: 'Welfare Status' },
    { key: 'validated_by', label: 'Validated By' },
    { key: 'approved_by', label: 'Approved By' },
];

export const DEFAULT_COLUMN_ORDER: string[] = REGISTRY_COLUMNS.map((c) => c.key);
export const REGISTRY_COLUMN_MAP: Record<string, RegistryColumnDef> = Object.fromEntries(
    REGISTRY_COLUMNS.map((col) => [col.key, col])
);

const STORAGE_PREFIX = 'residents_registry_columns_v1';

export function getColumnPrefsStorageKey(username?: string | null): string {
    const clean = (username || 'default').trim().toLowerCase() || 'default';
    return `${STORAGE_PREFIX}:${clean}`;
}

export function normalizeColumnPreferences(raw?: Partial<RegistryColumnPrefs> | null): RegistryColumnPrefs {
    const validSet = new Set(DEFAULT_COLUMN_ORDER);
    const savedOrder = Array.isArray(raw?.order)
        ? raw!.order.filter((k): k is string => typeof k === 'string' && validSet.has(k))
        : [];
    const seen = new Set(savedOrder);
    const mergedOrder = [...savedOrder];
    for (const defaultKey of DEFAULT_COLUMN_ORDER) {
        if (!seen.has(defaultKey)) {
            mergedOrder.push(defaultKey);
            seen.add(defaultKey);
        }
    }

    const savedHidden = Array.isArray(raw?.hidden)
        ? Array.from(
            new Set(
                raw!.hidden.filter(
                    (k): k is string => typeof k === 'string' && validSet.has(k) && k !== 'formatted_id'
                )
            )
        )
        : [];

    return { order: mergedOrder, hidden: savedHidden };
}

export function loadColumnPreferences(username?: string | null): RegistryColumnPrefs {
    try {
        const rawText = localStorage.getItem(getColumnPrefsStorageKey(username));
        if (!rawText) return { order: [...DEFAULT_COLUMN_ORDER], hidden: [] };
        const parsed = JSON.parse(rawText) as Partial<RegistryColumnPrefs>;
        return normalizeColumnPreferences(parsed);
    } catch {
        return { order: [...DEFAULT_COLUMN_ORDER], hidden: [] };
    }
}

export function saveColumnPreferences(username: string | null | undefined, prefs: RegistryColumnPrefs): void {
    try {
        localStorage.setItem(getColumnPrefsStorageKey(username), JSON.stringify(prefs));
    } catch {
        // Ignore quota / privacy mode storage errors cleanly
    }
}

export function moveColumnInOrder(order: string[], sourceKey: string, targetKey: string): string[] {
    if (sourceKey === targetKey) return order;
    const fromIdx = order.indexOf(sourceKey);
    const toIdx = order.indexOf(targetKey);
    if (fromIdx === -1 || toIdx === -1) return order;
    const next = [...order];
    const [removed] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, removed);
    return next;
}

export function stepColumnAmongVisible(
    fullOrder: string[],
    activeKeys: string[],
    key: string,
    delta: -1 | 1
): string[] {
    const visibleIdx = activeKeys.indexOf(key);
    if (visibleIdx === -1) return fullOrder;
    const swapIdx = visibleIdx + delta;
    if (swapIdx < 0 || swapIdx >= activeKeys.length) return fullOrder;
    const targetKey = activeKeys[swapIdx];
    const fromFullIdx = fullOrder.indexOf(key);
    const toFullIdx = fullOrder.indexOf(targetKey);
    if (fromFullIdx === -1 || toFullIdx === -1) return fullOrder;
    const next = [...fullOrder];
    const temp = next[fromFullIdx];
    next[fromFullIdx] = next[toFullIdx];
    next[toFullIdx] = temp;
    return next;
}
