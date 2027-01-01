import { createContext, useState, useEffect, type ReactNode } from 'react';
import api from '../api';

interface User {
    roles: string[];
    role?: string;
    first_name?: string;
    username?: string;
    email?: string;
    display_name?: string;
    custom_display_name?: string;
    must_change_password?: boolean;
}

interface SystemSettings {
    barangay_name: string;
    captain_name: string;
    secretary_name?: string;
    barangay_hall_address: string;
    official_contact_email: string;
    official_contact_number: string;
    emergency_hotline: string;
    police_hotline: string;
    fire_hotline: string;
    ai_chatbot_enabled: boolean;
    accept_permit_requests: boolean;
    accept_reservations: boolean;
    maintenance_mode: boolean;
    max_pending_requests_per_user: number;
    reservation_lead_time_days: number;
    migrant_to_nonmigrant_years?: number;
}

interface UserData {
    username: string;
    email?: string;
    first_name: string;
    display_name?: string;
    custom_display_name?: string;
    role: string;
    must_change_password?: boolean;
}

interface AuthContextType {
    user: User | null;
    settings: SystemSettings | null;
    isAuthLoading: boolean;
    login: (userData: UserData) => void;
    logout: () => void;
    refreshSettings: () => void;
    refreshUser: () => Promise<void>;
    setMustChangePassword: (val: boolean) => void;
}

export const AuthContext = createContext<AuthContextType | null>(null);

export const AuthProvider = ({ children }: { children: ReactNode }) => {
    const [user, setUser] = useState<User | null>(null);
    const [settings, setSettings] = useState<SystemSettings | null>(null);
    const [isAppLoading, setIsAppLoading] = useState(true);

    const fetchSettings = async () => {
        try {
            const res = await api.get('/api/system/settings/');
            if (res.data) {
                setSettings(res.data);
            }
        } catch (error) {
            console.error("Failed to fetch system settings", error);
        }
    };

    const refreshUser = async () => {
        try {
            // Fetch the current user from the backend using the HttpOnly cookie
            const res = await api.get('/api/auth/me/');
            if (res.status === 200) {
                setUser({ 
                    roles: [res.data.role], 
                    role: res.data.role,
                    first_name: res.data.first_name,
                    username: res.data.username,
                    email: res.data.email || '',
                    display_name: res.data.display_name,
                    custom_display_name: res.data.custom_display_name,
                    must_change_password: res.data.must_change_password,
                });
            }
        } catch {
            // No valid session — user is not logged in
            setUser(null);
        }
    };

    useEffect(() => {
        const initializeAuthAndSettings = async () => {
            await Promise.all([fetchSettings(), refreshUser()]);
            setIsAppLoading(false);
        };

        initializeAuthAndSettings();
    }, []);

    const login = (userData: UserData) => {
        // Called after a successful login — the backend already set the cookies,
        // so we just update the React state with the user info from the response body.
        setUser({ 
            roles: [userData.role], 
            role: userData.role,
            first_name: userData.first_name,
            username: userData.username,
            email: userData.email || '',
            display_name: userData.display_name,
            custom_display_name: userData.custom_display_name,
            must_change_password: userData.must_change_password,
        });
    };

    const setMustChangePassword = (val: boolean) => {
        setUser(prev => prev ? { ...prev, must_change_password: val } : null);
    };

    const logout = async () => {
        try {
            // Tell the backend to clear the HttpOnly cookies
            await api.post('/api/auth/logout/');
        } catch {
            // Ignore errors during logout
        }
        sessionStorage.removeItem('access_token');
        sessionStorage.removeItem('refresh_token');
        localStorage.removeItem('access_token');
        localStorage.removeItem('refresh_token');
        setUser(null);
    };

    return (
        <AuthContext.Provider value={{ user, settings, isAuthLoading: isAppLoading, login, logout, refreshSettings: fetchSettings, refreshUser, setMustChangePassword }}>
            {!isAppLoading ? children : <div className="flex flex-col h-screen items-center justify-center bg-[#f4f7fa]">
                <div className="animate-spin rounded-full h-14 w-14 border-4 border-gray-200 border-t-green-600 mb-4 shadow-sm"></div>
                <div className="text-gray-600 font-bold tracking-wide">Loading Barangay Portal...</div>
            </div>}
        </AuthContext.Provider>
    );
};