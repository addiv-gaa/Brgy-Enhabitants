import { useState, useEffect, useContext, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { AuthContext } from "../components/AuthContext";
import { useSettings } from "../components/SettingsContext";
import DashboardAdminView from "../components/DashboardAdminView";
import api from "../api";
import { formatDisplayNameOnly } from "../utils/residentOptions";

const API_URL = import.meta.env.VITE_API_URL;

// --- Icons ---
const UsersIcon = () => <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>;
const CalendarIcon = () => <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>;
const ChatIcon = () => <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>;
const MegaphoneIcon = () => <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/></svg>;
const PhoneCallIcon = () => <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>;
const ClockIcon = ({ className }: { className?: string }) => <svg xmlns="http://www.w3.org/2000/svg" className={className || "w-4 h-4"} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>;

const formatAnnouncementEventTime = (iso: string) => {
    const d = new Date(iso);
    return `${d.getFullYear()}-${(d.getMonth() + 1).toString().padStart(2, '0')}-${d.getDate().toString().padStart(2, '0')} ${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
};

export default function Home() {
    const auth = useContext(AuthContext);
    const navigate = useNavigate();
    
    const [userRole, setUserRole] = useState<string>("");
    const [selectedAnnouncement, setSelectedAnnouncement] = useState<any | null>(null);
    const { settings, getSealUrl } = useSettings();

    useEffect(() => {
        let extractedRole = "";
        if (auth?.user) {
            const contextUser = auth.user as any;
            extractedRole = contextUser.role || contextUser.roles || "";
        }

        if (Array.isArray(extractedRole)) {
            setUserRole(extractedRole[0]?.toUpperCase() || "");
        } else if (typeof extractedRole === 'string') {
            setUserRole(extractedRole.toUpperCase());
        }
    }, [auth]);

    const isCaptainOrSecretary = ['SECRETARY', 'CAPTAIN', 'ADMIN', 'STAFF'].includes(userRole);
    const isResident = !isCaptainOrSecretary;

    const [stats, setStats] = useState({ 
        total_residents: 0, 
        chatbot_queries: 0 
    });

    const [announcements, setAnnouncements] = useState<any[]>([]);
    const [emergencyContacts, setEmergencyContacts] = useState<any[]>([]);
    const [residentStatus, setResidentStatus] = useState<any | null>(null);

    const fetchAnnouncements = useCallback(async () => {
        try {
            const annRes = await api.get('/api/announcements/');
            if (annRes.data) {
                setAnnouncements(annRes.data.results || annRes.data);
            }
        } catch (error) {
            console.error("Error fetching announcements:", error);
        }
    }, []);

    const fetchEmergencyContacts = useCallback(async () => {
        try {
            const res = await api.get('/api/emergency-contacts/');
            if (res.data) {
                setEmergencyContacts(res.data.results || res.data);
            }
        } catch (error) {
            console.error("Error fetching emergency contacts:", error);
        }
    }, []);

    useEffect(() => {
        const fetchDashboardData = async () => {
            // Fetch public data regardless of login status
            await fetchAnnouncements();
            await fetchEmergencyContacts();

            // If logged-in staff/captain/admin, fetch system-wide dashboard metrics
            if (auth?.user && isCaptainOrSecretary) {
                try {
                    const response = await api.get('/api/dashboard-stats/');
                    if (response.data) {
                        setStats(response.data);
                    }
                } catch (error) {
                    console.error("Error fetching stats:", error);
                }
            } else if (auth?.user && isResident) {
                try {
                    const profRes = await api.get('/api/user/profile/');
                    if (profRes.data) {
                        setResidentStatus(profRes.data);
                    }
                } catch (error) {
                    console.error("Error fetching resident onboarding status:", error);
                }
            } else {
                setResidentStatus(null);
            }
        };

        fetchDashboardData();
    }, [auth?.user, isCaptainOrSecretary, isResident, fetchAnnouncements, fetchEmergencyContacts]);

    return (
        <div className="h-full w-full flex bg-gray-100 overflow-hidden text-gray-800">
            <div className="flex flex-1 flex-col overflow-hidden">
                <main className="flex-1 h-full overflow-y-auto p-4 sm:p-6 md:p-8 bg-[#f4f7fa]">
                    
                    <div className="w-full">
                        
                        {/* Green Banner */}
                        <div className="bg-[#1e7b2b] text-white rounded-xl mb-6 p-4 sm:p-6 md:p-8 flex items-center justify-between relative overflow-hidden shadow-sm">
                            <div className="flex flex-col sm:flex-row items-center sm:items-start text-center sm:text-left gap-4 sm:gap-6 z-10 w-full sm:w-auto">
                                <div className="w-20 h-20 sm:w-24 sm:h-24 bg-white rounded-full flex items-center justify-center p-1 shadow-md shrink-0">
                                    <img src={getSealUrl()} alt="Barangay Seal" className="w-full h-full rounded-full object-cover" onError={(e) => { e.currentTarget.src = '/b4-logo.jpg'; }} />
                                </div>
                                <div className="flex flex-col">
                                    <p className="text-xs text-green-100 mb-1">
                                        Republic of the Philippines · {settings?.barangay_city || 'City of General Trias'}, {settings?.barangay_province || 'Cavite'}
                                    </p>
                                    <h1 className="text-2xl sm:text-3xl font-bold mb-1">{settings?.barangay_name || 'Barangay San Gabriel'}</h1>
                                    <p className="text-sm text-green-50 mb-3 sm:mb-4">Management Information System</p>
                                    <div className="inline-flex items-center gap-2 bg-[#176623] border border-[#2e8f3b] text-xs px-3 py-1.5 rounded-full w-fit mx-auto sm:mx-0">
                                        <div className="w-2 h-2 rounded-full bg-green-400"></div>
                                        <span>System Online — {new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}</span>
                                    </div>
                                </div>
                            </div>
                            
                            {/* Background watermark */}
                            <div className="absolute right-[-40px] top-[-40px] opacity-10 pointer-events-none transform scale-150 z-0">
                                <img src={getSealUrl()} alt="" className="w-96 h-96 rounded-full grayscale opacity-20 object-cover" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                            </div>
                        </div>
                        
                        {/* --- VIEW 1: CAPTAIN & SECRETARY DASHBOARD --- */}
                        {isCaptainOrSecretary && <DashboardAdminView />}

                        {/* --- VIEW 2: RESIDENT PORTAL --- */}
                        {isResident && (
                            <>
                                {/* RESIDENT ACCOUNT & PROFILE STATUS BANNER */}
                                {auth?.user && residentStatus && (
                                    <div className="w-full max-w-5xl mx-auto px-4 sm:px-8 md:px-12 mb-6">
                                        {residentStatus.approval_status === 'UNLINKED' && (
                                            <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm">
                                                <div className="min-w-0 flex-1">
                                                    <span className="inline-flex items-center justify-center text-center px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-blue-100 text-blue-800 uppercase tracking-wider mb-1">
                                                        Registration Required
                                                    </span>
                                                    <h3 className="font-bold text-blue-950 text-base">Complete Your Barangay Resident Profile</h3>
                                                    <p className="text-xs sm:text-sm text-blue-800 mt-0.5">
                                                        Submit your official RBI resident details and Valid ID to verify your residency or connect to your existing census record.
                                                    </p>
                                                </div>
                                                <button
                                                    type="button"
                                                    onClick={() => navigate('/profile')}
                                                    className="px-4 py-2.5 bg-blue-600 text-white text-xs sm:text-sm font-bold rounded-lg hover:bg-blue-700 transition-colors shrink-0 shadow-sm inline-flex items-center justify-center whitespace-nowrap"
                                                >
                                                    Complete RBI Form &rarr;
                                                </button>
                                            </div>
                                        )}

                                        {!residentStatus.is_verified_resident && residentStatus.approval_status === 'PENDING_VALIDATION' && (
                                            <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm">
                                                <div className="min-w-0 flex-1">
                                                    <span className="inline-flex items-center justify-center text-center px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800 uppercase tracking-wider mb-1">
                                                        Step 1 of 2 &middot; Awaiting Admin Validation
                                                    </span>
                                                    <h3 className="font-bold text-amber-950 text-base">
                                                        {residentStatus.approval_type === 'CLAIM'
                                                            ? `Account Claim (${residentStatus.formatted_id}) Under Review`
                                                            : `Resident Registration (${residentStatus.formatted_id || 'Pending'}) Submitted`}
                                                    </h3>
                                                    <p className="text-xs sm:text-sm text-amber-800 mt-0.5">
                                                        Your profile is in the Validation Queue for Barangay Admin verification before final Punong Barangay approval.
                                                    </p>
                                                </div>
                                                <button
                                                    type="button"
                                                    onClick={() => navigate('/profile')}
                                                    className="px-4 py-2.5 bg-white text-amber-800 border border-amber-300 text-xs sm:text-sm font-bold rounded-lg hover:bg-amber-100 transition-colors shrink-0 inline-flex items-center justify-center whitespace-nowrap"
                                                >
                                                    View Status
                                                </button>
                                            </div>
                                        )}

                                        {!residentStatus.is_verified_resident && residentStatus.approval_status === 'PENDING_APPROVAL' && (
                                            <div className="bg-indigo-50 border border-indigo-200 rounded-xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm">
                                                <div className="min-w-0 flex-1">
                                                    <span className="inline-flex items-center justify-center text-center px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-indigo-100 text-indigo-800 uppercase tracking-wider mb-1">
                                                        Step 2 of 2 &middot; Validated by Admin ({formatDisplayNameOnly(residentStatus.request_validated_by_display_name) || formatDisplayNameOnly(residentStatus.validated_by_display_name) || 'Admin'})
                                                    </span>
                                                    <h3 className="font-bold text-indigo-950 text-base">
                                                        Awaiting Punong Barangay Approval ({residentStatus.formatted_id})
                                                    </h3>
                                                    <p className="text-xs sm:text-sm text-indigo-800 mt-0.5">
                                                        Your identity has been validated by Admin and is now in the Captain's Approval Queue.
                                                    </p>
                                                </div>
                                                <button
                                                    type="button"
                                                    onClick={() => navigate('/profile')}
                                                    className="px-4 py-2.5 bg-white text-indigo-800 border border-indigo-300 text-xs sm:text-sm font-bold rounded-lg hover:bg-indigo-100 transition-colors shrink-0 inline-flex items-center justify-center whitespace-nowrap"
                                                >
                                                    View Status
                                                </button>
                                            </div>
                                        )}

                                        {residentStatus.approval_status === 'REJECTED' && (
                                            <div className="bg-red-50 border border-red-200 rounded-xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm">
                                                <div className="min-w-0 flex-1">
                                                    <span className="inline-flex items-center justify-center text-center px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-red-100 text-red-800 uppercase tracking-wider mb-1">
                                                        Action Required &middot; Returned for Revision
                                                    </span>
                                                    <h3 className="font-bold text-red-950 text-base">Your Resident Profile Submission Needs Attention</h3>
                                                    <p className="text-xs sm:text-sm text-red-800 mt-0.5">
                                                        Reason: {residentStatus.rejection_reason || 'Please review your submitted information and valid ID.'}
                                                    </p>
                                                </div>
                                                <button
                                                    type="button"
                                                    onClick={() => navigate('/profile')}
                                                    className="px-4 py-2.5 bg-red-600 text-white text-xs sm:text-sm font-bold rounded-lg hover:bg-red-700 transition-colors shrink-0 shadow-sm inline-flex items-center justify-center whitespace-nowrap"
                                                >
                                                    Review &amp; Resubmit
                                                </button>
                                            </div>
                                        )}

                                        {residentStatus.is_verified_resident && (
                                            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm">
                                                <div className="flex items-start sm:items-center gap-3 min-w-0 flex-1">
                                                    <span className="inline-flex items-center justify-center text-center whitespace-nowrap shrink-0 px-2.5 py-1 rounded-md text-xs font-bold bg-emerald-700 text-white tabular-nums">
                                                        {residentStatus.formatted_id}
                                                    </span>
                                                    <div className="min-w-0 flex-1">
                                                        <h3 className="font-bold text-emerald-950 text-sm sm:text-base">
                                                            Verified Barangay Resident &mdash; {residentStatus.first_name} {residentStatus.last_name}
                                                        </h3>
                                                        <p className="text-xs text-emerald-800">
                                                            Validated by <span className="font-semibold">{formatDisplayNameOnly(residentStatus.validated_by_display_name) || 'System'}</span> &middot; Approved by <span className="font-semibold">{formatDisplayNameOnly(residentStatus.approved_by_display_name) || 'Captain'}</span>
                                                        </p>
                                                    </div>
                                                </div>
                                                <button
                                                    type="button"
                                                    onClick={() => navigate('/profile')}
                                                    className="px-4 py-2 bg-white text-emerald-800 border border-emerald-300 text-xs sm:text-sm font-bold rounded-lg hover:bg-emerald-100 transition-colors shrink-0 inline-flex items-center justify-center whitespace-nowrap"
                                                >
                                                    My Profile &amp; Household
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                )}

                                {/* PUNONG BARANGAY MESSAGE */}
                                {settings && (
                                    <div className="flex flex-col md:flex-row items-center md:items-start gap-8 mb-12 mt-4 w-full max-w-5xl mx-auto px-4 sm:px-8 md:px-12">
                                        <div className="flex flex-col items-center">
                                            <div className="w-32 h-32 rounded-full border-4 border-green-100 overflow-hidden bg-gray-100 mb-2 shrink-0 flex items-center justify-center">
                                                {settings.captain_image ? (
                                                    <img src={settings.captain_image.startsWith('http') ? settings.captain_image : `${API_URL}${settings.captain_image}`} className="w-full h-full object-cover" />
                                                ) : (
                                                    <UsersIcon />
                                                )}
                                            </div>
                                            <span className="text-green-700 font-bold text-sm tracking-wider">PUNONG BARANGAY</span>
                                        </div>
                                        <div className="flex-1 text-center md:text-left">
                                            <h4 className="text-gray-500 uppercase tracking-widest text-xs font-bold mb-1">{settings.captain_message_title || "MESSAGE FROM THE PUNONG BARANGAY"}</h4>
                                            <h2 className="text-2xl font-bold text-gray-900 mb-1">{settings.captain_name ? `Hon. ${settings.captain_name.replace(/^hon(orable)?\b\.?\s*/i, '')}` : "Punong Barangay"}</h2>
                                            <p className="text-green-700 font-semibold text-sm mb-4">Punong Barangay &middot; {settings.barangay_name || "Barangay San Gabriel"}</p>
                                            
                                            <div className="md:pl-4 md:border-l-4 md:border-green-500 text-gray-600 italic mb-4 leading-relaxed max-w-3xl mx-auto md:mx-0">
                                                "{settings.captain_message}"
                                            </div>
                                            
                                            <p className="text-xs text-gray-500">{settings.barangay_hall_address} &middot; {settings.official_contact_number}</p>
                                        </div>
                                    </div>
                                )}

                                {/* QUICK ACTIONS */}
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4 mb-10 w-full max-w-5xl mx-auto px-4 sm:px-8 md:px-12">
                                    <button onClick={() => navigate('/announcements')} className="flex flex-col items-center justify-center p-6 bg-white border border-gray-200 rounded-xl shadow-sm hover:border-orange-300 hover:shadow-md transition-all group">
                                        <div className="p-3 bg-orange-50 text-orange-600 rounded-full mb-3 group-hover:scale-110 transition-transform"><MegaphoneIcon /></div>
                                        <span className="font-bold text-gray-900">Announcements</span>
                                        <span className="text-xs text-gray-500 mt-1 text-center">View latest updates</span>
                                    </button>
                                    <button onClick={() => navigate('/resident/schedule')} className="flex flex-col items-center justify-center p-6 bg-white border border-gray-200 rounded-xl shadow-sm hover:border-green-300 hover:shadow-md transition-all group">
                                        <div className="p-3 bg-green-50 text-green-600 rounded-full mb-3 group-hover:scale-110 transition-transform"><CalendarIcon /></div>
                                        <span className="font-bold text-gray-900">Barangay Calendar</span>
                                        <span className="text-xs text-gray-500 mt-1 text-center">View events and schedules</span>
                                    </button>
                                    <button onClick={() => navigate('/aiassistant')} className="flex flex-col items-center justify-center p-6 bg-white border border-gray-200 rounded-xl shadow-sm hover:border-purple-300 hover:shadow-md transition-all group">
                                        <div className="p-3 bg-purple-50 text-purple-600 rounded-full mb-3 group-hover:scale-110 transition-transform"><ChatIcon /></div>
                                        <span className="font-bold text-gray-900">Ask Barangay AI</span>
                                        <span className="text-xs text-gray-500 mt-1 text-center">Get instant answers 24/7</span>
                                    </button>
                                </div>

                                {/* ABOUT SECTION */}
                                {settings && (
                                    <div className="bg-[#eff7f0] rounded-none sm:rounded-2xl py-8 sm:py-12 mb-10 w-full">
                                        <div className="w-full max-w-5xl mx-auto px-4 sm:px-8 md:px-12 flex flex-col items-start text-left">
                                        
                                        <div className="flex items-center gap-3 mb-10 w-full">
                                            <div className="w-1.5 h-8 bg-[#2d6a4f] shrink-0"></div>
                                            <h2 className="text-2xl font-bold text-gray-900">About {settings.barangay_name || "Barangay San Gabriel"}</h2>
                                        </div>

                                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6 mb-12 w-full">
                                            <div className="bg-[#dcf0d9] p-5 rounded-xl">
                                                <p className="text-xs text-gray-600 mb-1">Classification</p>
                                                <p className="font-bold text-gray-900">{settings.barangay_classification}</p>
                                            </div>
                                            <div className="bg-[#dcf0d9] p-5 rounded-xl">
                                                <p className="text-xs text-gray-600 mb-1">City</p>
                                                <p className="font-bold text-gray-900">{settings.barangay_city}</p>
                                            </div>
                                            <div className="bg-[#dcf0d9] p-5 rounded-xl">
                                                <p className="text-xs text-gray-600 mb-1">Province</p>
                                                <p className="font-bold text-gray-900">{settings.barangay_province}</p>
                                            </div>
                                            <div className="bg-[#dcf0d9] p-5 rounded-xl">
                                                <p className="text-xs text-gray-600 mb-1">Region</p>
                                                <p className="font-bold text-gray-900">{settings.barangay_region}</p>
                                            </div>
                                            <div className="bg-[#dcf0d9] p-5 rounded-xl">
                                                <p className="text-xs text-gray-600 mb-1">Registered Residents</p>
                                                <p className="font-bold text-gray-900">{(settings?.total_registered_residents ?? stats?.total_residents ?? 0).toLocaleString()} ({new Date().getFullYear()})</p>
                                            </div>
                                            {settings.operating_hours && (
                                                <div className="bg-[#dcf0d9] p-5 rounded-xl">
                                                    <p className="text-xs text-gray-600 mb-1">Operating Hours</p>
                                                    <p className="font-bold text-gray-900 text-sm">{settings.operating_hours}</p>
                                                </div>
                                            )}
                                        </div>

                                        <div className="space-y-10 w-full">
                                            <div>
                                                <h3 className="text-lg font-bold text-gray-900 mb-3">History</h3>
                                                <p className="text-gray-700 leading-relaxed text-sm whitespace-pre-wrap">{settings.history_text}</p>
                                            </div>
                                            <div>
                                                <h3 className="text-lg font-bold text-gray-900 mb-3">Location & Geography</h3>
                                                <p className="text-gray-700 leading-relaxed text-sm whitespace-pre-wrap">{settings.location_geography_text}</p>
                                            </div>
                                            <div>
                                                <h3 className="text-lg font-bold text-gray-900 mb-3">Community & Culture</h3>
                                                <p className="text-gray-700 leading-relaxed text-sm whitespace-pre-wrap">{settings.community_culture_text}</p>
                                            </div>
                                            <div>
                                                <h3 className="text-lg font-bold text-gray-900 mb-3">Services & Facilities</h3>
                                                <p className="text-gray-700 leading-relaxed text-sm whitespace-pre-wrap">{settings.services_facilities_text}</p>
                                            </div>
                                        </div>
                                        </div>
                                    </div>
                                )}
                            </>
                        )}

                        {/* --- DUAL GRID SECTION: LATEST ANNOUNCEMENTS & EMERGENCY CONTACTS --- */}
                        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-8">
                            
                            {/* Left: Latest Announcements */}
                            <div className="bg-white rounded-lg shadow-sm border border-gray-200 p-6 flex flex-col h-full">
                                <div className="flex items-center gap-2 mb-6 text-[#1e7b2b]">
                                    <MegaphoneIcon />
                                    <h2 className="text-lg font-bold text-gray-900">Latest Announcements</h2>
                                </div>
                                
                                <div className="space-y-4 flex-1 overflow-y-auto pr-2 max-h-[420px]">
                                    {announcements.length === 0 ? (
                                        <p className="text-gray-500 text-sm">No new announcements from the barangay.</p>
                                    ) : (
                                        announcements.map((ann) => (
                                             <div 
                                                key={ann.id} 
                                                onClick={() => setSelectedAnnouncement(ann)}
                                                className="border-b border-gray-100 pb-4 last:border-0 last:pb-0 cursor-pointer hover:bg-gray-50 p-2 rounded transition-colors"
                                            >
                                                {/* Categories / Tags */}
                                                {ann.categories && ann.categories.length > 0 && (
                                                    <div className="flex gap-2 mb-2">
                                                        {ann.categories.map((cat: string, idx: number) => (
                                                            <span key={idx} className="bg-[#e6f4ea] text-[#1e8e3e] px-2 py-0.5 rounded text-[10px] font-bold tracking-wider border border-[#a8dfb5]">
                                                                {cat}
                                                            </span>
                                                        ))}
                                                    </div>
                                                )}

                                                <h3 className="font-semibold text-gray-800 text-base mb-0.5 flex flex-wrap items-center gap-2">
                                                    {ann.is_cancelled && (
                                                        <span className="px-1.5 py-0.5 bg-red-600 text-white text-[10px] font-bold uppercase rounded-sm tracking-wide">
                                                            Cancelled
                                                        </span>
                                                    )}
                                                    <span className={ann.is_cancelled ? 'line-through text-gray-500' : ''}>{ann.title}</span>
                                                    {!isCaptainOrSecretary && !ann.is_read && !ann.is_cancelled && (
                                                        <span className="w-2 h-2 rounded-full bg-green-500" title="Unread"></span>
                                                    )}
                                                </h3>

                                                {ann.is_cancelled && ann.cancellation_reason && (
                                                    <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1 my-1.5">
                                                        Cancelled: {ann.cancellation_reason}
                                                    </p>
                                                )}
                                                
                                                <p className="text-xs text-gray-500 mb-2">
                                                    {(() => {
                                                        const d = new Date(ann.created_at || ann.date_posted || Date.now());
                                                        return `${d.getFullYear()}-${(d.getMonth()+1).toString().padStart(2, '0')}-${d.getDate().toString().padStart(2, '0')}`;
                                                    })()} · {formatDisplayNameOnly(ann.author_display_name) || 'Admin'}
                                                </p>

                                                {!ann.is_cancelled && ann.linked_event_details && (
                                                    <div className="flex items-center gap-3 text-[#0f766e] text-xs font-medium mb-3">
                                                        <div className="flex items-center gap-1">
                                                            <ClockIcon className="w-3.5 h-3.5" />
                                                            <span>Start: {formatAnnouncementEventTime(ann.linked_event_details.start_time)}</span>
                                                        </div>
                                                        <div className="flex items-center gap-1">
                                                            <ClockIcon className="w-3.5 h-3.5" />
                                                            <span>End: {formatAnnouncementEventTime(ann.linked_event_details.end_time)}</span>
                                                        </div>
                                                    </div>
                                                )}

                                                {ann.is_cancelled && ann.cancelled_event_start && ann.cancelled_event_end && (
                                                    <p className="text-xs text-gray-400 line-through mb-2">
                                                        Originally scheduled: {formatAnnouncementEventTime(ann.cancelled_event_start)} – {formatAnnouncementEventTime(ann.cancelled_event_end)}
                                                    </p>
                                                )}

                                                <p className="text-sm text-gray-600 leading-relaxed line-clamp-2 mb-2">
                                                    {ann.content || ann.description}
                                                </p>

                                                {/* Attached Image / Infographic Thumbnail */}
                                                {(ann.image || ann.attachment) && (
                                                    <div className="mb-2 max-h-32 overflow-hidden rounded-md border border-gray-200 bg-gray-50 flex items-center justify-center">
                                                        <img 
                                                            src={ann.image || ann.attachment} 
                                                            alt={ann.title} 
                                                            className="max-h-32 w-full object-cover rounded" 
                                                        />
                                                    </div>
                                                )}
                                            </div>
                                        ))
                                    )}
                                </div>
                            </div>

                            {/* Right: Quick Emergency Contacts */}
                            <div className="bg-white rounded-lg shadow-sm border border-gray-200 p-6 flex flex-col h-full">
                                <div className="flex items-center gap-2 mb-6 text-[#1e7b2b]">
                                    <PhoneCallIcon />
                                    <h2 className="text-lg font-bold text-gray-900">Quick Emergency Contacts</h2>
                                </div>

                                <div className="flex-1 overflow-y-auto pr-2 max-h-[420px]">
                                    {emergencyContacts.length === 0 ? (
                                        <p className="text-gray-500 text-sm">No emergency contacts available.</p>
                                    ) : (
                                        emergencyContacts.map((contact: any) => (
                                            <div key={contact.id} className="py-3.5 border-b border-gray-100 last:border-0 last:pb-0 flex items-center justify-between">
                                                <div>
                                                    <p className="font-bold text-gray-800 text-sm uppercase">{contact.name}</p>
                                                    <p className="text-xs text-gray-500">{contact.description}</p>
                                                </div>
                                                <span className="font-semibold text-emerald-600 text-sm ml-4 whitespace-nowrap">{contact.phone}</span>
                                            </div>
                                        ))
                                    )}
                                </div>
                            </div>

                        </div>

                    </div>
                </main>
            </div>

            {/* ANNOUNCEMENT DETAIL MODAL */}
            {selectedAnnouncement && (
                <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
                    <div className="bg-white rounded-lg max-w-2xl w-full p-6 shadow-xl relative max-h-[90vh] overflow-y-auto">
                        <div className="flex justify-between items-center mb-4 border-b pb-3">
                            <h3 className="text-xl font-bold text-gray-900">{selectedAnnouncement.title}</h3>
                            <button 
                                onClick={() => setSelectedAnnouncement(null)}
                                className="text-gray-400 hover:text-gray-600 font-bold text-xl px-2"
                            >
                                &times;
                            </button>
                        </div>

                        <div className="space-y-4">
                            {selectedAnnouncement.is_cancelled && (
                                <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
                                    <p className="font-bold text-red-700">This announcement has been cancelled</p>
                                    {selectedAnnouncement.cancellation_reason && (
                                        <p className="mt-1 text-red-800">Reason: {selectedAnnouncement.cancellation_reason}</p>
                                    )}
                                </div>
                            )}

                            <p className="text-xs text-gray-400">
                                Posted on: {new Date(selectedAnnouncement.created_at || selectedAnnouncement.date_posted || Date.now()).toLocaleDateString()}
                            </p>

                            <p className="text-sm text-gray-700 leading-relaxed whitespace-pre-wrap">
                                {selectedAnnouncement.content || selectedAnnouncement.description}
                            </p>

                            {(selectedAnnouncement.image || selectedAnnouncement.attachment) && (
                                <div className="mt-4 flex justify-center bg-gray-100 p-2 rounded-md border border-gray-200">
                                    <img 
                                        src={selectedAnnouncement.image || selectedAnnouncement.attachment} 
                                        alt={selectedAnnouncement.title} 
                                        className="max-h-[60vh] object-contain rounded" 
                                    />
                                </div>
                            )}
                        </div>

                        <div className="mt-6 flex justify-end border-t pt-4">
                            <button 
                                onClick={() => setSelectedAnnouncement(null)}
                                className="bg-gray-800 hover:bg-gray-900 text-white px-4 py-2 rounded-md text-sm font-semibold"
                            >
                                Close
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
