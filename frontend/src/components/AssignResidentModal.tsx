import React, { useState, useEffect } from 'react';
import api from '../api';
import { extractApiError } from '../utils/errorHelpers';
import { RELATIONSHIP_OPTIONS } from '../utils/residentOptions';
import { sortByLabelNaturally } from '../utils/sortHelpers';

interface ResidentSearchData {
    id: number;
    formatted_id?: string | null;
    first_name: string;
    last_name: string;
    purok: string;
    household: number | null;
}

interface AssignResidentModalProps {
    householdId: number;
    householdPurok?: string;
    onClose: () => void;
    onAssignSuccess: () => void;
}

export default function AssignResidentModal({ householdId, householdPurok, onClose, onAssignSuccess }: AssignResidentModalProps) {
    const [searchQuery, setSearchQuery] = useState('');
    const [searchResults, setSearchResults] = useState<ResidentSearchData[]>([]);
    const [isAssigning, setIsAssigning] = useState<number | null>(null);
    const [relationships, setRelationships] = useState<Record<number, string>>({});
    const [assignError, setAssignError] = useState<string | null>(null);

    // Prevent background scrolling
    useEffect(() => {
        document.body.style.overflow = 'hidden';
        return () => { document.body.style.overflow = 'unset'; };
    }, []);

    // Fetch residents based on search query
    useEffect(() => {
        const fetchResidents = async () => {
            try {
                const url = searchQuery
                    ? `/api/residents/?search=${encodeURIComponent(searchQuery)}`
                    : `/api/residents/`;

                const response = await api.get(url);
                if (response.status === 200) {
                    const data = response.data;
                    const results = (data.results || data).filter((r: ResidentSearchData) => r.household !== householdId);
                    setSearchResults(
                        sortByLabelNaturally(
                            results,
                            (r: ResidentSearchData) => `${r.first_name} ${r.last_name} ${r.formatted_id || `RES-${String(r.id).padStart(5, '0')}`}`
                        )
                    );
                }
            } catch (error) {
                console.error("Error searching residents:", error);
            }
        };

        const timeoutId = setTimeout(fetchResidents, 300);
        return () => clearTimeout(timeoutId);
    }, [searchQuery, householdId]);

    const handleAssign = async (residentId: number) => {
        setIsAssigning(residentId);
        setAssignError(null);
        const rel = relationships[residentId] || 'Other';
        try {
            const payload: Record<string, unknown> = {
                household: householdId,
                relationship_to_head: rel,
            };
            if (householdPurok && householdPurok.trim() && householdPurok.trim().toLowerCase() !== 'unassigned') {
                payload.purok = householdPurok.trim();
            }
            const response = await api.patch(`/api/residents/${residentId}/`, payload);

            if (response.status >= 200 && response.status < 300) {
                onAssignSuccess();
            } else {
                setAssignError("Failed to assign resident.");
            }
        } catch (error: unknown) {
            setAssignError(extractApiError(error, "Failed to assign resident to this household."));
        } finally {
            setIsAssigning(null);
        }
    };

    return (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 p-3 sm:p-4">
            <div className="bg-white rounded-xl shadow-xl w-full max-w-lg flex flex-col max-h-[85dvh] overflow-hidden animate-fade-in-up">

                <div className="p-4 sm:p-6 border-b border-gray-100 flex justify-between items-center bg-white shrink-0">
                    <div>
                        <h2 className="text-lg sm:text-xl font-bold text-gray-900">Link Existing Resident</h2>
                        <p className="text-xs text-gray-500 mt-0.5">
                            Household HH-{String(householdId).padStart(5, '0')}
                            {householdPurok ? ` • Alley synced to ${householdPurok}` : ''}
                        </p>
                    </div>
                    <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-2xl leading-none">&times;</button>
                </div>

                <div className="p-4 border-b border-gray-100 bg-gray-50 space-y-2.5">
                    <div className="relative w-full">
                        <svg className="w-4 h-4 absolute left-3 top-3 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                        </svg>
                        <input
                            type="text"
                            placeholder="Search by Resident ID (RES-00000) or name..."
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-green-500 shadow-sm bg-white"
                            autoFocus
                        />
                    </div>
                    {assignError && (
                        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 font-medium flex justify-between items-start gap-2">
                            <span>{assignError}</span>
                            <button type="button" onClick={() => setAssignError(null)} className="font-bold text-red-500 hover:text-red-700">&times;</button>
                        </div>
                    )}
                </div>

                <div className="flex-1 overflow-y-auto p-4 space-y-2">
                    {searchResults.length > 0 ? searchResults.map((resident) => {
                        const pkLabel = resident.formatted_id || `RES-${String(resident.id).padStart(5, '0')}`;
                        return (
                            <div key={resident.id} className="flex flex-col sm:flex-row justify-between items-start sm:items-center p-3 rounded-lg border border-gray-200 hover:bg-gray-50 transition-colors gap-2">
                                <div className="flex-1">
                                    <div className="flex items-center gap-2">
                                        <span className="px-2 py-0.5 rounded bg-gray-900 text-white text-[10px] font-bold tabular-nums">
                                            {pkLabel}
                                        </span>
                                        <h3 className="font-semibold text-gray-900">{resident.first_name} {resident.last_name}</h3>
                                    </div>
                                    <p className="text-xs text-gray-500 mt-1">
                                        {resident.purok} {resident.household ? '(Moving from another house)' : '(Unmapped)'}
                                    </p>
                                </div>
                                <div className="flex items-center gap-2 w-full sm:w-auto">
                                    <select
                                        className="border border-gray-300 rounded-md p-1.5 text-xs focus:ring-green-500 focus:border-green-500 flex-1 sm:flex-none"
                                        value={relationships[resident.id] || 'Other'}
                                        onChange={(e) => setRelationships(prev => ({ ...prev, [resident.id]: e.target.value }))}
                                    >
                                        {RELATIONSHIP_OPTIONS.map(opt => (
                                            <option key={opt.value} value={opt.value}>
                                                {opt.value === 'Head' ? 'Head' : opt.value === 'Other' ? 'Other' : opt.label}
                                            </option>
                                        ))}
                                    </select>
                                    <button
                                        onClick={() => handleAssign(resident.id)}
                                        disabled={isAssigning === resident.id}
                                        className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                                            isAssigning === resident.id
                                            ? 'bg-gray-100 text-gray-400 cursor-not-allowed'
                                            : 'bg-green-50 text-green-700 hover:bg-green-100 border border-green-200'
                                        }`}
                                    >
                                        {isAssigning === resident.id ? 'Linking...' : 'Link'}
                                    </button>
                                </div>
                            </div>
                        );
                    }) : (
                        <div className="text-center py-8 text-sm text-gray-500 italic">
                            No residents found. Try adjusting your search.
                        </div>
                    )}
                </div>

            </div>
        </div>
    );
}
