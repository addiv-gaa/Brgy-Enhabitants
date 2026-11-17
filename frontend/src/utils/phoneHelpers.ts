export const MAX_COUNTRY_CODE_LENGTH = 4;
export const MAX_SUBSCRIBER_LENGTH = 15;

// ITU-T E.164 prefix-free country calling code tables for deterministic round-trip splitting.
const ONE_DIGIT_CALLING_CODES = new Set(['1', '7']);
const TWO_DIGIT_CALLING_CODES = new Set([
    '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44', '45', '46', '47', '48', '49',
    '51', '52', '53', '54', '55', '56', '57', '58', '60', '61', '62', '63', '64', '65', '66',
    '81', '82', '84', '86', '90', '91', '92', '93', '94', '95', '98',
]);

export interface PhoneParts {
    countryCode: string;
    localNumber: string;
}

/** Keeps digits only for the country code input (strips leading zeros, max 4 digits). */
export function sanitizeCountryCodeInput(value: string): string {
    return (value || '').replace(/\D/g, '').replace(/^0+/, '').slice(0, MAX_COUNTRY_CODE_LENGTH);
}

/** Keeps digits only for the subscriber number box (max 15 digits). */
export function sanitizeSubscriberInput(value: string): string {
    return (value || '').replace(/\D/g, '').slice(0, MAX_SUBSCRIBER_LENGTH);
}

/** Splits an E.164 string (+639171234567) or legacy numeric string (09171234567) into parts. */
export function splitPhoneNumber(value: string | null | undefined): PhoneParts {
    const trimmed = (value || '').replace(/[\s\-()]+/g, '');
    if (!trimmed) {
        return { countryCode: '', localNumber: '' };
    }

    if (!trimmed.startsWith('+')) {
        return {
            countryCode: '',
            localNumber: sanitizeSubscriberInput(trimmed),
        };
    }

    const digits = trimmed.slice(1).replace(/\D/g, '');
    if (!digits) {
        return { countryCode: '', localNumber: '' };
    }

    if (ONE_DIGIT_CALLING_CODES.has(digits[0])) {
        return {
            countryCode: digits.slice(0, 1),
            localNumber: digits.slice(1, 1 + MAX_SUBSCRIBER_LENGTH),
        };
    }

    const two = digits.slice(0, 2);
    if (two.length === 2 && TWO_DIGIT_CALLING_CODES.has(two)) {
        return {
            countryCode: two,
            localNumber: digits.slice(2, 2 + MAX_SUBSCRIBER_LENGTH),
        };
    }

    const codeLen = digits.length >= 3 ? 3 : digits.length;
    return {
        countryCode: digits.slice(0, codeLen),
        localNumber: digits.slice(codeLen, codeLen + MAX_SUBSCRIBER_LENGTH),
    };
}

/** Combines split country code and subscriber number into the stored E.164 or partial validation string. */
export function combinePhoneParts(countryCode: string, localNumber: string): string {
    const code = sanitizeCountryCodeInput(countryCode);
    const local = sanitizeSubscriberInput(localNumber);

    if (!code && !local) {
        return '';
    }
    if (!code) {
        return local;
    }
    return `+${code}${local}`;
}

/**
 * Validates international E.164 phone numbers with an explicit country code
 * (e.g., +639171234567 for Philippines or +14155552671 internationally).
 * Returns a human-readable error message, or null when valid.
 */
export function validateContactNumber(value: string | null | undefined, required = false): string | null {
    const cleaned = (value ?? '').replace(/[\s\-()]+/g, '').trim();
    if (!cleaned) {
        return required
            ? 'Country code and contact number are required (e.g., +63 9171234567).'
            : null;
    }

    if (!cleaned.startsWith('+')) {
        return 'Country code is required (e.g., enter 63 and 9171234567 for +639171234567).';
    }

    const digits = cleaned.slice(1);
    if (!/^[1-9]\d*$/.test(digits)) {
        return 'Country code and contact number must contain numeric digits only and not start with 0.';
    }

    if (cleaned.startsWith('+63')) {
        const phLocal = cleaned.slice(3);
        if (!phLocal) {
            return 'Enter the 10-digit Philippine mobile number after +63 (e.g., 9171234567).';
        }
        if (phLocal.startsWith('0')) {
            return 'For +63 (Philippines), enter the 10-digit mobile number starting with 9 without the leading 0 (e.g., 9171234567).';
        }
        if (!/^9\d{9}$/.test(phLocal)) {
            return 'For +63, enter a 10-digit mobile number starting with 9 (e.g., 9171234567).';
        }
        return null;
    }

    if (digits.length < 7 || digits.length > 15) {
        return 'Enter a valid country code and contact number (7 to 15 total digits, e.g., +63 9171234567).';
    }

    return null;
}
