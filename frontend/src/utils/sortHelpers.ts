const naturalCollator = new Intl.Collator(undefined, {
    numeric: true,
    sensitivity: 'base',
});

/** Compares two strings using natural alphanumeric ordering (e.g. Alley 2 before Alley 10). */
export function naturalCompare(a: string | null | undefined, b: string | null | undefined): number {
    return naturalCollator.compare((a ?? '').trim(), (b ?? '').trim());
}

/** Returns a new naturally sorted copy of a string array. */
export function sortStringsNaturally(items: readonly string[]): string[] {
    return [...items].sort((a, b) => naturalCompare(a, b));
}

/** Returns a new naturally sorted copy of objects ordered by the provided label accessor. */
export function sortByLabelNaturally<T>(
    items: readonly T[],
    getLabel: (item: T) => string | null | undefined
): T[] {
    return [...items].sort((a, b) => naturalCompare(getLabel(a), getLabel(b)));
}
