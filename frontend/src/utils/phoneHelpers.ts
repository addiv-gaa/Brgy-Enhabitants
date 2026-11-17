export const PH_MOBILE_LENGTH = 11;
export const PH_MOBILE_REGEX = /^09\d{9}$/;

/** Strips all non-numeric characters and caps length at 11 digits. */
export function sanitizePhoneInput(value: string): string {
    return (value || '').replace(/\D/g, '').slice(0, PH_MOBILE_LENGTH);
}

/**
 * Validates strict 11-digit Philippine mobile format (09XXXXXXXXX).
 * Returns a human-readable error message, or null when valid.
 */
export function validatePhMobile(value: string | null | undefined, required = false): string | null {
    const trimmed = (value ?? '').trim();
    if (!trimmed) {
        return required
            ? 'Please enter an 11-digit mobile number starting with 09 (e.g., 09171234567).'
            : null;
    }
    if (!/^\d+$/.test(trimmed)) {
        return 'Mobile number must contain numeric digits only.';
    }
    if (trimmed.length !== PH_MOBILE_LENGTH || !trimmed.startsWith('09')) {
        return 'Mobile number must be exactly 11 digits starting with 09 (e.g., 09171234567).';
    }
    return null;
}
