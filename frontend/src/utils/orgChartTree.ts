export interface OfficialTab {
    id: number;
    name: string;
    description?: string;
    order: number;
    is_active: boolean;
    officials_count?: number;
}

export interface CommitteeTabSummary {
    id: number;
    name: string;
}

export interface CommitteeMembership {
    tab: number;
    tab_name?: string;
    order: number;
    position: string;
    reports_to?: number | null;
    reports_to_name?: string | null;
}

export type OrgChartRole = 'LINE' | 'STAFF';

export interface BarangayOfficial {
    id: number;
    tab: number | null;
    tab_name?: string;
    reports_to?: number | null;
    reports_to_name?: string | null;
    org_chart_role?: OrgChartRole;
    committee_tabs?: number[];
    committee_tab_names?: CommitteeTabSummary[];
    committee_memberships?: CommitteeMembership[];
    name: string;
    position: string;
    committee: string;
    contact_number: string;
    image: string | null;
    order: number;
    is_active: boolean;
}

export type OrgBranchRole = 'HEAD' | 'STAFF' | 'LINE' | 'COMMITTEE';

export interface OrgTreeNode {
    key: string;
    kind: 'official' | 'committee';
    official?: BarangayOfficial;
    tab?: OfficialTab;
    title: string;
    subtitle: string;
    effectiveOrder: number;
    branchRole: OrgBranchRole;
    memberCount?: number;
    isCrossAssignment?: boolean;
    staffChildren: OrgTreeNode[];
    lineChildren: OrgTreeNode[];
    searchableText: string;
}

export interface OrgSearchHit {
    key: string;
    officialId?: number;
    label: string;
    ancestorKeys: string[];
}

export const isOfficialInTab = (o: BarangayOfficial, tabId: number): boolean =>
    o.tab === tabId ||
    (o.committee_tabs ?? []).includes(tabId) ||
    (o.committee_memberships ?? []).some((m) => m.tab === tabId);

export const getEffectiveMembership = (
    o: BarangayOfficial,
    tabId: number | 'all'
): CommitteeMembership | undefined => {
    if (tabId === 'all' || tabId === o.tab) return undefined;
    return (o.committee_memberships ?? []).find((m) => m.tab === tabId);
};

export const getEffectiveOrder = (o: BarangayOfficial, tabId: number | 'all'): number => {
    const membership = getEffectiveMembership(o, tabId);
    return membership ? membership.order : o.order;
};

export const getEffectivePosition = (o: BarangayOfficial, tabId: number | 'all'): string => {
    const membership = getEffectiveMembership(o, tabId);
    return membership?.position?.trim() ? membership.position : o.position;
};

export const getEffectiveReportsTo = (
    o: BarangayOfficial,
    tabId: number | 'all'
): number | null => {
    if (tabId === 'all' || tabId === o.tab) {
        return o.reports_to ?? null;
    }
    const membership = getEffectiveMembership(o, tabId);
    return membership?.reports_to ?? null;
};

function getTitleTiebreaker(position: string): number {
    return /\b(deputy|assistant|vice)\b/i.test(position || '') ? 1 : 0;
}

function isStaffOfficial(o: BarangayOfficial): boolean {
    if (o.org_chart_role === 'STAFF') return true;
    if (o.org_chart_role === 'LINE') return false;
    return /\b(secretary|treasurer|clerk|bookkeeper)\b/i.test(o.position || '');
}

function buildSearchableText(o: BarangayOfficial, effectivePos: string, tabName?: string): string {
    const commLabels = (o.committee_tab_names ?? []).map((c) => c.name).join(' ');
    return [o.name, o.position, effectivePos, o.tab_name, tabName, commLabels, o.committee, o.contact_number]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
}

function createsCycle(parentLookup: Map<number, number>, childId: number, candidateParentId: number): boolean {
    if (childId === candidateParentId) return true;
    const visited = new Set<number>([childId]);
    let cur: number | undefined = candidateParentId;
    while (cur !== undefined) {
        if (visited.has(cur)) return true;
        visited.add(cur);
        cur = parentLookup.get(cur);
    }
    return false;
}

interface SubtreeBuildResult {
    roots: OrgTreeNode[];
    nodesByOfficialId: Map<number, OrgTreeNode>;
}

function buildOfficialSubtreeForest(
    members: BarangayOfficial[],
    tabId: number,
    keyPrefix: string,
    tabName?: string,
    markCrossAssignmentForTab = false
): SubtreeBuildResult {
    const sorted = [...members].sort((a, b) => {
        const oa = getEffectiveOrder(a, tabId);
        const ob = getEffectiveOrder(b, tabId);
        if (oa !== ob) return oa - ob;
        const ta = getTitleTiebreaker(getEffectivePosition(a, tabId));
        const tb = getTitleTiebreaker(getEffectivePosition(b, tabId));
        if (ta !== tb) return ta - tb;
        return a.id - b.id;
    });

    const memberIds = new Set(sorted.map((m) => m.id));
    const minOrder = sorted.length > 0 ? getEffectiveOrder(sorted[0], tabId) : 0;
    const nodesByOfficialId = new Map<number, OrgTreeNode>();

    for (const o of sorted) {
        const effOrder = getEffectiveOrder(o, tabId);
        const effPos = getEffectivePosition(o, tabId);
        const staffFlag = isStaffOfficial(o) && o.tab === tabId;
        const isHead = effOrder <= 1 && effOrder === minOrder && !staffFlag;
        const branchRole: OrgBranchRole = staffFlag ? 'STAFF' : isHead ? 'HEAD' : 'LINE';
        nodesByOfficialId.set(o.id, {
            key: `${keyPrefix}official-${o.id}`,
            kind: 'official',
            official: o,
            title: o.name,
            subtitle: effPos,
            effectiveOrder: effOrder,
            branchRole,
            isCrossAssignment: markCrossAssignmentForTab && o.tab !== tabId,
            staffChildren: [],
            lineChildren: [],
            searchableText: buildSearchableText(o, effPos, tabName),
        });
    }

    const parentByOfficialId = new Map<number, number>();
    for (const o of sorted) {
        const rawParent = getEffectiveReportsTo(o, tabId);
        if (rawParent && memberIds.has(rawParent) && !createsCycle(parentByOfficialId, o.id, rawParent)) {
            parentByOfficialId.set(o.id, rawParent);
        }
    }

    const attached = new Set<number>();
    for (const o of sorted) {
        const pid = parentByOfficialId.get(o.id);
        if (pid !== undefined) {
            const pNode = nodesByOfficialId.get(pid);
            const cNode = nodesByOfficialId.get(o.id);
            if (pNode && cNode) {
                if (cNode.branchRole === 'STAFF') {
                    pNode.staffChildren.push(cNode);
                } else {
                    pNode.lineChildren.push(cNode);
                }
                attached.add(o.id);
            }
        }
    }

    const unattached = sorted.filter((o) => !attached.has(o.id));
    if (unattached.length === 0) {
        return { roots: [], nodesByOfficialId };
    }

    const topTierOrder = getEffectiveOrder(unattached[0], tabId);
    const rootOfficials = unattached.filter(
        (o) => getEffectiveOrder(o, tabId) === topTierOrder && !isStaffOfficial(o)
    );
    const chosenRoots = rootOfficials.length > 0 ? rootOfficials : [unattached[0]];
    const chosenRootIds = new Set(chosenRoots.map((r) => r.id));
    const rootNodes = chosenRoots.map((r) => nodesByOfficialId.get(r.id)!);

    // Connect remaining unattached officials safely via rank fallback under primary root / preceding tier
    const remaining = unattached.filter((o) => !chosenRootIds.has(o.id));
    let previousLineParent: OrgTreeNode = rootNodes[0];

    // Group remaining non-staff items by effectiveOrder so tiers chain top-to-bottom automatically
    const remainingStaff = remaining.filter((o) => isStaffOfficial(o) && o.tab === tabId);
    remainingStaff.forEach((staffOff) => {
        const sNode = nodesByOfficialId.get(staffOff.id);
        if (sNode) rootNodes[0].staffChildren.push(sNode);
    });

    const remainingLine = remaining.filter((o) => !(isStaffOfficial(o) && o.tab === tabId));
    let lastTierKey: string | null = null;
    let currentTierNodes: OrgTreeNode[] = [];

    for (const o of remainingLine) {
        const ord = getEffectiveOrder(o, tabId);
        const tie = getTitleTiebreaker(getEffectivePosition(o, tabId));
        const tierKey = `${ord}:${tie}`;
        const node = nodesByOfficialId.get(o.id)!;

        if (lastTierKey !== null && tierKey !== lastTierKey && currentTierNodes.length > 0) {
            previousLineParent = currentTierNodes.length === 1 ? currentTierNodes[0] : rootNodes[0];
            currentTierNodes = [];
        }
        lastTierKey = tierKey;
        previousLineParent.lineChildren.push(node);
        currentTierNodes.push(node);
    }

    const sortChildren = (node: OrgTreeNode) => {
        node.staffChildren.sort((a, b) => a.effectiveOrder - b.effectiveOrder || a.key.localeCompare(b.key));
        node.lineChildren.sort((a, b) => a.effectiveOrder - b.effectiveOrder || a.key.localeCompare(b.key));
        node.staffChildren.forEach(sortChildren);
        node.lineChildren.forEach(sortChildren);
    };
    rootNodes.forEach(sortChildren);

    return { roots: rootNodes, nodesByOfficialId };
}

export function buildTabOrgTree(allOfficials: BarangayOfficial[], tab: OfficialTab): OrgTreeNode | null {
    const tabOfficials = allOfficials.filter((o) => isOfficialInTab(o, tab.id));
    if (tabOfficials.length === 0) return null;

    const { roots } = buildOfficialSubtreeForest(tabOfficials, tab.id, '', tab.name, false);
    if (roots.length === 1) return roots[0];

    return {
        key: `tab-root-${tab.id}`,
        kind: 'committee',
        tab,
        title: tab.name,
        subtitle: tab.description || 'Council / Committee Group',
        effectiveOrder: 0,
        branchRole: 'COMMITTEE',
        memberCount: tabOfficials.length,
        staffChildren: [],
        lineChildren: roots,
        searchableText: tab.name.toLowerCase(),
    };
}

export function buildMasterOrgTree(allOfficials: BarangayOfficial[], tabs: OfficialTab[]): OrgTreeNode | null {
    if (allOfficials.length === 0) return null;

    const sortedTabs = [...tabs].sort((a, b) => a.order - b.order || a.id - b.id);
    if (sortedTabs.length === 0) {
        const virtualTab: OfficialTab = { id: 0, name: 'Barangay Council', order: 0, is_active: true };
        const { roots } = buildOfficialSubtreeForest(allOfficials, 0, '', virtualTab.name, false);
        if (roots.length === 1) return roots[0];
        return {
            key: 'master-root',
            kind: 'committee',
            tab: virtualTab,
            title: virtualTab.name,
            subtitle: 'Complete Barangay Organizational Chart',
            effectiveOrder: 0,
            branchRole: 'COMMITTEE',
            memberCount: allOfficials.length,
            staffChildren: [],
            lineChildren: roots,
            searchableText: 'barangay council',
        };
    }

    const primaryTab = sortedTabs[0];
    const councilCoreOfficials = allOfficials.filter((o) => o.tab === primaryTab.id || o.tab === null);
    const coreBuild = buildOfficialSubtreeForest(
        councilCoreOfficials.length > 0 ? councilCoreOfficials : allOfficials,
        primaryTab.id,
        '',
        primaryTab.name,
        false
    );

    const masterRoot: OrgTreeNode =
        coreBuild.roots.length === 1
            ? coreBuild.roots[0]
            : {
                  key: `master-tab-${primaryTab.id}`,
                  kind: 'committee',
                  tab: primaryTab,
                  title: primaryTab.name,
                  subtitle: primaryTab.description || 'Barangay Governance Structure',
                  effectiveOrder: 0,
                  branchRole: 'COMMITTEE',
                  memberCount: councilCoreOfficials.length,
                  staffChildren: [],
                  lineChildren: coreBuild.roots,
                  searchableText: primaryTab.name.toLowerCase(),
              };

    if (councilCoreOfficials.length === 0) {
        return masterRoot;
    }

    // Attach standing committees cleanly beneath their Chairperson in Council Core (or masterRoot if unassigned)
    for (const secTab of sortedTabs.slice(1)) {
        const commMembers = allOfficials.filter((o) => isOfficialInTab(o, secTab.id));
        if (commMembers.length === 0) continue;

        const sortedComm = [...commMembers].sort((a, b) => {
            const oa = getEffectiveOrder(a, secTab.id);
            const ob = getEffectiveOrder(b, secTab.id);
            if (oa !== ob) return oa - ob;
            return a.id - b.id;
        });

        const chairCandidate = sortedComm.find(
            (m) => getEffectiveOrder(m, secTab.id) <= 1 && coreBuild.nodesByOfficialId.has(m.id)
        );
        const bridgeChairNode = chairCandidate
            ? coreBuild.nodesByOfficialId.get(chairCandidate.id)
            : undefined;

        const innerMembers = bridgeChairNode
            ? sortedComm.filter((m) => m.id !== chairCandidate!.id)
            : sortedComm;

        const innerBuild = buildOfficialSubtreeForest(
            innerMembers,
            secTab.id,
            `committee-${secTab.id}-`,
            secTab.name,
            true
        );

        const committeeBanner: OrgTreeNode = {
            key: `committee-${secTab.id}`,
            kind: 'committee',
            tab: secTab,
            title: secTab.name,
            subtitle: chairCandidate
                ? `Chaired by ${chairCandidate.name}`
                : secTab.description || 'Standing Committee',
            effectiveOrder: 99,
            branchRole: 'COMMITTEE',
            memberCount: commMembers.length,
            staffChildren: [],
            lineChildren: innerBuild.roots,
            searchableText: `${secTab.name} ${chairCandidate?.name || ''}`.toLowerCase(),
        };

        if (bridgeChairNode) {
            bridgeChairNode.lineChildren.push(committeeBanner);
        } else {
            masterRoot.lineChildren.push(committeeBanner);
        }
    }

    return masterRoot;
}

export function getDefaultCollapsedKeys(root: OrgTreeNode | null, mode: 'master' | 'tab'): Set<string> {
    const collapsed = new Set<string>();
    if (!root || mode !== 'master') return collapsed;

    const visit = (node: OrgTreeNode, depth: number, insideCommittee: boolean) => {
        const nowInsideCommittee = insideCommittee || node.kind === 'committee';
        const hasChildren = node.lineChildren.length + node.staffChildren.length > 0;
        if (hasChildren && nowInsideCommittee && ((node.lineChildren.length >= 4 && depth >= 3) || depth >= 4)) {
            collapsed.add(node.key);
            return;
        }
        node.staffChildren.forEach((child) => visit(child, depth + 1, nowInsideCommittee));
        node.lineChildren.forEach((child) => visit(child, depth + 1, nowInsideCommittee));
    };

    visit(root, 0, false);
    return collapsed;
}

export function collectAllCollapsibleKeys(root: OrgTreeNode | null): string[] {
    const keys: string[] = [];
    if (!root) return keys;
    const walk = (node: OrgTreeNode) => {
        if (node.lineChildren.length + node.staffChildren.length > 0) {
            keys.push(node.key);
        }
        node.staffChildren.forEach(walk);
        node.lineChildren.forEach(walk);
    };
    walk(root);
    return keys;
}

export function findMatchingNodes(root: OrgTreeNode | null, rawQuery: string): OrgSearchHit[] {
    const q = rawQuery.trim().toLowerCase();
    if (!root || !q) return [];
    const tokens = q.split(/\s+/).filter(Boolean);
    const hits: OrgSearchHit[] = [];

    const walk = (node: OrgTreeNode, ancestors: string[]) => {
        if (tokens.every((t) => node.searchableText.includes(t))) {
            hits.push({
                key: node.key,
                officialId: node.official?.id,
                label: node.title,
                ancestorKeys: ancestors,
            });
        }
        const nextAncestors = [...ancestors, node.key];
        node.staffChildren.forEach((c) => walk(c, nextAncestors));
        node.lineChildren.forEach((c) => walk(c, nextAncestors));
    };

    walk(root, []);
    // Prefer primary official placements before cross-assignment committee duplicates
    hits.sort((a, b) => {
        const aIsCross = a.key.startsWith('committee-') && a.officialId ? 1 : 0;
        const bIsCross = b.key.startsWith('committee-') && b.officialId ? 1 : 0;
        return aIsCross - bIsCross;
    });
    return hits;
}

export function getDescendantIdsForCycleGuard(officials: BarangayOfficial[], targetId: number): Set<number> {
    const childrenByParent = new Map<number, number[]>();
    officials.forEach((o) => {
        if (o.reports_to) {
            const arr = childrenByParent.get(o.reports_to) || [];
            arr.push(o.id);
            childrenByParent.set(o.reports_to, arr);
        }
    });
    const blocked = new Set<number>([targetId]);
    const queue = [targetId];
    while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const child of childrenByParent.get(cur) || []) {
            if (!blocked.has(child)) {
                blocked.add(child);
                queue.push(child);
            }
        }
    }
    return blocked;
}

const BASE_API_URL = import.meta.env.VITE_API_URL || '';

export function getOfficialImageUrl(imagePath: string | null | undefined): string | null {
    if (!imagePath) return null;
    if (imagePath.startsWith('http')) return imagePath;
    return `${BASE_API_URL}${imagePath}`;
}

export function formatOfficialTitle(o: BarangayOfficial, activeTabId: number | 'all'): string {
    return getEffectivePosition(o, activeTabId);
}
