import datetime
import os
import re
import unicodedata
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from rest_framework import serializers
from .models import Alley, BarangayOfficial, BarangaySettings, OfficialTab, Resident


def format_resident_id(resident_id):
    """Formats an integer Primary Key into RES-00000 display format."""
    if resident_id is None:
        return None
    return f"RES-{int(resident_id):05d}"


def format_household_id(household_id):
    """Formats an integer Primary Key into HH-00000 display format."""
    if household_id is None:
        return None
    return f"HH-{int(household_id):05d}"


def normalize_whitespace(value):
    """Trims and collapses internal whitespace cleanly."""
    if value is None:
        return ""
    return " ".join(str(value).split()).strip()


def normalize_compare(value):
    """Returns a case-folded whitespace-normalized string for identity comparison."""
    return normalize_whitespace(value).lower()


def parse_resident_id_query(raw_query):
    """
    Parses primary key search inputs like 'RES-00104', 'res-104', '#104', or '104'.
    Returns integer ID if valid, else None.
    """
    cleaned = normalize_whitespace(raw_query).upper()
    if not cleaned:
        return None
    match = re.fullmatch(r'(?:RES-?|#)?0*(\d+)', cleaned)
    if match:
        parsed = int(match.group(1))
        return parsed if parsed > 0 else None
    return None


def parse_household_id_query(raw_query):
    """
    Parses household ID search inputs with an explicit HH prefix (e.g. 'HH-00026', 'hh26').
    Requires 'HH' prefix so bare integers do not collide with Resident primary keys.
    """
    cleaned = normalize_whitespace(raw_query).upper()
    if not cleaned:
        return None
    match = re.fullmatch(r'HH-?0*(\d+)', cleaned)
    if match:
        parsed = int(match.group(1))
        return parsed if parsed > 0 else None
    return None


def _coerce_date(value):
    if value is None or value == "":
        return None
    if isinstance(value, datetime.datetime):
        return value.date()
    if isinstance(value, datetime.date):
        return value
    for fmt in ("%Y-%m-%d", "%m/%d/%Y", "%d/%m/%Y"):
        try:
            return datetime.datetime.strptime(str(value).strip()[:10], fmt).date()
        except ValueError:
            continue
    return None


def validate_alley_name(value):
    """Returns the official spelling of an existing Alley, "Unassigned" or "", else raises a 400 error."""
    cleaned = normalize_whitespace(value)
    try:
        alley = Alley.resolve(cleaned)
    except DjangoValidationError as exc:
        raise serializers.ValidationError(exc.message_dict)
    return alley.name if alley else cleaned


def validate_alley_follows_household(alley_name, household, current_household_id):
    """Rejects asking for another alley while staying in a household that already has one."""
    if household and household.pk == current_household_id and household.alley:
        if alley_name not in ('', 'Unassigned', household.purok):
            raise serializers.ValidationError({
                'purok': (
                    f'This household is in {household.purok}, so its members are too. '
                    'Choose a different household, or change the alley of the household.'
                )
            })


def find_duplicate_resident(
    first_name,
    middle_name="",
    last_name="",
    suffix="",
    birth_date=None,
    exclude_pk=None,
):
    """
    Searches for an existing Resident sharing the composite identity key:
    (first_name, middle_name, last_name, suffix, birth_date), normalized for
    case and whitespace (treating None and '' identically).

    Returns the highest-priority matching Resident (approved first, lowest ID) or None.
    """
    norm_first = normalize_compare(first_name)
    norm_middle = normalize_compare(middle_name)
    norm_last = normalize_compare(last_name)
    norm_suffix = normalize_compare(suffix)
    target_date = _coerce_date(birth_date)

    if not norm_first or not norm_last:
        return None

    qs = Resident.objects.all()
    if exclude_pk is not None:
        qs = qs.exclude(pk=exclude_pk)

    if target_date is not None:
        qs = qs.filter(birth_date=target_date)
    else:
        qs = qs.filter(birth_date__isnull=True)

    # Pre-narrow using the first/last token in SQL so the scan stays fast
    first_tokens = norm_first.split()
    last_tokens = norm_last.split()
    if first_tokens:
        qs = qs.filter(first_name__icontains=first_tokens[0])
    if last_tokens:
        qs = qs.filter(last_name__icontains=last_tokens[-1])

    candidates = qs.order_by('-is_approved', 'id')
    for candidate in candidates:
        if (
            normalize_compare(candidate.first_name) == norm_first
            and normalize_compare(candidate.middle_name) == norm_middle
            and normalize_compare(candidate.last_name) == norm_last
            and normalize_compare(candidate.suffix) == norm_suffix
        ):
            return candidate

    return None


def validate_single_household_head(household, relationship_to_head, exclude_pk=None):
    """
    Ensures at most one resident in a Household holds relationship_to_head='Head'
    across active approved residents and in-flight validation/approval requests.
    """
    if not household or normalize_compare(relationship_to_head) != 'head':
        return

    household_id = household.id if hasattr(household, 'id') else int(household)

    active_or_pending_heads = Resident.objects.filter(
        household_id=household_id,
        relationship_to_head='Head',
    ).filter(
        Q(is_approved=True) | Q(request_status__in=['PENDING_VALIDATION', 'PENDING_APPROVAL'])
    )

    if exclude_pk is not None:
        active_or_pending_heads = active_or_pending_heads.exclude(pk=exclude_pk)

    existing_head = active_or_pending_heads.order_by('-is_approved', 'id').first()
    if existing_head:
        raise serializers.ValidationError({
            "relationship_to_head": (
                f"Household {format_household_id(household_id)} already has an assigned Head of Household: "
                f"{existing_head.first_name} {existing_head.last_name} ({format_resident_id(existing_head.id)}). "
                f"Only one Head of Household is permitted per household."
            )
        })

    # Also check staged pending_updates for CLAIM / UPDATE requests targeting this household as Head
    staged_requests = Resident.objects.filter(
        request_status__in=['PENDING_VALIDATION', 'PENDING_APPROVAL'],
        approval_type__in=['CLAIM', 'UPDATE'],
    )
    if exclude_pk is not None:
        staged_requests = staged_requests.exclude(pk=exclude_pk)

    for req in staged_requests:
        updates = req.pending_updates or {}
        target_hh = updates.get('household', req.household_id)
        target_rel = updates.get('relationship_to_head', req.relationship_to_head)
        try:
            target_hh_int = int(target_hh) if target_hh not in (None, '') else None
        except (TypeError, ValueError):
            target_hh_int = None

        if target_hh_int == household_id and normalize_compare(target_rel) == 'head':
            raise serializers.ValidationError({
                "relationship_to_head": (
                    f"Household {format_household_id(household_id)} already has a pending Head of Household request "
                    f"({req.first_name} {req.last_name}, {format_resident_id(req.id)})."
                )
            })


E164_PHONE_REGEX = re.compile(r'^\+[1-9]\d{6,14}$')
PH_E164_REGEX = re.compile(r'^\+639\d{9}$')
MOBILE_11_REGEX = re.compile(r'^\d{11}$')


def natural_sort_key(value):
    """Returns a case-insensitive natural alphanumeric sort key tuple."""
    text = normalize_whitespace(value)
    if not text:
        return ()
    return tuple(
        (0, int(part)) if part.isdigit() else (1, part.lower())
        for part in re.split(r'(\d+)', text)
        if part
    )


def validate_contact_number(value, *, required=False, field_name='contact_number'):
    """
    Validates either an 11-digit numeric mobile number (e.g., 09171234567) OR
    an international E.164 phone number starting with '+' (e.g., +639171234567 or +14155552671).
    Returns the normalized string (or '' when optional and blank).
    """
    cleaned = re.sub(r'[\s\-()]+', '', normalize_whitespace(value))
    if not cleaned:
        if required:
            raise serializers.ValidationError({
                field_name: 'Please enter an 11-digit contact number or international number starting with "+".'
            })
        return ''

    if cleaned.startswith('+'):
        if cleaned.startswith('+63'):
            if cleaned.startswith('+630'):
                raise serializers.ValidationError({
                    field_name: 'For +63 (Philippines), enter the 10-digit mobile number starting with 9 without the leading 0 (e.g., +639171234567).'
                })
            if not PH_E164_REGEX.fullmatch(cleaned):
                raise serializers.ValidationError({
                    field_name: 'Philippine numbers with +63 must be followed by a 10-digit mobile number starting with 9 (e.g., +639171234567).'
                })
            return cleaned

        if not E164_PHONE_REGEX.fullmatch(cleaned):
            raise serializers.ValidationError({
                field_name: 'International contact numbers must start with + followed by 7 to 15 digits (e.g., +14155552671).'
            })
        return cleaned

    if not MOBILE_11_REGEX.fullmatch(cleaned):
        raise serializers.ValidationError({
            field_name: 'Mobile number must contain numbers only and be exactly 11 digits (or enable International format starting with "+").'
        })
    return cleaned


# --- Account Display Name Helpers ---

def get_custom_display_name(user):
    """Returns the user's trimmed UserProfile.display_name or '' safely."""
    if not user:
        return ''
    try:
        otp_profile = user.otp_profile
    except Exception:
        otp_profile = None
    return normalize_whitespace(getattr(otp_profile, 'display_name', '') or '')


def resolve_user_display_name(user):
    """
    Resolves a user's human-readable portal display name in priority order:
    1. UserProfile.display_name
    2. Linked approved Resident full name (first_name + last_name)
    3. User.get_full_name()
    4. Fallback: User.username
    """
    if not user:
        return ''

    custom = get_custom_display_name(user)
    if custom:
        return custom

    try:
        res_profile = user.resident_profile
    except Exception:
        res_profile = None
    if res_profile and res_profile.is_approved:
        res_full = normalize_whitespace(f"{res_profile.first_name} {res_profile.last_name}")
        if res_full:
            return res_full

    full_name = normalize_whitespace(user.get_full_name()) if hasattr(user, 'get_full_name') else ''
    if full_name:
        return full_name

    return getattr(user, 'username', '') or ''


def format_user_attribution(user):
    """Formats attribution as 'Display Name (@username)' when distinct, else '@username'."""
    if not user:
        return None
    username = getattr(user, 'username', '') or ''
    display_name = resolve_user_display_name(user)
    if display_name and display_name != username:
        return f"{display_name} (@{username})"
    return f"@{username}" if username else None


# --- Residency Years & Migrant Auto-Promotion Helpers ---

def parse_residency_start_date(raw_val, *, field_name='residency_start_date', birth_date=None):
    """Parses optional YYYY-MM-DD residency_start_date and rejects future or pre-birth dates."""
    if raw_val in (None, '', 'null', 'undefined'):
        return None
    if isinstance(raw_val, datetime.datetime):
        parsed = raw_val.date()
    elif isinstance(raw_val, datetime.date):
        parsed = raw_val
    else:
        raw_str = str(raw_val).strip()[:10]
        try:
            parsed = datetime.datetime.strptime(raw_str, '%Y-%m-%d').date()
        except ValueError:
            raise serializers.ValidationError({
                field_name: 'Residing Since date must be in YYYY-MM-DD format.'
            })

    if parsed > timezone.localdate():
        raise serializers.ValidationError({
            field_name: 'Residing Since date cannot be in the future.'
        })

    if birth_date is not None:
        bdate = birth_date.date() if isinstance(birth_date, datetime.datetime) else birth_date
        if isinstance(bdate, str) and bdate.strip():
            try:
                bdate = datetime.datetime.strptime(bdate.strip()[:10], '%Y-%m-%d').date()
            except ValueError:
                bdate = None
        if isinstance(bdate, datetime.date) and parsed < bdate:
            raise serializers.ValidationError({
                field_name: 'Residing Since date cannot be earlier than date of birth.'
            })
    return parsed


def compute_years_of_residency(start_date, as_of=None):
    """Computes full completed calendar years elapsed since start_date, or None if unset."""
    coerced = _coerce_date(start_date)
    if not coerced:
        return None
    ref = as_of or timezone.localdate()
    years = ref.year - coerced.year - ((ref.month, ref.day) < (coerced.month, coerced.day))
    return max(years, 0)


def compute_migrant_cutoff_date(years_threshold, as_of=None):
    """Returns the latest start_date on or before which years_threshold full years have elapsed."""
    ref = as_of or timezone.localdate()
    n_years = max(int(years_threshold or 5), 1)
    try:
        return ref.replace(year=ref.year - n_years)
    except ValueError:
        return datetime.date(ref.year - n_years, 2, 28)


def get_migrant_transition_years():
    """Read-only lookup of configured Migrant -> Non-Migrant threshold years (default 5)."""
    val = BarangaySettings.objects.values_list('migrant_to_nonmigrant_years', flat=True).first()
    try:
        parsed = int(val)
        return parsed if parsed >= 1 else 5
    except (TypeError, ValueError):
        return 5


def maybe_promote_migrant_type(inhabitant_type, residency_start_date, years_threshold=None):
    """
    Normalizes inhabitant_type casing and auto-promotes MIGRANT -> NON-MIGRANT
    when residency_start_date is provided and reaches years_threshold.
    Never promotes TRANSIENT.
    """
    cleaned = normalize_whitespace(inhabitant_type or 'NON-MIGRANT') or 'NON-MIGRANT'
    upper = cleaned.upper()
    if upper in ('NON-MIGRANT', 'NON MIGRANT'):
        canonical = 'NON-MIGRANT'
    elif upper == 'MIGRANT':
        canonical = 'MIGRANT'
    elif upper == 'TRANSIENT':
        canonical = 'TRANSIENT'
    else:
        canonical = cleaned

    if canonical == 'MIGRANT' and residency_start_date is not None:
        threshold = years_threshold if years_threshold is not None else get_migrant_transition_years()
        years = compute_years_of_residency(residency_start_date)
        if years is not None and years >= threshold:
            return 'NON-MIGRANT', True

    return canonical, False


def apply_residency_promotion_if_eligible(resident, years_threshold=None):
    """Applies automatic MIGRANT -> NON-MIGRANT promotion on a Resident model instance in-place."""
    if not resident:
        return False
    next_type, promoted = maybe_promote_migrant_type(
        resident.inhabitant_type,
        resident.residency_start_date,
        years_threshold=years_threshold,
    )
    if next_type != resident.inhabitant_type:
        resident.inhabitant_type = next_type
    return promoted


@transaction.atomic
def promote_elapsed_migrants():
    """
    Reclassifies approved MIGRANT residents whose residency_start_date has reached the
    configured BarangaySettings.migrant_to_nonmigrant_years threshold to NON-MIGRANT.
    Uses _history_user = None so HistoryRequestMiddleware attributes automated changes to System.
    """
    threshold = get_migrant_transition_years()
    cutoff_date = compute_migrant_cutoff_date(threshold)
    candidates = Resident.objects.select_for_update(skip_locked=True).filter(
        is_approved=True,
        inhabitant_type__iexact='MIGRANT',
        residency_start_date__isnull=False,
        residency_start_date__lte=cutoff_date,
    )
    promoted_count = 0
    for resident in candidates:
        years = compute_years_of_residency(resident.residency_start_date)
        if years is not None and years >= threshold:
            resident.inhabitant_type = 'NON-MIGRANT'
            resident._history_user = None
            resident._change_reason = f"Auto-promoted MIGRANT to NON-MIGRANT ({threshold} yrs)"[:100]
            resident.save(update_fields=['inhabitant_type', 'updated_at'])
            promoted_count += 1
    return promoted_count


# --- Labor Force Normalization Helper ---

_NOT_IN_LABOR_FORCE_MAP = {
    choice[0].lower().replace('/', ' / '): choice[0]
    for choice in Resident.NOT_IN_LABOR_FORCE_REASON_CHOICES
}
for _choice_val, _choice_label in Resident.NOT_IN_LABOR_FORCE_REASON_CHOICES:
    _NOT_IN_LABOR_FORCE_MAP[_choice_val.lower()] = _choice_val
    _NOT_IN_LABOR_FORCE_MAP[_choice_label.lower()] = _choice_val


def normalize_employment_and_reason(employment_status, not_in_labor_force_reason, occupation, *, field_name='not_in_labor_force_reason'):
    """
    Normalizes employment_status, not_in_labor_force_reason, and occupation together:
    - 'Unemployed' -> clears both occupation and not_in_labor_force_reason to ''
    - 'Employed' (or any non-'Not in Labor Force') -> clears not_in_labor_force_reason to ''
    - 'Not in Labor Force' -> validates optional not_in_labor_force_reason against allowed choices
    """
    emp = normalize_whitespace(employment_status) if employment_status is not None else None
    reason = normalize_whitespace(not_in_labor_force_reason)
    occ = normalize_whitespace(occupation)

    if emp == 'Unemployed':
        return emp, '', ''

    if emp != 'Not in Labor Force':
        return emp, '', occ

    if not reason:
        return emp, '', occ

    canonical_reason = _NOT_IN_LABOR_FORCE_MAP.get(reason.lower())
    if not canonical_reason:
        allowed_list = ', '.join(val for val, _ in Resident.NOT_IN_LABOR_FORCE_REASON_CHOICES)
        raise serializers.ValidationError({
            field_name: f"Invalid reason '{reason}'. Allowed values: {allowed_list}."
        })
    return emp, canonical_reason, occ


# --- Account Username & Display Name Validation (OWASP / NIST SP 800-63B / Unicode UTS #39) ---

USERNAME_MIN_LENGTH = 3
USERNAME_MAX_LENGTH = 30
USERNAME_PATTERN = re.compile(r'^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$')

PUBLIC_RESERVED_USERNAMES = frozenset({
    'admin', 'administrator', 'root', 'system', 'support', 'staff',
    'captain', 'punongbarangay', 'secretary', 'barangay', 'sangabriel',
    'moderator', 'superuser', 'official', 'help',
})
STAFF_RESERVED_USERNAMES = frozenset({
    'root', 'system', 'superuser', 'administrator',
})

DISPLAY_NAME_MIN_LENGTH = USERNAME_MIN_LENGTH
DISPLAY_NAME_MAX_LENGTH = USERNAME_MAX_LENGTH
_DISPLAY_NAME_ALLOWED_PUNCT = frozenset(".,-'\u2019")
_DISPLAY_NAME_FORBIDDEN_BIDI = frozenset({
    '\u061c', '\u200e', '\u200f',
    '\u202a', '\u202b', '\u202c', '\u202d', '\u202e',
    '\u2066', '\u2067', '\u2068', '\u2069',
})
_RESIDENT_IMPERSONATION_WORDS = frozenset({
    'admin', 'administrator', 'system', 'superuser', 'root', 'moderator',
})
_RESIDENT_IMPERSONATION_PHRASES = (
    'punong barangay',
    'barangay captain',
    'brgy captain',
    'barangay secretary',
    'brgy secretary',
    'barangay staff',
    'brgy staff',
    'barangay official',
    'official account',
)


def extract_validation_error_message(exc, fallback='Validation error.'):
    """Extracts a concise human-readable string from a DRF ValidationError."""
    detail = getattr(exc, 'detail', exc)
    if isinstance(detail, dict):
        for val in detail.values():
            if isinstance(val, (list, tuple)) and val:
                return str(val[0])
            return str(val)
    if isinstance(detail, (list, tuple)) and detail:
        return str(detail[0])
    return str(detail) if detail else fallback


def _is_valid_latin_display_char(ch):
    if ch == ' ' or (ch.isascii() and ch.isdigit()) or ch in _DISPLAY_NAME_ALLOWED_PUNCT:
        return True
    if unicodedata.category(ch).startswith('L'):
        return 'LATIN' in unicodedata.name(ch, '')
    return False


def validate_username(
    raw_username,
    *,
    allow_reserved=False,
    check_unique=True,
    exclude_user_pk=None,
    field_name='username',
):
    """
    Validates new account usernames against industry length (3-30), ReDoS-safe
    character allowlist, reserved handles, and case-insensitive uniqueness.
    Existing legacy usernames are not checked on login.
    """
    from django.contrib.auth.models import User

    cleaned = unicodedata.normalize('NFC', '' if raw_username is None else str(raw_username)).strip()
    if not cleaned:
        raise serializers.ValidationError({field_name: 'Username is required.'})

    for ch in cleaned:
        if ch in _DISPLAY_NAME_FORBIDDEN_BIDI or unicodedata.category(ch) in ('Cc', 'Cf', 'Cs', 'Co', 'Cn', 'Zl', 'Zp'):
            raise serializers.ValidationError({
                field_name: 'Username contains prohibited control or invisible characters.'
            })

    if len(cleaned) < USERNAME_MIN_LENGTH or len(cleaned) > USERNAME_MAX_LENGTH:
        raise serializers.ValidationError({
            field_name: f'Username must be between {USERNAME_MIN_LENGTH} and {USERNAME_MAX_LENGTH} characters.'
        })

    if not USERNAME_PATTERN.fullmatch(cleaned):
        raise serializers.ValidationError({
            field_name: (
                "Username may only use letters, numbers, '.', '_', or '-', must start and end "
                "with a letter or number, and cannot contain spaces or consecutive punctuation."
            )
        })

    lowered = cleaned.lower()
    collapsed = re.sub(r'[._-]', '', lowered)
    reserved_set = STAFF_RESERVED_USERNAMES if allow_reserved else PUBLIC_RESERVED_USERNAMES
    if lowered in reserved_set or collapsed in reserved_set:
        raise serializers.ValidationError({
            field_name: 'This username is reserved and cannot be used.'
        })

    if check_unique:
        qs = User.objects.filter(username__iexact=cleaned)
        if exclude_user_pk is not None:
            qs = qs.exclude(pk=exclude_user_pk)
        if qs.exists():
            raise serializers.ValidationError({
                field_name: 'This username is already taken. Please choose a different username.'
            })

    return cleaned


def validate_display_name(raw_display_name, *, role='RESIDENT', field_name='display_name'):
    """
    Validates optional portal display names with NFC normalization, Unicode UTS #39
    Bidi/control blocking, Latin-script allowlist, length bounds (2-100 when non-empty),
    and Resident official-title anti-impersonation checks.
    """
    raw_str = '' if raw_display_name is None else str(raw_display_name)
    nfc = unicodedata.normalize('NFC', raw_str)

    for ch in nfc:
        if ch in _DISPLAY_NAME_FORBIDDEN_BIDI or unicodedata.category(ch) in ('Cc', 'Cf', 'Cs', 'Co', 'Cn', 'Zl', 'Zp'):
            raise serializers.ValidationError({
                field_name: 'Display name contains prohibited control or invisible formatting characters.'
            })

    cleaned = normalize_whitespace(nfc)
    if not cleaned:
        return ''

    if len(cleaned) < DISPLAY_NAME_MIN_LENGTH:
        raise serializers.ValidationError({
            field_name: f'Display name must be at least {DISPLAY_NAME_MIN_LENGTH} characters (or leave blank to clear).'
        })

    if len(cleaned) > DISPLAY_NAME_MAX_LENGTH:
        raise serializers.ValidationError({
            field_name: f'Display name must be {DISPLAY_NAME_MAX_LENGTH} characters or fewer.'
        })

    if not all(_is_valid_latin_display_char(ch) for ch in cleaned):
        raise serializers.ValidationError({
            field_name: "Display name may only contain Latin letters, numbers, spaces, and standard punctuation (.,-'’)."
        })

    if not any((ch.isascii() and ch.isdigit()) or unicodedata.category(ch).startswith('L') for ch in cleaned):
        raise serializers.ValidationError({
            field_name: 'Display name must include at least one letter or number.'
        })

    if str(role or 'RESIDENT').upper() == 'RESIDENT':
        tokens = re.sub(r"[.,\-'’]+", ' ', cleaned.lower()).split()
        phrase = ' '.join(tokens)
        collapsed = ''.join(tokens)
        collapsed_phrases = {p.replace(' ', '') for p in _RESIDENT_IMPERSONATION_PHRASES}
        if (
            any(tok in _RESIDENT_IMPERSONATION_WORDS for tok in tokens)
            or any(p in phrase for p in _RESIDENT_IMPERSONATION_PHRASES)
            or collapsed in (_RESIDENT_IMPERSONATION_WORDS | collapsed_phrases)
            or any(cp in collapsed for cp in collapsed_phrases)
        ):
            raise serializers.ValidationError({
                field_name: 'Display name cannot impersonate a Barangay official or system role.'
            })

    return cleaned


PASSWORD_MIN_LENGTH = 8
MIN_PORTAL_ACCOUNT_AGE_YEARS = 18
MIN_VOTER_AGE_YEARS = 18
MIN_LABOR_FORCE_AGE_YEARS = 15

ALLOWED_ANNOUNCEMENT_IMAGE_EXTENSIONS = {'.jpg', '.jpeg', '.png', '.webp', '.gif'}
ALLOWED_ANNOUNCEMENT_VIDEO_EXTENSIONS = {'.mp4', '.webm'}
ALLOWED_ANNOUNCEMENT_EXTENSIONS = ALLOWED_ANNOUNCEMENT_IMAGE_EXTENSIONS | ALLOWED_ANNOUNCEMENT_VIDEO_EXTENSIONS
MAX_ANNOUNCEMENT_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MB
MAX_ANNOUNCEMENT_VIDEO_BYTES = 25 * 1024 * 1024  # 25 MB


def validate_password_not_username(username, password, *, field_name='password'):
    """NIST SP 800-63B baseline check: disallow passwords containing the account username."""
    uname = (username or '').strip().lower()
    pwd = '' if password is None else str(password).lower()
    if len(uname) >= USERNAME_MIN_LENGTH and uname in pwd:
        raise serializers.ValidationError({
            field_name: 'Password cannot contain your username.'
        })


def validate_password_strength(password, *, username=None, field_name='password'):
    """
    Enforces >= 8 characters including uppercase, lowercase, number, and special character,
    plus NIST username-containment check when username is provided.
    """
    pwd = '' if password is None else str(password)
    if len(pwd) < PASSWORD_MIN_LENGTH:
        raise serializers.ValidationError({
            field_name: f'Password must be at least {PASSWORD_MIN_LENGTH} characters long.'
        })
    if not any(ch.isupper() for ch in pwd):
        raise serializers.ValidationError({
            field_name: 'Password must include at least one uppercase letter.'
        })
    if not any(ch.islower() for ch in pwd):
        raise serializers.ValidationError({
            field_name: 'Password must include at least one lowercase letter.'
        })
    if not any(ch.isdigit() for ch in pwd):
        raise serializers.ValidationError({
            field_name: 'Password must include at least one number.'
        })
    if not any((not ch.isalnum()) and (not ch.isspace()) for ch in pwd):
        raise serializers.ValidationError({
            field_name: 'Password must include at least one special character (e.g., !@#$%&*).'
        })
    if username:
        validate_password_not_username(username, pwd, field_name=field_name)


def sub_years(ref_date: datetime.date, years: int) -> datetime.date:
    try:
        return ref_date.replace(year=ref_date.year - years)
    except ValueError:
        return ref_date.replace(year=ref_date.year - years, day=28)


def compute_age_years_on_date(birth_date, ref_date=None):
    bdate = _coerce_date(birth_date)
    if not bdate:
        return None
    today = ref_date or timezone.localdate()
    return today.year - bdate.year - ((today.month, today.day) < (bdate.month, bdate.day))


def validate_non_future_birth_date(birth_date, *, field_name='birth_date'):
    bdate = _coerce_date(birth_date)
    if not bdate:
        return None
    if bdate > timezone.localdate():
        raise serializers.ValidationError({field_name: 'Birth date cannot be in the future.'})
    return bdate


def validate_portal_adult_birth_date(birth_date, *, field_name='birth_date'):
    bdate = validate_non_future_birth_date(birth_date, field_name=field_name)
    if not bdate:
        return None
    age = compute_age_years_on_date(bdate)
    if age is not None and age < MIN_PORTAL_ACCOUNT_AGE_YEARS:
        raise serializers.ValidationError({
            field_name: (
                f'Portal account holders must be at least {MIN_PORTAL_ACCOUNT_AGE_YEARS} years old. '
                'Minors must be registered by their verified Household Head under My Household.'
            )
        })
    return bdate


_UNDER15_ALLOWED_OCCUPATIONS = frozenset({'', 'none', 'n/a', 'na', 'student', 'minor', 'dependent', 'minor/dependent'})


def validate_age_constrained_resident_fields(
    *,
    birth_date,
    is_registered_voter=False,
    employment_status=None,
    occupation=None,
    civil_status=None,
    contact_number=None,
    require_adult_phone=False,
    enforce_phone_if_present=True,
):
    """
    Applies consistent age-based guards on resident census & household member payloads:
    - Under 18: cannot be registered voter; civil_status must be Single (if provided); contact_number optional.
    - Under 15: cannot be Employed or Unemployed; occupation must be blank or Student/Minor.
    - 18+: requires contact_number when require_adult_phone=True.
    """
    bdate = validate_non_future_birth_date(birth_date)
    age = compute_age_years_on_date(bdate) if bdate else None

    if age is not None:
        if age < MIN_VOTER_AGE_YEARS:
            if bool(is_registered_voter):
                raise serializers.ValidationError({
                    'is_registered_voter': f'Residents under {MIN_VOTER_AGE_YEARS} years old cannot be registered voters.'
                })
            clean_civil = normalize_whitespace(civil_status or '').lower()
            if clean_civil and clean_civil != 'single':
                raise serializers.ValidationError({
                    'civil_status': f'Residents under {MIN_VOTER_AGE_YEARS} years old must have Civil Status set to Single.'
                })

        if age < MIN_LABOR_FORCE_AGE_YEARS:
            clean_emp = normalize_whitespace(employment_status or '')
            if clean_emp in ('Employed', 'Unemployed'):
                raise serializers.ValidationError({
                    'employment_status': f'Residents under {MIN_LABOR_FORCE_AGE_YEARS} years old cannot be marked as Employed or Unemployed.'
                })
            clean_occ = normalize_whitespace(occupation or '').lower()
            if clean_occ not in _UNDER15_ALLOWED_OCCUPATIONS:
                raise serializers.ValidationError({
                    'occupation': f'Residents under {MIN_LABOR_FORCE_AGE_YEARS} years old may only list Student or leave Occupation blank.'
                })

    if enforce_phone_if_present:
        must_require_phone = bool(require_adult_phone and (age is None or age >= MIN_VOTER_AGE_YEARS))
        cleaned_phone = normalize_whitespace(contact_number or '')
        if must_require_phone or cleaned_phone:
            return validate_contact_number(
                contact_number,
                required=must_require_phone,
                field_name='contact_number',
            )
    return normalize_whitespace(contact_number or '')


def build_vulnerable_resident_q(ref_date=None):
    """
    Unified Vulnerable definition shared across Dashboard, RBI Form C, and Demographics AI:
    Minors (< 18) OR Seniors (60+ / is_senior_citizen) OR any of the 7 Barangay welfare flags.
    """
    today = ref_date or timezone.localdate()
    cutoff_18 = sub_years(today, 18)
    cutoff_60 = sub_years(today, 60)
    return (
        Q(birth_date__gt=cutoff_18)
        | Q(birth_date__lte=cutoff_60)
        | Q(is_senior_citizen=True)
        | Q(is_pwd=True)
        | Q(is_4ps_beneficiary=True)
        | Q(is_solo_parent=True)
        | Q(is_indigenous=True)
        | Q(is_ofw=True)
        | Q(occupation__icontains='ofw')
        | Q(occupation__icontains='overseas')
        | Q(is_out_of_school=True)
    )


def is_resident_vulnerable_dict(row, ref_date=None):
    """Python-level parity check for unified Vulnerable membership on pre-fetched Resident dicts."""
    years = compute_age_years_on_date(row.get('birth_date'), ref_date=ref_date)
    occ = str(row.get('occupation') or '').strip().lower()
    is_ofw_eff = bool(row.get('is_ofw')) or ('ofw' in occ) or ('overseas' in occ)
    return bool(
        (years is not None and (years < 18 or years >= 60))
        or row.get('is_senior_citizen')
        or row.get('is_pwd')
        or row.get('is_4ps_beneficiary')
        or row.get('is_solo_parent')
        or row.get('is_indigenous')
        or is_ofw_eff
        or row.get('is_out_of_school')
    )


def validate_announcement_attachment(uploaded_file, *, field_name='attachment'):
    """
    Restricts announcement attachments to approved image/video types with strict size caps
    and magic-byte file signature checks.
    """
    if not uploaded_file:
        return None
    ext = os.path.splitext(uploaded_file.name or '')[1].lower()
    if ext not in ALLOWED_ANNOUNCEMENT_EXTENSIONS:
        raise serializers.ValidationError({
            field_name: (
                'Unsupported media format. Only JPG, JPEG, PNG, WEBP, GIF images (max 10 MB) '
                'and MP4 or WEBM videos (max 25 MB) are allowed.'
            )
        })

    is_video = ext in ALLOWED_ANNOUNCEMENT_VIDEO_EXTENSIONS
    max_bytes = MAX_ANNOUNCEMENT_VIDEO_BYTES if is_video else MAX_ANNOUNCEMENT_IMAGE_BYTES
    max_mb_label = '25 MB' if is_video else '10 MB'
    if (uploaded_file.size or 0) <= 0:
        raise serializers.ValidationError({field_name: 'Uploaded media file is empty.'})
    if uploaded_file.size > max_bytes:
        raise serializers.ValidationError({
            field_name: f'Attachment exceeds the {max_mb_label} maximum file size limit.'
        })

    try:
        uploaded_file.seek(0)
        head = uploaded_file.read(64)
        uploaded_file.seek(0)
    except Exception:
        raise serializers.ValidationError({field_name: 'Unable to read the uploaded media file.'})

    if ext in ('.jpg', '.jpeg') and not head.startswith(b'\xff\xd8\xff'):
        raise serializers.ValidationError({field_name: 'Invalid JPEG image file signature.'})
    if ext == '.png' and not head.startswith(b'\x89PNG\r\n\x1a\n'):
        raise serializers.ValidationError({field_name: 'Invalid PNG image file signature.'})
    if ext == '.gif' and not (head.startswith(b'GIF87a') or head.startswith(b'GIF89a')):
        raise serializers.ValidationError({field_name: 'Invalid GIF image file signature.'})
    if ext == '.webp' and not (len(head) >= 12 and head[:4] == b'RIFF' and head[8:12] == b'WEBP'):
        raise serializers.ValidationError({field_name: 'Invalid WEBP image file signature.'})
    if ext == '.mp4' and not (len(head) >= 8 and head[4:8] == b'ftyp'):
        raise serializers.ValidationError({field_name: 'Invalid MP4 video file signature.'})
    if ext == '.webm' and not head.startswith(b'\x1a\x45\xdf\xa3'):
        raise serializers.ValidationError({field_name: 'Invalid WEBM video file signature.'})

    return uploaded_file


# --- Announcement Auto-Archive Lifecycle Helpers ---

def archive_announcement_as_system(announcement, archived_at, reason):
    """Archives an Announcement under System attribution without blaming viewing users in history."""
    announcement.archived_at = archived_at
    announcement._history_user = None
    announcement._change_reason = str(reason)[:100]
    announcement.save(update_fields=['archived_at'])


def archive_due_announcements(reference_now=None, *, skip_locked=False):
    """
    Auto-archives active announcements when either:
    1. A linked Calendar Event schedule has ended (linked_event.end_time <= now), keeping the Event intact.
    2. A cancelled announcement reaches its auto_archive_at deadline.
    """
    from .models import Announcement

    now = reference_now or timezone.now()
    due_q = Q(linked_event__isnull=False, linked_event__end_time__lte=now) | Q(
        cancelled_at__isnull=False,
        auto_archive_at__isnull=False,
        auto_archive_at__lte=now,
    )
    if not Announcement.objects.filter(archived_at__isnull=True).filter(due_q).exists():
        return 0

    with transaction.atomic():
        due_rows = list(
            Announcement.objects.select_related('linked_event')
            .select_for_update(of=('self',), skip_locked=skip_locked)
            .filter(archived_at__isnull=True)
            .filter(due_q)
            .order_by('id')
        )
        archived_count = 0
        for ann in due_rows:
            if ann.is_cancelled and ann.auto_archive_at and ann.auto_archive_at <= now:
                target_archived_at = ann.auto_archive_at
                reason = "Auto-archived after cancellation notice window elapsed"
            elif ann.linked_event_id and ann.linked_event and ann.linked_event.end_time <= now:
                target_archived_at = ann.linked_event.end_time
                reason = "Auto-archived after linked event schedule ended"
            else:
                target_archived_at = now
                reason = "Auto-archived announcement"

            archive_announcement_as_system(ann, target_archived_at, reason)
            archived_count += 1
        return archived_count


def _format_manila_dt(value):
    if not value:
        return ''
    return timezone.localtime(value).strftime('%B %d, %Y at %I:%M %p PHT')


def build_announcements_ai_context(reference_now=None, *, max_active=20, max_cancelled=5):
    """
    Formats active non-archived Announcements (including attached event schedules
    and active [CANCELLED] advisories) for strictly grounded AI Assistant answers.
    """
    from .models import Announcement

    now = reference_now or timezone.now()
    archive_due_announcements(reference_now=now)
    now_local = timezone.localtime(now)

    active_qs = list(
        Announcement.objects.filter(archived_at__isnull=True, cancelled_at__isnull=True)
        .select_related('linked_event')
        .prefetch_related('categories', 'tags')
    )
    cancelled_qs = list(
        Announcement.objects.filter(archived_at__isnull=True, cancelled_at__isnull=False)
        .prefetch_related('categories')
        .order_by('-cancelled_at', '-created_at', '-id')[:max_cancelled]
    )

    def _active_sort_key(ann):
        evt = ann.linked_event
        if evt is not None:
            tier = 0 if evt.end_time > now else 2
            start_ts = evt.start_time.timestamp() if evt.start_time else float('inf')
            return (tier, start_ts, 0 if ann.is_urgent else 1, -ann.created_at.timestamp(), -ann.id)
        return (1, 0.0, 0 if ann.is_urgent else 1, -ann.created_at.timestamp(), -ann.id)

    active_qs.sort(key=_active_sort_key)
    selected_active = active_qs[:max_active]

    header = f"Current Local Date/Time (Asia/Manila): {now_local.strftime('%A, %B %d, %Y at %I:%M %p PHT')}"
    if not selected_active and not cancelled_qs:
        return (
            f"{header}\n"
            "No active announcements or scheduled announcement events are currently posted on the Announcements page."
        )

    lines = [header]
    for ann in selected_active:
        evt = ann.linked_event
        badges = []
        if ann.is_urgent:
            badges.append('[URGENT]')
        if evt is not None:
            if evt.start_time <= now < evt.end_time:
                badges.append('[ONGOING EVENT]')
            elif now < evt.start_time:
                badges.append('[UPCOMING EVENT]')
            else:
                badges.append('[RECENTLY ENDED]')
        else:
            badges.append('[ACTIVE ANNOUNCEMENT]')

        cats = ', '.join(ann.category_names) or 'Announcement'
        tags = ', '.join(ann.tag_names)
        tag_part = f" | Tags: {tags}" if tags else ''
        content_clean = normalize_whitespace(ann.content)
        if len(content_clean) > 2000:
            content_clean = f"{content_clean[:1997]}..."

        entry_lines = [
            f"- {' '.join(badges)} Title: {normalize_whitespace(ann.title)}",
            f"  Categories: {cats}{tag_part} | Posted: {_format_manila_dt(ann.created_at)}",
        ]
        if evt is not None:
            entry_lines.append(
                f"  Event Schedule: Starts {_format_manila_dt(evt.start_time)} | Ends {_format_manila_dt(evt.end_time)} | Event Tag: {evt.get_tags_display()}"
            )
            evt_desc = normalize_whitespace(evt.description or '')
            if evt_desc and evt_desc != content_clean:
                entry_lines.append(f"  Event Note: {evt_desc[:400]}")
        entry_lines.append(f"  Announcement Content: {content_clean}")
        if ann.attachment:
            entry_lines.append(
                "  Attachment: A file or image is attached on the Announcements page (contents not text-extracted)."
            )
        lines.append('\n'.join(entry_lines))

    for ann in cancelled_qs:
        badges = ['[CANCELLED]']
        if ann.is_urgent:
            badges.append('[URGENT]')
        cats = ', '.join(ann.category_names) or 'Announcement'
        reason = normalize_whitespace(ann.cancellation_reason) or 'No reason specified.'
        content_clean = normalize_whitespace(ann.content)
        if len(content_clean) > 1000:
            content_clean = f"{content_clean[:997]}..."

        entry_lines = [
            f"- {' '.join(badges)} Title: {normalize_whitespace(ann.title)}",
            f"  Categories: {cats} | Posted: {_format_manila_dt(ann.created_at)} | Cancelled: {_format_manila_dt(ann.cancelled_at)}",
            f"  Cancellation Reason: {reason}",
        ]
        if ann.cancelled_event_start and ann.cancelled_event_end:
            entry_lines.append(
                f"  Original Cancelled Schedule (Removed from Calendar): {_format_manila_dt(ann.cancelled_event_start)} to {_format_manila_dt(ann.cancelled_event_end)}"
            )
        entry_lines.append(f"  Announcement Content: {content_clean}")
        lines.append('\n'.join(entry_lines))

    return '\n\n'.join(lines)


# --- Barangay Council Duplicate Prevention Helpers ---

CAPTAIN_CANONICAL_TITLES = frozenset({
    'punong barangay',
    'punong brgy',
    'barangay captain',
    'brgy captain',
    'captain',
    'barangay chairman',
    'brgy chairman',
    'kapitan',
    'barangay kapitan',
    'brgy kapitan',
})
CAPTAIN_QUALIFIER_WORDS = frozenset({
    'acting', 'deputy', 'vice', 'assistant', 'asst', 'former', 'oic', 'officer',
})
SECRETARY_QUALIFIER_WORDS = CAPTAIN_QUALIFIER_WORDS | {'sk', 'sangguniang', 'kabataan', 'youth'}
RESERVED_OFFICIAL_TAB_NAMES = frozenset({
    'all officials',
})
_CAPTAIN_HONORIFIC_RE = re.compile(r'^(?:honorable|hon)\s+')


def normalize_official_name_key(value):
    """Normalizes official names (NFC, case-folded, periods/commas and extra spaces collapsed)."""
    text = unicodedata.normalize('NFC', '' if value is None else str(value))
    text = re.sub(r'[.,]+', ' ', text)
    return normalize_compare(text)


def normalize_official_title_key(value):
    """Normalizes a single position phrase for comparison, stripping optional leading Hon./Honorable."""
    text = unicodedata.normalize('NFC', '' if value is None else str(value))
    text = re.sub(r'[.,\-]+', ' ', text)
    cleaned = normalize_compare(text)
    return _CAPTAIN_HONORIFIC_RE.sub('', cleaned).strip()


def is_captain_position_title(value):
    """
    Returns True for canonical Barangay Captain / Punong Barangay titles
    (including combined slash/parenthetical forms like 'Punong Barangay / Barangay Captain'),
    while permitting qualified roles like 'Acting Barangay Captain' or 'Deputy Captain'.
    """
    raw = unicodedata.normalize('NFC', '' if value is None else str(value))
    full_tokens = set(re.sub(r'[.,/\-()|]+', ' ', raw).lower().split())
    if not full_tokens or (full_tokens & CAPTAIN_QUALIFIER_WORDS):
        return False

    segments = [raw] + [seg for seg in re.split(r'[/|()]', raw) if seg and seg.strip()]
    return any(normalize_official_title_key(seg) in CAPTAIN_CANONICAL_TITLES for seg in segments)


def validate_official_tab_name_uniqueness(raw_name, exclude_pk=None):
    """Validates council tab names against blank input, reserved 'All Officials', and duplicates."""
    cleaned = normalize_whitespace(unicodedata.normalize('NFC', '' if raw_name is None else str(raw_name)))
    if not cleaned:
        raise serializers.ValidationError('Tab name cannot be empty.')

    target_key = cleaned.lower()
    if target_key in RESERVED_OFFICIAL_TAB_NAMES:
        raise serializers.ValidationError('"All Officials" is reserved for the master council view.')

    qs = OfficialTab.objects.all()
    if exclude_pk is not None:
        qs = qs.exclude(pk=exclude_pk)
    for existing_name in qs.values_list('name', flat=True):
        if normalize_compare(existing_name) == target_key:
            raise serializers.ValidationError(f'Council tab "{existing_name}" already exists.')
    return cleaned


def find_barangay_official_conflicts(
    *,
    name=None,
    check_name=False,
    check_primary_captain=False,
    committee_positions=(),
    exclude_pk=None,
):
    """
    Single-pass duplicate check across BarangayOfficial rows for normalized Full Name
    and singleton Barangay Captain / Punong Barangay role across primary & committee roles.
    """
    target_name_key = normalize_official_name_key(name) if check_name else ''
    wants_primary_captain = bool(check_primary_captain)
    captain_committee_tabs = [
        pos for pos in committee_positions if is_captain_position_title(pos)
    ]
    wants_captain_check = wants_primary_captain or bool(captain_committee_tabs)

    if not target_name_key and not wants_captain_check:
        return {}

    qs = BarangayOfficial.objects.prefetch_related('committee_memberships')
    if exclude_pk is not None:
        qs = qs.exclude(pk=exclude_pk)

    errors = {}
    for other in qs:
        if target_name_key and 'name' not in errors:
            if normalize_official_name_key(other.name) == target_name_key:
                errors['name'] = (
                    f'An official named "{other.name}" already exists. '
                    'Edit their existing record or use Committee Assignment to add tabs.'
                )

        if wants_captain_check and 'position' not in errors and 'committee_assignments' not in errors:
            holds_captain = is_captain_position_title(other.position) or any(
                is_captain_position_title(mem.position)
                for mem in other.committee_memberships.all()
            )
            if holds_captain:
                msg = (
                    f'Only one Barangay Captain / Punong Barangay is allowed '
                    f'({other.name} already holds this role).'
                )
                if wants_primary_captain:
                    errors['position'] = msg
                if captain_committee_tabs:
                    errors['committee_assignments'] = msg

        name_done = (not target_name_key) or ('name' in errors)
        captain_done = (
            (not wants_captain_check)
            or (
                (not wants_primary_captain or 'position' in errors)
                and (not captain_committee_tabs or 'committee_assignments' in errors)
            )
        )
        if name_done and captain_done:
            break

    return errors


def find_active_captain():
    """The captain is whoever holds that position in the officials list; no second copy is stored."""
    officials = BarangayOfficial.objects.filter(is_active=True).order_by('order', 'id')
    return next((o for o in officials if is_captain_position_title(o.position)), None)


def find_active_secretary():
    """The barangay secretary, never the SK or an assistant secretary."""
    officials = BarangayOfficial.objects.filter(is_active=True, position__icontains='Secretary').order_by('order', 'id')
    titles = [(set(re.sub(r'[^a-z]+', ' ', o.position.lower()).split()), o) for o in officials]
    titles = [(words, o) for words, o in titles if not words & SECRETARY_QUALIFIER_WORDS]
    return next((o for words, o in titles if words & {'barangay', 'brgy'}), titles[0][1] if titles else None)
