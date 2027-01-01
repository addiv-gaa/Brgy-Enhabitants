import { useContext } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { AuthContext } from "./AuthContext";
import { useSettings } from "./SettingsContext";
import {
    MENU_CONFIG,
    extractPrimaryRole,
    getResidentServicesMenu,
    isStaffOrAdminRole,
    type UserRoleLike,
} from "../utils/menuConfig";

const Sidebar = ({ isOpen = true }: { isOpen?: boolean }) => {
    const auth = useContext(AuthContext);
    const { settings, getSealUrl } = useSettings();
    const navigate = useNavigate();
    const location = useLocation();

    const contextUser = (auth?.user as UserRoleLike | undefined) || null;
    const username = contextUser?.username || contextUser?.name || "User";
    const displayName = (contextUser?.display_name || '').trim() || username;
    const hasDistinctDisplayName = Boolean(contextUser?.username && displayName !== contextUser.username);
    const userRole = extractPrimaryRole(contextUser) || "Resident";
    const isCaptainOrSecretary = isStaffOrAdminRole(contextUser);
    const residentMenuItems = getResidentServicesMenu(isCaptainOrSecretary);

    const renderMenuSection = (items: { label: string, path: string, icon: string }[]) => {
        return items.map((item) => {
            const isActive = location.pathname === item.path || (item.path !== '/' && location.pathname.startsWith(item.path));
            return (
                <button 
                    key={item.path}
                    type="button"
                    tabIndex={isOpen ? 0 : -1}
                    aria-label={item.label}
                    title={item.label}
                    aria-current={isActive ? 'page' : undefined}
                    className={`w-[calc(100%-1.5rem)] text-left cursor-pointer px-4 py-2.5 mx-3 mb-1 rounded-md transition-all text-sm flex items-center justify-between min-h-[44px] focus:outline-none focus:ring-2 focus:ring-green-300 focus:ring-offset-2 focus:ring-offset-[#1e7b2b] ${
                        isActive ? 'bg-[#44934e] text-white font-semibold' : 'text-green-100 hover:bg-[#2e8f3b]'
                    }`}
                    onClick={() => navigate(item.path)}
                    onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            navigate(item.path);
                        }
                    }}
                >
                    <div className="flex items-center gap-3">
                        <svg className="w-4 h-4 opacity-90 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                            <path strokeLinecap="round" strokeLinejoin="round" d={item.icon} />
                        </svg>
                        <span>{item.label}</span>
                    </div>
                    {isActive && <span className="text-[10px] font-bold" aria-hidden="true">&gt;</span>}
                </button>
            );
        });
    };

    return (
        <div
            aria-hidden={!isOpen}
            inert={!isOpen}
            className={`h-[100dvh] bg-[#1e7b2b] text-white flex flex-col shrink-0 shadow-[4px_0_15px_rgba(0,0,0,0.1)] transition-[width] duration-300 relative overflow-hidden will-change-[width] transform-gpu ${
                isOpen ? 'w-64' : 'w-0'
            }`}
        >
            {/* Background watermark */}
            <div className="absolute left-[-60px] top-[40%] opacity-[0.05] pointer-events-none transform scale-150 z-0">
                <img src={getSealUrl()} alt="" className="w-64 h-64 rounded-full grayscale object-cover" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
            </div>

            <div className="flex-1 overflow-y-auto scrollbar-none z-10 w-64 pt-6">
                
                {/* Branding inside sidebar */}
                <div className="flex items-center gap-3 px-6 mb-8">
                    <img src={getSealUrl()} className="w-10 h-10 rounded-full bg-white p-0.5 object-cover shrink-0 shadow-sm" alt="Logo" onError={(e) => { e.currentTarget.src = '/b4-logo.jpg'; }} />
                    <div className="min-w-0">
                        <h2 className="text-[13px] font-bold leading-tight truncate">{settings?.barangay_name || 'Brgy. San Gabriel'}</h2>
                        <p className="text-[10px] text-green-200 truncate">{settings?.barangay_city || 'Gen. Trias'}, {settings?.barangay_province || 'Cavite'}</p>
                    </div>
                </div>

                <div className="space-y-1">
                    {renderMenuSection(residentMenuItems)}

                    {auth?.user && (
                        renderMenuSection([
                            {
                                label: isCaptainOrSecretary ? "My Profile" : "My Profile & Household",
                                path: "/profile",
                                icon: "M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z",
                            },
                        ])
                    )}

                    {isCaptainOrSecretary && (
                        <>
                            <div className="px-6 mt-4 mb-2 text-[10px] font-bold text-green-300 uppercase tracking-wider">Administration</div>
                            {renderMenuSection(MENU_CONFIG.staffAdministration.filter(item => item.label !== 'Admin Hub' || userRole === 'ADMIN'))}
                        </>
                    )}
                </div>
            </div>

            {/* Bottom User Profile Section */}
            <div className="p-4 w-64 z-10 bg-[#1e7b2b]">
                <button
                    type="button"
                    tabIndex={isOpen ? 0 : -1}
                    aria-label={auth?.user ? `Open profile for ${displayName}` : 'Sign in or Register'}
                    title={auth?.user ? `Open profile (${displayName})` : 'Sign in or Register'}
                    onClick={() => navigate(auth?.user ? '/profile' : '/login')}
                    className="w-full text-left bg-[#44934e] hover:bg-[#3a8344] transition-colors rounded-lg p-3 flex items-center justify-between border border-[#2e8f3b] cursor-pointer"
                >
                    <div className="flex flex-col min-w-0">
                        <span className="text-[10px] text-green-200 uppercase font-bold tracking-wider leading-none">
                            {auth?.user ? 'Logged in as' : 'Guest Visitor'}
                        </span>
                        <span className="text-sm font-semibold text-white leading-tight mt-0.5 truncate">
                            {auth?.user ? displayName : 'Sign in or Register'}
                        </span>
                        {auth?.user && hasDistinctDisplayName && (
                            <span className="text-[11px] text-green-200/90 leading-tight truncate">
                                @{username}
                            </span>
                        )}
                    </div>
                    <span className="text-[10px] text-green-200 font-semibold shrink-0 ml-2">
                        {auth?.user ? 'Profile →' : 'Login →'}
                    </span>
                </button>
            </div>
        </div>
    );
};

export default Sidebar;
