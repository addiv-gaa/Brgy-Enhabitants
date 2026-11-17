import datetime
import re
from django.db.models import Q
from rest_framework import serializers
from .models import Resident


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


PH_MOBILE_REGEX = re.compile(r'^09\d{9}$')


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


def validate_ph_mobile_number(value, *, required=False, field_name='contact_number'):
    """
    Validates strict 11-digit Philippine mobile numbers starting with '09' (09XXXXXXXXX).
    Returns the cleaned 11-digit string (or '' when optional and blank).
    """
    cleaned = normalize_whitespace(value)
    if not cleaned:
        if required:
            raise serializers.ValidationError({
                field_name: 'Please enter an 11-digit mobile number starting with 09 (e.g., 09171234567).'
            })
        return ''

    if not PH_MOBILE_REGEX.fullmatch(cleaned):
        raise serializers.ValidationError({
            field_name: 'Mobile number must be exactly 11 numeric digits starting with 09 (e.g., 09171234567).'
        })
    return cleaned
