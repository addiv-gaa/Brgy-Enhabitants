import React from 'react';
import { ChevronDown, ChevronRight, Layers, Pencil, Phone, Trash2, User } from 'lucide-react';
import {
    getEffectivePosition,
    getOfficialImageUrl,
    type BarangayOfficial,
    type OrgBranchRole,
    type OrgTreeNode,
} from '../utils/orgChartTree';

interface OfficialCardProps {
    variant: 'tree' | 'directory';
    node?: OrgTreeNode;
    official?: BarangayOfficial;
    activeTabId?: number | 'all';
    canEdit: boolean;
    isHighlighted?: boolean;
    isCollapsed?: boolean;
    subordinateCount?: number;
    onSelectOfficial: (o: BarangayOfficial) => void;
    onEditOfficial: (o: BarangayOfficial) => void;
    onDeleteOfficial: (o: BarangayOfficial) => void;
    onToggleCollapse?: (key: string) => void;
    onFocusTab?: (tabId: number) => void;
    nodeRef?: (el: HTMLDivElement | null) => void;
}

const ROLE_RING_STYLES: Record<OrgBranchRole, string> = {
    HEAD: 'border-t-4 border-t-green-700 bg-gradient-to-b from-emerald-50/75 to-white border-emerald-200',
    STAFF: 'border-t-4 border-t-teal-600 bg-gradient-to-b from-teal-50/50 to-white border-teal-200',
    LINE: 'border-t-4 border-t-emerald-500 bg-white border-gray-200',
    COMMITTEE: 'border-t-4 border-t-amber-500 bg-gradient-to-b from-amber-50/90 to-white border-amber-300',
};

export default function OfficialCard({
    variant,
    node,
    official: propOfficial,
    activeTabId = 'all',
    canEdit,
    isHighlighted = false,
    isCollapsed = false,
    subordinateCount = 0,
    onSelectOfficial,
    onEditOfficial,
    onDeleteOfficial,
    onToggleCollapse,
    onFocusTab,
    nodeRef,
}: OfficialCardProps) {
    // 1. Committee Unit Header Node inside Org Chart
    if (variant === 'tree' && node && node.kind === 'committee') {
        const hasChildren = subordinateCount > 0 && Boolean(onToggleCollapse);
        return (
            <div ref={nodeRef} className="relative inline-flex flex-col items-center">
                <div
                    role={hasChildren || (node.tab?.id && onFocusTab) ? 'button' : undefined}
                    tabIndex={hasChildren || (node.tab?.id && onFocusTab) ? 0 : undefined}
                    onClick={() => {
                        if (hasChildren && onToggleCollapse) {
                            onToggleCollapse(node.key);
                        } else if (node.tab?.id && onFocusTab) {
                            onFocusTab(node.tab.id);
                        }
                    }}
                    onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            if (hasChildren && onToggleCollapse) onToggleCollapse(node.key);
                        }
                    }}
                    className={`w-[232px] rounded-xl border ${ROLE_RING_STYLES.COMMITTEE} px-3.5 py-2.5 text-center shadow-sm transition-all ${
                        isHighlighted ? 'ring-4 ring-amber-400 border-amber-500 shadow-md' : 'hover:shadow-md'
                    } ${hasChildren ? 'cursor-pointer' : ''}`}
                >
                    <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[10px] font-extrabold uppercase tracking-wider mb-1">
                        <Layers className="w-3 h-3 shrink-0" />
                        <span>Committee Unit</span>
                        {typeof node.memberCount === 'number' && (
                            <span className="ml-0.5 px-1.5 rounded-full bg-white text-amber-800 border border-amber-200">
                                {node.memberCount}
                            </span>
                        )}
                    </div>
                    <h4 className="text-xs font-extrabold text-gray-900 leading-snug line-clamp-2">
                        {node.title}
                    </h4>
                    <p className="text-[11px] text-amber-900/80 font-medium mt-0.5 truncate" title={node.subtitle}>
                        {node.subtitle}
                    </p>
                    {node.tab && node.tab.id > 0 && onFocusTab && (
                        <button
                            type="button"
                            onClick={(e) => {
                                e.stopPropagation();
                                onFocusTab(node.tab!.id);
                            }}
                            className="mt-1.5 text-[10px] font-bold text-green-700 hover:text-green-900 hover:underline"
                        >
                            Open Committee Tab &rarr;
                        </button>
                    )}
                </div>

                {hasChildren && onToggleCollapse && (
                    <button
                        type="button"
                        onClick={(e) => {
                            e.stopPropagation();
                            onToggleCollapse(node.key);
                        }}
                        aria-label={isCollapsed ? `Expand ${node.title}` : `Collapse ${node.title}`}
                        title={isCollapsed ? `Expand (${subordinateCount})` : 'Collapse sub-tree'}
                        className="-mt-2.5 relative z-10 inline-flex items-center justify-center gap-0.5 px-2 h-5 rounded-full bg-white border border-amber-400 text-amber-900 text-[10px] font-bold shadow-xs hover:bg-amber-50 transition-colors"
                    >
                        {isCollapsed ? (
                            <>
                                <ChevronRight className="w-3 h-3" />
                                <span>+{subordinateCount}</span>
                            </>
                        ) : (
                            <ChevronDown className="w-3 h-3" />
                        )}
                    </button>
                )}
            </div>
        );
    }

    const o = propOfficial || node?.official;
    if (!o) return null;

    const imageSrc = getOfficialImageUrl(o.image);
    const displayPosition = node ? node.subtitle : getEffectivePosition(o, activeTabId);
    const committeeLabels =
        o.committee_tab_names && o.committee_tab_names.length > 0
            ? o.committee_tab_names.map((ct) => ct.name)
            : o.committee
            ? [o.committee]
            : [];
    const roleVariant: OrgBranchRole = node
        ? node.branchRole
        : o.org_chart_role === 'STAFF'
        ? 'STAFF'
        : o.order <= 1
        ? 'HEAD'
        : 'LINE';

    const adminActions = canEdit && (
        <div
            className="absolute top-2 right-2 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus-within:opacity-100 transition-opacity bg-white/95 backdrop-blur-sm rounded-md shadow-sm border border-gray-200 p-0.5 flex gap-0.5 z-10"
            onClick={(e) => e.stopPropagation()}
        >
            <button
                type="button"
                onClick={() => onEditOfficial(o)}
                className="p-1.5 text-blue-600 hover:bg-blue-50 rounded transition-colors"
                title="Edit official"
                aria-label={`Edit ${o.name}`}
            >
                <Pencil className="w-3.5 h-3.5" />
            </button>
            <button
                type="button"
                onClick={() => onDeleteOfficial(o)}
                className="p-1.5 text-red-600 hover:bg-red-50 rounded transition-colors"
                title="Delete official"
                aria-label={`Delete ${o.name}`}
            >
                <Trash2 className="w-3.5 h-3.5" />
            </button>
        </div>
    );

    const handleCardKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectOfficial(o);
        }
    };

    // 2. Directory Grid Horizontal Card Variant
    if (variant === 'directory') {
        return (
            <div
                ref={nodeRef}
                role="button"
                tabIndex={0}
                onClick={() => onSelectOfficial(o)}
                onKeyDown={handleCardKeyDown}
                aria-label={`View profile details for ${o.name}`}
                className={`h-full bg-white rounded-xl border ${ROLE_RING_STYLES[roleVariant]} p-4 sm:p-5 flex items-center relative group cursor-pointer transition-all hover:shadow-md hover:border-green-300 focus:outline-none focus:ring-2 focus:ring-green-500 ${
                    isHighlighted ? 'ring-4 ring-amber-400 border-amber-400' : ''
                }`}
            >
                <div className="w-14 h-14 sm:w-16 sm:h-16 rounded-full bg-gray-100 flex items-center justify-center mr-4 overflow-hidden shrink-0 border-2 border-white shadow-sm">
                    {imageSrc ? (
                        <img src={imageSrc} alt={o.name} className="w-full h-full object-cover" />
                    ) : (
                        <User className="w-8 h-8 text-gray-400" />
                    )}
                </div>
                <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                        <h4 className="font-bold text-gray-900 text-base sm:text-lg truncate group-hover:text-green-800 transition-colors">
                            {o.name}
                        </h4>
                        {roleVariant === 'STAFF' && (
                            <span className="px-1.5 py-0.5 rounded bg-teal-100 text-teal-800 text-[10px] font-bold uppercase">
                                Staff
                            </span>
                        )}
                    </div>
                    <p className="text-sm font-semibold text-green-700">{displayPosition}</p>
                    {o.reports_to_name && (
                        <p className="text-[11px] text-gray-500 mt-0.5 truncate">
                            Reports to: <span className="font-medium text-gray-700">{o.reports_to_name}</span>
                        </p>
                    )}
                    {committeeLabels.length > 0 && (
                        <div className="mt-1.5 flex flex-wrap gap-1">
                            {committeeLabels.map((label) => (
                                <span
                                    key={label}
                                    className="inline-block px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 text-[11px] font-medium truncate max-w-full"
                                    title={label}
                                >
                                    {label}
                                </span>
                            ))}
                        </div>
                    )}
                    {o.contact_number && (
                        <p className="mt-1 text-xs text-gray-500 inline-flex items-center gap-1">
                            <Phone className="w-3 h-3" />
                            <span>{o.contact_number}</span>
                        </p>
                    )}
                </div>
                {adminActions}
            </div>
        );
    }

    // 3. Compact Portrait-Top Tree Node Variant
    const hasBranchToggle = Boolean(node && subordinateCount > 0 && onToggleCollapse);
    const primaryCommitteeBadge = committeeLabels[0];

    return (
        <div ref={nodeRef} className="relative inline-flex flex-col items-center">
            <div
                role="button"
                tabIndex={0}
                onClick={() => onSelectOfficial(o)}
                onKeyDown={handleCardKeyDown}
                aria-label={`View profile details for ${o.name}`}
                className={`${
                    roleVariant === 'HEAD' ? 'w-[224px]' : 'w-[202px]'
                } rounded-xl border ${ROLE_RING_STYLES[roleVariant]} px-3.5 pt-3.5 pb-3 text-center flex flex-col items-center relative group cursor-pointer transition-all hover:shadow-md hover:border-green-400 focus:outline-none focus:ring-2 focus:ring-green-500 ${
                    isHighlighted
                        ? 'ring-4 ring-amber-400 border-amber-500 shadow-lg scale-[1.02]'
                        : ''
                }`}
            >
                {adminActions}

                {/* Role Pill Eyebrow for Head / Staff / Cross-Assignment */}
                {roleVariant === 'HEAD' && (
                    <span className="mb-1.5 px-2 py-0.5 rounded-full bg-green-700 text-white text-[9px] font-extrabold uppercase tracking-wider">
                        Head / Presiding
                    </span>
                )}
                {roleVariant === 'STAFF' && (
                    <span className="mb-1.5 px-2 py-0.5 rounded-full bg-teal-100 text-teal-800 border border-teal-200 text-[9px] font-extrabold uppercase tracking-wider">
                        Secretariat / Staff
                    </span>
                )}
                {node?.isCrossAssignment && roleVariant !== 'STAFF' && roleVariant !== 'HEAD' && (
                    <span className="mb-1.5 px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[9px] font-bold uppercase tracking-wider">
                        Committee Role
                    </span>
                )}

                <div
                    className={`${
                        roleVariant === 'HEAD' ? 'w-16 h-16' : 'w-13 h-13'
                    } rounded-full bg-gray-100 flex items-center justify-center overflow-hidden border-2 border-white shadow-sm ring-1 ring-gray-200`}
                >
                    {imageSrc ? (
                        <img src={imageSrc} alt={o.name} className="w-full h-full object-cover" />
                    ) : (
                        <User className={`${roleVariant === 'HEAD' ? 'w-8 h-8' : 'w-6 h-6'} text-gray-400`} />
                    )}
                </div>

                <h4 className="mt-2 font-bold text-gray-900 text-sm leading-tight line-clamp-2 group-hover:text-green-800 transition-colors">
                    {o.name}
                </h4>
                <p className="mt-0.5 text-[11px] font-semibold text-green-700 leading-snug line-clamp-2">
                    {displayPosition}
                </p>

                {!node?.isCrossAssignment && primaryCommitteeBadge && (
                    <span
                        className="mt-1.5 inline-block px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 text-[10px] font-medium truncate max-w-full"
                        title={committeeLabels.join(', ')}
                    >
                        {primaryCommitteeBadge}
                        {committeeLabels.length > 1 ? ` +${committeeLabels.length - 1}` : ''}
                    </span>
                )}
            </div>

            {hasBranchToggle && node && onToggleCollapse && (
                <button
                    type="button"
                    onClick={(e) => {
                        e.stopPropagation();
                        onToggleCollapse(node.key);
                    }}
                    aria-label={isCollapsed ? `Expand subordinates for ${node.title}` : `Collapse subordinates for ${node.title}`}
                    title={isCollapsed ? `Expand (${subordinateCount})` : 'Collapse branch'}
                    className="-mt-2.5 relative z-10 inline-flex items-center justify-center gap-0.5 px-2 h-5 rounded-full bg-white border border-emerald-400 text-emerald-800 text-[10px] font-bold shadow-xs hover:bg-emerald-50 transition-colors"
                >
                    {isCollapsed ? (
                        <>
                            <ChevronRight className="w-3 h-3" />
                            <span>+{subordinateCount}</span>
                        </>
                    ) : (
                        <ChevronDown className="w-3 h-3" />
                    )}
                </button>
            )}
        </div>
    );
}
