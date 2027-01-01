import React, { useState, useContext, useEffect } from "react";
import api from "../api";
import { useNavigate } from "react-router-dom";
import { AuthContext } from "./AuthContext";
import { XCircle, AlertTriangle, CheckCircle2 } from "lucide-react";
import { extractApiError } from "../utils/errorHelpers";
import PasswordInput from "./PasswordInput";
import {
    DISPLAY_NAME_MAX_LENGTH,
    DISPLAY_NAME_MIN_LENGTH,
    PASSWORD_MIN_LENGTH,
    USERNAME_MAX_LENGTH,
    USERNAME_MIN_LENGTH,
    validateDisplayNameInput,
    validatePasswordStrength,
    validateUsernameInput,
} from "../utils/identityValidation";

interface FormProps {
    route: string;
    method: "login" | "register";
}

interface DialogModalState {
    title: string;
    message: string;
    type: 'error' | 'success' | 'warning';
    confirmText?: string;
    onConfirm?: () => void;
}

function Form({ route, method }: FormProps) {
    const [username, setUsername] = useState("");
    const [displayName, setDisplayName] = useState("");
    const [email, setEmail] = useState("");
    const [password, setPassword] = useState("");
    const [confirmPassword, setConfirmPassword] = useState("");

    // OTP State for Registration Flow
    const [step, setStep] = useState<'form' | 'verify' | 'forgot_email' | 'forgot_verify'>('form');
    const [challengeToken, setChallengeToken] = useState<string | null>(null);
    const [maskedEmail, setMaskedEmail] = useState("");
    const [otp, setOtp] = useState("");
    const [otpMessage, setOtpMessage] = useState("");

    // Modal Overlay State
    const [dialogModal, setDialogModal] = useState<DialogModalState | null>(null);

    // Resend Timer State
    const [countdown, setCountdown] = useState(60);
    const [canResend, setCanResend] = useState(false);
    const [resending, setResending] = useState(false);

    const [loading, setLoading] = useState(false);
    const navigate = useNavigate();
    const auth = useContext(AuthContext);

    const name = method === "login" ? "Login" : "Register";

    useEffect(() => {
        if (method === "register") {
            const savedToken = sessionStorage.getItem("registrationChallengeToken");
            const savedMaskedEmail = sessionStorage.getItem("registrationMaskedEmail") || "";
            if (savedToken) {
                setChallengeToken(savedToken);
                setMaskedEmail(savedMaskedEmail);
                setStep("verify");
                setOtpMessage("Session restored. Please enter the 6-digit verification code sent to your email.");
            }
        }
    }, [method]);

    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        if ((step === 'verify' || step === 'forgot_verify') && countdown > 0) {
            timer = setTimeout(() => setCountdown((prev) => prev - 1), 1000);
        } else if (countdown === 0) {
            setCanResend(true);
        }
        return () => {
            if (timer) clearTimeout(timer);
        };
    }, [countdown, step]);

    const [newPassword, setNewPassword] = useState("");
    const [confirmNewPassword, setConfirmNewPassword] = useState("");

    const handleForgotEmailSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setLoading(true);
        try {
            const res = await api.post('/api/auth/forgot-password/', { email: email.trim() });
            setStep("forgot_verify");
            setOtpMessage(res.data.message);
            setCountdown(res.data?.resend_after ?? 60);
            setCanResend(false);
        } catch (error: any) {
            setDialogModal({
                title: "Unable to Send OTP",
                message: extractApiError(error, "Error sending recovery OTP. Please try again."),
                type: "error"
            });
        } finally {
            setLoading(false);
        }
    };

    const handleResendForgotOtp = async () => {
        if (!canResend || resending || loading) return;
        setResending(true);
        try {
            const res = await api.post('/api/auth/forgot-password/', { email: email.trim() });
            setOtpMessage(res.data?.message || "If an account exists with this email, a new OTP has been sent.");
            setCountdown(res.data?.resend_after ?? 60);
            setCanResend(false);
        } catch (error: any) {
            setDialogModal({
                title: "Resend Failed",
                message: extractApiError(error, "Please wait before requesting another reset code."),
                type: "warning",
            });
        } finally {
            setResending(false);
        }
    };

    const handleForgotVerifySubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        const pwdErr = validatePasswordStrength(newPassword);
        if (pwdErr) {
            setDialogModal({
                title: "Weak Password",
                message: pwdErr,
                type: "warning",
                confirmText: "OK",
            });
            return;
        }
        if (newPassword !== confirmNewPassword) {
            setDialogModal({
                title: "Passwords Do Not Match",
                message: "Please make sure your new password and confirmation match.",
                type: "warning",
                confirmText: "OK",
            });
            return;
        }
        setLoading(true);
        try {
            const res = await api.post('/api/auth/reset-password/', {
                email: email.trim(),
                otp: otp.trim(),
                new_password: newPassword,
            });
            const recoveredUsername = res.data?.username || "";
            setDialogModal({
                title: "Password Changed Successfully",
                message: "Your password has been updated. You can now log in with your new credentials.",
                type: "success",
                confirmText: "Sign In Now",
                onConfirm: () => {
                    setStep("form");
                    setPassword("");
                    setOtp("");
                    setNewPassword("");
                    setConfirmNewPassword("");
                    setOtpMessage("");
                    if (recoveredUsername) {
                        setUsername(recoveredUsername);
                    }
                }
            });
        } catch (error: any) {
            setDialogModal({
                title: "Reset Failed",
                message: extractApiError(error, "Invalid OTP code or password reset failed."),
                type: "error"
            });
        } finally {
            setLoading(false);
        }
    };

    const handleSubmit = async (e: React.SyntheticEvent<HTMLFormElement>) => {
        e.preventDefault();

        if (method === "register") {
            const usernameCheck = validateUsernameInput(username, { allowReserved: false });
            if (usernameCheck.error) {
                setDialogModal({
                    title: "Invalid Username",
                    message: usernameCheck.error,
                    type: "warning",
                    confirmText: "OK",
                });
                return;
            }
            const displayNameCheck = validateDisplayNameInput(displayName, { allowReservedTitles: false });
            if (displayNameCheck.error) {
                setDialogModal({
                    title: "Invalid Display Name",
                    message: displayNameCheck.error,
                    type: "warning",
                    confirmText: "OK",
                });
                return;
            }
            const pwdErr = validatePasswordStrength(password, usernameCheck.value);
            if (pwdErr) {
                setDialogModal({
                    title: "Weak Password",
                    message: pwdErr,
                    type: "warning",
                    confirmText: "OK",
                });
                return;
            }
            if (password !== confirmPassword) {
                setDialogModal({
                    title: "Passwords Do Not Match",
                    message: "Password and Confirm Password must match.",
                    type: "warning",
                    confirmText: "OK",
                });
                return;
            }
        }

        setLoading(e.target === e.currentTarget);

        try {
            if (method === "login") {
                const res = await api.post(route, { username, password });
                // F-029: Store tokens in sessionStorage for Bearer fallback on Safari/iOS
                if (res.data?.access) {
                    sessionStorage.setItem("access_token", res.data.access);
                }
                if (res.data?.refresh) {
                    sessionStorage.setItem("refresh_token", res.data.refresh);
                }
                if (auth) auth.login(res.data.user);
                navigate("/");
            } else {
                const cleanUsername = validateUsernameInput(username, { allowReserved: false }).value;
                const cleanDisplayName = validateDisplayNameInput(displayName, { allowReservedTitles: false }).value;
                const res = await api.post('/api/auth/register/', {
                    username: cleanUsername,
                    display_name: cleanDisplayName,
                    email: email.trim(),
                    password,
                });

                if (!res.data || typeof res.data !== 'object') {
                    throw new Error("Unable to reach the registration API properly. Please verify the Django server is running.");
                }

                const token = res.data.challenge_token;

                if (!token) {
                    // Existing verified email returns an anti-enumeration 200 message without challenge_token
                    setDialogModal({
                        title: "Account Notice",
                        message: `${res.data.message || "If this email is not yet registered, a verification code has been sent."} If you already verified this email address previously, please sign in instead.`,
                        type: "warning",
                        confirmText: "Go to Login",
                        onConfirm: () => navigate("/login"),
                    });
                    return;
                }

                const respMasked = res.data.masked_email || email.trim();
                setChallengeToken(token);
                setMaskedEmail(respMasked);
                sessionStorage.setItem("registrationChallengeToken", String(token));
                sessionStorage.setItem("registrationMaskedEmail", respMasked);

                setOtp("");
                setStep('verify');
                setOtpMessage("Verification code sent! Please check your email inbox (and Spam/Junk folder).");
                setCountdown(res.data?.resend_after ?? 60);
                setCanResend(false);
            }
        } catch (error: any) {
            if (error.response?.status === 401) {
                setDialogModal({
                    title: "Invalid Credentials",
                    message: "The username or password you entered is incorrect. Please verify your credentials and try again.",
                    type: "error",
                    confirmText: "Try Again"
                });
            } else if (error.response?.status === 429) {
                setDialogModal({
                    title: "Please Wait",
                    message: extractApiError(error, "Too many attempts. Please wait and try again."),
                    type: "warning",
                    confirmText: "I Understand"
                });
            } else {
                setDialogModal({
                    title: "Authentication Notice",
                    message: extractApiError(error, "An unexpected error occurred."),
                    type: "error",
                    confirmText: "OK"
                });
            }
        } finally {
            setLoading(false);
        }
    };

    const handleBackToRegisterForm = () => {
        sessionStorage.removeItem("registrationChallengeToken");
        sessionStorage.removeItem("registrationMaskedEmail");
        setChallengeToken(null);
        setMaskedEmail("");
        setOtp("");
        setOtpMessage("");
        setStep("form");
    };

    const handleVerifyOtp = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!challengeToken) {
            handleBackToRegisterForm();
            return;
        }
        setLoading(true);

        try {
            const res = await api.post('/api/auth/verify-otp/', {
                challenge_token: challengeToken,
                otp: otp.trim(),
            });
            if (res.status === 200) {
                sessionStorage.removeItem("registrationChallengeToken");
                sessionStorage.removeItem("registrationMaskedEmail");
                setChallengeToken(null);

                setDialogModal({
                    title: "Account Verified!",
                    message: "Your account has been verified successfully. Please sign in to proceed.",
                    type: "success",
                    confirmText: "Proceed to Login",
                    onConfirm: () => {
                        navigate("/login");
                    }
                });
            }
        } catch (error: any) {
            const statusCode = error.response?.status;
            if (statusCode === 404) {
                setDialogModal({
                    title: "Session Expired",
                    message: extractApiError(error, "This verification session expired. Please register again."),
                    type: "warning",
                    confirmText: "Back to Registration",
                    onConfirm: handleBackToRegisterForm,
                });
            } else {
                setDialogModal({
                    title: "Verification Failed",
                    message: extractApiError(error, "Invalid OTP code. Please check and try again."),
                    type: "error"
                });
            }
        } finally {
            setLoading(false);
        }
    };

    const handleResendOtp = async () => {
        if (!canResend || resending || loading || !challengeToken) return;

        setResending(true);
        try {
            setOtpMessage("Sending new code...");
            const res = await api.post('/api/auth/resend-otp/', { challenge_token: challengeToken });
            if (res.status === 200) {
                if (res.data?.challenge_token) {
                    setChallengeToken(res.data.challenge_token);
                    sessionStorage.setItem("registrationChallengeToken", String(res.data.challenge_token));
                }
                if (res.data?.masked_email) {
                    setMaskedEmail(res.data.masked_email);
                    sessionStorage.setItem("registrationMaskedEmail", res.data.masked_email);
                }
                setOtpMessage("A new verification code has been sent! Older codes from the previous email remain valid briefly if still in transit.");
                setCountdown(res.data?.resend_after ?? 60);
                setCanResend(false);
            }
        } catch (error: any) {
            setDialogModal({
                title: "Resend Failed",
                message: extractApiError(error, "Failed to resend OTP. Please try again."),
                type: "error",
                confirmText: "OK",
            });
            setOtpMessage("Failed to send new code.");
        } finally {
            setResending(false);
        }
    };

    return (
        <div className="flex bg-gray-100 min-h-[100dvh] flex-col justify-center px-4 sm:px-6 py-8 sm:py-12 lg:px-8">
            <div className="sm:mx-auto sm:w-full sm:max-w-sm">
                <img
                    alt="Barangay Logo"
                    src="/b4-logo.jpg"
                    className="mx-auto h-24 w-auto rounded-full shadow-sm"
                />
                <h2 className="mt-10 text-center text-2xl/9 font-bold tracking-tight text-black">
                    {step === 'verify' ? "Verify Your Email" : (step === 'forgot_email' || step === 'forgot_verify') ? "Recover Your Account" : `${name} your account`}
                </h2>
                {step !== 'forgot_verify' && otpMessage && <p className={`text-xs text-center mt-2 ${otpMessage.includes("Failed") ? "text-red-600" : "text-green-600"}`}>{otpMessage}</p>}
            </div>

            <div className="mt-10 sm:mx-auto sm:w-full sm:max-w-sm">
                {step === 'forgot_email' ? (
                    <form onSubmit={handleForgotEmailSubmit} className="space-y-6">
                        <div>
                            <label className="block text-sm/6 font-medium text-black">Enter your registered Email Address</label>
                            <div className="mt-2">
                                <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className="block w-full rounded-md bg-white px-3 py-1.5 text-base text-black outline-1 -outline-offset-1 outline-gray-300 focus:outline-2 focus:-outline-offset-2 focus:outline-green-600 sm:text-sm/6" />
                            </div>
                        </div>
                        <div>
                            <button type="submit" disabled={loading} className="flex w-full justify-center rounded-md bg-[#16a34a] px-3 py-1.5 text-sm/6 font-semibold text-white shadow-sm hover:bg-green-800 disabled:opacity-50">
                                {loading ? "Sending..." : "Send OTP"}
                            </button>
                        </div>
                        <p className="text-center text-sm text-gray-500 mt-4"><span onClick={() => { setStep('form'); setOtpMessage(''); }} className="font-semibold text-green-500 hover:text-green-400 cursor-pointer">Back to Login</span></p>
                    </form>
                ) : step === 'forgot_verify' ? (
                    <form onSubmit={handleForgotVerifySubmit} className="space-y-6">
                        {otpMessage && (
                            <div className="p-3 text-sm text-blue-800 bg-blue-50 rounded-lg space-y-1">
                                <p>{otpMessage}</p>
                                <p className="text-xs text-blue-700/90">
                                    If no code arrives within 2–3 minutes, check Spam/Junk or verify that you entered the exact email registered with your account.
                                </p>
                            </div>
                        )}
                        <div>
                            <label htmlFor="forgot-otp" className="block text-sm/6 font-medium text-black">Enter 6-digit OTP</label>
                            <div className="mt-2">
                                <input
                                    id="forgot-otp"
                                    type="text"
                                    inputMode="numeric"
                                    pattern="[0-9]{6}"
                                    autoComplete="one-time-code"
                                    required
                                    value={otp}
                                    onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                                    maxLength={6}
                                    placeholder="123456"
                                    className="block w-full rounded-md bg-white px-3 py-1.5 text-base text-black outline-1 -outline-offset-1 outline-gray-300 focus:outline-2 focus:-outline-offset-2 focus:outline-green-600 sm:text-sm/6 text-center tracking-widest tabular-nums font-semibold"
                                />
                            </div>
                        </div>
                        <div>
                            <label htmlFor="forgot-new-password" className="block text-sm/6 font-medium text-black">New Password</label>
                            <div className="mt-2">
                                <PasswordInput
                                    id="forgot-new-password"
                                    key="forgot-new-password"
                                    required
                                    minLength={PASSWORD_MIN_LENGTH}
                                    value={newPassword}
                                    onChange={(e) => setNewPassword(e.target.value)}
                                    autoComplete="new-password"
                                    className="block w-full rounded-md bg-white px-3 py-1.5 text-base text-black outline-1 -outline-offset-1 outline-gray-300 focus:outline-2 focus:-outline-offset-2 focus:outline-green-600 sm:text-sm/6"
                                />
                            </div>
                            <p className="mt-1 text-xs text-gray-500">Min. 8 chars with uppercase, lowercase, number, and symbol.</p>
                        </div>
                        <div>
                            <label htmlFor="forgot-confirm-password" className="block text-sm/6 font-medium text-black">Confirm New Password</label>
                            <div className="mt-2">
                                <PasswordInput
                                    id="forgot-confirm-password"
                                    key="forgot-confirm-password"
                                    required
                                    minLength={PASSWORD_MIN_LENGTH}
                                    value={confirmNewPassword}
                                    onChange={(e) => setConfirmNewPassword(e.target.value)}
                                    autoComplete="new-password"
                                    className="block w-full rounded-md bg-white px-3 py-1.5 text-base text-black outline-1 -outline-offset-1 outline-gray-300 focus:outline-2 focus:-outline-offset-2 focus:outline-green-600 sm:text-sm/6"
                                />
                            </div>
                        </div>
                        <div>
                            <button type="submit" disabled={loading} className="flex w-full justify-center rounded-md bg-[#16a34a] px-3 py-1.5 text-sm/6 font-semibold text-white shadow-sm hover:bg-green-800 disabled:opacity-50">
                                {loading ? "Resetting..." : "Reset Password"}
                            </button>
                        </div>
                        <div className="text-center text-sm text-gray-600">
                            {canResend ? (
                                <button
                                    type="button"
                                    disabled={resending || loading}
                                    onClick={handleResendForgotOtp}
                                    className="font-semibold text-green-600 hover:text-green-500 disabled:opacity-50 cursor-pointer"
                                >
                                    {resending ? "Sending..." : "Resend Reset Code"}
                                </button>
                            ) : (
                                <span className="text-gray-400">Resend available in {countdown}s</span>
                            )}
                        </div>
                        <p className="text-center text-sm text-gray-500 mt-4"><span onClick={() => { setStep('form'); setOtp(''); setNewPassword(''); setConfirmNewPassword(''); setOtpMessage(''); }} className="font-semibold text-green-500 hover:text-green-400 cursor-pointer">Cancel</span></p>
                    </form>
                ) : step === 'form' ? (
                    <form onSubmit={handleSubmit} className="space-y-6">
                        {/* USERNAME FIELD */}
                        <div>
                            <label htmlFor="username" className="block text-sm/6 font-medium text-black">Username</label>
                            <div className="mt-2">
                                <input
                                    id="username"
                                    name="username"
                                    type="text"
                                    required
                                    maxLength={method === "register" ? USERNAME_MAX_LENGTH : undefined}
                                    value={username}
                                    onChange={(e) => setUsername(e.target.value)}
                                    className="block w-full rounded-md bg-white px-3 py-1.5 text-base text-black outline-1 -outline-offset-1 outline-gray-300 focus:outline-2 focus:-outline-offset-2 focus:outline-green-600 sm:text-sm/6"
                                />
                            </div>
                            {method === "register" && (
                                <p className="mt-1 text-xs text-gray-500">{USERNAME_MIN_LENGTH}–{USERNAME_MAX_LENGTH} characters</p>
                            )}
                        </div>

                        {/* DISPLAY NAME FIELD */}
                        {method === "register" && (
                            <div>
                                <div className="flex items-center justify-between">
                                    <label htmlFor="display_name" className="block text-sm/6 font-medium text-black">Display Name <span className="text-xs font-normal text-gray-500">(Optional)</span></label>
                                </div>
                                <div className="mt-2">
                                    <input
                                        id="display_name"
                                        name="display_name"
                                        type="text"
                                        maxLength={DISPLAY_NAME_MAX_LENGTH}
                                        placeholder="e.g., Juan Dela Cruz"
                                        value={displayName}
                                        onChange={(e) => setDisplayName(e.target.value)}
                                        className="block w-full rounded-md bg-white px-3 py-1.5 text-base text-black outline-1 -outline-offset-1 outline-gray-300 focus:outline-2 focus:-outline-offset-2 focus:outline-green-600 sm:text-sm/6"
                                    />
                                </div>
                                <p className="mt-1 text-xs text-gray-500">{DISPLAY_NAME_MIN_LENGTH}–{DISPLAY_NAME_MAX_LENGTH} characters</p>
                            </div>
                        )}

                        {/* EMAIL FIELD */}
                        {method === "register" && (
                            <div>
                                <label htmlFor="email" className="block text-sm/6 font-medium text-black">Email Address</label>
                                <div className="mt-2">
                                    <input id="email" name="email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className="block w-full rounded-md bg-white px-3 py-1.5 text-base text-black outline-1 -outline-offset-1 outline-gray-300 focus:outline-2 focus:-outline-offset-2 focus:outline-green-600 sm:text-sm/6" />
                                </div>
                            </div>
                        )}

                        {/* PASSWORD FIELD */}
                        <div>
                            <div className="flex items-center justify-between">
                                <label htmlFor="password" className="block text-sm/6 font-medium text-black">Password</label>
                                {method === "login" && (
                                    <div className="text-sm">
                                        <span onClick={() => { setStep("forgot_email"); setEmail(""); }} className="font-semibold text-green-400 hover:text-green-300 cursor-pointer">Forgot password?</span>
                                    </div>
                                )}
                            </div>
                            <div className="mt-2">
                                <PasswordInput
                                    id="password"
                                    name="password"
                                    required
                                    minLength={method === "register" ? PASSWORD_MIN_LENGTH : undefined}
                                    autoComplete={method === "login" ? "current-password" : "new-password"}
                                    value={password}
                                    onChange={(e) => setPassword(e.target.value)}
                                    className="block w-full rounded-md bg-white px-3 py-1.5 text-base text-black outline-1 -outline-offset-1 outline-gray-300 focus:outline-2 focus:-outline-offset-2 focus:outline-green-600 sm:text-sm/6"
                                />
                            </div>
                            {method === "register" && (
                                <p className="mt-1 text-xs text-gray-500">Min. 8 chars with uppercase, lowercase, number, and symbol.</p>
                            )}
                        </div>

                        {method === "register" && (
                            <div>
                                <label htmlFor="confirm_password" className="block text-sm/6 font-medium text-black">Confirm Password</label>
                                <div className="mt-2">
                                    <PasswordInput
                                        id="confirm_password"
                                        name="confirm_password"
                                        required
                                        minLength={PASSWORD_MIN_LENGTH}
                                        autoComplete="new-password"
                                        value={confirmPassword}
                                        onChange={(e) => setConfirmPassword(e.target.value)}
                                        className="block w-full rounded-md bg-white px-3 py-1.5 text-base text-black outline-1 -outline-offset-1 outline-gray-300 focus:outline-2 focus:-outline-offset-2 focus:outline-green-600 sm:text-sm/6"
                                    />
                                </div>
                            </div>
                        )}

                        {/* SUBMIT BUTTON */}
                        <div>
                            <button type="submit" disabled={loading} className="flex w-full justify-center items-center min-h-[44px] rounded-md bg-green-600 px-3 py-2 text-sm font-semibold text-white hover:bg-green-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green-600 disabled:opacity-50 disabled:cursor-not-allowed shadow-sm transition-colors">
                                {loading ? "Please wait..." : name}
                            </button>
                        </div>
                        
                        {/* TOGGLE LINKS */}
                        {method === "login" ? (
                            <div className="space-y-2 mt-4">
                                <p className="text-center text-sm text-gray-500">
                                    Don't have a resident account?{" "}
                                    <span onClick={() => navigate("/register")} className="font-semibold text-green-600 hover:text-green-500 cursor-pointer">
                                        Register here
                                    </span>
                                </p>
                                <p className="text-center text-sm text-gray-500">
                                    <span onClick={() => navigate("/")} className="font-semibold text-green-500 hover:text-green-400 cursor-pointer">Back to Home Page</span>
                                </p>
                            </div>
                        ) : (
                            <p className="text-center text-sm text-gray-500 mt-4">Already have an account? <span onClick={() => navigate("/login")} className="font-semibold text-green-500 hover:text-green-400 cursor-pointer">Sign in</span></p>
                        )}
                    </form>
                ) : (
                    /* OTP VERIFICATION STEP */
                    <form onSubmit={handleVerifyOtp} className="space-y-5">
                        {maskedEmail && (
                            <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-3.5 py-2.5 text-xs text-emerald-900 text-center">
                                Verification code sent to <span className="font-semibold">{maskedEmail}</span>
                            </div>
                        )}
                        <div>
                            <label htmlFor="register-otp" className="block text-sm/6 font-medium text-black mb-1">Enter 6-Digit OTP Code</label>
                            <input
                                id="register-otp"
                                type="text"
                                inputMode="numeric"
                                pattern="[0-9]{6}"
                                autoComplete="one-time-code"
                                maxLength={6}
                                required
                                value={otp}
                                onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                                placeholder="123456"
                                className="block w-full rounded-md bg-white px-3 py-2 text-center tracking-widest tabular-nums text-lg font-bold text-black outline-1 outline-gray-300 focus:outline-2 focus:outline-green-600"
                            />
                        </div>
                        <div>
                            <button type="submit" disabled={loading || otp.length < 6} className="flex w-full justify-center rounded-md bg-green-600 px-3 py-2 text-sm/6 font-semibold text-white hover:bg-green-500 disabled:opacity-50 cursor-pointer">
                                {loading ? "Verifying..." : "Verify OTP Code"}
                            </button>
                        </div>

                        {/* RESEND OTP BUTTON */}
                        <div className="text-center space-y-2 pt-1">
                            <p className="text-sm text-gray-600">
                                Didn't receive the code?{" "}
                                {canResend ? (
                                    <button
                                        type="button"
                                        disabled={resending || loading}
                                        onClick={handleResendOtp}
                                        className="font-semibold text-green-600 hover:text-green-500 disabled:opacity-50 cursor-pointer"
                                    >
                                        {resending ? "Sending..." : "Resend OTP"}
                                    </button>
                                ) : (
                                    <span className="text-gray-400 cursor-not-allowed">
                                        Resend in {countdown}s
                                    </span>
                                )}
                            </p>
                            <p>
                                <button
                                    type="button"
                                    onClick={handleBackToRegisterForm}
                                    className="text-xs font-semibold text-gray-500 hover:text-gray-800 underline underline-offset-2 cursor-pointer"
                                >
                                    Back / Change Email
                                </button>
                            </p>
                        </div>
                    </form>
                )}
            </div>

            {/* Custom Center Modal Dialog Overlay */}
            {dialogModal && (
                <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-150">
                    <div className="bg-white w-full max-w-sm rounded-2xl shadow-2xl border border-gray-100 p-6 text-center transform transition-all animate-in zoom-in-95 duration-150">
                        <div className={`w-12 h-12 rounded-full flex items-center justify-center mx-auto mb-4 ${
                            dialogModal.type === 'error' ? 'bg-red-100 text-red-600' :
                            dialogModal.type === 'warning' ? 'bg-amber-100 text-amber-600' :
                            'bg-green-100 text-green-600'
                        }`}>
                            {dialogModal.type === 'error' && <XCircle className="w-6 h-6" />}
                            {dialogModal.type === 'warning' && <AlertTriangle className="w-6 h-6" />}
                            {dialogModal.type === 'success' && <CheckCircle2 className="w-6 h-6" />}
                        </div>
                        <h3 className="text-lg font-bold text-gray-900 mb-2">{dialogModal.title}</h3>
                        <p className="text-sm text-gray-600 mb-6 leading-relaxed">{dialogModal.message}</p>
                        <button
                            type="button"
                            onClick={() => {
                                const action = dialogModal.onConfirm;
                                setDialogModal(null);
                                if (action) {
                                    action();
                                }
                            }}
                            className={`w-full py-2.5 px-4 rounded-xl font-bold text-sm text-white transition-all shadow-sm ${
                                dialogModal.type === 'error' ? 'bg-red-600 hover:bg-red-700' :
                                dialogModal.type === 'warning' ? 'bg-amber-600 hover:bg-amber-700' :
                                'bg-green-600 hover:bg-green-700'
                            }`}
                        >
                            {dialogModal.confirmText || 'OK'}
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}

export default Form;