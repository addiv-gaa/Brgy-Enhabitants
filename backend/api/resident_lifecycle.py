import datetime
import os
from django.db import transaction
from django.db.models import Prefetch
from django.utils import timezone
from rest_framework import serializers

from .models import Alley, Household, Resident
from .serializers import ResidentProfileSerializer, build_household_details
from .validators import (
    find_duplicate_resident,
    format_household_id,
    format_resident_id,
    natural_sort_key,
    normalize_whitespace,
    validate_ph_mobile_number,
    validate_single_household_head,
)

MAX_ID_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MB
ALLOWED_IMAGE_EXTENSIONS = {'.jpg', '.jpeg', '.png', '.webp'}

UPDATABLE_CLAIM_AND_PROFILE_FIELDS = (
    'inhabitant_type',
    'birth_place',
    'civil_status',
    'citizenship',
    'is_registered_voter',
    'contact_number',
    'email_address',
    'occupation',
    'employment_status',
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


def validate_uploaded_id_image(uploaded_file):
    if not uploaded_file:
        return
    ext = os.path.splitext(uploaded_file.name or '')[1].lower()
    if ext not in ALLOWED_IMAGE_EXTENSIONS:
        raise serializers.ValidationError({
            'id_picture': 'Unsupported file type. Please upload a JPG, JPEG, PNG, or WEBP image.'
        })
    if uploaded_file.size > MAX_ID_IMAGE_BYTES:
        raise serializers.ValidationError({
            'id_picture': 'Uploaded ID file exceeds the 10 MB size limit.'
        })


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


def _available_households_list():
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
        results.append({
            'id': hh.id,
            'formatted_id': format_household_id(hh.id),
            'address': hh.address,
            'purok': explicit_purok,
            'primary_alley': primary_alley,
            'alleys': unique_alleys,
            'alley_summary': ', '.join(unique_alleys),
            'member_count': len(residents),
        })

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
        'household', 'validated_by', 'approved_by'
    ).filter(user=user).first()
    pending_claim = None if linked_res else Resident.objects.select_related(
        'validated_by', 'approved_by'
    ).filter(pending_user=user).first()

    households = _available_households_list()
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
        elif linked_res.approval_type == 'UPDATE' and linked_res.request_status == 'PENDING_APPROVAL':
            data['request_validated_by_username'] = linked_res.validated_by.username if linked_res.validated_by else None
        else:
            data['request_validated_by_username'] = data.get('validated_by_username')
        data['available_households'] = households
        data['available_alleys'] = alleys
        return data

    if pending_claim:
        updates = pending_claim.pending_updates or {}
        pending_img_url = pending_claim.pending_id_picture.url if pending_claim.pending_id_picture else None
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
            'request_validated_by_username': (
                pending_claim.validated_by.username
                if pending_claim.request_status == 'PENDING_APPROVAL' and pending_claim.validated_by
                else None
            ),
            'approved_by_username': None,
            'rejection_reason': pending_claim.rejection_reason,
            'pending_updates': updates,
            'pending_id_picture': pending_img_url,
            'id_picture': pending_img_url,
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
            'is_registered_voter': updates.get('is_registered_voter', False),
            'contact_number': updates.get('contact_number', ''),
            'email_address': updates.get('email_address', ''),
            'purok': updates.get('purok', ''),
            'occupation': updates.get('occupation', ''),
            'employment_status': updates.get('employment_status', 'Not in Labor Force'),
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


def _collect_submission_fields(data, user, birth_date_obj):
    household = _extract_household(data.get('household'))
    relationship_to_head = normalize_whitespace(data.get('relationship_to_head') or 'Other') or 'Other'
    is_senior = compute_is_senior(birth_date_obj, parse_bool(data.get('is_senior_citizen')))

    return {
        'inhabitant_type': normalize_whitespace(data.get('inhabitant_type') or 'NON-MIGRANT') or 'NON-MIGRANT',
        'first_name': normalize_whitespace(data.get('first_name')),
        'middle_name': normalize_whitespace(data.get('middle_name')),
        'last_name': normalize_whitespace(data.get('last_name')),
        'suffix': normalize_whitespace(data.get('suffix')),
        'birth_date': birth_date_obj.strftime('%Y-%m-%d') if birth_date_obj else None,
        'birth_place': normalize_whitespace(data.get('birth_place')),
        'civil_status': normalize_whitespace(data.get('civil_status') or 'Single') or 'Single',
        'citizenship': normalize_whitespace(data.get('citizenship') or 'Filipino') or 'Filipino',
        'sex': normalize_whitespace(data.get('sex') or 'Male').capitalize() or 'Male',
        'is_registered_voter': parse_bool(data.get('is_registered_voter')),
        'contact_number': validate_ph_mobile_number(data.get('contact_number'), required=True, field_name='contact_number'),
        'email_address': normalize_whitespace(data.get('email_address') or user.email),
        'purok': normalize_whitespace(data.get('purok')),
        'occupation': normalize_whitespace(data.get('occupation')),
        'employment_status': normalize_whitespace(data.get('employment_status') or 'Not in Labor Force') or 'Not in Labor Force',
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
    resident.pending_user = None
    resident.pending_updates = {}
    resident.pending_id_picture = None
    resident.request_status = 'NONE'
    resident.approval_type = 'NONE'
    resident.rejection_reason = None
    resident._change_reason = "Claim request cleared"
    resident.save()


@transaction.atomic
def submit_resident_profile(user, data, uploaded_file):
    """
    Handles Resident self-registration (NEW), pre-existing census account claim (CLAIM),
    and resubmission of previously rejected submissions into the Admin Validation Queue.
    """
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

    has_existing_id = bool(
        (existing_linked and existing_linked.id_picture)
        or (existing_claim and existing_claim.pending_id_picture)
    )
    if not uploaded_file and not has_existing_id:
        raise serializers.ValidationError({
            'id_picture': 'Please upload a Valid ID or Proof of Residency for verification.'
        })
    if uploaded_file:
        validate_uploaded_id_image(uploaded_file)

    fields = _collect_submission_fields(data, user, birth_date_obj)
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

    # Validate single head excluding self (or matched claim record)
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
        if match.pending_user_id and match.pending_user_id != user.id:
            raise serializers.ValidationError({
                'error': (
                    f'Another account already has an active claim request for {format_resident_id(match.id)}. '
                    f'Please visit the Barangay Hall for verification.'
                )
            })

        # If user previously had a rejected claim on a different record, release it cleanly
        if existing_claim and existing_claim.pk != match.pk:
            _clear_claim_state(existing_claim)

        # If user previously created an unapproved rejected NEW draft, remove draft and link to census match
        preserved_id_file = None
        if existing_linked and not existing_linked.is_approved:
            if not uploaded_file and existing_linked.id_picture:
                preserved_id_file = existing_linked.id_picture.name
            existing_linked.delete()
        elif existing_claim and existing_claim.pk == match.pk and not uploaded_file and existing_claim.pending_id_picture:
            preserved_id_file = existing_claim.pending_id_picture.name

        match.pending_user = user
        match.approval_type = 'CLAIM'
        match.request_status = 'PENDING_VALIDATION'
        match.rejection_reason = None
        match.pending_updates = fields
        if uploaded_file:
            match.pending_id_picture = uploaded_file
        elif preserved_id_file:
            match.pending_id_picture = preserved_id_file
        match._change_reason = f"Account claim submitted by {user.username}"
        match.save()
        return build_user_profile_payload(user)

    # No existing census match -> NEW registration (or resubmit user's rejected NEW draft)
    if existing_claim:
        preserved_id = existing_claim.pending_id_picture.name if (not uploaded_file and existing_claim.pending_id_picture) else None
        _clear_claim_state(existing_claim)
    else:
        preserved_id = None

    create_kwargs = dict(fields)
    create_kwargs['birth_date'] = birth_date_obj
    create_kwargs['household_id'] = create_kwargs.pop('household')

    if existing_linked and not existing_linked.is_approved:
        for k, v in create_kwargs.items():
            setattr(existing_linked, k, v)
        if uploaded_file:
            existing_linked.id_picture = uploaded_file
        existing_linked.is_approved = False
        existing_linked.is_validated = False
        existing_linked.validated_by = None
        existing_linked.validated_at = None
        existing_linked.approved_by = None
        existing_linked.approved_at = None
        existing_linked.request_status = 'PENDING_VALIDATION'
        existing_linked.approval_type = 'NEW'
        existing_linked.rejection_reason = None
        existing_linked._change_reason = f"Resident resubmitted profile ({user.username})"
        existing_linked.save()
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
        if uploaded_file:
            res.id_picture = uploaded_file
        elif preserved_id:
            res.id_picture = preserved_id
        res._change_reason = f"Resident self-registration submitted ({user.username})"
        res.save()

    return build_user_profile_payload(user)


@transaction.atomic
def patch_verified_resident_profile(user, data, uploaded_file=None):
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
            resident.contact_number = validate_ph_mobile_number(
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

    if resident.request_status in ('PENDING_VALIDATION', 'PENDING_APPROVAL'):
        raise serializers.ValidationError({
            'error': 'You already have a pending Profile Update Request awaiting verification.'
        })

    if uploaded_file:
        validate_uploaded_id_image(uploaded_file)

    proposed_household = _extract_household(data.get('household', resident.household_id))
    proposed_rel = normalize_whitespace(data.get('relationship_to_head') or resident.relationship_to_head) or resident.relationship_to_head
    validate_single_household_head(proposed_household, proposed_rel, exclude_pk=resident.pk)

    updates = {}
    for field in UPDATABLE_CLAIM_AND_PROFILE_FIELDS:
        if field not in data:
            continue
        raw_val = data.get(field)
        if field in BOOLEAN_FIELDS:
            updates[field] = parse_bool(raw_val)
        elif field == 'contact_number':
            updates[field] = validate_ph_mobile_number(raw_val, required=True, field_name='contact_number')
        else:
            updates[field] = normalize_whitespace(raw_val)

    if 'household' in data:
        updates['household'] = proposed_household.id if proposed_household else None
    updates['relationship_to_head'] = proposed_rel

    if not updates and not uploaded_file:
        raise serializers.ValidationError({'error': 'Please provide at least one field to update.'})

    resident.pending_updates = updates
    if uploaded_file:
        resident.pending_id_picture = uploaded_file
    resident.approval_type = 'UPDATE'
    resident.request_status = 'PENDING_VALIDATION'
    resident.rejection_reason = None
    resident._change_reason = f"Profile update request submitted by {user.username}"
    resident.save()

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
        linked_res.pending_updates = {}
        linked_res.pending_id_picture = None
        linked_res.request_status = 'NONE'
        linked_res.approval_type = 'NONE'
        linked_res.rejection_reason = None
        linked_res._change_reason = f"Rejected update notice dismissed by {user.username}"
        linked_res.save()
        return build_user_profile_payload(user)

    raise serializers.ValidationError({'error': 'No cancellable submission or claim found.'})


def apply_pending_updates_to_resident(resident):
    """Applies staged pending_updates and pending_id_picture onto the Resident model."""
    updates = resident.pending_updates or {}
    if not updates and not resident.pending_id_picture:
        return

    proposed_hh_raw = updates.get('household', resident.household_id)
    proposed_hh = _extract_household(proposed_hh_raw) if proposed_hh_raw not in (None, '') else None
    proposed_rel = updates.get('relationship_to_head', resident.relationship_to_head)
    validate_single_household_head(proposed_hh, proposed_rel, exclude_pk=resident.pk)

    is_claim = (resident.approval_type == 'CLAIM')
    for field in UPDATABLE_CLAIM_AND_PROFILE_FIELDS:
        if field not in updates:
            continue
        val = updates[field]
        # For Claim requests, avoid wiping populated census values with empty inputs
        if is_claim and field not in BOOLEAN_FIELDS and (val is None or str(val).strip() == ''):
            continue
        setattr(resident, field, val)

    if 'household' in updates:
        if not (is_claim and updates['household'] is None):
            resident.household = proposed_hh

    resident.is_senior_citizen = compute_is_senior(resident.birth_date, resident.is_senior_citizen)

    if resident.pending_id_picture:
        resident.id_picture = resident.pending_id_picture
        resident.pending_id_picture = None


def validate_queue_resident(resident, admin_user):
    """Step 1: Admin validates a record and moves it to the Captain's Approval Queue."""
    if resident.request_status != 'PENDING_VALIDATION':
        raise serializers.ValidationError({
            'error': f'{format_resident_id(resident.id)} is not awaiting validation.'
        })
    resident.is_validated = True
    resident.validated_by = admin_user
    resident.validated_at = timezone.now()
    resident.request_status = 'PENDING_APPROVAL'
    resident.rejection_reason = None
    resident._change_reason = f"Validated ({resident.approval_type}) by Admin {admin_user.username}"
    resident.save()


def approve_queue_resident(resident, captain_user):
    """Step 2: Captain approves an Admin-validated record or account claim/update."""
    if resident.request_status != 'PENDING_APPROVAL' or not resident.is_validated:
        raise serializers.ValidationError({
            'error': f'{format_resident_id(resident.id)} must be validated by an Admin before Captain approval.'
        })

    req_type = resident.approval_type or ('NEW' if not resident.is_approved else 'UPDATE')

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
        validate_single_household_head(resident.household, resident.relationship_to_head, exclude_pk=resident.pk)

    resident.pending_updates = {}
    resident.is_approved = True
    resident.approved_by = captain_user
    resident.approved_at = timezone.now()
    resident.request_status = 'NONE'
    resident.approval_type = 'NONE'
    resident.rejection_reason = None
    resident._change_reason = f"Approved ({req_type}) by Captain {captain_user.username}"
    resident.save()


def deny_queue_resident(resident, reason, actor_user, stage_label):
    """
    Denies/returns a record in either the Validation Queue or Approval Queue.
    - Resident-account workflows (NEW with user, CLAIM, UPDATE) preserve REJECTED status + reason
      so the resident can inspect feedback on /profile and resubmit or cancel.
    - Unlinked Excel IMPORT rows (no user account) are removed cleanly from the queue.
    """
    clean_reason = normalize_whitespace(reason) or f"Returned during {stage_label} by {actor_user.username}."
    req_type = resident.approval_type

    if req_type in ('CLAIM', 'UPDATE') or (req_type == 'NEW' and resident.user_id is not None):
        if req_type == 'NEW' and not resident.is_approved:
            resident.is_validated = False
        resident.request_status = 'REJECTED'
        resident.rejection_reason = clean_reason
        resident._change_reason = f"Denied ({req_type}) by {actor_user.username}: {clean_reason}"
        resident.save()
        return 'returned'

    resident._change_reason = f"Denied import/unlinked record by {actor_user.username}: {clean_reason}"
    resident.delete()
    return 'deleted'
