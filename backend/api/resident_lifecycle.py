import datetime
import json
import os
from django.core.files.storage import default_storage
from django.db import transaction
from django.db.models import Prefetch
from django.utils import timezone
from rest_framework import serializers
from rest_framework.exceptions import NotFound, PermissionDenied

from .models import Alley, Household, Resident, ResidentAttachment
from .notification_service import (
    notify_admins_submission_received,
    notify_approval_result,
    notify_denial_result,
    notify_validation_result,
    resolve_resident_notification_recipient,
)
from .serializers import (
    HouseholdMemberSubmissionSerializer,
    ResidentProfileSerializer,
    build_household_details,
    serialize_resident_attachments,
)
from .validators import (
    apply_residency_promotion_if_eligible,
    compute_years_of_residency,
    find_duplicate_resident,
    format_household_id,
    format_resident_id,
    maybe_promote_migrant_type,
    natural_sort_key,
    normalize_employment_and_reason,
    normalize_whitespace,
    parse_residency_start_date,
    resolve_user_display_name,
    validate_age_constrained_resident_fields,
    validate_contact_number,
    validate_portal_adult_birth_date,
    validate_single_household_head,
)

MAX_ID_ATTACHMENTS = 5
MAX_ID_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MB
ALLOWED_IMAGE_EXTENSIONS = {'.jpg', '.jpeg', '.png', '.webp'}
ALLOWED_ATTACHMENT_EXTENSIONS = ALLOWED_IMAGE_EXTENSIONS | {'.pdf'}

IDENTITY_UPDATE_FIELDS = (
    'first_name',
    'middle_name',
    'last_name',
    'suffix',
    'birth_date',
    'sex',
)

UPDATABLE_CLAIM_AND_PROFILE_FIELDS = (
    'inhabitant_type',
    'residency_start_date',
    'birth_place',
    'civil_status',
    'citizenship',
    'is_registered_voter',
    'contact_number',
    'email_address',
    'occupation',
    'employment_status',
    'not_in_labor_force_reason',
    'highest_education',
    'mothers_first_name',
    'mothers_middle_name',
    'mothers_last_name',
    'purok',
    'relationship_to_head',
    'household_notes',
    'is_4ps_beneficiary',
    'is_senior_citizen',
    'is_pwd',
    'is_solo_parent',
    'is_indigenous',
    'is_ofw',
    'is_out_of_school',
)

ALL_PROFILE_UPDATE_FIELDS = UPDATABLE_CLAIM_AND_PROFILE_FIELDS + IDENTITY_UPDATE_FIELDS

BOOLEAN_FIELDS = {
    'is_registered_voter',
    'is_4ps_beneficiary',
    'is_senior_citizen',
    'is_pwd',
    'is_solo_parent',
    'is_indigenous',
    'is_ofw',
    'is_out_of_school',
}


def get_user_role(user):
    if not user or not user.is_authenticated:
        return ''
    try:
        return str(user.otp_profile.role).upper()
    except Exception:
        return 'RESIDENT'


def parse_bool(val, default=False):
    if val is None or val == '':
        return default
    if isinstance(val, bool):
        return val
    return str(val).strip().lower() in {'true', '1', 'yes', 'on'}


def parse_birth_date(raw_val):
    if not raw_val:
        return None
    if isinstance(raw_val, datetime.datetime):
        return raw_val.date()
    if isinstance(raw_val, datetime.date):
        return raw_val
    try:
        return datetime.datetime.strptime(str(raw_val).strip()[:10], '%Y-%m-%d').date()
    except ValueError:
        raise serializers.ValidationError({'birth_date': 'Birth date must be in YYYY-MM-DD format.'})


def compute_is_senior(birth_date_obj, explicit_flag=False):
    if not birth_date_obj:
        return bool(explicit_flag)
    today = datetime.date.today()
    age = today.year - birth_date_obj.year - ((today.month, today.day) < (birth_date_obj.month, birth_date_obj.day))
    return age >= 60 or bool(explicit_flag)


def normalize_uploaded_files(uploaded_files=None):
    if not uploaded_files:
        return []
    if isinstance(uploaded_files, (list, tuple)):
        return [f for f in uploaded_files if f]
    return [uploaded_files]


def parse_remove_attachment_ids(data) -> list[int]:
    if not data:
        return []
    if hasattr(data, 'getlist'):
        raw_items = data.getlist('remove_attachment_ids')
    else:
        raw_val = data.get('remove_attachment_ids')
        raw_items = raw_val if isinstance(raw_val, list) else ([raw_val] if raw_val not in (None, '') else [])

    parsed_ids = []
    for item in raw_items:
        if item in (None, ''):
            continue
        if isinstance(item, int):
            parsed_ids.append(item)
            continue
        s = str(item).strip()
        if s.startswith('['):
            try:
                loaded = json.loads(s)
                if isinstance(loaded, list):
                    for sub in loaded:
                        if str(sub).strip().isdigit():
                            parsed_ids.append(int(str(sub).strip()))
                continue
            except (ValueError, TypeError):
                pass
        for part in s.split(','):
            part = part.strip()
            if part.isdigit():
                parsed_ids.append(int(part))
    return sorted(set(parsed_ids))


def validate_uploaded_id_files(files_list, existing_count=0):
    files = normalize_uploaded_files(files_list)
    if not files:
        return
    if existing_count + len(files) > MAX_ID_ATTACHMENTS:
        raise serializers.ValidationError({
            'id_picture': f'You can upload at most {MAX_ID_ATTACHMENTS} supporting ID or document files.'
        })

    for uploaded_file in files:
        ext = os.path.splitext(uploaded_file.name or '')[1].lower()
        if ext not in ALLOWED_ATTACHMENT_EXTENSIONS:
            raise serializers.ValidationError({
                'id_picture': 'Unsupported file type. Please upload JPG, JPEG, PNG, WEBP, or PDF files.'
            })
        if uploaded_file.size > MAX_ID_IMAGE_BYTES:
            raise serializers.ValidationError({
                'id_picture': 'Each uploaded file must be 10 MB or smaller.'
            })

        try:
            uploaded_file.seek(0)
            raw_bytes = uploaded_file.read()
            uploaded_file.seek(0)
        except Exception:
            raise serializers.ValidationError({'id_picture': 'Unable to read uploaded attachment file.'})

        if ext == '.pdf':
            if b'%PDF-' not in raw_bytes[:32]:
                raise serializers.ValidationError({
                    'id_picture': f'Invalid PDF file signature for "{uploaded_file.name}". Please upload a valid PDF document.'
                })
        elif ext == '.png':
            if not raw_bytes.startswith(b'\x89PNG\r\n\x1a\n'):
                raise serializers.ValidationError({
                    'id_picture': f'Invalid PNG file signature for "{uploaded_file.name}". Please upload a valid PNG image.'
                })
        elif ext in ('.jpg', '.jpeg'):
            if not raw_bytes.startswith(b'\xff\xd8\xff'):
                raise serializers.ValidationError({
                    'id_picture': f'Invalid JPEG file signature for "{uploaded_file.name}". Please upload a valid JPG/JPEG image.'
                })
        elif ext == '.webp':
            if not (len(raw_bytes) >= 12 and raw_bytes[:4] == b'RIFF' and raw_bytes[8:12] == b'WEBP'):
                raise serializers.ValidationError({
                    'id_picture': f'Invalid WEBP file signature for "{uploaded_file.name}". Please upload a valid WEBP image.'
                })


def _is_image_filename(name: str, mime_type: str = '') -> bool:
    ext = os.path.splitext(name or '')[1].lower()
    if ext in ALLOWED_IMAGE_EXTENSIONS:
        return True
    return (mime_type or '').lower().startswith('image/') and ext != '.pdf'


def _create_resident_attachments(resident, files_list, *, scope: str, uploaded_by=None):
    created = []
    for f in normalize_uploaded_files(files_list):
        att = ResidentAttachment.objects.create(
            resident=resident,
            file=f,
            original_name=(f.name or '')[:255],
            mime_type=(getattr(f, 'content_type', '') or '')[:100],
            file_size=int(getattr(f, 'size', 0) or 0),
            scope=scope,
            uploaded_by=uploaded_by,
        )
        created.append(att)
    return created


def _materialize_legacy_attachment_if_needed(resident, *, scope: str):
    legacy_field = resident.id_picture if scope == 'APPROVED' else resident.pending_id_picture
    if not legacy_field or not getattr(legacy_field, 'name', ''):
        return None
    existing = resident.attachments.filter(scope=scope).first()
    if existing:
        return existing
    name = legacy_field.name
    is_pdf = name.lower().endswith('.pdf')
    return ResidentAttachment.objects.create(
        resident=resident,
        file=name,
        original_name=os.path.basename(name)[:255],
        mime_type='application/pdf' if is_pdf else 'image/png',
        file_size=0,
        scope=scope,
    )


def _sync_primary_legacy_id_field(resident, *, scope: str):
    scoped_rows = list(resident.attachments.filter(scope=scope).order_by('id'))
    first_img = next((r for r in scoped_rows if _is_image_filename(r.file.name, r.mime_type)), None)
    if scope == 'APPROVED':
        resident.id_picture = first_img.file.name if first_img else None
    else:
        resident.pending_id_picture = first_img.file.name if first_img else None


def validate_uploaded_id_image(uploaded_file):
    validate_uploaded_id_files([uploaded_file] if uploaded_file else [])


def _extract_household(raw_household):
    if raw_household in (None, '', 'null', 'undefined'):
        return None
    try:
        hh_id = int(raw_household)
    except (TypeError, ValueError):
        raise serializers.ValidationError({'household': 'Invalid household identifier.'})
    hh = Household.objects.filter(pk=hh_id).first()
    if not hh:
        raise serializers.ValidationError({'household': f'Household ID {hh_id} does not exist.'})
    return hh


def _available_alleys_list():
    alleys = sorted(
        Alley.objects.filter(is_active=True),
        key=lambda a: (natural_sort_key(a.name), a.id),
    )
    return [a.name for a in alleys]


def _available_households_list(*, include_member_count=True):
    households_qs = Household.objects.prefetch_related(
        Prefetch(
            'residents',
            queryset=Resident.objects.filter(
                is_approved=True,
            ).only('id', 'household_id', 'purok'),
            to_attr='approved_residents_list',
        )
    ).all()

    results = []
    for hh in households_qs:
        residents = getattr(hh, 'approved_residents_list', [])
        explicit_purok = normalize_whitespace(getattr(hh, 'purok', ''))
        resident_alleys = [
            normalize_whitespace(r.purok)
            for r in residents
            if normalize_whitespace(r.purok) and normalize_whitespace(r.purok).lower() != 'unassigned'
        ]
        alley_set = set(resident_alleys)
        if explicit_purok and explicit_purok.lower() != 'unassigned':
            alley_set.add(explicit_purok)
        unique_alleys = sorted(alley_set, key=natural_sort_key)
        primary_alley = explicit_purok or (unique_alleys[0] if len(unique_alleys) == 1 else '')
        item = {
            'id': hh.id,
            'formatted_id': format_household_id(hh.id),
            'address': hh.address,
            'purok': explicit_purok,
            'primary_alley': primary_alley,
            'alleys': unique_alleys,
            'alley_summary': ', '.join(unique_alleys),
        }
        if include_member_count:
            item['member_count'] = len(residents)
        results.append(item)

    results.sort(
        key=lambda item: (
            natural_sort_key(item['address']),
            natural_sort_key(item['formatted_id']),
            item['id'],
        )
    )
    return results


def build_user_profile_payload(user):
    """
    Constructs a privacy-safe /api/user/profile/ payload for the logged-in user.
    Pending claimers only see their own submitted pending_updates and claim status —
    never the unlinked census resident's stored PII or household members until approved.
    """
    linked_res = Resident.objects.select_related(
        'household',
        'validated_by__otp_profile', 'validated_by__resident_profile',
        'approved_by__otp_profile', 'approved_by__resident_profile',
    ).prefetch_related(
        'attachments',
        'household__residents__attachments',
        'household__residents__update_requested_by__otp_profile',
        'household__residents__update_requested_by__resident_profile',
    ).filter(user=user).first()
    pending_claim = None if linked_res else Resident.objects.select_related(
        'validated_by__otp_profile', 'validated_by__resident_profile',
        'approved_by__otp_profile', 'approved_by__resident_profile',
    ).prefetch_related('attachments').filter(pending_user=user).first()

    is_verified_viewer = bool(linked_res and linked_res.is_approved)
    households = _available_households_list(include_member_count=is_verified_viewer)
    alleys = _available_alleys_list()

    if linked_res:
        data = ResidentProfileSerializer(linked_res).data
        if linked_res.is_approved:
            approval_status = 'APPROVED'
        elif linked_res.request_status in ('PENDING_VALIDATION', 'PENDING_APPROVAL', 'REJECTED'):
            approval_status = linked_res.request_status
        else:
            approval_status = 'PENDING_VALIDATION'

        data['approval_status'] = approval_status
        data['is_verified_resident'] = bool(linked_res.is_approved)
        data['link_mode'] = 'LINKED'
        # For an in-flight/rejected UPDATE, stepper validator applies only after re-validation
        if linked_res.approval_type == 'UPDATE' and linked_res.request_status in ('PENDING_VALIDATION', 'REJECTED'):
            data['request_validated_by_username'] = None
            data['request_validated_by_display_name'] = None
        elif linked_res.approval_type == 'UPDATE' and linked_res.request_status == 'PENDING_APPROVAL':
            data['request_validated_by_username'] = linked_res.validated_by.username if linked_res.validated_by else None
            data['request_validated_by_display_name'] = resolve_user_display_name(linked_res.validated_by) if linked_res.validated_by else None
        else:
            data['request_validated_by_username'] = data.get('validated_by_username')
            data['request_validated_by_display_name'] = data.get('validated_by_display_name')
        data['available_households'] = households
        data['available_alleys'] = alleys
        if linked_res.is_approved:
            head_submissions = Resident.objects.filter(
                submitted_by=user,
                user__isnull=True,
                is_approved=False,
                approval_type='NEW',
            ).select_related(
                'validated_by__otp_profile', 'validated_by__resident_profile',
                'approved_by__otp_profile', 'approved_by__resident_profile',
            ).prefetch_related('attachments').order_by('-updated_at', '-id')
            if linked_res.relationship_to_head == 'Head' or head_submissions.exists():
                data['household_member_submissions'] = HouseholdMemberSubmissionSerializer(
                    head_submissions,
                    many=True,
                ).data
        return data

    if pending_claim:
        updates = pending_claim.pending_updates or {}
        pending_atts = serialize_resident_attachments(pending_claim, scope='PENDING')
        pending_img_url = (
            pending_claim.pending_id_picture.url
            if pending_claim.pending_id_picture
            else (pending_atts[0]['url'] if pending_atts else None)
        )
        status_val = (
            pending_claim.request_status
            if pending_claim.request_status in ('PENDING_VALIDATION', 'PENDING_APPROVAL', 'REJECTED')
            else 'PENDING_VALIDATION'
        )
        return {
            'id': pending_claim.id,
            'formatted_id': format_resident_id(pending_claim.id),
            'approval_status': status_val,
            'is_verified_resident': False,
            'is_approved': False,
            'is_validated': pending_claim.is_validated,
            'request_status': pending_claim.request_status,
            'approval_type': 'CLAIM',
            'link_mode': 'CLAIM',
            'validated_by_username': (
                pending_claim.validated_by.username
                if pending_claim.request_status == 'PENDING_APPROVAL' and pending_claim.validated_by
                else None
            ),
            'validated_by_display_name': (
                resolve_user_display_name(pending_claim.validated_by)
                if pending_claim.request_status == 'PENDING_APPROVAL' and pending_claim.validated_by
                else None
            ),
            'request_validated_by_username': (
                pending_claim.validated_by.username
                if pending_claim.request_status == 'PENDING_APPROVAL' and pending_claim.validated_by
                else None
            ),
            'request_validated_by_display_name': (
                resolve_user_display_name(pending_claim.validated_by)
                if pending_claim.request_status == 'PENDING_APPROVAL' and pending_claim.validated_by
                else None
            ),
            'approved_by_username': None,
            'approved_by_display_name': None,
            'rejection_reason': pending_claim.rejection_reason,
            'pending_updates': updates,
            'pending_id_picture': pending_img_url,
            'id_picture': pending_img_url,
            'attachments': [],
            'pending_attachments': pending_atts,
            'household_details': None,
            'available_households': households,
            'available_alleys': alleys,
            # Echo back only what the claiming user themselves submitted
            'first_name': updates.get('first_name', ''),
            'middle_name': updates.get('middle_name', ''),
            'last_name': updates.get('last_name', ''),
            'suffix': updates.get('suffix', ''),
            'birth_date': updates.get('birth_date', ''),
            'birth_place': updates.get('birth_place', ''),
            'sex': updates.get('sex', 'Male'),
            'civil_status': updates.get('civil_status', 'Single'),
            'citizenship': updates.get('citizenship', 'Filipino'),
            'inhabitant_type': updates.get('inhabitant_type', 'NON-MIGRANT'),
            'residency_start_date': updates.get('residency_start_date', ''),
            'years_of_residency': compute_years_of_residency(updates.get('residency_start_date')),
            'is_registered_voter': updates.get('is_registered_voter', False),
            'contact_number': updates.get('contact_number', ''),
            'email_address': updates.get('email_address', ''),
            'purok': updates.get('purok', ''),
            'occupation': updates.get('occupation', ''),
            'employment_status': updates.get('employment_status', 'Not in Labor Force'),
            'not_in_labor_force_reason': updates.get('not_in_labor_force_reason', ''),
            'highest_education': updates.get('highest_education', ''),
            'mothers_first_name': updates.get('mothers_first_name', ''),
            'mothers_middle_name': updates.get('mothers_middle_name', ''),
            'mothers_last_name': updates.get('mothers_last_name', ''),
            'household': updates.get('household'),
            'relationship_to_head': updates.get('relationship_to_head', 'Other'),
            'household_notes': updates.get('household_notes', ''),
            'is_4ps_beneficiary': updates.get('is_4ps_beneficiary', False),
            'is_senior_citizen': updates.get('is_senior_citizen', False),
            'is_pwd': updates.get('is_pwd', False),
            'is_solo_parent': updates.get('is_solo_parent', False),
            'is_indigenous': updates.get('is_indigenous', False),
            'is_ofw': updates.get('is_ofw', False),
            'is_out_of_school': updates.get('is_out_of_school', False),
        }

    return {
        'approval_status': 'UNLINKED',
        'is_verified_resident': False,
        'request_status': 'NONE',
        'approval_type': 'NONE',
        'link_mode': None,
        'available_households': households,
        'available_alleys': alleys,
    }


HOUSEHOLD_MEMBER_RELATIONSHIP_MAP = {
    'spouse': 'Spouse',
    'child': 'Child',
    'parent': 'Parent',
    'sibling': 'Sibling',
    'other': 'Other',
}


def _schedule_file_delete(file_field_name):
    if file_field_name:
        transaction.on_commit(lambda name=file_field_name: default_storage.delete(name))


def _resolve_household_alley(head_res):
    hh_purok = normalize_whitespace(getattr(head_res.household, 'purok', ''))
    if hh_purok.lower() == 'unassigned':
        hh_purok = ''
    head_purok = normalize_whitespace(head_res.purok)
    if head_purok.lower() == 'unassigned':
        head_purok = ''
    return hh_purok or head_purok or 'Unassigned'


def _require_verified_household_head(user):
    head_res = Resident.objects.select_related('household').filter(user=user).first()
    if not head_res or not head_res.is_approved or head_res.relationship_to_head != 'Head':
        raise PermissionDenied('Only verified Heads of Household can manage household member submissions.')
    if head_res.household_id is None:
        raise serializers.ValidationError({
            'error': 'Your verified Head of Household profile must be linked to a mapped Household before adding household members.'
        })
    return head_res


def _validate_household_member_input(data):
    first_name = normalize_whitespace(data.get('first_name'))
    last_name = normalize_whitespace(data.get('last_name'))
    birth_date_obj = parse_birth_date(data.get('birth_date'))
    if not first_name or not last_name or not birth_date_obj:
        raise serializers.ValidationError({
            'error': 'First Name, Last Name, and Birth Date are required.'
        })
    if birth_date_obj > datetime.date.today():
        raise serializers.ValidationError({'birth_date': 'Birth date cannot be in the future.'})

    sex_val = normalize_whitespace(data.get('sex') or 'Male').capitalize()
    if sex_val not in ('Male', 'Female'):
        raise serializers.ValidationError({'sex': 'Sex must be Male or Female.'})

    raw_rel = normalize_whitespace(data.get('relationship_to_head'))
    if not raw_rel:
        raise serializers.ValidationError({
            'relationship_to_head': 'Relationship to Head of Household is required.'
        })
    if raw_rel.lower() == 'head':
        raise serializers.ValidationError({
            'relationship_to_head': 'Added household members cannot be assigned as Head of Household.'
        })
    canonical_rel = HOUSEHOLD_MEMBER_RELATIONSHIP_MAP.get(raw_rel.lower())
    if not canonical_rel:
        raise serializers.ValidationError({
            'relationship_to_head': 'Relationship must be one of: Spouse, Child, Parent, Sibling, or Other.'
        })

    return first_name, last_name, birth_date_obj, sex_val, canonical_rel


def _raise_household_member_duplicate_error(match, user, head_res):
    res_code = format_resident_id(match.id)
    full_name = f"{match.first_name} {match.last_name}".strip()

    if match.is_approved:
        if match.household_id == head_res.household_id:
            raise serializers.ValidationError({
                'error': f"{full_name} ({res_code}) is already registered in your household."
            })
        raise serializers.ValidationError({
            'error': (
                f"Duplicate record detected: {full_name} ({res_code}) already exists in the barangay census. "
                f"Please coordinate with Barangay Staff if they belong to your household."
            )
        })

    if match.request_status == 'REJECTED':
        if match.submitted_by_id == user.id and match.approval_type == 'NEW' and match.user_id is None:
            raise serializers.ValidationError({
                'error': (
                    f"{full_name} ({res_code}) already has a returned submission under your account. "
                    f"Use Edit & Resubmit or Withdraw on that draft instead of creating a duplicate."
                )
            })
        raise serializers.ValidationError({
            'error': (
                f"Duplicate record detected: {full_name} ({res_code}) has an unapproved submission on record. "
                f"Please coordinate with Barangay Staff."
            )
        })

    if match.household_id == head_res.household_id:
        raise serializers.ValidationError({
            'error': f"{full_name} ({res_code}) already has a pending verification submission under your household."
        })
    raise serializers.ValidationError({
        'error': (
            f"Duplicate record detected: {full_name} ({res_code}) already has a pending submission awaiting verification. "
            f"Please coordinate with Barangay Staff."
        )
    })


def _collect_submission_fields(
    data,
    birth_date_obj,
    *,
    fallback_email='',
    require_phone=True,
    forced_household=None,
    forced_purok=None,
    forced_sex=None,
    forced_relationship=None,
):
    household = forced_household if forced_household is not None else _extract_household(data.get('household'))
    relationship_to_head = (
        forced_relationship
        if forced_relationship is not None
        else (normalize_whitespace(data.get('relationship_to_head') or 'Other') or 'Other')
    )
    sex_val = (
        forced_sex
        if forced_sex is not None
        else (normalize_whitespace(data.get('sex') or 'Male').capitalize() or 'Male')
    )
    purok_val = forced_purok if forced_purok is not None else normalize_whitespace(data.get('purok'))
    is_senior = compute_is_senior(birth_date_obj, parse_bool(data.get('is_senior_citizen')))
    emp_status, nilf_reason, occ_val = normalize_employment_and_reason(
        data.get('employment_status') or 'Not in Labor Force',
        data.get('not_in_labor_force_reason'),
        data.get('occupation'),
    )
    residency_start_obj = parse_residency_start_date(
        data.get('residency_start_date'),
        birth_date=birth_date_obj,
    )
    inhabitant_type_val, _ = maybe_promote_migrant_type(data.get('inhabitant_type') or 'NON-MIGRANT', None)
    civil_status_val = normalize_whitespace(data.get('civil_status') or 'Single') or 'Single'
    is_voter_val = parse_bool(data.get('is_registered_voter'))
    validated_phone = validate_age_constrained_resident_fields(
        birth_date=birth_date_obj,
        is_registered_voter=is_voter_val,
        employment_status=emp_status,
        occupation=occ_val,
        civil_status=civil_status_val,
        contact_number=data.get('contact_number'),
        require_adult_phone=True,
        enforce_phone_if_present=True,
    )
    if require_phone and not validated_phone:
        validated_phone = validate_contact_number(data.get('contact_number'), required=True, field_name='contact_number')

    return {
        'inhabitant_type': inhabitant_type_val,
        'residency_start_date': residency_start_obj.strftime('%Y-%m-%d') if residency_start_obj else None,
        'first_name': normalize_whitespace(data.get('first_name')),
        'middle_name': normalize_whitespace(data.get('middle_name')),
        'last_name': normalize_whitespace(data.get('last_name')),
        'suffix': normalize_whitespace(data.get('suffix')),
        'birth_date': birth_date_obj.strftime('%Y-%m-%d') if birth_date_obj else None,
        'birth_place': normalize_whitespace(data.get('birth_place')),
        'civil_status': civil_status_val,
        'citizenship': normalize_whitespace(data.get('citizenship') or 'Filipino') or 'Filipino',
        'sex': sex_val,
        'is_registered_voter': is_voter_val,
        'contact_number': validated_phone,
        'email_address': normalize_whitespace(data.get('email_address') or fallback_email),
        'purok': purok_val,
        'employment_status': emp_status,
        'not_in_labor_force_reason': nilf_reason,
        'occupation': occ_val,
        'highest_education': normalize_whitespace(data.get('highest_education')),
        'mothers_first_name': normalize_whitespace(data.get('mothers_first_name')),
        'mothers_middle_name': normalize_whitespace(data.get('mothers_middle_name')),
        'mothers_last_name': normalize_whitespace(data.get('mothers_last_name')),
        'household': household.id if household else None,
        'relationship_to_head': relationship_to_head,
        'household_notes': normalize_whitespace(data.get('household_notes')),
        'is_4ps_beneficiary': parse_bool(data.get('is_4ps_beneficiary')),
        'is_senior_citizen': is_senior,
        'is_pwd': parse_bool(data.get('is_pwd')),
        'is_solo_parent': parse_bool(data.get('is_solo_parent')),
        'is_indigenous': parse_bool(data.get('is_indigenous')),
        'is_ofw': parse_bool(data.get('is_ofw')),
        'is_out_of_school': parse_bool(data.get('is_out_of_school')),
    }


def _clear_claim_state(resident):
    resident.attachments.filter(scope='PENDING').delete()
    resident.pending_user = None
    resident.pending_updates = {}
    resident.pending_id_picture = None
    resident.request_status = 'NONE'
    resident.approval_type = 'NONE'
    resident.rejection_reason = None
    resident._change_reason = "Claim request cleared"
    resident.save()


@transaction.atomic
def submit_resident_profile(user, data, uploaded_file=None, uploaded_files=None):
    """
    Handles Resident self-registration (NEW), pre-existing census account claim (CLAIM),
    and resubmission of previously rejected submissions into the Admin Validation Queue.
    """
    files = normalize_uploaded_files(uploaded_files if uploaded_files is not None else uploaded_file)
    remove_ids = parse_remove_attachment_ids(data)
    clear_legacy = parse_bool(data.get('clear_id_picture'))

    existing_linked = Resident.objects.filter(user=user).first()
    existing_claim = Resident.objects.filter(pending_user=user).first()

    if existing_linked and existing_linked.is_approved:
        raise serializers.ValidationError({
            'error': f'Your account is already verified and linked to {format_resident_id(existing_linked.id)}.'
        })

    if existing_linked and existing_linked.request_status in ('PENDING_VALIDATION', 'PENDING_APPROVAL'):
        raise serializers.ValidationError({
            'error': 'Your resident registration is currently under review and cannot be resubmitted.'
        })

    if existing_claim and existing_claim.request_status in ('PENDING_VALIDATION', 'PENDING_APPROVAL'):
        raise serializers.ValidationError({
            'error': f'Your account claim for {format_resident_id(existing_claim.id)} is currently under review.'
        })

    first_name = normalize_whitespace(data.get('first_name'))
    last_name = normalize_whitespace(data.get('last_name'))
    purok = normalize_whitespace(data.get('purok'))
    birth_date_obj = parse_birth_date(data.get('birth_date'))

    if not first_name or not last_name or not birth_date_obj or not purok:
        raise serializers.ValidationError({
            'error': 'First Name, Last Name, Birth Date, and Alley are required.'
        })

    validate_portal_adult_birth_date(birth_date_obj, field_name='birth_date')

    fields = _collect_submission_fields(
        data,
        birth_date_obj,
        fallback_email=user.email,
        require_phone=True,
    )
    household_id = fields['household']
    exclude_pk = existing_linked.pk if existing_linked else None

    match = find_duplicate_resident(
        first_name=fields['first_name'],
        middle_name=fields['middle_name'],
        last_name=fields['last_name'],
        suffix=fields['suffix'],
        birth_date=birth_date_obj,
        exclude_pk=exclude_pk,
    )

    validate_single_household_head(
        household_id,
        fields['relationship_to_head'],
        exclude_pk=match.pk if match else exclude_pk,
    )

    if match:
        if match.user_id and match.user_id != user.id:
            raise serializers.ValidationError({
                'error': (
                    f'Duplicate account blocked: {match.first_name} {match.last_name} '
                    f'({format_resident_id(match.id)}) is already linked to an active resident account. '
                    f'Please log in using that account or coordinate with the Barangay Hall.'
                )
            })
        if not match.is_approved and match.user_id is None:
            res_code = format_resident_id(match.id)
            if match.approval_type == 'NEW':
                raise serializers.ValidationError({
                    'error': (
                        f'This resident submission ({res_code}) is currently awaiting household head revision '
                        f'or verification. Wait until it is approved before claiming your account.'
                    )
                })
            raise serializers.ValidationError({
                'error': (
                    f'This resident record ({res_code}) is currently pending Barangay verification. '
                    f'Wait until it is approved before claiming your account.'
                )
            })
        if match.pending_user_id and match.pending_user_id != user.id:
            raise serializers.ValidationError({
                'error': (
                    f'Another account already has an active claim request for {format_resident_id(match.id)}. '
                    f'Please visit the Barangay Hall for verification.'
                )
            })

        # Compute retained prior attachments from same-user rejected claim or rejected NEW draft
        retained_source = None
        retained_scope = None
        if existing_linked and not existing_linked.is_approved:
            retained_source = existing_linked
            retained_scope = 'APPROVED'
        elif existing_claim and existing_claim.pk == match.pk:
            retained_source = existing_claim
            retained_scope = 'PENDING'

        retained_count = 0
        if retained_source and not clear_legacy:
            _materialize_legacy_attachment_if_needed(retained_source, scope=retained_scope)
            retained_qs = retained_source.attachments.filter(scope=retained_scope)
            if remove_ids:
                retained_qs = retained_qs.exclude(id__in=remove_ids)
            retained_count = retained_qs.count()

        if (retained_count + len(files)) == 0:
            raise serializers.ValidationError({
                'id_picture': 'Please upload at least one Valid ID or Proof of Residency for verification.'
            })
        validate_uploaded_id_files(files, existing_count=retained_count)

        if existing_claim and existing_claim.pk != match.pk:
            _clear_claim_state(existing_claim)

        match.pending_user = user
        match.approval_type = 'CLAIM'
        match.request_status = 'PENDING_VALIDATION'
        match.rejection_reason = None
        match.pending_updates = fields
        match.save()

        if existing_linked and not existing_linked.is_approved:
            if clear_legacy:
                existing_linked.attachments.all().delete()
            elif remove_ids:
                existing_linked.attachments.filter(id__in=remove_ids).delete()
            existing_linked.attachments.filter(scope='APPROVED').update(resident=match, scope='PENDING')
            existing_linked.id_picture = None
            existing_linked.save(update_fields=['id_picture'])
            existing_linked.delete()
        elif existing_claim and existing_claim.pk == match.pk:
            if clear_legacy:
                match.attachments.filter(scope='PENDING').delete()
                match.pending_id_picture = None
            elif remove_ids:
                match.attachments.filter(scope='PENDING', id__in=remove_ids).delete()

        if files:
            _create_resident_attachments(match, files, scope='PENDING', uploaded_by=user)

        _sync_primary_legacy_id_field(match, scope='PENDING')
        match._change_reason = f"Account claim submitted by {user.username}"
        match.save()
        notify_admins_submission_received(match, 'CLAIM', actor_user=user)
        return build_user_profile_payload(user)

    # No existing census match -> NEW registration (or resubmit user's rejected NEW draft)
    retained_new_count = 0
    if existing_linked and not existing_linked.is_approved and not clear_legacy:
        _materialize_legacy_attachment_if_needed(existing_linked, scope='APPROVED')
        qs = existing_linked.attachments.filter(scope='APPROVED')
        if remove_ids:
            qs = qs.exclude(id__in=remove_ids)
        retained_new_count = qs.count()
    elif existing_claim and not clear_legacy:
        _materialize_legacy_attachment_if_needed(existing_claim, scope='PENDING')
        qs = existing_claim.attachments.filter(scope='PENDING')
        if remove_ids:
            qs = qs.exclude(id__in=remove_ids)
        retained_new_count = qs.count()

    if (retained_new_count + len(files)) == 0:
        raise serializers.ValidationError({
            'id_picture': 'Please upload at least one Valid ID or Proof of Residency for verification.'
        })
    validate_uploaded_id_files(files, existing_count=retained_new_count)

    create_kwargs = dict(fields)
    create_kwargs['birth_date'] = birth_date_obj
    create_kwargs['residency_start_date'] = parse_residency_start_date(fields.get('residency_start_date'))
    create_kwargs['household_id'] = create_kwargs.pop('household')

    if existing_linked and not existing_linked.is_approved:
        res = existing_linked
        for k, v in create_kwargs.items():
            setattr(res, k, v)
        if clear_legacy:
            res.attachments.filter(scope='APPROVED').delete()
            res.id_picture = None
        elif remove_ids:
            res.attachments.filter(scope='APPROVED', id__in=remove_ids).delete()
        res.is_approved = False
        res.is_validated = False
        res.validated_by = None
        res.validated_at = None
        res.approved_by = None
        res.approved_at = None
        res.request_status = 'PENDING_VALIDATION'
        res.approval_type = 'NEW'
        res.rejection_reason = None
        res.save()
    else:
        res = Resident(
            user=user,
            submitted_by=user,
            is_approved=False,
            is_validated=False,
            request_status='PENDING_VALIDATION',
            approval_type='NEW',
            **create_kwargs,
        )
        res.save()
        if existing_claim:
            if clear_legacy:
                existing_claim.attachments.filter(scope='PENDING').delete()
            elif remove_ids:
                existing_claim.attachments.filter(scope='PENDING', id__in=remove_ids).delete()
            existing_claim.attachments.filter(scope='PENDING').update(resident=res, scope='APPROVED')
            existing_claim.pending_id_picture = None
            existing_claim.save(update_fields=['pending_id_picture'])
            _clear_claim_state(existing_claim)

    if files:
        _create_resident_attachments(res, files, scope='APPROVED', uploaded_by=user)

    _sync_primary_legacy_id_field(res, scope='APPROVED')
    res._change_reason = f"Resident self-registration submitted ({user.username})"
    res.save()
    notify_admins_submission_received(res, 'NEW', actor_user=user)
    return build_user_profile_payload(user)


def _resident_field_equal(field, current_val, proposed_val):
    if field in BOOLEAN_FIELDS:
        return bool(current_val) == bool(proposed_val)
    if field == 'household':
        cur_id = current_val.id if hasattr(current_val, 'id') else current_val
        prop_id = proposed_val.id if hasattr(proposed_val, 'id') else proposed_val
        return cur_id == prop_id
    if field in ('birth_date', 'residency_start_date'):
        cur_str = current_val.strftime('%Y-%m-%d') if isinstance(current_val, (datetime.date, datetime.datetime)) else (normalize_whitespace(current_val) or '')
        prop_str = proposed_val.strftime('%Y-%m-%d') if isinstance(proposed_val, (datetime.date, datetime.datetime)) else (normalize_whitespace(proposed_val) or '')
        return cur_str == prop_str
    return (normalize_whitespace(current_val) or '') == (normalize_whitespace(proposed_val) or '')


def _stage_resident_update_request(
    resident,
    actor_user,
    data,
    *,
    files,
    require_phone: bool,
    lock_household_and_alley: bool = False,
    forced_household=None,
    forced_purok: str | None = None,
    allow_head_relationship: bool = True,
    allow_remove_approved_attachments: bool = True,
    change_reason_prefix: str = "Profile update request submitted",
    duplicate_pending_error: str = "You already have a pending Profile Update Request awaiting verification.",
    duplicate_claim_error: str = "This resident record has an active account claim and cannot be updated simultaneously.",
):
    if resident.request_status in ('PENDING_VALIDATION', 'PENDING_APPROVAL'):
        raise serializers.ValidationError({'error': duplicate_pending_error})
    if resident.pending_user_id:
        raise serializers.ValidationError({'error': duplicate_claim_error})

    raw_remove_ids = parse_remove_attachment_ids(data)
    is_same_requester = (
        resident.approval_type == 'UPDATE'
        and resident.request_status == 'REJECTED'
        and (
            resident.update_requested_by_id == actor_user.id
            or (resident.update_requested_by_id is None and resident.user_id == actor_user.id)
        )
    )

    clear_legacy_pending = parse_bool(data.get('clear_legacy_pending_id_picture')) or (
        parse_bool(data.get('clear_id_picture')) and not allow_remove_approved_attachments
    )
    if is_same_requester and not clear_legacy_pending:
        _materialize_legacy_attachment_if_needed(resident, scope='PENDING')

    pending_qs = resident.attachments.filter(scope='PENDING')
    pending_ids = set(pending_qs.values_list('id', flat=True)) if is_same_requester else set()
    remove_pending_ids = [aid for aid in raw_remove_ids if aid in pending_ids]
    retained_pending = (
        0 if (clear_legacy_pending or not is_same_requester) else max(len(pending_ids) - len(remove_pending_ids), 0)
    )

    approved_qs = resident.attachments.filter(scope='APPROVED')
    approved_ids = set(approved_qs.values_list('id', flat=True))
    remove_approved_ids = [aid for aid in raw_remove_ids if aid in approved_ids] if allow_remove_approved_attachments else []
    remove_legacy_approved = parse_bool(data.get('clear_legacy_id_picture')) if allow_remove_approved_attachments else False
    legacy_approved_unbacked = bool(not approved_ids and resident.id_picture)
    retained_approved = (
        max(len(approved_ids) - len(remove_approved_ids), 0)
        if approved_ids
        else (0 if remove_legacy_approved else (1 if legacy_approved_unbacked else 0))
    )

    if files:
        existing_quota = (retained_approved + retained_pending) if allow_remove_approved_attachments else retained_pending
        validate_uploaded_id_files(files, existing_count=existing_quota)

    effective_bdate = resident.birth_date
    candidate = {}
    if 'birth_date' in data:
        parsed_bdate = parse_birth_date(data.get('birth_date'))
        if not parsed_bdate:
            raise serializers.ValidationError({'birth_date': 'Birth date is required.'})
        if parsed_bdate > datetime.date.today():
            raise serializers.ValidationError({'birth_date': 'Birth date cannot be in the future.'})
        effective_bdate = parsed_bdate
        candidate['birth_date'] = parsed_bdate.strftime('%Y-%m-%d')

    if 'birth_date' in data and 'residency_start_date' not in data and resident.residency_start_date:
        parse_residency_start_date(resident.residency_start_date, birth_date=effective_bdate)

    if lock_household_and_alley:
        proposed_household = forced_household if forced_household is not None else resident.household
    else:
        proposed_household = _extract_household(data.get('household', resident.household_id))

    if 'relationship_to_head' in data:
        raw_rel = normalize_whitespace(data.get('relationship_to_head'))
        if not allow_head_relationship:
            if not raw_rel:
                raise serializers.ValidationError({'relationship_to_head': 'Relationship to Head of Household is required.'})
            if raw_rel.lower() == 'head':
                raise serializers.ValidationError({
                    'relationship_to_head': 'Household members updated in My Household cannot be assigned as Head of Household.'
                })
            proposed_rel = HOUSEHOLD_MEMBER_RELATIONSHIP_MAP.get(raw_rel.lower())
            if not proposed_rel:
                raise serializers.ValidationError({
                    'relationship_to_head': 'Relationship must be one of: Spouse, Child, Parent, Sibling, or Other.'
                })
        else:
            proposed_rel = raw_rel or resident.relationship_to_head
        candidate['relationship_to_head'] = proposed_rel
    else:
        proposed_rel = resident.relationship_to_head

    validate_single_household_head(proposed_household, proposed_rel, exclude_pk=resident.pk)

    for field in ALL_PROFILE_UPDATE_FIELDS:
        if field in ('birth_date', 'relationship_to_head') or field not in data:
            continue
        if lock_household_and_alley and field == 'purok':
            continue
        raw_val = data.get(field)
        if field in ('first_name', 'last_name'):
            cleaned = normalize_whitespace(raw_val)
            if not cleaned:
                label = 'First Name' if field == 'first_name' else 'Last Name'
                raise serializers.ValidationError({field: f'{label} is required.'})
            candidate[field] = cleaned
        elif field == 'sex':
            sex_val = normalize_whitespace(raw_val).capitalize()
            if sex_val not in ('Male', 'Female'):
                raise serializers.ValidationError({'sex': 'Sex must be Male or Female.'})
            candidate[field] = sex_val
        elif field in BOOLEAN_FIELDS:
            candidate[field] = parse_bool(raw_val)
        elif field == 'contact_number':
            cleaned_raw = normalize_whitespace(raw_val)
            existing_cleaned = normalize_whitespace(resident.contact_number or '')
            if cleaned_raw and existing_cleaned and cleaned_raw == existing_cleaned:
                candidate[field] = existing_cleaned
            else:
                candidate[field] = validate_contact_number(raw_val, required=require_phone, field_name='contact_number')
        elif field == 'residency_start_date':
            parsed_start = parse_residency_start_date(raw_val, birth_date=effective_bdate)
            candidate[field] = parsed_start.strftime('%Y-%m-%d') if parsed_start else None
        elif field == 'inhabitant_type':
            candidate[field] = maybe_promote_migrant_type(raw_val, None)[0]
        else:
            candidate[field] = normalize_whitespace(raw_val)

    if any(k in data for k in ('employment_status', 'occupation', 'not_in_labor_force_reason')):
        effective_emp = candidate.get('employment_status', resident.employment_status)
        effective_reason = candidate.get('not_in_labor_force_reason', resident.not_in_labor_force_reason)
        effective_occ = candidate.get('occupation', resident.occupation)
        norm_emp, norm_reason, norm_occ = normalize_employment_and_reason(
            effective_emp,
            effective_reason,
            effective_occ,
        )
        if 'employment_status' in candidate:
            candidate['employment_status'] = norm_emp
        if norm_emp == 'Unemployed' or 'occupation' in candidate:
            candidate['occupation'] = norm_occ
        if norm_emp != 'Not in Labor Force' or 'not_in_labor_force_reason' in candidate:
            candidate['not_in_labor_force_reason'] = norm_reason

    if 'birth_date' in candidate or 'is_senior_citizen' in candidate:
        candidate['is_senior_citizen'] = compute_is_senior(
            effective_bdate,
            candidate.get('is_senior_citizen', resident.is_senior_citizen),
        )

    if not lock_household_and_alley and 'birth_date' in candidate:
        validate_portal_adult_birth_date(effective_bdate, field_name='birth_date')

    phone_changed = bool(
        'contact_number' in candidate
        and not (
            normalize_whitespace(candidate.get('contact_number') or '')
            and normalize_whitespace(candidate.get('contact_number') or '') == normalize_whitespace(resident.contact_number or '')
        )
    )
    validate_age_constrained_resident_fields(
        birth_date=effective_bdate,
        is_registered_voter=candidate.get('is_registered_voter', resident.is_registered_voter),
        employment_status=candidate.get('employment_status', resident.employment_status),
        occupation=candidate.get('occupation', resident.occupation),
        civil_status=candidate.get('civil_status', resident.civil_status),
        contact_number=candidate.get('contact_number', resident.contact_number),
        require_adult_phone=True,
        enforce_phone_if_present=phone_changed,
    )

    if not lock_household_and_alley and 'household' in data:
        candidate['household'] = proposed_household.id if proposed_household else None
    elif lock_household_and_alley and forced_purok and forced_purok != 'Unassigned':
        # Keep household & alley synced cleanly when member alley differs from household alley
        if (normalize_whitespace(resident.purok) or '') != forced_purok:
            candidate['purok'] = forced_purok

    updates = {}
    for field, val in candidate.items():
        current_val = resident.household_id if field == 'household' else getattr(resident, field)
        if not _resident_field_equal(field, current_val, val):
            updates[field] = val

    if remove_approved_ids:
        updates['remove_attachment_ids'] = remove_approved_ids
    if remove_legacy_approved and legacy_approved_unbacked:
        updates['remove_legacy_id_picture'] = True

    identity_changed = any(f in updates for f in IDENTITY_UPDATE_FIELDS)
    if any(f in updates for f in ('first_name', 'middle_name', 'last_name', 'suffix', 'birth_date')):
        dup_match = find_duplicate_resident(
            first_name=candidate.get('first_name', resident.first_name),
            middle_name=candidate.get('middle_name', resident.middle_name),
            last_name=candidate.get('last_name', resident.last_name),
            suffix=candidate.get('suffix', resident.suffix),
            birth_date=effective_bdate,
            exclude_pk=resident.pk,
        )
        if dup_match:
            raise serializers.ValidationError({
                'error': (
                    f'Another resident record ({format_resident_id(dup_match.id)}) already matches '
                    f'that full name and birthdate.'
                )
            })

    if identity_changed and (retained_pending + len(files)) == 0:
        raise serializers.ValidationError({
            'id_picture': (
                'At least one supporting document or Valid ID is required whenever legal name, '
                'birth date, or sex is changed.'
            )
        })

    if not updates and not files and not remove_pending_ids and not clear_legacy_pending:
        raise serializers.ValidationError({'error': 'Please make at least one change before submitting.'})
    if not updates and not files:
        raise serializers.ValidationError({'error': 'Please provide at least one field or new document change to update.'})

    if not is_same_requester or clear_legacy_pending:
        resident.attachments.filter(scope='PENDING').delete()
        resident.pending_id_picture = None
    elif remove_pending_ids:
        resident.attachments.filter(scope='PENDING', id__in=remove_pending_ids).delete()

    if files:
        _create_resident_attachments(resident, files, scope='PENDING', uploaded_by=actor_user)
    _sync_primary_legacy_id_field(resident, scope='PENDING')

    resident.pending_updates = updates
    resident.approval_type = 'UPDATE'
    resident.request_status = 'PENDING_VALIDATION'
    resident.rejection_reason = None
    resident.update_requested_by = actor_user
    resident._change_reason = f"{change_reason_prefix} by {actor_user.username}"
    resident.save()
    notify_admins_submission_received(resident, 'UPDATE', actor_user=actor_user)


@transaction.atomic
def patch_verified_resident_profile(user, data, uploaded_file=None, uploaded_files=None):
    """
    Handles either immediate contact info updates OR staged Profile Update Requests (UPDATE)
    for verified residents, keeping live census statistics undisturbed until approval.
    """
    resident = Resident.objects.filter(user=user).first()
    if not resident:
        raise serializers.ValidationError({'error': 'No linked resident profile found.'})

    if not resident.is_approved:
        raise serializers.ValidationError({'error': 'Profile updates are available only after Captain approval.'})

    request_update = parse_bool(data.get('request_update'))
    if not request_update:
        updated = False
        if 'contact_number' in data and data.get('contact_number') is not None:
            resident.contact_number = validate_contact_number(
                data.get('contact_number'),
                required=True,
                field_name='contact_number',
            )
            updated = True
        if 'email_address' in data and data.get('email_address') is not None:
            resident.email_address = normalize_whitespace(data.get('email_address'))
            updated = True
        if updated:
            resident._change_reason = f"Contact info updated by resident {user.username}"
            resident.save()
        return build_user_profile_payload(user)

    files = normalize_uploaded_files(uploaded_files if uploaded_files is not None else uploaded_file)
    _stage_resident_update_request(
        resident,
        user,
        data,
        files=files,
        require_phone=True,
        lock_household_and_alley=False,
        allow_head_relationship=True,
        allow_remove_approved_attachments=True,
        change_reason_prefix="Profile update request submitted",
        duplicate_pending_error="You already have a pending Profile Update Request awaiting verification.",
    )
    return build_user_profile_payload(user)


@transaction.atomic
def reset_or_cancel_profile_request(user):
    """
    Allows a resident to cancel a pending/rejected CLAIM, delete an unapproved rejected NEW draft,
    or dismiss a rejected UPDATE notice cleanly.
    """
    pending_claim = Resident.objects.filter(pending_user=user).first()
    if pending_claim:
        if pending_claim.request_status not in ('REJECTED', 'PENDING_VALIDATION'):
            raise serializers.ValidationError({'error': 'Cannot cancel a claim that has already been validated by Admin.'})
        _clear_claim_state(pending_claim)
        return build_user_profile_payload(user)

    linked_res = Resident.objects.filter(user=user).first()
    if not linked_res:
        return build_user_profile_payload(user)

    if not linked_res.is_approved and linked_res.request_status == 'REJECTED':
        linked_res._change_reason = f"Rejected draft cancelled by {user.username}"
        linked_res.delete()
        return build_user_profile_payload(user)

    if linked_res.is_approved and linked_res.request_status == 'REJECTED' and linked_res.approval_type == 'UPDATE':
        linked_res.attachments.filter(scope='PENDING').delete()
        linked_res.pending_updates = {}
        linked_res.pending_id_picture = None
        linked_res.request_status = 'NONE'
        linked_res.approval_type = 'NONE'
        linked_res.rejection_reason = None
        linked_res.update_requested_by = None
        linked_res._change_reason = f"Rejected update notice dismissed by {user.username}"
        linked_res.save()
        return build_user_profile_payload(user)

    raise serializers.ValidationError({'error': 'No cancellable submission or claim found.'})


@transaction.atomic
def create_household_member_submission(user, data, uploaded_file=None, uploaded_files=None):
    """
    Allows a verified Head of Household linked to a mapped Household to submit a
    family/household member record (user=None, submitted_by=user) into the Admin
    Validation -> Captain Approval workflow.
    """
    head_res = _require_verified_household_head(user)
    first_name, last_name, birth_date_obj, sex_val, canonical_rel = _validate_household_member_input(data)
    files = normalize_uploaded_files(uploaded_files if uploaded_files is not None else uploaded_file)
    if files:
        validate_uploaded_id_files(files, existing_count=0)

    forced_purok = _resolve_household_alley(head_res)
    fields = _collect_submission_fields(
        data,
        birth_date_obj,
        fallback_email='',
        require_phone=False,
        forced_household=head_res.household,
        forced_purok=forced_purok,
        forced_sex=sex_val,
        forced_relationship=canonical_rel,
    )

    match = find_duplicate_resident(
        first_name=fields['first_name'],
        middle_name=fields['middle_name'],
        last_name=fields['last_name'],
        suffix=fields['suffix'],
        birth_date=birth_date_obj,
    )
    if match:
        _raise_household_member_duplicate_error(match, user, head_res)

    create_kwargs = dict(fields)
    create_kwargs['birth_date'] = birth_date_obj
    create_kwargs['residency_start_date'] = parse_residency_start_date(fields.get('residency_start_date'))
    create_kwargs['household_id'] = create_kwargs.pop('household')

    member = Resident(
        user=None,
        submitted_by=user,
        is_approved=False,
        is_validated=False,
        request_status='PENDING_VALIDATION',
        approval_type='NEW',
        **create_kwargs,
    )
    member._change_reason = f"Household member submitted by Head {user.username}"
    member.save()

    if files:
        _create_resident_attachments(member, files, scope='APPROVED', uploaded_by=user)
        _sync_primary_legacy_id_field(member, scope='APPROVED')
        member.save(update_fields=['id_picture'])

    notify_admins_submission_received(member, 'NEW', actor_user=user)
    return build_user_profile_payload(user)


@transaction.atomic
def resubmit_household_member_submission(user, member_id, data, uploaded_file=None, uploaded_files=None):
    """
    Allows a verified linked Head of Household to edit and resubmit their own
    REJECTED household-member submission (including name/birthdate/sex corrections).
    """
    head_res = _require_verified_household_head(user)
    member = (
        Resident.objects.select_for_update()
        .filter(
            pk=member_id,
            submitted_by=user,
            user__isnull=True,
            is_approved=False,
            approval_type='NEW',
        )
        .first()
    )
    if not member:
        raise NotFound('Household member submission not found.')
    if member.request_status != 'REJECTED':
        raise serializers.ValidationError({
            'error': 'Only returned (REJECTED) household member submissions can be edited and resubmitted.'
        })

    first_name, last_name, birth_date_obj, sex_val, canonical_rel = _validate_household_member_input(data)
    files = normalize_uploaded_files(uploaded_files if uploaded_files is not None else uploaded_file)
    remove_ids = parse_remove_attachment_ids(data)
    clear_legacy = parse_bool(data.get('clear_id_picture'))

    if not clear_legacy:
        _materialize_legacy_attachment_if_needed(member, scope='APPROVED')
        kept_qs = member.attachments.filter(scope='APPROVED')
        if remove_ids:
            kept_qs = kept_qs.exclude(id__in=remove_ids)
        retained_count = kept_qs.count()
    else:
        retained_count = 0

    if files:
        validate_uploaded_id_files(files, existing_count=retained_count)

    forced_purok = _resolve_household_alley(head_res)
    fields = _collect_submission_fields(
        data,
        birth_date_obj,
        fallback_email='',
        require_phone=False,
        forced_household=head_res.household,
        forced_purok=forced_purok,
        forced_sex=sex_val,
        forced_relationship=canonical_rel,
    )

    match = find_duplicate_resident(
        first_name=fields['first_name'],
        middle_name=fields['middle_name'],
        last_name=fields['last_name'],
        suffix=fields['suffix'],
        birth_date=birth_date_obj,
        exclude_pk=member.pk,
    )
    if match:
        _raise_household_member_duplicate_error(match, user, head_res)

    update_kwargs = dict(fields)
    update_kwargs['birth_date'] = birth_date_obj
    update_kwargs['residency_start_date'] = parse_residency_start_date(fields.get('residency_start_date'))
    update_kwargs['household_id'] = update_kwargs.pop('household')
    for k, v in update_kwargs.items():
        setattr(member, k, v)

    old_file_to_delete = ''
    existing_img_name = member.id_picture.name if member.id_picture else ''
    if clear_legacy:
        member.attachments.filter(scope='APPROVED').delete()
        member.id_picture = None
        old_file_to_delete = existing_img_name
    elif remove_ids:
        member.attachments.filter(scope='APPROVED', id__in=remove_ids).delete()

    if files:
        _create_resident_attachments(member, files, scope='APPROVED', uploaded_by=user)

    _sync_primary_legacy_id_field(member, scope='APPROVED')
    member.is_approved = False
    member.is_validated = False
    member.validated_by = None
    member.validated_at = None
    member.approved_by = None
    member.approved_at = None
    member.request_status = 'PENDING_VALIDATION'
    member.approval_type = 'NEW'
    member.rejection_reason = None
    member._change_reason = f"Household member resubmitted by Head {user.username}"
    member.save()

    if old_file_to_delete and old_file_to_delete != (member.id_picture.name if member.id_picture else ''):
        _schedule_file_delete(old_file_to_delete)

    notify_admins_submission_received(member, 'NEW', actor_user=user)
    return build_user_profile_payload(user)


@transaction.atomic
def cancel_household_member_submission(user, member_id):
    """
    Allows an approved submitter (even if temporarily unlinked or demoted) to withdraw
    their unapproved household-member submission while in PENDING_VALIDATION or REJECTED state.
    """
    if not Resident.objects.filter(user=user, is_approved=True).exists():
        raise PermissionDenied('Only verified residents can withdraw submitted drafts.')

    member = (
        Resident.objects.select_for_update()
        .filter(
            pk=member_id,
            submitted_by=user,
            user__isnull=True,
            is_approved=False,
            approval_type='NEW',
        )
        .first()
    )
    if not member:
        raise NotFound('Household member submission not found.')
    if member.request_status not in ('PENDING_VALIDATION', 'REJECTED'):
        raise serializers.ValidationError({
            'error': 'Cannot withdraw a submission that has already been validated by Admin.'
        })

    old_img_name = member.id_picture.name if member.id_picture else ''
    member._change_reason = f"Household member submission withdrawn by {user.username}"
    member.delete()
    _schedule_file_delete(old_img_name)
    return build_user_profile_payload(user)


@transaction.atomic
def update_approved_household_member(user, member_id, data, uploaded_file=None, uploaded_files=None):
    """
    Allows a verified Head of Household linked to a mapped Household to request a profile update
    for another approved member in their household, entering Admin Validation -> Captain Approval.
    """
    head_res = _require_verified_household_head(user)
    member = (
        Resident.objects.select_for_update()
        .filter(pk=member_id, household=head_res.household, is_approved=True)
        .first()
    )
    if not member:
        raise NotFound('Approved household member not found in your household.')
    if member.pk == head_res.pk:
        raise serializers.ValidationError({
            'error': 'Please update your own information from the Official RBI Profile tab.'
        })

    files = normalize_uploaded_files(uploaded_files if uploaded_files is not None else uploaded_file)
    forced_purok = _resolve_household_alley(head_res)
    _stage_resident_update_request(
        member,
        user,
        data,
        files=files,
        require_phone=False,
        lock_household_and_alley=True,
        forced_household=head_res.household,
        forced_purok=forced_purok,
        allow_head_relationship=False,
        allow_remove_approved_attachments=False,
        change_reason_prefix="Household member update requested by Head",
        duplicate_pending_error=(
            f"{format_resident_id(member.id)} already has a pending request awaiting verification."
        ),
        duplicate_claim_error=(
            f"{format_resident_id(member.id)} has an active account claim and cannot be updated simultaneously."
        ),
    )
    return build_user_profile_payload(user)


@transaction.atomic
def cancel_or_dismiss_household_member_update(user, member_id):
    """
    Allows a verified Head of Household to withdraw a PENDING_VALIDATION member update request
    or dismiss a REJECTED member update notice they initiated (never PENDING_APPROVAL).
    """
    head_res = _require_verified_household_head(user)
    member = (
        Resident.objects.select_for_update()
        .filter(
            pk=member_id,
            household=head_res.household,
            is_approved=True,
            approval_type='UPDATE',
        )
        .first()
    )
    if not member or member.pk == head_res.pk:
        raise NotFound('Household member update request not found.')

    if member.update_requested_by_id is not None and member.update_requested_by_id != user.id:
        raise PermissionDenied('Only the requester who submitted this update request can withdraw or dismiss it.')
    if member.update_requested_by_id is None and member.user_id is not None:
        raise PermissionDenied('Only the member who submitted this update request can withdraw or dismiss it.')

    if member.request_status not in ('PENDING_VALIDATION', 'REJECTED'):
        raise serializers.ValidationError({
            'error': 'Cannot withdraw a member update request that has already been validated by Admin.'
        })

    member.attachments.filter(scope='PENDING').delete()
    member.pending_updates = {}
    member.pending_id_picture = None
    member.request_status = 'NONE'
    member.approval_type = 'NONE'
    member.rejection_reason = None
    member.update_requested_by = None
    member._change_reason = f"Household member update request withdrawn by Head {user.username}"
    member.save()
    return build_user_profile_payload(user)


def apply_pending_updates_to_resident(resident):
    """Applies staged pending_updates, pending_id_picture, and ResidentAttachment promotions."""
    updates = resident.pending_updates or {}
    has_pending_atts = resident.attachments.filter(scope='PENDING').exists()
    if not updates and not resident.pending_id_picture and not has_pending_atts:
        return

    proposed_hh_raw = updates.get('household', resident.household_id)
    proposed_hh = _extract_household(proposed_hh_raw) if proposed_hh_raw not in (None, '') else None
    proposed_rel = updates.get('relationship_to_head', resident.relationship_to_head)
    validate_single_household_head(proposed_hh, proposed_rel, exclude_pk=resident.pk)

    is_claim = (resident.approval_type == 'CLAIM')
    target_fields = UPDATABLE_CLAIM_AND_PROFILE_FIELDS if is_claim else ALL_PROFILE_UPDATE_FIELDS

    if not is_claim and any(f in updates for f in ('first_name', 'middle_name', 'last_name', 'suffix', 'birth_date')):
        target_bdate = (
            parse_birth_date(updates['birth_date'])
            if 'birth_date' in updates
            else resident.birth_date
        )
        dup_match = find_duplicate_resident(
            first_name=updates.get('first_name', resident.first_name),
            middle_name=updates.get('middle_name', resident.middle_name),
            last_name=updates.get('last_name', resident.last_name),
            suffix=updates.get('suffix', resident.suffix),
            birth_date=target_bdate,
            exclude_pk=resident.pk,
        )
        if dup_match:
            raise serializers.ValidationError({
                'error': (
                    f'Cannot approve update: another resident record ({format_resident_id(dup_match.id)}) '
                    f'already matches the proposed full name and birthdate.'
                )
            })

    # Apply birth_date before residency_start_date so residency validation uses updated birth_date
    if not is_claim and 'birth_date' in updates:
        parsed_bdate = parse_birth_date(updates['birth_date'])
        if parsed_bdate and parsed_bdate > datetime.date.today():
            raise serializers.ValidationError({'birth_date': 'Birth date cannot be in the future.'})
        resident.birth_date = parsed_bdate

    for field in target_fields:
        if field not in updates or field == 'birth_date':
            continue
        val = updates[field]
        # For Claim requests, avoid wiping populated census values with empty inputs
        if is_claim and field not in BOOLEAN_FIELDS and (val is None or str(val).strip() == ''):
            continue
        if field == 'residency_start_date':
            setattr(resident, 'residency_start_date', parse_residency_start_date(val, birth_date=resident.birth_date))
        else:
            setattr(resident, field, val)

    if 'household' in updates:
        if not (is_claim and updates['household'] is None):
            resident.household = proposed_hh

    norm_emp, norm_reason, norm_occ = normalize_employment_and_reason(
        resident.employment_status,
        resident.not_in_labor_force_reason,
        resident.occupation,
    )
    resident.employment_status = norm_emp
    resident.not_in_labor_force_reason = norm_reason
    resident.occupation = norm_occ
    resident.inhabitant_type = maybe_promote_migrant_type(resident.inhabitant_type, None)[0]

    resident.is_senior_citizen = compute_is_senior(resident.birth_date, resident.is_senior_citizen)

    if is_claim:
        if has_pending_atts:
            old_legacy_id = resident.id_picture.name if resident.id_picture else ''
            resident.attachments.filter(scope='APPROVED').delete()
            resident.attachments.filter(scope='PENDING').update(scope='APPROVED')
            _sync_primary_legacy_id_field(resident, scope='APPROVED')
            resident.pending_id_picture = None
            if old_legacy_id and old_legacy_id != (resident.id_picture.name if resident.id_picture else ''):
                _schedule_file_delete(old_legacy_id)
        elif resident.pending_id_picture:
            resident.id_picture = resident.pending_id_picture
            resident.pending_id_picture = None
    else:
        remove_ids = updates.get('remove_attachment_ids') or []
        remove_legacy = bool(updates.get('remove_legacy_id_picture'))
        old_legacy_id = resident.id_picture.name if resident.id_picture else ''

        if old_legacy_id and not resident.attachments.filter(scope='APPROVED').exists():
            if remove_legacy:
                resident.id_picture = None
                _schedule_file_delete(old_legacy_id)
            elif has_pending_atts:
                _materialize_legacy_attachment_if_needed(resident, scope='APPROVED')

        if remove_ids:
            resident.attachments.filter(scope='APPROVED', id__in=remove_ids).delete()

        if has_pending_atts:
            resident.attachments.filter(scope='PENDING').update(scope='APPROVED')

        if resident.attachments.filter(scope='APPROVED').exists() or remove_ids or remove_legacy:
            _sync_primary_legacy_id_field(resident, scope='APPROVED')
            resident.pending_id_picture = None
        elif resident.pending_id_picture:
            resident.id_picture = resident.pending_id_picture
            resident.pending_id_picture = None


def _sync_and_verify_head_draft(resident):
    """
    For unapproved Head-submitted NEW family-member drafts (user_id is None, submitted_by set),
    ensures the submitting user is still a verified linked Head of Household and syncs
    household + alley cleanly before validation/approval.
    """
    if (
        not resident.is_approved
        and resident.approval_type == 'NEW'
        and resident.user_id is None
        and resident.submitted_by_id is not None
    ):
        head_res = Resident.objects.select_related('household').filter(user_id=resident.submitted_by_id).first()
        if (
            not head_res
            or not head_res.is_approved
            or head_res.relationship_to_head != 'Head'
            or not head_res.household_id
        ):
            raise serializers.ValidationError({
                'error': (
                    f"{format_resident_id(resident.id)} cannot be validated or approved because the submitting "
                    f"resident is no longer a verified Head of Household linked to a mapped Household."
                )
            })
        resident.household = head_res.household
        resident.purok = _resolve_household_alley(head_res)


@transaction.atomic
def validate_queue_resident(resident, admin_user, *, notify_captains: bool = True):
    """Step 1: Admin validates a record and moves it to the Captain's Approval Queue."""
    resident = Resident.objects.select_for_update().get(pk=resident.pk)
    if resident.request_status != 'PENDING_VALIDATION':
        raise serializers.ValidationError({
            'error': f'{format_resident_id(resident.id)} is not awaiting validation.'
        })
    _sync_and_verify_head_draft(resident)
    resident.is_validated = True
    resident.validated_by = admin_user
    resident.validated_at = timezone.now()
    resident.request_status = 'PENDING_APPROVAL'
    resident.rejection_reason = None
    resident._change_reason = f"Validated ({resident.approval_type}) by Admin {admin_user.username}"
    resident.save()
    notify_validation_result(resident, actor_user=admin_user, notify_captains=notify_captains)


@transaction.atomic
def approve_queue_resident(resident, captain_user):
    """Step 2: Captain approves an Admin-validated record or account claim/update."""
    resident = Resident.objects.select_for_update().get(pk=resident.pk)
    if resident.request_status != 'PENDING_APPROVAL' or not resident.is_validated:
        raise serializers.ValidationError({
            'error': f'{format_resident_id(resident.id)} must be validated by an Admin before Captain approval.'
        })

    req_type = resident.approval_type or ('NEW' if not resident.is_approved else 'UPDATE')
    notify_recipient, notify_kind = resolve_resident_notification_recipient(resident)
    is_head_draft = (notify_kind == 'HEAD_MEMBER_DRAFT')

    if req_type == 'CLAIM':
        if not resident.pending_user:
            raise serializers.ValidationError({
                'error': f'{format_resident_id(resident.id)} has no claiming user attached.'
            })
        if resident.user_id and resident.user_id != resident.pending_user_id:
            raise serializers.ValidationError({
                'error': f'{format_resident_id(resident.id)} is already linked to another account.'
            })
        apply_pending_updates_to_resident(resident)
        resident.user = resident.pending_user
        resident.pending_user = None
    elif req_type == 'UPDATE':
        apply_pending_updates_to_resident(resident)
    else:
        _sync_and_verify_head_draft(resident)
        validate_single_household_head(resident.household, resident.relationship_to_head, exclude_pk=resident.pk)

    apply_residency_promotion_if_eligible(resident)

    resident.pending_updates = {}
    resident.is_approved = True
    resident.approved_by = captain_user
    resident.approved_at = timezone.now()
    resident.request_status = 'NONE'
    resident.approval_type = 'NONE'
    resident.rejection_reason = None
    resident.update_requested_by = None
    resident._change_reason = f"Approved ({req_type}) by Captain {captain_user.username}"
    resident.save()
    notify_approval_result(
        resident,
        req_type,
        actor_user=captain_user,
        recipient_override=notify_recipient,
        is_head_draft=is_head_draft,
        notify_kind=notify_kind,
    )


def deny_queue_resident(resident, reason, actor_user, stage_label):
    """
    Denies/returns a record in either the Validation Queue or Approval Queue.
    - Resident-account workflows (NEW with user or Head submitted_by, CLAIM, UPDATE) preserve REJECTED status + reason
      so the resident or Household Head can inspect feedback on /profile and resubmit or cancel.
    - Unlinked Excel IMPORT rows (no user account) are removed cleanly from the queue.
    """
    clean_reason = normalize_whitespace(reason) or f"Returned during {stage_label} by {actor_user.username}."
    req_type = resident.approval_type

    if req_type in ('CLAIM', 'UPDATE') or (req_type == 'NEW' and (resident.user_id is not None or resident.submitted_by_id is not None)):
        if req_type == 'NEW' and not resident.is_approved:
            resident.is_validated = False
        resident.request_status = 'REJECTED'
        resident.rejection_reason = clean_reason
        resident._change_reason = f"Denied ({req_type}) by {actor_user.username}: {clean_reason}"
        resident.save()
        notify_denial_result(resident, req_type, clean_reason, actor_user=actor_user)
        return 'returned'

    resident._change_reason = f"Denied import/unlinked record by {actor_user.username}: {clean_reason}"
    resident.delete()
    return 'deleted'
