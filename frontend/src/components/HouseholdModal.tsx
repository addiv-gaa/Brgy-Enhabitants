import React, { useEffect, useState } from 'react';
import api from '../api';
import { useSettings } from './SettingsContext';
import { extractApiError } from '../utils/errorHelpers';
import { mergeAlleyOptions, normalizeFormPurok } from '../utils/alleyHelpers';
import { DWELLING_TYPE_OPTIONS, HOUSING_STATUS_OPTIONS } from '../utils/residentOptions';

// Notice: No people data here anymore! Just the physical structure.
export interface HouseholdSaveData {
    address: string;
    purok: string;
    housing_status: string;
    dwelling_type: string;
}

interface HouseholdModalProps {
    mode: 'add' | 'edit';
    household: {
        properties?: {
            address?: string;
            purok?: string;
            housing_status?: string;
            dwelling_type?: string;
        };
        geometry: { coordinates: [number, number] };
    } | null; // The existing feature data
    coords: { lat: number, lng: number } | null;
    onClose: () => void;
    onSave: (data: Partial<HouseholdSaveData>) => void;
}

export default function HouseholdModal({ mode, household, coords, onClose, onSave }: HouseholdModalProps) {
    const { activeAlleyNames, refreshAlleys } = useSettings();
    const initialPurok = normalizeFormPurok(household?.properties?.purok);
    const [selectedPurok, setSelectedPurok] = useState<string>(initialPurok);
    const [extraAlleys, setExtraAlleys] = useState<string[]>([]);
    const [showAddAlley, setShowAddAlley] = useState(false);
    const [newAlleyName, setNewAlleyName] = useState('');
    const [addingAlley, setAddingAlley] = useState(false);
    const [alleyError, setAlleyError] = useState<string | null>(null);

    const alleyOptions = mergeAlleyOptions(activeAlleyNames, [...extraAlleys, initialPurok]);

    // Prevent background scrolling
    useEffect(() => {
        document.body.style.overflow = 'hidden';
        return () => { document.body.style.overflow = 'unset'; };
    }, []);

    const handleAddNewAlley = async () => {
        const cleaned = normalizeFormPurok(newAlleyName);
        if (!cleaned) {
            setAlleyError('Please enter a valid Alley name.');
            return;
        }
        setAddingAlley(true);
        setAlleyError(null);
        try {
            const res = await api.post('/api/alleys/', { name: cleaned, is_active: true });
            const createdName = res.data?.name || cleaned;
            setExtraAlleys(prev => [...prev, createdName]);
            setSelectedPurok(createdName);
            await refreshAlleys();
            setNewAlleyName('');
            setShowAddAlley(false);
        } catch (err: unknown) {
            setAlleyError(extractApiError(err, 'Could not add new Alley.'));
        } finally {
            setAddingAlley(false);
        }
    };

    const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        const formData = new FormData(e.currentTarget);
        
        onSave({
            address: formData.get('address') as string,
            purok: selectedPurok,
            housing_status: formData.get('housing_status') as string,
            dwelling_type: formData.get('dwelling_type') as string,
        });
    };

    return (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 p-3 sm:p-4">
            <div className="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-[90dvh] flex flex-col overflow-hidden animate-fade-in-up">
                
                <div className="p-4 sm:p-6 border-b border-gray-100 flex justify-between items-center bg-white shrink-0">
                    <h2 className="text-lg sm:text-xl font-bold text-gray-900">
                        {mode === 'add' ? 'Map New Household Structure' : 'Edit Structure Details'}
                    </h2>
                    <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-2xl leading-none">&times;</button>
                </div>
                
                <form className="p-4 sm:p-6 space-y-4 sm:space-y-5 overflow-y-auto flex-1" onSubmit={handleSubmit}>
                    
                    {/* Coordinates Display (Read Only) */}
                    <div className="bg-green-50 p-3 rounded-lg border border-green-100 flex items-center gap-3">
                        <span className="text-xl">📍</span>
                        <div className="text-sm">
                            <span className="block font-semibold text-green-900">Location Locked</span>
                            <span className="text-green-700 tabular-nums">
                                {mode === 'add' && coords ? `${coords.lat.toFixed(6)}, ${coords.lng.toFixed(6)}` : ''}
                                {mode === 'edit' && household ? `${household.geometry.coordinates[1].toFixed(6)}, ${household.geometry.coordinates[0].toFixed(6)}` : ''}
                            </span>
                        </div>
                    </div>

                    <div>
                        <div className="flex items-center justify-between gap-2 mb-1">
                            <label className="block text-sm font-medium text-gray-700">Alley / Purok *</label>
                            <button
                                type="button"
                                onClick={() => { setShowAddAlley(prev => !prev); setAlleyError(null); }}
                                className="text-xs font-semibold text-green-700 hover:text-green-800 hover:underline"
                            >
                                {showAddAlley ? 'Cancel' : '+ Add New Alley'}
                            </button>
                        </div>
                        <select
                            name="purok"
                            required
                            value={selectedPurok}
                            onChange={(e) => setSelectedPurok(e.target.value)}
                            className="w-full border border-gray-300 rounded-lg p-2.5 text-sm bg-white focus:ring-green-500 focus:border-green-500"
                        >
                            <option value="">-- Select Alley / Purok --</option>
                            {alleyOptions.map(alley => (
                                <option key={alley} value={alley}>{alley}</option>
                            ))}
                        </select>
                        {showAddAlley && (
                            <div className="mt-2 p-2.5 bg-green-50 border border-green-200 rounded-lg space-y-2">
                                <div className="flex gap-2">
                                    <input
                                        type="text"
                                        maxLength={50}
                                        value={newAlleyName}
                                        onChange={(e) => setNewAlleyName(e.target.value)}
                                        placeholder="e.g. Alley 13"
                                        className="flex-1 border border-green-300 rounded-md px-2.5 py-1.5 text-xs bg-white focus:outline-none focus:ring-1 focus:ring-green-500"
                                    />
                                    <button
                                        type="button"
                                        onClick={handleAddNewAlley}
                                        disabled={addingAlley}
                                        className="px-3 py-1.5 bg-green-600 text-white text-xs font-semibold rounded-md hover:bg-green-700 disabled:opacity-50"
                                    >
                                        {addingAlley ? 'Adding...' : 'Add'}
                                    </button>
                                </div>
                                {alleyError && <p className="text-xs text-red-600">{alleyError}</p>}
                            </div>
                        )}
                    </div>

                    <div>
                        <label className="block text-sm font-medium text-gray-700 mb-1">Physical Address / Description</label>
                        <textarea 
                            name="address"
                            required 
                            rows={3}
                            className="w-full border border-gray-300 rounded-lg p-3 text-sm focus:ring-green-500 focus:border-green-500" 
                            defaultValue={household?.properties?.address || ''} 
                            placeholder="e.g., 123 Main St, near the basketball court..."
                        />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
                        <div>
                            <label className="block text-sm font-medium text-gray-700 mb-1">Housing Status</label>
                            <select 
                                name="housing_status" 
                                className="w-full border border-gray-300 rounded-lg p-2.5 text-sm focus:ring-green-500 focus:border-green-500" 
                                defaultValue={household?.properties?.housing_status || 'Owned'}
                            >
                                {HOUSING_STATUS_OPTIONS.map(opt => (
                                    <option key={opt} value={opt}>{opt}</option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-700 mb-1">Dwelling Type</label>
                            <select 
                                name="dwelling_type" 
                                className="w-full border border-gray-300 rounded-lg p-2.5 text-sm focus:ring-green-500 focus:border-green-500" 
                                defaultValue={household?.properties?.dwelling_type || 'Concrete'}
                            >
                                {DWELLING_TYPE_OPTIONS.map(opt => (
                                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                                ))}
                            </select>
                        </div>
                    </div>

                    <div className="pt-4 flex gap-3 justify-end border-t border-gray-100 mt-6">
                        <button type="button" onClick={onClose} className="px-5 py-2.5 text-gray-700 font-medium hover:bg-gray-100 rounded-lg transition-colors">Cancel</button>
                        <button type="submit" className="px-5 py-2.5 bg-green-600 text-white font-medium rounded-lg hover:bg-green-700 shadow-sm transition-colors">
                            {mode === 'add' ? 'Save Location' : 'Update Structure'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}