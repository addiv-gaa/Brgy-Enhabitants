export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 30;
export const DISPLAY_NAME_MIN_LENGTH = USERNAME_MIN_LENGTH;
export const DISPLAY_NAME_MAX_LENGTH = USERNAME_MAX_LENGTH;
export const PASSWORD_MIN_LENGTH = 8;

const USERNAME_REGEX = /^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$/;
const PUBLIC_RESERVED_USERNAMES = new Set([
    'admin', 'administrator', 'root', 'system', 'support', 'staff',
    'captain', 'punongbarangay', 'secretary', 'barangay', 'sangabriel',
    'moderator', 'superuser', 'official', 'help',
]);
const STAFF_RESERVED_USERNAMES = new Set([
    'root', 'system', 'superuser', 'administrator',
]);

const FORBIDDEN_FORMAT_CODEPOINTS = new Set([
    0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f,
    0x2028, 0x2029, 0x2060, 0xfeff,
]);

const RESIDENT_IMPERSONATION_WORDS = new Set([
    'admin', 'administrator', 'system', 'superuser', 'root', 'moderator',
]);
const RESIDENT_IMPERSONATION_PHRASES = [
    'punong barangay',
    'barangay captain',
    'brgy captain',
    'barangay secretary',
    'brgy secretary',
    'barangay staff',
    'brgy staff',
    'barangay official',
    'official account',
];

function hasForbiddenControlOrBidi(text: string): boolean {
    for (const ch of text) {
        const cp = ch.codePointAt(0) ?? 0;
        if (
            (cp >= 0x00 && cp <= 0x1f) ||
            (cp >= 0x7f && cp <= 0x9f) ||
            (cp >= 0x202a && cp <= 0x202e) ||
            (cp >= 0x2066 && cp <= 0x2069) ||
            FORBIDDEN_FORMAT_CODEPOINTS.has(cp)
        ) {
            return true;
        }
    }
    return false;
}

function isAllowedDisplayChar(ch: string): boolean {
    if (ch === ' ' || /^[0-9.,\-'’]$/.test(ch)) {
        return true;
    }
    return /^\p{L}$/u.test(ch) && /^\p{Script=Latin}$/u.test(ch);
}

export interface ValidationResult {
    value: string;
    error: string | null;
}

/** Validates new account usernames (3-30 chars, ASCII A-Z/0-9/._-, reserved checks). */
export function validateUsernameInput(
    raw: string,
    options: { allowReserved?: boolean } = {}
): ValidationResult {
    const cleaned = (raw || '').normalize('NFC').trim();
    if (!cleaned) {
        return { value: '', error: 'Username is required.' };
    }
    if (hasForbiddenControlOrBidi(cleaned)) {
        return { value: cleaned, error: 'Username contains prohibited control or invisible characters.' };
    }
    if (cleaned.length < USERNAME_MIN_LENGTH || cleaned.length > USERNAME_MAX_LENGTH) {
        return {
            value: cleaned,
            error: `Username must be between ${USERNAME_MIN_LENGTH} and ${USERNAME_MAX_LENGTH} characters.`,
        };
    }
    if (!USERNAME_REGEX.test(cleaned)) {
        return {
            value: cleaned,
            error: "Username may only use letters, numbers, '.', '_', or '-', must start and end with a letter or number, and cannot contain spaces or consecutive punctuation.",
        };
    }
    const lowered = cleaned.toLowerCase();
    const collapsed = lowered.replace(/[._-]/g, '');
    const reservedSet = options.allowReserved ? STAFF_RESERVED_USERNAMES : PUBLIC_RESERVED_USERNAMES;
    if (reservedSet.has(lowered) || reservedSet.has(collapsed)) {
        return { value: cleaned, error: 'This username is reserved and cannot be used.' };
    }
    return { value: cleaned, error: null };
}

/** Validates optional display names (3-30 chars when non-empty, Latin script, no Bidi/controls). */
export function validateDisplayNameInput(
    raw: string,
    options: { allowReservedTitles?: boolean } = {}
): ValidationResult {
    const nfc = (raw || '').normalize('NFC');
    if (hasForbiddenControlOrBidi(nfc)) {
        return {
            value: nfc.trim(),
            error: 'Display name contains prohibited control or invisible formatting characters.',
        };
    }
    const cleaned = nfc.trim().replace(/\s+/g, ' ');
    if (!cleaned) {
        return { value: '', error: null };
    }
    if (cleaned.length < DISPLAY_NAME_MIN_LENGTH) {
        return {
            value: cleaned,
            error: `Display name must be at least ${DISPLAY_NAME_MIN_LENGTH} characters (or leave blank to clear).`,
        };
    }
    if (cleaned.length > DISPLAY_NAME_MAX_LENGTH) {
        return {
            value: cleaned,
            error: `Display name must be ${DISPLAY_NAME_MAX_LENGTH} characters or fewer.`,
        };
    }
    const chars = Array.from(cleaned);
    if (!chars.every(isAllowedDisplayChar)) {
        return {
            value: cleaned,
            error: "Display name may only contain Latin letters, numbers, spaces, and standard punctuation (.,-'’).",
        };
    }
    if (!chars.some((ch) => /^[0-9]$/.test(ch) || (/^\p{L}$/u.test(ch) && /^\p{Script=Latin}$/u.test(ch)))) {
        return { value: cleaned, error: 'Display name must include at least one letter or number.' };
    }
    if (!options.allowReservedTitles) {
        const tokens = cleaned.toLowerCase().replace(/[.,\-'’]+/g, ' ').trim().split(/\s+/).filter(Boolean);
        const phrase = tokens.join(' ');
        const collapsed = tokens.join('');
        const collapsedPhrases = RESIDENT_IMPERSONATION_PHRASES.map((p) => p.replace(/\s+/g, ''));
        if (
            tokens.some((tok) => RESIDENT_IMPERSONATION_WORDS.has(tok)) ||
            RESIDENT_IMPERSONATION_PHRASES.some((p) => phrase.includes(p)) ||
            RESIDENT_IMPERSONATION_WORDS.has(collapsed) ||
            collapsedPhrases.some((cp) => collapsed.includes(cp))
        ) {
            return {
                value: cleaned,
                error: 'Display name cannot impersonate a Barangay official or system role.',
            };
        }
    }
    return { value: cleaned, error: null };
}

/** NIST SP 800-63B check ensuring passwords do not embed the account username. */
export function validatePasswordNotUsername(username: string, password: string): string | null {
    const uname = (username || '').trim().toLowerCase();
    const pwd = (password || '').toLowerCase();
    if (uname.length >= USERNAME_MIN_LENGTH && pwd.includes(uname)) {
        return 'Password cannot contain your username.';
    }
    return null;
}

/** Enforces >= 8 characters, upper/lowercase, digit, special character, and optional username check. */
export function validatePasswordStrength(password: string, username?: string): string | null {
    const pwd = password ?? '';
    if (pwd.length < PASSWORD_MIN_LENGTH) {
        return `Password must be at least ${PASSWORD_MIN_LENGTH} characters long.`;
    }
    if (!/[A-Z]/.test(pwd)) {
        return 'Password must include at least one uppercase letter.';
    }
    if (!/[a-z]/.test(pwd)) {
        return 'Password must include at least one lowercase letter.';
    }
    if (!/[0-9]/.test(pwd)) {
        return 'Password must include at least one number.';
    }
    if (!/[^A-Za-z0-9\s]/.test(pwd)) {
        return 'Password must include at least one special character (e.g., !@#$%&*).';
    }
    if (username) {
        return validatePasswordNotUsername(username, pwd);
    }
    return null;
}
