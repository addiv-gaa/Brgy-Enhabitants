import { useState, useEffect, useContext } from 'react';
import { AlertTriangle, Save, Home, UserMinus } from 'lucide-react';
import { AuthContext } from '../components/AuthContext';
import { useSettings } from '../components/SettingsContext';
import api from '../api';
import { MapContainer, TileLayer, Marker, useMapEvents, LayersControl } from 'react-leaflet';
import * as L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import HouseholdModal, { type HouseholdSaveData } from '../components/HouseholdModal';
import AssignResidentModal from '../components/AssignResidentModal';
import ResidentModal, { type ResidentProperties } from '../components/ResidentModal';
import DialogModal, { type DialogModalProps } from '../components/DialogModal';
import { extractApiError } from '../utils/errorHelpers';
import { mergeAlleyOptions, normalizeFormPurok } from '../utils/alleyHelpers';

// --- Types ---
interface ResidentMini {
    id: number;
    formatted_id?: string | null;
    first_name: string;
    last_name: string;
    sex: string;
    civil_status: string;
    relationship_to_head: string;
    is_4ps_beneficiary: boolean;
    is_senior_citizen: boolean;
    is_pwd: boolean;
    is_solo_parent: boolean;
    is_indigenous: boolean;
    is_ofw: boolean;
    is_out_of_school: boolean;
}

interface HouseholdProperties {
    id?: number; 
    address: string;
    purok?: string;
    housing_status: string;
    dwelling_type: string;
    head_of_household: string;
    member_count: number;
    is_4ps_beneficiary: boolean;
    is_senior_citizen: boolean;
    is_pwd: boolean;
    is_solo_parent: boolean;
    is_indigenous: boolean;
    is_ofw: boolean;
    is_out_of_school: boolean;
    residents: ResidentMini[];
}

interface GeoJSONFeature {
    type: "Feature";
    id?: number; 
    geometry: {
        type: "Point";
        coordinates: [number, number]; 
    };
    properties: HouseholdProperties;
}

// --- Marker Styling ---
const getMarkerColor = (props: HouseholdProperties) => {
    if (!props.member_count || props.member_count === 0) return 'bg-gray-400 border-gray-600';
    // Use the visually distinct priority palette requested
    if (props.is_out_of_school) return 'bg-red-600 border-red-800';
    if (props.is_pwd) return 'bg-blue-500 border-blue-700';
    if (props.is_senior_citizen) return 'bg-orange-500 border-orange-700'; 
    if (props.is_solo_parent) return 'bg-pink-500 border-pink-700';            
    if (props.is_4ps_beneficiary) return 'bg-purple-500 border-purple-700';           
    if (props.is_indigenous) return 'bg-yellow-500 border-yellow-700'; 
    if (props.is_ofw) return 'bg-cyan-500 border-cyan-700'; 
    return 'bg-emerald-500 border-emerald-700';                                          
};

const createCustomIcon = (props: HouseholdProperties, isSelected = false) => {
    const colorClasses = getMarkerColor(props);
    const selectionClasses = isSelected
        ? 'ring-4 ring-emerald-400 ring-offset-2 scale-125 shadow-xl animate-pulse z-[1000]'
        : 'hover:scale-110 shadow-md';
    return L.divIcon({
        className: 'custom-icon',
        html: `<div class="w-4 h-4 rounded-full border-2 border-white transition-all duration-150 ${colorClasses} ${selectionClasses}"></div>`,
        iconSize: [16, 16],
        iconAnchor: [8, 8]
    });
};

export default function MappingPage() {
    const [households, setHouseholds] = useState<GeoJSONFeature[]>([]);
    const [allHouseholds, setAllHouseholds] = useState<GeoJSONFeature[]>([]);
    const [selectedHousehold, setSelectedHousehold] = useState<GeoJSONFeature | null>(null);
    const [isAddMode, setIsAddMode] = useState(false);
    const [isModalOpen, setIsModalOpen] = useState(false);
    const [modalMode, setModalMode] = useState<'add' | 'edit'>('add');
    const [pendingCoords, setPendingCoords] = useState<{lat: number, lng: number} | null>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [isAssignModalOpen, setIsAssignModalOpen] = useState(false);
    
    // Filters
    const { activeAlleyNames } = useSettings();
    const [filterAlley, setFilterAlley] = useState('');
    const [filterSenior, setFilterSenior] = useState(false);
    const [filterPWD, setFilterPWD] = useState(false);
    const [filter4Ps, setFilter4Ps] = useState(false);
    const [filterSoloParent, setFilterSoloParent] = useState(false);
    const [filterIndigenous, setFilterIndigenous] = useState(false);
    const [filterOFW, setFilterOFW] = useState(false);
    const [filterOSC, setFilterOSC] = useState(false);
    const [isLegendOpen, setIsLegendOpen] = useState(window.innerWidth >= 768);

    const [isResidentEditOpen, setIsResidentEditOpen] = useState(false);
    const [editingResident, setEditingResident] = useState<ResidentProperties | null>(null);

    // Confirmation States
    const [pendingHouseholdData, setPendingHouseholdData] = useState<any>(null);
    const [isConfirmingSave, setIsConfirmingSave] = useState(false);
    const [householdToDelete, setHouseholdToDelete] = useState<number | null>(null);
    const [residentToRemove, setResidentToRemove] = useState<any>(null);
    const [pendingResidentData, setPendingResidentData] = useState<any>(null);
    const [isConfirmingResidentSave, setIsConfirmingResidentSave] = useState(false);
    const [feedbackDialog, setFeedbackDialog] = useState<Omit<DialogModalProps, 'onClose'>>({
        isOpen: false,
        variant: 'error',
        title: '',
        message: '',
    });

    const auth = useContext(AuthContext);
    const userRole = auth?.user?.role || (auth?.user?.roles && auth?.user?.roles[0]) || '';
    const isAdmin = userRole.toUpperCase() === 'ADMIN';
    const canEdit = ['ADMIN', 'STAFF', 'CAPTAIN'].includes(userRole.toUpperCase());

    const showErrorDialog = (title: string, error: any, fallback: string) => {
        setFeedbackDialog({
            isOpen: true,
            variant: 'error',
            title,
            message: extractApiError(error, fallback),
        });
    };

    const fetchHouseholds = async (query = '') => {
        try {
            const url = query 
                ? `/api/households/?search=${encodeURIComponent(query)}` 
                : `/api/households/`;

            const response = await api.get(url);
            
            if (response.data) {
                const features = response.data.features || [];
                setHouseholds(features);
                if (!query.trim()) {
                    setAllHouseholds(features);
                }
                
                if (selectedHousehold) {
                    const updatedSelected = features.find(
                        (f: GeoJSONFeature) => f.id === selectedHousehold.id
                    );
                    if (updatedSelected) setSelectedHousehold(updatedSelected);
                }
            }
        } catch (error) {
            console.error("Error fetching map data:", error);
        }
    };

    useEffect(() => {
        const timeoutId = setTimeout(() => {
            fetchHouseholds(searchQuery);
        }, 300);
        return () => clearTimeout(timeoutId);
    }, [searchQuery]);

    const handleEditResidentClick = async (residentId: number) => {
        try {
            const res = await api.get(`/api/residents/${residentId}/`);
            if (res.data) {
                setEditingResident(res.data);
                setIsResidentEditOpen(true);
            }
        } catch (error) {
            console.error("Failed to load resident", error);
        }
    };

    const executeSaveResidentInfo = async () => {
        if (!editingResident || !pendingResidentData) return;
        try {
            const url = `/api/residents/${editingResident.id}/`;
            await api.put(url, pendingResidentData);
            setIsResidentEditOpen(false);
            setIsConfirmingResidentSave(false);
            setEditingResident(null);
            setPendingResidentData(null);
            fetchHouseholds(searchQuery); 
        } catch (error: any) {
            console.error("Failed to save resident", error);
            setIsConfirmingResidentSave(false);
            showErrorDialog("Unable to Update Resident", error, "Failed to save resident updates.");
        }
    };

    const executeSaveHousehold = async () => {
        if (!pendingHouseholdData) return;
        const formData = pendingHouseholdData;
        try {
            const householdId = selectedHousehold?.id || selectedHousehold?.properties?.id;
            const payload = {
                type: "Feature",
                geometry: {
                    type: "Point",
                    coordinates: modalMode === 'add' && pendingCoords
                        ? [pendingCoords.lng, pendingCoords.lat] 
                        : selectedHousehold?.geometry.coordinates
                },
                properties: formData
            };

            if (modalMode === 'edit') {
                await api.put(`/api/households/${householdId}/`, payload);
            } else {
                await api.post(`/api/households/`, payload);
            }

            setIsModalOpen(false);
            setIsConfirmingSave(false);
            setPendingHouseholdData(null);
            setPendingCoords(null);
            if (modalMode === 'add') setSelectedHousehold(null);
            fetchHouseholds(searchQuery); 
        } catch (error: any) {
            console.error("Network error saving household:", error);
            setIsConfirmingSave(false);
            showErrorDialog("Unable to Save Household", error, "Failed to save household.");
        }
    };

    const executeDeleteHousehold = async () => {
        if (!householdToDelete) return;
        try {
            await api.delete(`/api/households/${householdToDelete}/`);
            setSelectedHousehold(null);
            setHouseholdToDelete(null);
            fetchHouseholds(searchQuery);
        } catch (error: any) {
            console.error("Error deleting structure:", error);
            setHouseholdToDelete(null);
            showErrorDialog("Unable to Delete Structure", error, "Failed to delete structure.");
        }
    };

    const executeRemoveResident = async () => {
        if (!residentToRemove) return;
        try {
            await api.patch(`/api/residents/${residentToRemove.id}/`, { household: null });
            setResidentToRemove(null);
            fetchHouseholds(searchQuery);
            if (selectedHousehold) {
                const updatedResidents = selectedHousehold.properties.residents.filter((r: any) => r.id !== residentToRemove.id);
                setSelectedHousehold({
                    ...selectedHousehold,
                    properties: {
                        ...selectedHousehold.properties,
                        residents: updatedResidents,
                        member_count: selectedHousehold.properties.member_count - 1
                    }
                });
            }
        } catch (error: any) {
            console.error("Error removing resident:", error);
            setResidentToRemove(null);
            showErrorDialog("Unable to Unlink Resident", error, "Failed to remove resident from household.");
        }
    };

    const MapClickHandler = () => {
        useMapEvents({
            click: (e) => {
                if (isAddMode) {
                    setPendingCoords({ lat: e.latlng.lat, lng: e.latlng.lng });
                    setModalMode('add');
                    setIsModalOpen(true);
                    setIsAddMode(false);
                }
            }
        });
        return null;
    };

    const alleyFilterOptions = mergeAlleyOptions(
        activeAlleyNames,
        allHouseholds.map(h => h.properties.purok)
    );

    const filteredHouseholds = households.filter((h) => {
        if (filterAlley && normalizeFormPurok(h.properties.purok).toLowerCase() !== filterAlley.toLowerCase()) return false;
        if (filterSenior && !h.properties.is_senior_citizen) return false;
        if (filterPWD && !h.properties.is_pwd) return false;
        if (filter4Ps && !h.properties.is_4ps_beneficiary) return false;
        if (filterSoloParent && !h.properties.is_solo_parent) return false;
        if (filterIndigenous && !h.properties.is_indigenous) return false;
        if (filterOFW && !h.properties.is_ofw) return false;
        if (filterOSC && !h.properties.is_out_of_school) return false;
        return true;
    });

    return (
        <div className="h-full w-full flex flex-col bg-gray-100 overflow-hidden text-gray-800">
            <div className="flex flex-1 overflow-hidden">
                <main className="flex-1 overflow-y-auto p-4 sm:p-6 md:p-8 bg-[#f4f7fa] flex flex-col">
                    
                    <div className="mb-6 flex flex-col gap-4">
                        <div className="flex flex-col lg:flex-row justify-between items-start lg:items-end gap-4">
                            <div>
                                <h1 className="text-2xl font-bold text-gray-900">Geographic Household Mapping</h1>
                                <p className="text-gray-500 text-sm">Interactive household map</p>
                            </div>
                            
                            <div className="flex items-center gap-3 w-full lg:w-auto">
                                <input 
                                    type="text"
                                    placeholder="Search address or resident name..."
                                    value={searchQuery}
                                    onChange={(e) => setSearchQuery(e.target.value)}
                                    className="w-full lg:w-64 px-4 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-green-500 shadow-sm"
                                />
                                
                                {canEdit && (
                                    <button 
                                        onClick={() => setIsAddMode(!isAddMode)}
                                        className={`whitespace-nowrap px-4 py-2 rounded-lg text-sm font-semibold shadow-sm transition-colors ${
                                            isAddMode 
                                            ? 'bg-red-50 text-red-600 border border-red-200' 
                                            : 'bg-green-600 text-white hover:bg-green-700'
                                        }`}
                                    >
                                        {isAddMode ? 'Cancel Adding Marker' : '+ Add Map Marker'}
                                    </button>
                                )}
                            </div>
                        </div>
                        
                        <div className="flex flex-wrap items-center gap-3 bg-white p-3 rounded-lg border border-gray-200 shadow-sm">
                            <span className="text-sm font-bold text-gray-700 mr-2">Filters:</span>
                            <select
                                value={filterAlley}
                                onChange={e => setFilterAlley(e.target.value)}
                                className="border border-gray-300 rounded-md px-2.5 py-1.5 text-sm bg-white text-gray-700 focus:ring-2 focus:ring-green-500"
                            >
                                <option value="">All Alleys</option>
                                {alleyFilterOptions.map(alley => (
                                    <option key={alley} value={alley}>{alley}</option>
                                ))}
                            </select>
                            <label className="flex items-center gap-2 text-sm cursor-pointer hover:bg-gray-50 p-1.5 rounded pr-3 border border-transparent hover:border-gray-200 transition-colors">
                                <input type="checkbox" checked={filterSenior} onChange={e => setFilterSenior(e.target.checked)} className="rounded text-orange-500 focus:ring-orange-500"/> 
                                Senior Citizens
                            </label>
                            <label className="flex items-center gap-2 text-sm cursor-pointer hover:bg-gray-50 p-1.5 rounded pr-3 border border-transparent hover:border-gray-200 transition-colors">
                                <input type="checkbox" checked={filterPWD} onChange={e => setFilterPWD(e.target.checked)} className="rounded text-blue-500 focus:ring-blue-500"/> 
                                PWD
                            </label>
                            <label className="flex items-center gap-2 text-sm cursor-pointer hover:bg-gray-50 p-1.5 rounded pr-3 border border-transparent hover:border-gray-200 transition-colors">
                                <input type="checkbox" checked={filter4Ps} onChange={e => setFilter4Ps(e.target.checked)} className="rounded text-purple-500 focus:ring-purple-500"/> 
                                4Ps Beneficiary
                            </label>
                            <label className="flex items-center gap-2 text-sm cursor-pointer hover:bg-gray-50 p-1.5 rounded pr-3 border border-transparent hover:border-gray-200 transition-colors">
                                <input type="checkbox" checked={filterSoloParent} onChange={e => setFilterSoloParent(e.target.checked)} className="rounded text-pink-500 focus:ring-pink-500"/> 
                                Solo Parent
                            </label>
                            <label className="flex items-center gap-2 text-sm cursor-pointer hover:bg-gray-50 p-1.5 rounded pr-3 border border-transparent hover:border-gray-200 transition-colors">
                                <input type="checkbox" checked={filterOSC} onChange={e => setFilterOSC(e.target.checked)} className="rounded text-red-600 focus:ring-red-600"/> 
                                Out of School
                            </label>
                            <label className="flex items-center gap-2 text-sm cursor-pointer hover:bg-gray-50 p-1.5 rounded pr-3 border border-transparent hover:border-gray-200 transition-colors">
                                <input type="checkbox" checked={filterIndigenous} onChange={e => setFilterIndigenous(e.target.checked)} className="rounded text-yellow-500 focus:ring-yellow-500"/> 
                                Indigenous (IP)
                            </label>
                            <label className="flex items-center gap-2 text-sm cursor-pointer hover:bg-gray-50 p-1.5 rounded pr-3 border border-transparent hover:border-gray-200 transition-colors">
                                <input type="checkbox" checked={filterOFW} onChange={e => setFilterOFW(e.target.checked)} className="rounded text-cyan-500 focus:ring-cyan-500"/> 
                                OFW
                            </label>
                        </div>
                    </div>

                    <div className="flex-1 min-h-[460px] sm:min-h-[550px] lg:min-h-[600px] flex overflow-hidden relative rounded-xl shadow-sm border border-gray-200">
                        {/* MAP AREA */}
                        <div className={`flex-1 relative transition-all duration-300 bg-gray-100 ${isAddMode ? 'cursor-crosshair' : ''}`}>
                            <MapContainer center={[14.384, 120.886]} zoom={15} maxZoom={22} className="h-full w-full z-0 relative">
                                <LayersControl position="topright">
                                    <LayersControl.BaseLayer checked name="Street View">
                                        <TileLayer 
                                            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" 
                                            attribution="&copy; <a href='https://www.openstreetmap.org/copyright'>OpenStreetMap</a> contributors"
                                            maxZoom={22}
                                            maxNativeZoom={19}
                                        />
                                    </LayersControl.BaseLayer>
                                    <LayersControl.BaseLayer name="Satellite View">
                                        <TileLayer 
                                            url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}" 
                                            attribution="Tiles &copy; Esri"
                                            maxZoom={22}
                                            maxNativeZoom={18}
                                        />
                                    </LayersControl.BaseLayer>
                                </LayersControl>
                                <MapClickHandler />
                                
                                {filteredHouseholds.map((feature) => {
                                    const keyId = feature.id || feature.properties?.id || Math.random();
                                    const isSelected = selectedHousehold?.id === feature.id;
                                    return (
                                        <Marker 
                                            key={keyId}
                                            position={[feature.geometry.coordinates[1], feature.geometry.coordinates[0]]}
                                            icon={createCustomIcon(feature.properties, isSelected)}
                                            eventHandlers={{ click: () => setSelectedHousehold(feature) }}
                                        />
                                    );
                                })}
                            </MapContainer>
                            
                            {/* MAP LEGEND */}
                            <div className="absolute bottom-4 left-4 sm:bottom-6 sm:left-6 z-[400] flex flex-col items-start">
                                {!isLegendOpen ? (
                                    <button 
                                        type="button"
                                        onClick={() => setIsLegendOpen(true)}
                                        aria-label="Open map legend"
                                        title="Open map legend"
                                        className="bg-white/95 backdrop-blur-sm p-2.5 sm:p-3 rounded-lg sm:rounded-full shadow-lg border border-gray-200 text-gray-700 hover:bg-gray-50 flex items-center gap-2 font-bold text-xs uppercase tracking-wider transition-colors"
                                    >
                                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 6h16M4 12h16m-7 6h7" /></svg>
                                        <span className="hidden sm:inline">Legend</span>
                                    </button>
                                ) : (
                                    <div className="bg-white/95 backdrop-blur-sm p-3 sm:p-4 rounded-xl shadow-lg border border-gray-200 max-w-[160px] sm:max-w-none">
                                        <div className="flex justify-between items-center mb-2 sm:mb-3">
                                            <h4 className="font-bold text-gray-900 text-[10px] sm:text-xs uppercase tracking-wider">Map Legend</h4>
                                            <button type="button" onClick={() => setIsLegendOpen(false)} aria-label="Close map legend" title="Close map legend" className="text-gray-400 hover:text-gray-700 p-1 -mr-1 rounded hover:bg-gray-200 transition-colors">
                                                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" /></svg>
                                            </button>
                                        </div>
                                        <div className="space-y-1.5 sm:space-y-2.5">
                                            <div className="flex items-center gap-2 sm:gap-3"><div className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0 rounded-full bg-red-600 border border-red-800 shadow-sm"></div><span className="text-gray-700 font-medium text-[10px] sm:text-sm leading-tight">Out of School</span></div>
                                            <div className="flex items-center gap-2 sm:gap-3"><div className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0 rounded-full bg-blue-500 border border-blue-700 shadow-sm"></div><span className="text-gray-700 font-medium text-[10px] sm:text-sm leading-tight">PWD Present</span></div>
                                            <div className="flex items-center gap-2 sm:gap-3"><div className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0 rounded-full bg-orange-500 border border-orange-700 shadow-sm"></div><span className="text-gray-700 font-medium text-[10px] sm:text-sm leading-tight">Senior Citizen</span></div>
                                            <div className="flex items-center gap-2 sm:gap-3"><div className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0 rounded-full bg-pink-500 border border-pink-700 shadow-sm"></div><span className="text-gray-700 font-medium text-[10px] sm:text-sm leading-tight">Solo Parent</span></div>
                                            <div className="flex items-center gap-2 sm:gap-3"><div className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0 rounded-full bg-purple-500 border border-purple-700 shadow-sm"></div><span className="text-gray-700 font-medium text-[10px] sm:text-sm leading-tight">4Ps Beneficiary</span></div>
                                            <div className="flex items-center gap-2 sm:gap-3"><div className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0 rounded-full bg-yellow-500 border border-yellow-700 shadow-sm"></div><span className="text-gray-700 font-medium text-[10px] sm:text-sm leading-tight">Indigenous (IP)</span></div>
                                            <div className="flex items-center gap-2 sm:gap-3"><div className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0 rounded-full bg-cyan-500 border border-cyan-700 shadow-sm"></div><span className="text-gray-700 font-medium text-[10px] sm:text-sm leading-tight">OFW Present</span></div>
                                            <div className="flex items-center gap-2 sm:gap-3"><div className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0 rounded-full bg-emerald-500 border border-emerald-700 shadow-sm"></div><span className="text-gray-700 font-medium text-[10px] sm:text-sm leading-tight">Standard</span></div>
                                            <div className="flex items-center gap-2 sm:gap-3"><div className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0 rounded-full bg-gray-400 border border-gray-600 shadow-sm"></div><span className="text-gray-700 font-medium text-[10px] sm:text-sm leading-tight">Empty Structure</span></div>
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>

                        {/* SLIDING DETAILS PANEL */}
                        <div className={`absolute top-0 right-0 h-full w-full md:w-[500px] bg-white border-l border-gray-200 shadow-[-10px_0_30px_rgba(0,0,0,0.1)] transform transition-transform duration-300 ease-in-out z-[500] flex flex-col ${selectedHousehold ? 'translate-x-0' : 'translate-x-full'}`}>
                            {/* FIXED CLOSE BUTTON */}
                            {selectedHousehold && (
                                <button 
                                    type="button"
                                    onClick={() => setSelectedHousehold(null)} 
                                    aria-label="Close household details"
                                    title="Close household details"
                                    className="absolute top-4 right-4 p-2 z-[600] text-gray-500 bg-white/80 backdrop-blur-sm hover:text-gray-800 hover:bg-gray-200 rounded-full transition-colors shadow-sm border border-gray-200"
                                >
                                    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" /></svg>
                                </button>
                            )}

                            {selectedHousehold && (
                                <div className="flex flex-col h-full overflow-y-auto">
                                    <div className="p-6 shrink-0 border-b border-gray-100 relative bg-gray-50/50 pt-10">
                                        <div className="flex justify-between items-start mb-4 pr-10">
                                            <div>
                                                <h2 className="text-xl font-bold text-gray-900">{selectedHousehold.properties.head_of_household}</h2>
                                                <p className="text-gray-500 text-sm mt-0.5">{selectedHousehold.properties.address}</p>
                                                <span className={`inline-block mt-1.5 px-2 py-0.5 rounded text-[11px] font-bold ${
                                                    selectedHousehold.properties.purok
                                                        ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                                                        : 'bg-gray-100 text-gray-500 border border-gray-200'
                                                }`}>
                                                    {selectedHousehold.properties.purok || 'Alley Unassigned'}
                                                </span>
                                            </div>
                                        </div>
                                        
                                        {canEdit && (
                                            <div className="flex flex-wrap gap-2">
                                                {isAdmin && (
                                                    <button onClick={() => setIsAssignModalOpen(true)} className="px-3 py-1.5 bg-green-50 text-green-700 hover:bg-green-100 border border-green-200 rounded-lg text-xs font-semibold transition-colors">
                                                        + Link Resident
                                                    </button>
                                                )}
                                                <button onClick={() => { setModalMode('edit'); setIsModalOpen(true); }} className="px-3 py-1.5 bg-white text-gray-700 hover:bg-gray-50 border border-gray-200 rounded-lg text-xs font-semibold transition-colors">
                                                    Edit Structure
                                                </button>
                                                <button onClick={() => {
                                                    const idToDelete = selectedHousehold.id || selectedHousehold.properties.id;
                                                    if (idToDelete) setHouseholdToDelete(idToDelete as number);
                                                }} className="px-3 py-1.5 bg-red-50 text-red-600 hover:bg-red-100 border border-red-100 rounded-lg text-xs font-semibold transition-colors ml-auto">
                                                    Delete
                                                </button>
                                            </div>
                                        )}
                                        
                                        <div className="grid grid-cols-2 gap-3 mt-5">
                                            <div className="bg-white p-3 rounded-lg border border-gray-100 shadow-sm">
                                                <span className="block text-[10px] text-gray-400 uppercase font-bold tracking-wider">Members</span>
                                                <span className="text-lg font-bold text-gray-800">{selectedHousehold.properties.member_count}</span>
                                            </div>
                                            <div className="bg-white p-3 rounded-lg border border-gray-100 shadow-sm">
                                                <span className="block text-[10px] text-gray-400 uppercase font-bold tracking-wider">Structure Info</span>
                                                <span className="text-sm font-semibold text-gray-800 block mt-0.5 truncate" title={selectedHousehold.properties.housing_status}>
                                                    {selectedHousehold.properties.housing_status}
                                                </span>
                                            </div>
                                            <div className="bg-white p-3 rounded-lg border border-gray-100 shadow-sm col-span-2">
                                                <span className="block text-[10px] text-gray-400 uppercase font-bold tracking-wider mb-2">Household Flags</span>
                                                <div className="flex flex-wrap gap-1.5">
                                                    {selectedHousehold.properties.is_4ps_beneficiary && <span className="bg-purple-50 text-purple-600 border border-purple-200 px-2 py-0.5 rounded text-[10px] font-bold uppercase">4Ps</span>}
                                                    {selectedHousehold.properties.is_senior_citizen && <span className="bg-orange-50 text-orange-600 border border-orange-200 px-2 py-0.5 rounded text-[10px] font-bold uppercase">Senior</span>}
                                                    {selectedHousehold.properties.is_pwd && <span className="bg-blue-50 text-blue-600 border border-blue-200 px-2 py-0.5 rounded text-[10px] font-bold uppercase">PWD</span>}
                                                    {selectedHousehold.properties.is_solo_parent && <span className="bg-pink-50 text-pink-600 border border-pink-200 px-2 py-0.5 rounded text-[10px] font-bold uppercase">Solo Parent</span>}
                                                    {selectedHousehold.properties.is_indigenous && <span className="bg-yellow-50 text-yellow-700 border border-yellow-200 px-2 py-0.5 rounded text-[10px] font-bold uppercase">IP</span>}
                                                    {selectedHousehold.properties.is_ofw && <span className="bg-cyan-50 text-cyan-700 border border-cyan-200 px-2 py-0.5 rounded text-[10px] font-bold uppercase">OFW</span>}
                                                    {selectedHousehold.properties.is_out_of_school && <span className="bg-red-50 text-red-600 border border-red-200 px-2 py-0.5 rounded text-[10px] font-bold uppercase">OSC/OSY</span>}
                                                    {!selectedHousehold.properties.is_4ps_beneficiary && !selectedHousehold.properties.is_senior_citizen && !selectedHousehold.properties.is_pwd && !selectedHousehold.properties.is_solo_parent && !selectedHousehold.properties.is_indigenous && !selectedHousehold.properties.is_ofw && !selectedHousehold.properties.is_out_of_school && (
                                                        <span className="text-[10px] text-gray-400 italic">None recorded</span>
                                                    )}
                                                </div>
                                            </div>
                                        </div>
                                    </div>

                                    {/* THE NESTED RESIDENT TABLE */}
                                    <div className="flex-1 p-6">
                                        <h3 className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-4">
                                            Residents ({selectedHousehold.properties.member_count})
                                        </h3>
                                        
                                        {selectedHousehold.properties.residents && selectedHousehold.properties.residents.length > 0 ? (
                                            <div className="space-y-3">
                                                {selectedHousehold.properties.residents.map(person => (
                                                    <div key={person.id} className="bg-white border border-gray-100 rounded-lg p-3 hover:border-gray-300 transition-colors shadow-sm relative group">
                                                        <div className="flex justify-between items-start">
                                                            <div>
                                                                <div className="flex items-center gap-2 flex-wrap">
                                                                    <span className="text-[10px] bg-gray-900 text-white px-1.5 py-0.5 rounded tabular-nums font-bold">
                                                                        {person.formatted_id || `RES-${String(person.id).padStart(5, '0')}`}
                                                                    </span>
                                                                    <p className="font-bold text-gray-900 text-sm">{person.first_name} {person.last_name}</p>
                                                                    {person.relationship_to_head === 'Head' && (
                                                                        <span className="text-[9px] bg-emerald-100 text-emerald-800 px-1.5 py-0.5 rounded border border-emerald-200 font-bold uppercase tracking-wider">Head</span>
                                                                    )}
                                                                </div>
                                                                <p className="text-xs text-gray-500 mt-1">{person.sex} • {person.civil_status} • {person.relationship_to_head !== 'Head' ? person.relationship_to_head : 'Household Head'}</p>
                                                            </div>
                                                            <div className="flex gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                                                                <button 
                                                                    type="button"
                                                                    onClick={() => handleEditResidentClick(person.id)}
                                                                    className={`p-1.5 border border-gray-200 rounded transition-colors bg-white ${
                                                                        isAdmin
                                                                            ? 'text-amber-500 hover:bg-amber-50 hover:text-amber-700'
                                                                            : 'text-blue-600 hover:bg-blue-50 hover:text-blue-800'
                                                                    }`}
                                                                    aria-label={isAdmin ? `Edit ${person.first_name} ${person.last_name}` : `View ${person.first_name} ${person.last_name}`}
                                                                    title={isAdmin ? "Edit Details" : "View Details"}
                                                                >
                                                                    {isAdmin ? (
                                                                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
                                                                    ) : (
                                                                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" /></svg>
                                                                    )}
                                                                </button>
                                                                {isAdmin && (
                                                                    <button 
                                                                        type="button"
                                                                        onClick={() => setResidentToRemove(person)}
                                                                        className="p-1.5 border border-gray-200 rounded text-red-500 hover:bg-red-50 hover:text-red-700 transition-colors bg-white" 
                                                                        aria-label={`Remove ${person.first_name} ${person.last_name} from household`}
                                                                        title="Remove from Household"
                                                                    >
                                                                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                                                                    </button>
                                                                )}
                                                            </div>
                                                        </div>
                                                        
                                                        {(person.is_4ps_beneficiary || person.is_senior_citizen || person.is_pwd || person.is_solo_parent || person.is_indigenous || person.is_ofw || person.is_out_of_school) && (
                                                            <div className="flex gap-1.5 flex-wrap mt-3 pt-3 border-t border-gray-50">
                                                                {person.is_4ps_beneficiary && <span className="text-[9px] bg-purple-50 text-purple-600 px-1.5 py-0.5 rounded border border-purple-200 font-bold uppercase tracking-wider">4Ps</span>}
                                                                {person.is_senior_citizen && <span className="text-[9px] bg-orange-50 text-orange-600 px-1.5 py-0.5 rounded border border-orange-200 font-bold uppercase tracking-wider">Senior</span>}
                                                                {person.is_pwd && <span className="text-[9px] bg-blue-50 text-blue-600 px-1.5 py-0.5 rounded border border-blue-200 font-bold uppercase tracking-wider">PWD</span>}
                                                                {person.is_solo_parent && <span className="text-[9px] bg-pink-50 text-pink-600 px-1.5 py-0.5 rounded border border-pink-200 font-bold uppercase tracking-wider">Solo Parent</span>}
                                                                {person.is_indigenous && <span className="text-[9px] bg-yellow-50 text-yellow-700 px-1.5 py-0.5 rounded border border-yellow-200 font-bold uppercase tracking-wider">IP</span>}
                                                                {person.is_ofw && <span className="text-[9px] bg-cyan-50 text-cyan-700 px-1.5 py-0.5 rounded border border-cyan-200 font-bold uppercase tracking-wider">OFW</span>}
                                                                {person.is_out_of_school && <span className="text-[9px] bg-red-50 text-red-600 px-1.5 py-0.5 rounded border border-red-200 font-bold uppercase tracking-wider">OSC/OSY</span>}
                                                            </div>
                                                        )}
                                                    </div>
                                                ))}
                                            </div>
                                        ) : (
                                            <div className="text-sm text-gray-500 italic bg-gray-50 p-6 rounded-xl border border-dashed border-gray-200 text-center flex flex-col items-center justify-center h-40">
                                                <svg className="w-8 h-8 text-gray-300 mb-2" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z" /></svg>
                                                No residents mapped here yet.
                                            </div>
                                        )}
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                </main>
            </div>

            {isModalOpen && (
                <HouseholdModal 
                    mode={modalMode} 
                    household={modalMode === 'edit' ? selectedHousehold : null}
                    coords={pendingCoords}
                    onClose={() => {
                        setIsModalOpen(false);
                        setPendingCoords(null);
                        setIsConfirmingSave(false);
                        setPendingHouseholdData(null);
                    }}
                    onSave={(formData) => {
                        setPendingHouseholdData(formData);
                        setIsConfirmingSave(true);
                    }}
                />
            )}
            {isAssignModalOpen && selectedHousehold && (
                <AssignResidentModal 
                    householdId={selectedHousehold.id || selectedHousehold.properties.id as number}
                    householdPurok={selectedHousehold.properties.purok || ''}
                    onClose={() => setIsAssignModalOpen(false)}
                    onAssignSuccess={() => {
                        setIsAssignModalOpen(false);
                        fetchHouseholds(searchQuery); 
                    }}
                />
            )}
            {/* Modals for Confirmation */}
            {isConfirmingSave && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-green-100">
                        <div className="p-6 text-center">
                            <div className="w-12 h-12 rounded-full bg-green-100 text-green-600 flex items-center justify-center mx-auto mb-4">
                                <Save className="w-6 h-6" />
                            </div>
                            <h2 className="text-xl font-bold text-gray-900 mb-2">Save Structure?</h2>
                            <p className="text-sm text-gray-500 mb-6">
                                Are you sure you want to {modalMode === 'edit' ? 'update this structure' : 'create this new structure'}?
                            </p>
                            <div className="flex gap-3">
                                <button onClick={() => setIsConfirmingSave(false)} className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 font-semibold rounded-lg hover:bg-gray-200 transition-colors">
                                    Cancel
                                </button>
                                <button onClick={executeSaveHousehold} className="flex-1 px-4 py-2 bg-green-600 text-white font-semibold rounded-lg hover:bg-green-700 transition-colors">
                                    Yes, Save
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {householdToDelete && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-red-100">
                        <div className="p-6 text-center">
                            <div className="w-12 h-12 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto mb-4">
                                <AlertTriangle className="w-6 h-6" />
                            </div>
                            <h2 className="text-xl font-bold text-gray-900 mb-2">Delete Structure?</h2>
                            <p className="text-sm text-gray-500 mb-6">
                                Are you sure you want to permanently delete this structure? Any residents inside will be marked as unmapped. This action cannot be undone.
                            </p>
                            <div className="flex gap-3">
                                <button onClick={() => setHouseholdToDelete(null)} className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 font-semibold rounded-lg hover:bg-gray-200 transition-colors">
                                    Cancel
                                </button>
                                <button onClick={executeDeleteHousehold} className="flex-1 px-4 py-2 bg-red-600 text-white font-semibold rounded-lg hover:bg-red-700 transition-colors">
                                    Yes, Delete
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {residentToRemove && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-red-100">
                        <div className="p-6 text-center">
                            <div className="w-12 h-12 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto mb-4">
                                <UserMinus className="w-6 h-6" />
                            </div>
                            <h2 className="text-xl font-bold text-gray-900 mb-2">Remove Resident?</h2>
                            <p className="text-sm text-gray-500 mb-6">
                                Are you sure you want to remove <strong>{residentToRemove.first_name} {residentToRemove.last_name}</strong> from this household? They will be unmapped but not deleted from the registry.
                            </p>
                            <div className="flex gap-3">
                                <button onClick={() => setResidentToRemove(null)} className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 font-semibold rounded-lg hover:bg-gray-200 transition-colors">
                                    Cancel
                                </button>
                                <button onClick={executeRemoveResident} className="flex-1 px-4 py-2 bg-red-600 text-white font-semibold rounded-lg hover:bg-red-700 transition-colors">
                                    Yes, Remove
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

                        {isConfirmingResidentSave && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-blue-100">
                        <div className="p-6 text-center">
                            <div className="w-12 h-12 rounded-full bg-blue-100 text-blue-600 flex items-center justify-center mx-auto mb-4">
                                <Save className="w-6 h-6" />
                            </div>
                            <h2 className="text-xl font-bold text-gray-900 mb-2">Save Resident Changes?</h2>
                            <p className="text-sm text-gray-500 mb-6">
                                Are you sure you want to update the details for <strong>{editingResident?.first_name} {editingResident?.last_name}</strong>?
                            </p>
                            <div className="flex gap-3">
                                <button onClick={() => setIsConfirmingResidentSave(false)} className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 font-semibold rounded-lg hover:bg-gray-200 transition-colors">
                                    Cancel
                                </button>
                                <button onClick={executeSaveResidentInfo} className="flex-1 px-4 py-2 bg-blue-600 text-white font-semibold rounded-lg hover:bg-blue-700 transition-colors">
                                    Yes, Save
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {isResidentEditOpen && editingResident && (
                <ResidentModal 
                    key={editingResident.id ?? 'edit'}
                    mode={isAdmin ? "edit" : "view"}
                    piiHidden={!isAdmin}
                    resident={editingResident}
                    households={(allHouseholds.length > 0 ? allHouseholds : households).map(h => ({
                        id: h.id || h.properties.id || 0,
                        address: h.properties.address || 'Unknown',
                        purok: h.properties.purok || '',
                    }))}
                    onClose={() => {
                        setIsResidentEditOpen(false);
                        setEditingResident(null);
                        setIsConfirmingResidentSave(false);
                        setPendingResidentData(null);
                    }}
                    onSave={(formData) => {
                        setPendingResidentData(formData);
                        setIsConfirmingResidentSave(true);
                    }}
                />
            )}

            <DialogModal
                {...feedbackDialog}
                onClose={() => setFeedbackDialog(prev => ({ ...prev, isOpen: false }))}
            />
        </div>
    );
}
