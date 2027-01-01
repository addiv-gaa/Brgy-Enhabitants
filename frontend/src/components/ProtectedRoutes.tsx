import { useContext } from "react";
import { Navigate } from "react-router-dom";
import { AuthContext } from "./AuthContext";

interface ProtectedRouteProps {
    children: React.ReactNode;
    allowedRoles?: string[];
}

export default function ProtectedRoute({ children, allowedRoles }: ProtectedRouteProps) {
    const auth = useContext(AuthContext);

    if (!auth || auth.isAuthLoading) {
        return <div className="flex h-screen items-center justify-center text-gray-500">Loading authentication...</div>;
    }

    if (!auth.user) {
        return <Navigate to="/login" replace />;
    }

    if (allowedRoles && allowedRoles.length > 0) {
        const userRoles = (auth.user.roles || []).map((role) => role.toUpperCase());
        const hasPermission = allowedRoles.some((role) => userRoles.includes(role.toUpperCase()));

        if (!hasPermission) {
            return <Navigate to="/unauthorized" replace />;
        }
    }

    return <>{children}</>;
}