import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    ChevronDown,
    ChevronRight,
    Expand,
    FolderTree,
    LayoutGrid,
    Maximize2,
    Minimize2,
    Minus,
    Network,
    Plus,
    Printer,
    RotateCcw,
    Search,
    Shrink,
    X,
} from 'lucide-react';
import { useReactToPrint } from 'react-to-print';
import OfficialCard from './OfficialCard';
import {
    collectAllCollapsibleKeys,
    findMatchingNodes,
    getDefaultCollapsedKeys,
    type BarangayOfficial,
    type OrgSearchHit,
    type OrgTreeNode,
} from '../utils/orgChartTree';

interface OrgChartCanvasProps {
    root: OrgTreeNode | null;
    mode: 'master' | 'tab';
    activeTabId: number | 'all';
    activeTabTitle: string;
    displayedOfficials: BarangayOfficial[];
    canEdit: boolean;
    onSelectOfficial: (o: BarangayOfficial) => void;
    onEditOfficial: (o: BarangayOfficial) => void;
    onDeleteOfficial: (o: BarangayOfficial) => void;
    onFocusTab?: (tabId: number) => void;
}

function countTotalDescendants(node: OrgTreeNode): number {
    let total = 0;
    const walk = (n: OrgTreeNode) => {
        for (const s of n.staffChildren) {
            total += 1;
            walk(s);
        }
        for (const c of n.lineChildren) {
            total += 1;
            walk(c);
        }
    };
    walk(node);
    return total;
}

interface BranchProps {
    node: OrgTreeNode;
    depth: number;
    activeTabId: number | 'all';
    canEdit: boolean;
    collapsedKeys: Set<string>;
    highlightedKey: string | null;
    forceExpandAll?: boolean;
    isPrintMode?: boolean;
    onSelectOfficial: (o: BarangayOfficial) => void;
    onEditOfficial: (o: BarangayOfficial) => void;
    onDeleteOfficial: (o: BarangayOfficial) => void;
    onToggleCollapse: (key: string) => void;
    onFocusTab?: (tabId: number) => void;
    registerNodeRef?: (key: string, el: HTMLDivElement | null) => void;
}

function OrgTreeBranch({
    node,
    depth,
    activeTabId,
    canEdit,
    collapsedKeys,
    highlightedKey,
    forceExpandAll = false,
    isPrintMode = false,
    onSelectOfficial,
    onEditOfficial,
    onDeleteOfficial,
    onToggleCollapse,
    onFocusTab,
    registerNodeRef,
}: BranchProps) {
    const hasStaff = node.staffChildren.length > 0;
    const hasLine = node.lineChildren.length > 0;
    const totalDescendants = countTotalDescendants(node);
    const isCollapsed = !forceExpandAll && collapsedKeys.has(node.key);
    const showChildren = (hasStaff || hasLine) && !isCollapsed;

    const useLeafComb =
        depth >= 1 &&
        node.lineChildren.length >= 4 &&
        node.lineChildren.every((c) => c.lineChildren.length === 0 && c.staffChildren.length === 0);

    // Split leaf children into left/right paired rows for compact connected comb
    const leafPairs: [OrgTreeNode, OrgTreeNode | null][] = [];
    if (useLeafComb) {
        for (let i = 0; i < node.lineChildren.length; i += 2) {
            leafPairs.push([node.lineChildren[i], node.lineChildren[i + 1] ?? null]);
        }
    }

    const renderCardForNode = (targetNode: OrgTreeNode) => (
        <OfficialCard
            variant="tree"
            node={targetNode}
            activeTabId={activeTabId}
            canEdit={canEdit}
            isHighlighted={!isPrintMode && highlightedKey === targetNode.key}
            isCollapsed={!forceExpandAll && collapsedKeys.has(targetNode.key)}
            subordinateCount={countTotalDescendants(targetNode)}
            onSelectOfficial={onSelectOfficial}
            onEditOfficial={onEditOfficial}
            onDeleteOfficial={onDeleteOfficial}
            onToggleCollapse={isPrintMode ? undefined : onToggleCollapse}
            onFocusTab={isPrintMode ? undefined : onFocusTab}
            nodeRef={registerNodeRef ? (el) => registerNodeRef(targetNode.key, el) : undefined}
        />
    );

    const renderBranchChild = (childNode: OrgTreeNode, childDepth: number) => (
        <OrgTreeBranch
            node={childNode}
            depth={childDepth}
            activeTabId={activeTabId}
            canEdit={canEdit}
            collapsedKeys={collapsedKeys}
            highlightedKey={highlightedKey}
            forceExpandAll={forceExpandAll}
            isPrintMode={isPrintMode}
            onSelectOfficial={onSelectOfficial}
            onEditOfficial={onEditOfficial}
            onDeleteOfficial={onDeleteOfficial}
            onToggleCollapse={onToggleCollapse}
            onFocusTab={onFocusTab}
            registerNodeRef={registerNodeRef}
        />
    );

    return (
        <div className="inline-flex flex-col items-center">
            {renderCardForNode(node)}

            {showChildren && (
                <>
                    {/* Connector stem descending from card */}
                    <div className="w-0.5 h-5 bg-emerald-400/90" />

                    {/* Secretariat / Executive Staff horizontal side-branch attached off main vertical spine */}
                    {hasStaff && (
                        <div className="relative flex flex-col items-center">
                            <div
                                className={`absolute top-0 ${
                                    hasLine ? 'bottom-0' : 'h-1/2'
                                } left-1/2 -translate-x-1/2 w-0.5 bg-emerald-400/90`}
                            />
                            <div className="space-y-4">
                                {(() => {
                                    const rows: [OrgTreeNode | null, OrgTreeNode | null][] = [];
                                    if (node.staffChildren.length === 1) {
                                        rows.push([null, node.staffChildren[0]]);
                                    } else {
                                        for (let i = 0; i < node.staffChildren.length; i += 2) {
                                            rows.push([
                                                node.staffChildren[i],
                                                node.staffChildren[i + 1] ?? null,
                                            ]);
                                        }
                                    }
                                    return rows.map(([leftStaff, rightStaff], rowIdx) => (
                                        <div key={`staff-row-${rowIdx}`} className="relative flex items-start justify-center">
                                            {/* Left Slot (spacer keeps center spine aligned when single staff card) */}
                                            <div className="flex items-start justify-end">
                                                {leftStaff ? (
                                                    <div className="flex items-start">
                                                        {renderBranchChild(leftStaff, depth + 1)}
                                                        <div className="w-8 h-0.5 bg-teal-400 mt-14 shrink-0" />
                                                    </div>
                                                ) : (
                                                    <div className="w-[234px] shrink-0" aria-hidden="true" />
                                                )}
                                            </div>
                                            {/* Center vertical spine gap */}
                                            <div className="w-0.5 shrink-0" />
                                            {/* Right Slot */}
                                            <div className="flex items-start justify-start">
                                                {rightStaff ? (
                                                    <div className="flex items-start">
                                                        <div className="w-8 h-0.5 bg-teal-400 mt-14 shrink-0" />
                                                        {renderBranchChild(rightStaff, depth + 1)}
                                                    </div>
                                                ) : (
                                                    <div className="w-[234px] shrink-0" aria-hidden="true" />
                                                )}
                                            </div>
                                        </div>
                                    ));
                                })()}
                            </div>
                            {hasLine && <div className="w-0.5 h-5 bg-emerald-400/90" />}
                        </div>
                    )}

                    {/* Line Subordinates / Committees */}
                    {hasLine && useLeafComb && (
                        <div className="relative flex flex-col items-center">
                            <div className="space-y-3">
                                {leafPairs.map(([leftLeaf, rightLeaf], pairIdx) => {
                                    const isLastRow = pairIdx === leafPairs.length - 1;
                                    return (
                                        <div key={leftLeaf.key} className="relative flex items-center justify-center">
                                            {/* Center vertical comb spine */}
                                            <div
                                                className={`absolute top-0 ${
                                                    isLastRow ? 'h-1/2' : '-bottom-3'
                                                } left-1/2 -translate-x-1/2 w-0.5 bg-emerald-400/90`}
                                            />
                                            <div className="flex items-center justify-end">
                                                {renderCardForNode(leftLeaf)}
                                                <div className="w-6 h-0.5 bg-emerald-400/90 shrink-0" />
                                            </div>
                                            <div className="w-0.5 shrink-0" />
                                            <div className="flex items-center justify-start">
                                                {rightLeaf ? (
                                                    <>
                                                        <div className="w-6 h-0.5 bg-emerald-400/90 shrink-0" />
                                                        {renderCardForNode(rightLeaf)}
                                                    </>
                                                ) : (
                                                    <div className="w-[226px] shrink-0" aria-hidden="true" />
                                                )}
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    )}

                    {hasLine && !useLeafComb && (
                        <div className="flex items-start justify-center">
                            {node.lineChildren.map((childNode, idx) => {
                                const count = node.lineChildren.length;
                                return (
                                    <div key={childNode.key} className="relative pt-5 px-2.5 flex flex-col items-center">
                                        {/* Top vertical drop stem into child card */}
                                        <div className="absolute top-0 left-1/2 -translate-x-1/2 w-0.5 h-5 bg-emerald-400/90" />
                                        {/* Horizontal distribution bar */}
                                        {count > 1 && (
                                            <div
                                                className={`absolute top-0 h-0.5 bg-emerald-400/90 ${
                                                    idx === 0
                                                        ? 'left-1/2 right-0'
                                                        : idx === count - 1
                                                        ? 'left-0 right-1/2'
                                                        : 'left-0 right-0'
                                                }`}
                                            />
                                        )}
                                        {renderBranchChild(childNode, depth + 1)}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </>
            )}

            {totalDescendants > 0 && isCollapsed && (
                <div className="mt-1 text-[10px] font-semibold text-gray-500">
                    {totalDescendants} {totalDescendants === 1 ? 'member' : 'members'} hidden
                </div>
            )}
        </div>
    );
}

interface MobileBranchProps {
    node: OrgTreeNode;
    depth: number;
    collapsedKeys: Set<string>;
    highlightedKey: string | null;
    onSelectOfficial: (o: BarangayOfficial) => void;
    onToggleCollapse: (key: string) => void;
    onFocusTab?: (tabId: number) => void;
}

function MobileOrgTreeBranch({
    node,
    depth,
    collapsedKeys,
    highlightedKey,
    onSelectOfficial,
    onToggleCollapse,
    onFocusTab,
}: MobileBranchProps) {
    const childCount = countTotalDescendants(node);
    const isCollapsed = collapsedKeys.has(node.key);
    const isHighlighted = highlightedKey === node.key;

    return (
        <div className={depth > 0 ? 'pl-4 border-l-2 border-emerald-200 ml-2.5 space-y-2' : 'space-y-2'}>
            <div
                className={`rounded-xl border p-3 bg-white flex items-center justify-between gap-2 shadow-xs ${
                    isHighlighted
                        ? 'ring-2 ring-amber-400 border-amber-400 bg-amber-50/30'
                        : node.kind === 'committee'
                        ? 'border-amber-300 bg-amber-50/40'
                        : node.branchRole === 'STAFF'
                        ? 'border-teal-200 bg-teal-50/30'
                        : 'border-gray-200'
                }`}
            >
                <button
                    type="button"
                    onClick={() => {
                        if (node.kind === 'official' && node.official) {
                            onSelectOfficial(node.official);
                        } else if (childCount > 0) {
                            onToggleCollapse(node.key);
                        } else if (node.tab?.id && onFocusTab) {
                            onFocusTab(node.tab.id);
                        }
                    }}
                    className="flex-1 min-w-0 text-left"
                >
                    <div className="flex flex-wrap items-center gap-1.5">
                        {node.branchRole === 'STAFF' && (
                            <span className="px-1.5 py-0.5 rounded bg-teal-100 text-teal-800 text-[10px] font-bold uppercase">
                                Staff
                            </span>
                        )}
                        {node.kind === 'committee' && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 text-[10px] font-bold uppercase">
                                Committee ({node.memberCount ?? 0})
                            </span>
                        )}
                        <span className="font-bold text-sm text-gray-900 truncate">{node.title}</span>
                    </div>
                    <p className="text-xs font-medium text-green-700 truncate">{node.subtitle}</p>
                </button>

                {childCount > 0 && (
                    <button
                        type="button"
                        onClick={() => onToggleCollapse(node.key)}
                        className="shrink-0 inline-flex items-center gap-0.5 px-2 py-1 rounded-lg bg-gray-100 hover:bg-gray-200 text-xs font-bold text-gray-700"
                        aria-label={isCollapsed ? `Expand ${node.title}` : `Collapse ${node.title}`}
                    >
                        {isCollapsed ? (
                            <>
                                <ChevronRight className="w-3.5 h-3.5" />
                                <span>+{childCount}</span>
                            </>
                        ) : (
                            <ChevronDown className="w-3.5 h-3.5" />
                        )}
                    </button>
                )}
            </div>

            {childCount > 0 && !isCollapsed && (
                <div className="space-y-2">
                    {node.staffChildren.map((s) => (
                        <MobileOrgTreeBranch
                            key={s.key}
                            node={s}
                            depth={depth + 1}
                            collapsedKeys={collapsedKeys}
                            highlightedKey={highlightedKey}
                            onSelectOfficial={onSelectOfficial}
                            onToggleCollapse={onToggleCollapse}
                            onFocusTab={onFocusTab}
                        />
                    ))}
                    {node.lineChildren.map((c) => (
                        <MobileOrgTreeBranch
                            key={c.key}
                            node={c}
                            depth={depth + 1}
                            collapsedKeys={collapsedKeys}
                            highlightedKey={highlightedKey}
                            onSelectOfficial={onSelectOfficial}
                            onToggleCollapse={onToggleCollapse}
                            onFocusTab={onFocusTab}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}

export default function OrgChartCanvas({
    root,
    mode,
    activeTabId,
    activeTabTitle,
    displayedOfficials,
    canEdit,
    onSelectOfficial,
    onEditOfficial,
    onDeleteOfficial,
    onFocusTab,
}: OrgChartCanvasProps) {
    const [viewMode, setViewMode] = useState<'chart' | 'grid'>('chart');
    const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() =>
        getDefaultCollapsedKeys(root, mode)
    );
    const [searchQuery, setSearchQuery] = useState('');
    const [activeMatchIdx, setActiveMatchIdx] = useState(0);
    const [isFullscreen, setIsFullscreen] = useState(false);
    const [isPreparingPrint, setIsPreparingPrint] = useState(false);
    const [printScale, setPrintScale] = useState(1);

    // Desktop pan/zoom transform
    const [viewportSize, setViewportSize] = useState({ width: 960, height: 600 });
    const [transform, setTransform] = useState({ scale: 1, x: 24, y: 20 });

    const viewportRef = useRef<HTMLDivElement>(null);
    const stageMeasureRef = useRef<HTMLDivElement>(null);
    const printRef = useRef<HTMLDivElement>(null);
    const printMeasureRef = useRef<HTMLDivElement>(null);
    const nodeRefsMap = useRef<Map<string, HTMLDivElement>>(new Map());
    const isPanningRef = useRef(false);
    const didDragRef = useRef(false);
    const currentScaleRef = useRef(1);
    const panStartRef = useRef({ clientX: 0, clientY: 0, startX: 0, startY: 0 });

    const updateTransform = useCallback(
        (updater: { scale: number; x: number; y: number } | ((prev: { scale: number; x: number; y: number }) => { scale: number; x: number; y: number })) => {
            setTransform((prev) => {
                const next = typeof updater === 'function' ? updater(prev) : updater;
                currentScaleRef.current = next.scale;
                return next;
            });
        },
        []
    );

    const registerNodeRef = useCallback((key: string, el: HTMLDivElement | null) => {
        if (el) {
            nodeRefsMap.current.set(key, el);
        } else {
            nodeRefsMap.current.delete(key);
        }
    }, []);

    // Reset default collapse state cleanly when active tab/mode or tree root key changes
    const treeSignature = `${mode}:${activeTabId}:${root?.key || 'none'}:${displayedOfficials.length}`;
    useEffect(() => {
        const raf = window.requestAnimationFrame(() => {
            setCollapsedKeys(getDefaultCollapsedKeys(root, mode));
            setActiveMatchIdx(0);
        });
        return () => window.cancelAnimationFrame(raf);
    }, [treeSignature, root, mode]);

    // Track canvas viewport container dimensions
    useEffect(() => {
        const vp = viewportRef.current;
        if (!vp || typeof ResizeObserver === 'undefined') return;
        const obs = new ResizeObserver((entries) => {
            const rect = entries[0]?.contentRect;
            if (rect && rect.width > 0) {
                setViewportSize({ width: rect.width, height: rect.height });
            }
        });
        obs.observe(vp);
        return () => obs.disconnect();
    }, [viewMode, isFullscreen]);

    const fitToScreen = useCallback(() => {
        const vp = viewportRef.current;
        const stage = stageMeasureRef.current;
        if (!vp || !stage) return;
        const vw = vp.clientWidth;
        const vh = vp.clientHeight;
        const tw = stage.offsetWidth;
        const th = stage.offsetHeight;
        if (!vw || !vh || !tw || !th) return;

        const padding = 48;
        const nextScale = Math.max(0.32, Math.min((vw - padding) / tw, (vh - padding) / th, 1));
        const nextX = Math.max((vw - tw * nextScale) / 2, 16);
        const nextY = 20;
        updateTransform({ scale: Number(nextScale.toFixed(3)), x: nextX, y: nextY });
    }, [updateTransform]);

    useEffect(() => {
        if (viewMode !== 'chart') return;
        const raf = window.requestAnimationFrame(() => {
            fitToScreen();
        });
        return () => window.cancelAnimationFrame(raf);
    }, [viewMode, treeSignature, isFullscreen, fitToScreen]);

    useEffect(() => {
        if (!isFullscreen) return;
        const onEsc = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setIsFullscreen(false);
        };
        window.addEventListener('keydown', onEsc);
        return () => window.removeEventListener('keydown', onEsc);
    }, [isFullscreen]);

    const toggleCollapse = useCallback((key: string) => {
        setCollapsedKeys((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    }, []);

    const handleExpandAll = () => {
        setCollapsedKeys(new Set());
        window.requestAnimationFrame(() => {
            window.requestAnimationFrame(fitToScreen);
        });
    };

    const handleCollapseToDefaults = () => {
        const subKeys = collectAllCollapsibleKeys(root).filter((k) => k !== root?.key);
        setCollapsedKeys(mode === 'master' ? getDefaultCollapsedKeys(root, 'master') : new Set(subKeys));
        window.requestAnimationFrame(() => {
            window.requestAnimationFrame(fitToScreen);
        });
    };

    const searchHits: OrgSearchHit[] = useMemo(
        () => findMatchingNodes(root, searchQuery),
        [root, searchQuery]
    );

    const activeHit = searchHits.length > 0 ? searchHits[activeMatchIdx % searchHits.length] : null;
    const highlightedKey = activeHit?.key ?? null;

    const focusHit = useCallback((hit: OrgSearchHit) => {
        if (hit.ancestorKeys.length > 0) {
            setCollapsedKeys((prev) => {
                const next = new Set(prev);
                hit.ancestorKeys.forEach((ak) => next.delete(ak));
                return next;
            });
        }
        window.requestAnimationFrame(() => {
            window.requestAnimationFrame(() => {
                const vp = viewportRef.current;
                const stage = stageMeasureRef.current;
                const el = nodeRefsMap.current.get(hit.key);
                if (!vp || !stage || !el) return;

                const stageRect = stage.getBoundingClientRect();
                const elRect = el.getBoundingClientRect();
                const curScale = currentScaleRef.current || 1;
                const relCenterX = (elRect.left - stageRect.left + elRect.width / 2) / curScale;
                const relCenterY = (elRect.top - stageRect.top + elRect.height / 2) / curScale;

                const targetScale = Math.max(curScale, 0.85);
                const nextX = vp.clientWidth / 2 - relCenterX * targetScale;
                const nextY = vp.clientHeight / 2 - relCenterY * targetScale;
                updateTransform({ scale: targetScale, x: nextX, y: nextY });
            });
        });
    }, [updateTransform]);

    useEffect(() => {
        if (!activeHit || viewMode !== 'chart') return;
        const raf = window.requestAnimationFrame(() => focusHit(activeHit));
        return () => window.cancelAnimationFrame(raf);
    }, [activeHit, viewMode, focusHit]);

    const zoomBy = (delta: number) => {
        updateTransform((prev) => {
            const nextScale = Math.max(0.28, Math.min(1.6, Number((prev.scale + delta).toFixed(2))));
            const ratio = nextScale / prev.scale;
            const cx = viewportSize.width / 2;
            const cy = Math.min(viewportSize.height / 2, 220);
            return {
                scale: nextScale,
                x: cx - (cx - prev.x) * ratio,
                y: cy - (cy - prev.y) * ratio,
            };
        });
    };

    const handleResetZoom = () => {
        const stage = stageMeasureRef.current;
        const vw = viewportRef.current?.clientWidth || 960;
        const tw = stage?.offsetWidth || 600;
        updateTransform({
            scale: 1,
            x: Math.max((vw - tw) / 2, 20),
            y: 20,
        });
    };

    const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        const target = e.target as HTMLElement;
        if (target.closest('button, a, input')) return;
        isPanningRef.current = true;
        didDragRef.current = false;
        panStartRef.current = {
            clientX: e.clientX,
            clientY: e.clientY,
            startX: transform.x,
            startY: transform.y,
        };
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
        if (!isPanningRef.current) return;
        const dx = e.clientX - panStartRef.current.clientX;
        const dy = e.clientY - panStartRef.current.clientY;
        if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
            didDragRef.current = true;
        }
        updateTransform((prev) => ({
            ...prev,
            x: panStartRef.current.startX + dx,
            y: panStartRef.current.startY + dy,
        }));
    };

    const handlePointerUp = () => {
        isPanningRef.current = false;
    };

    const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
        if (!(e.ctrlKey || e.metaKey || isFullscreen)) return;
        e.preventDefault();
        const vp = viewportRef.current;
        if (!vp) return;
        const rect = vp.getBoundingClientRect();
        const pointerX = e.clientX - rect.left;
        const pointerY = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.1 : 0.9;
        updateTransform((prev) => {
            const nextScale = Math.max(0.28, Math.min(1.6, Number((prev.scale * factor).toFixed(3))));
            const ratio = nextScale / prev.scale;
            return {
                scale: nextScale,
                x: pointerX - (pointerX - prev.x) * ratio,
                y: pointerY - (pointerY - prev.y) * ratio,
            };
        });
    };

    const handlePrint = useReactToPrint({
        contentRef: printRef,
        documentTitle: `${activeTabTitle} - Organizational Chart`,
        pageStyle: `
            @page { size: landscape; margin: 10mm; }
            @media print {
                body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
            }
        `,
        onBeforePrint: () =>
            new Promise<void>((resolve) => {
                setIsPreparingPrint(true);
                window.requestAnimationFrame(() => {
                    window.requestAnimationFrame(() => {
                        const pw = printMeasureRef.current?.offsetWidth || 980;
                        // Standard printable width on A4/Letter landscape at 96dpi minus margins (~980px)
                        const targetWidth = 980;
                        setPrintScale(pw > targetWidth ? Number((targetWidth / pw).toFixed(3)) : 1);
                        window.requestAnimationFrame(() => resolve());
                    });
                });
            }),
        onAfterPrint: () => {
            setIsPreparingPrint(false);
            setPrintScale(1);
        },
    });

    const filteredGridOfficials = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        if (!q) return displayedOfficials;
        const tokens = q.split(/\s+/).filter(Boolean);
        return displayedOfficials.filter((o) => {
            const haystack = `${o.name} ${o.position} ${o.committee || ''} ${o.reports_to_name || ''} ${o.contact_number || ''}`.toLowerCase();
            return tokens.every((t) => haystack.includes(t));
        });
    }, [displayedOfficials, searchQuery]);

    if (!root) return null;

    return (
        <div
            className={
                isFullscreen
                    ? 'fixed inset-0 z-50 bg-[#f4f7fa] p-4 sm:p-6 flex flex-col'
                    : 'space-y-4'
            }
        >
            {/* Unified Interactive Toolbar */}
            <div className="bg-white rounded-xl border border-gray-200 shadow-xs p-3 flex flex-wrap items-center justify-between gap-3">
                {/* Left: View Switcher + Search */}
                <div className="flex flex-wrap items-center gap-2.5 flex-1 min-w-[240px]">
                    <div className="inline-flex rounded-lg bg-gray-100 p-1 border border-gray-200 shrink-0">
                        <button
                            type="button"
                            onClick={() => setViewMode('chart')}
                            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-bold transition-colors ${
                                viewMode === 'chart'
                                    ? 'bg-green-700 text-white shadow-xs'
                                    : 'text-gray-600 hover:text-gray-900'
                            }`}
                        >
                            <Network className="w-3.5 h-3.5" />
                            Org Chart
                        </button>
                        <button
                            type="button"
                            onClick={() => setViewMode('grid')}
                            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-bold transition-colors ${
                                viewMode === 'grid'
                                    ? 'bg-green-700 text-white shadow-xs'
                                    : 'text-gray-600 hover:text-gray-900'
                            }`}
                        >
                            <LayoutGrid className="w-3.5 h-3.5" />
                            Directory Grid
                        </button>
                    </div>

                    <div className="relative flex-1 min-w-[180px] max-w-xs">
                        <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                            type="text"
                            value={searchQuery}
                            onChange={(e) => {
                                setSearchQuery(e.target.value);
                                setActiveMatchIdx(0);
                            }}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter' && searchHits.length > 0 && viewMode === 'chart') {
                                    e.preventDefault();
                                    const nextIdx = (activeMatchIdx + 1) % searchHits.length;
                                    setActiveMatchIdx(nextIdx);
                                    focusHit(searchHits[nextIdx]);
                                }
                            }}
                            placeholder="Search official or role..."
                            aria-label="Search official in organization chart"
                            className="w-full pl-8 pr-16 py-1.5 text-xs border border-gray-300 rounded-lg bg-gray-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-green-500"
                        />
                        {searchQuery && (
                            <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-1">
                                {viewMode === 'chart' && searchHits.length > 0 && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            const nextIdx = (activeMatchIdx + 1) % searchHits.length;
                                            setActiveMatchIdx(nextIdx);
                                            focusHit(searchHits[nextIdx]);
                                        }}
                                        className="px-1.5 py-0.5 text-[10px] font-bold bg-amber-100 text-amber-900 rounded hover:bg-amber-200"
                                        title="Next match"
                                    >
                                        {(activeMatchIdx % searchHits.length) + 1}/{searchHits.length}
                                    </button>
                                )}
                                <button
                                    type="button"
                                    onClick={() => setSearchQuery('')}
                                    className="text-gray-400 hover:text-gray-700 p-0.5"
                                    aria-label="Clear search"
                                >
                                    <X className="w-3.5 h-3.5" />
                                </button>
                            </div>
                        )}
                    </div>
                </div>

                {/* Right: Tree / Canvas / Print Actions */}
                {viewMode === 'chart' && (
                    <div className="flex flex-wrap items-center gap-1.5">
                        <button
                            type="button"
                            onClick={handleExpandAll}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-gray-700 bg-gray-50 hover:bg-gray-100 border border-gray-200 rounded-lg transition-colors"
                            title="Expand all branches"
                        >
                            <Expand className="w-3.5 h-3.5 text-green-700" />
                            <span className="hidden sm:inline">Expand All</span>
                        </button>
                        <button
                            type="button"
                            onClick={handleCollapseToDefaults}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-gray-700 bg-gray-50 hover:bg-gray-100 border border-gray-200 rounded-lg transition-colors"
                            title="Collapse sub-teams"
                        >
                            <Shrink className="w-3.5 h-3.5 text-gray-600" />
                            <span className="hidden sm:inline">Collapse</span>
                        </button>

                        <div className="hidden md:inline-flex items-center rounded-lg border border-gray-200 bg-gray-50 overflow-hidden">
                            <button
                                type="button"
                                onClick={() => zoomBy(-0.12)}
                                className="p-1.5 text-gray-700 hover:bg-gray-200 transition-colors"
                                title="Zoom out"
                                aria-label="Zoom out"
                            >
                                <Minus className="w-3.5 h-3.5" />
                            </button>
                            <button
                                type="button"
                                onClick={handleResetZoom}
                                className="px-2 py-1 text-[11px] font-bold text-gray-700 hover:bg-gray-200 min-w-[46px] text-center"
                                title="Reset zoom to 100%"
                            >
                                {Math.round(transform.scale * 100)}%
                            </button>
                            <button
                                type="button"
                                onClick={() => zoomBy(0.12)}
                                className="p-1.5 text-gray-700 hover:bg-gray-200 transition-colors"
                                title="Zoom in"
                                aria-label="Zoom in"
                            >
                                <Plus className="w-3.5 h-3.5" />
                            </button>
                        </div>

                        <button
                            type="button"
                            onClick={fitToScreen}
                            className="hidden md:inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-gray-700 bg-gray-50 hover:bg-gray-100 border border-gray-200 rounded-lg transition-colors"
                            title="Fit entire org chart on screen"
                        >
                            <RotateCcw className="w-3.5 h-3.5 text-green-700" />
                            <span>Fit</span>
                        </button>

                        <button
                            type="button"
                            onClick={() => setIsFullscreen((prev) => !prev)}
                            className="hidden md:inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-gray-700 bg-gray-50 hover:bg-gray-100 border border-gray-200 rounded-lg transition-colors"
                            title={isFullscreen ? 'Exit fullscreen' : 'Fullscreen canvas'}
                        >
                            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
                        </button>

                        <button
                            type="button"
                            onClick={() => handlePrint()}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-white bg-green-700 hover:bg-green-800 rounded-lg shadow-xs transition-colors"
                            title="Print or save Org Chart as PDF"
                        >
                            <Printer className="w-3.5 h-3.5" />
                            <span>Print / PDF</span>
                        </button>
                    </div>
                )}
            </div>

            {viewMode === 'grid' ? (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                    {filteredGridOfficials.map((o) => (
                        <OfficialCard
                            key={o.id}
                            variant="directory"
                            official={o}
                            activeTabId={activeTabId}
                            canEdit={canEdit}
                            onSelectOfficial={onSelectOfficial}
                            onEditOfficial={onEditOfficial}
                            onDeleteOfficial={onDeleteOfficial}
                        />
                    ))}
                </div>
            ) : (
                <>
                    {/* Desktop Interactive Pan & Zoom Org Chart Viewport */}
                    <div className={`hidden md:flex flex-col ${isFullscreen ? 'flex-1 min-h-0' : ''}`}>
                        <div
                            ref={viewportRef}
                            onClickCapture={(e) => {
                                if (didDragRef.current) {
                                    e.stopPropagation();
                                    e.preventDefault();
                                    didDragRef.current = false;
                                }
                            }}
                            onPointerDown={handlePointerDown}
                            onPointerMove={handlePointerMove}
                            onPointerUp={handlePointerUp}
                            onPointerLeave={handlePointerUp}
                            onWheel={handleWheel}
                            className={`relative w-full ${
                                isFullscreen ? 'flex-1 min-h-[420px]' : 'h-[640px]'
                            } rounded-2xl border border-gray-200 bg-white shadow-xs overflow-hidden cursor-grab active:cursor-grabbing select-none`}
                            style={{
                                backgroundImage: 'radial-gradient(#cbd5e1 1px, transparent 1px)',
                                backgroundSize: '20px 20px',
                            }}
                        >
                            {/* Subtle Role Legend */}
                            <div className="absolute bottom-3 left-3 z-20 flex flex-wrap items-center gap-2.5 bg-white/95 backdrop-blur-xs border border-gray-200 rounded-lg px-3 py-1.5 text-[11px] font-medium text-gray-600 shadow-xs pointer-events-none">
                                <span className="inline-flex items-center gap-1.5">
                                    <span className="w-2.5 h-2.5 rounded-xs bg-green-700" /> Presiding / Head
                                </span>
                                <span className="inline-flex items-center gap-1.5">
                                    <span className="w-2.5 h-2.5 rounded-xs bg-teal-600" /> Secretariat / Staff
                                </span>
                                <span className="inline-flex items-center gap-1.5">
                                    <span className="w-2.5 h-2.5 rounded-xs bg-emerald-500" /> Council / Line
                                </span>
                                <span className="inline-flex items-center gap-1.5">
                                    <span className="w-2.5 h-2.5 rounded-xs bg-amber-500" /> Standing Committee
                                </span>
                            </div>

                            <div className="absolute bottom-3 right-3 z-20 hidden lg:block bg-white/90 border border-gray-200 rounded-lg px-2.5 py-1 text-[10px] font-medium text-gray-500 pointer-events-none">
                                Drag canvas to pan &middot; Ctrl + Scroll or +/- to zoom &middot; Click any card for details
                            </div>

                            <div
                                style={{
                                    transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
                                    transformOrigin: '0 0',
                                }}
                                className="inline-block"
                            >
                                <div ref={stageMeasureRef} className="inline-block p-6">
                                    <OrgTreeBranch
                                        node={root}
                                        depth={0}
                                        activeTabId={activeTabId}
                                        canEdit={canEdit}
                                        collapsedKeys={collapsedKeys}
                                        highlightedKey={highlightedKey}
                                        onSelectOfficial={onSelectOfficial}
                                        onEditOfficial={onEditOfficial}
                                        onDeleteOfficial={onDeleteOfficial}
                                        onToggleCollapse={toggleCollapse}
                                        onFocusTab={onFocusTab}
                                        registerNodeRef={registerNodeRef}
                                    />
                                </div>
                            </div>
                        </div>
                    </div>

                    {/* Mobile Responsive Indented Hierarchy Tree */}
                    <div className="md:hidden bg-white rounded-2xl border border-gray-200 p-4 shadow-xs space-y-3">
                        <div className="flex items-center gap-2 text-xs font-bold text-gray-500 uppercase tracking-wider border-b border-gray-100 pb-2">
                            <FolderTree className="w-4 h-4 text-green-700" />
                            <span>{activeTabTitle} Hierarchy</span>
                        </div>
                        <MobileOrgTreeBranch
                            node={root}
                            depth={0}
                            collapsedKeys={collapsedKeys}
                            highlightedKey={highlightedKey}
                            onSelectOfficial={onSelectOfficial}
                            onToggleCollapse={toggleCollapse}
                            onFocusTab={onFocusTab}
                        />
                    </div>

                    {/* Dedicated Print / PDF Export Layout mounted briefly during printing */}
                    {isPreparingPrint && (
                        <div className="fixed -left-[99999px] top-0 pointer-events-none opacity-0 print:static print:opacity-100">
                            <div ref={printRef} className="p-4 bg-white text-gray-900">
                                <div className="text-center border-b-2 border-green-700 pb-3 mb-5">
                                    <p className="text-xs font-bold uppercase tracking-widest text-green-800">
                                        Republic of the Philippines &middot; Barangay San Gabriel
                                    </p>
                                    <h2 className="text-xl font-extrabold text-gray-900 mt-0.5">
                                        {activeTabTitle} &mdash; Organizational Chart
                                    </h2>
                                    <p className="text-[11px] text-gray-500 mt-0.5">
                                        Generated {new Date().toLocaleDateString()}
                                    </p>
                                </div>
                                <div
                                    className="flex justify-center"
                                    style={printScale < 1 ? { zoom: printScale } : undefined}
                                >
                                    <div ref={printMeasureRef} className="inline-block p-2">
                                        <OrgTreeBranch
                                            node={root}
                                            depth={0}
                                            activeTabId={activeTabId}
                                            canEdit={false}
                                            collapsedKeys={new Set()}
                                            highlightedKey={null}
                                            forceExpandAll
                                            isPrintMode
                                            onSelectOfficial={onSelectOfficial}
                                            onEditOfficial={onEditOfficial}
                                            onDeleteOfficial={onDeleteOfficial}
                                            onToggleCollapse={toggleCollapse}
                                        />
                                    </div>
                                </div>
                            </div>
                        </div>
                    )}
                </>
            )}
        </div>
    );
}
