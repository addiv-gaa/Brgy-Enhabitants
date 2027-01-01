import datetime
import json
import os
from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from django.contrib.auth.models import User
from rest_framework import serializers
from rest_framework_simplejwt.serializers import TokenObtainPairSerializer
from rest_framework_gis.serializers import GeoFeatureModelSerializer

from .validators import (
    compute_years_of_residency,
    find_active_captain,
    find_active_secretary,
    find_barangay_official_conflicts,
    find_duplicate_resident,
    format_household_id,
    format_resident_id,
    is_captain_position_title,
    maybe_promote_migrant_type,
    natural_sort_key,
    normalize_compare,
    normalize_employment_and_reason,
    normalize_official_name_key,
    normalize_whitespace,
    parse_residency_start_date,
    resolve_user_display_name,
    validate_age_constrained_resident_fields,
    validate_alley_follows_household,
    validate_alley_name,
    validate_announcement_attachment,
    validate_contact_number,
    validate_official_tab_name_uniqueness,
    validate_password_not_username,
    validate_password_strength,
    validate_single_household_head,
    validate_username,
)

from .models import (
    Alley,
    Announcement, 
    AnnouncementCategory,
    AnnouncementTag,
    announcement_history,
    ReadAnnouncement, 
    Household, 
    Resident,
    ResidentAttachment,
    Notification,
    Event, 
    OfficialDocument,
    BarangaySettings,
    AiQueryStatistic,
    EmergencyContact,
    BarangayOfficial,
    OfficialCommitteeMembership,
    OfficialTab,
    BarangayFAQ,
)

class CustomTokenObtainPairSerializer(TokenObtainPairSerializer):
    @classmethod
    def get_token(cls, user):
        token = super().get_token(user)
        
        # Inject user details
        token['username'] = user.username
        token['first_name'] = user.first_name
        token['display_name'] = resolve_user_display_name(user)
        
        # Extract the specific RBAC role from the UserProfile
        try:
            role = user.otp_profile.role
        except Exception:
            role = 'RESIDENT' # Fallback if profile is missing
            
        token['role'] = role 
        
        import logging
        logging.getLogger(__name__).debug("Generating token for %s with role: %s", user.username, role)
        return token

class UserSerializer(serializers.ModelSerializer):
    class Meta:
        model = User
        fields = ['id', 'username', 'password']
        extra_kwargs = {
            "password": {"write_only": True},
            "username": {"validators": []},
        }

    def validate(self, attrs):
        username = validate_username(
            attrs.get('username'),
            allow_reserved=False,
            check_unique=True,
        )
        password = attrs.get('password') or ''
        validate_password_strength(password, username=username)
        attrs['username'] = username
        return attrs

    def create(self, validated_data):
        user = User.objects.create_user(**validated_data)
        return user
    
class EventNestedSerializer(serializers.ModelSerializer):
    class Meta:
        model = Event
        fields = ['start_time', 'end_time']

class LabelListField(serializers.Field):
    """Lookup-table rows shown to the API as plain names: a list, or one comma-separated string."""

    def __init__(self, model, *, as_text=False, **kwargs):
        self.model = model
        self.as_text = as_text
        super().__init__(**kwargs)

    def get_value(self, dictionary):
        if hasattr(dictionary, 'getlist') and self.field_name in dictionary and not self.as_text:
            values = dictionary.getlist(self.field_name)
            return values[0] if len(values) == 1 else values
        return super().get_value(dictionary)

    def to_representation(self, rows):
        names = [row.name for row in rows.all()]
        return ', '.join(names) if self.as_text else names

    def to_internal_value(self, data):
        if isinstance(data, str) and not self.as_text:
            try:
                data = json.loads(data)
            except ValueError:
                data = [data]
        names = data.split(',') if isinstance(data, str) else data
        if not isinstance(names, list) or not all(isinstance(name, str) for name in names):
            raise serializers.ValidationError('Expected a list of names.')
        unique = {normalize_compare(name): normalize_whitespace(name) for name in names}
        unique.pop('', None)
        max_length = self.model._meta.get_field('name').max_length
        if any(len(name) > max_length for name in unique.values()):
            raise serializers.ValidationError(f'Each name can have at most {max_length} characters.')
        return list(unique.values())

    def get_rows(self, names):
        return [
            self.model.objects.filter(name__iexact=name).first() or self.model.objects.create(name=name)
            for name in names
        ]


class AnnouncementSerializer(serializers.ModelSerializer):
    categories = LabelListField(AnnouncementCategory, required=False)
    tags = LabelListField(AnnouncementTag, as_text=True, required=False, allow_null=True)
    is_archived = serializers.ReadOnlyField()
    is_cancelled = serializers.ReadOnlyField()
    author_name = serializers.CharField(source='author.username', read_only=True)
    author_display_name = serializers.SerializerMethodField()
    cancelled_by_display_name = serializers.SerializerMethodField()
    linked_event_details = EventNestedSerializer(source='linked_event', read_only=True) 
    
    class Meta:
        model = Announcement
        fields = [
            'id', 
            'title', 
            'content', 
            'categories',      
            'is_urgent',       
            'tags',            
            'attachment',      
            'linked_event',    
            'linked_event_details', 
            'created_at', 
            'is_archived',
            'archived_at',
            'is_cancelled',
            'cancelled_at',
            'cancelled_by',
            'cancelled_by_display_name',
            'cancellation_reason',
            'auto_archive_at',
            'cancelled_event_start',
            'cancelled_event_end',
            'author', 
            'author_name',
            'author_display_name',
        ]
        read_only_fields = [
            'author',
            'created_at',
            'is_archived',
            'archived_at',
            'is_cancelled',
            'cancelled_at',
            'cancelled_by',
            'cancellation_reason',
            'auto_archive_at',
            'cancelled_event_start',
            'cancelled_event_end',
        ]

    @transaction.atomic
    def create(self, validated_data):
        categories = self.fields['categories'].get_rows(validated_data.pop('categories', []))
        tags = self.fields['tags'].get_rows(validated_data.pop('tags', None) or [])
        announcement = Announcement(**validated_data)
        # Record one "created" history row that already includes the labels.
        announcement.skip_history_when_saving = True
        announcement.save()
        announcement.categories.set(categories)
        announcement.tags.set(tags)
        del announcement.skip_history_when_saving
        announcement_history.create_historical_record(announcement, '+')
        return announcement

    def get_author_display_name(self, obj):
        return resolve_user_display_name(obj.author) if obj.author else None

    def get_cancelled_by_display_name(self, obj):
        return resolve_user_display_name(obj.cancelled_by) if obj.cancelled_by else None

    def validate_attachment(self, value):
        return validate_announcement_attachment(value, field_name='attachment')

    def validate(self, attrs):
        linked_event = attrs.get('linked_event')
        if linked_event is not None and linked_event.end_time <= timezone.now():
            raise serializers.ValidationError({
                'linked_event': 'Cannot link an announcement to a calendar event that has already ended.'
            })
        return attrs

    def to_internal_value(self, data):
        data = data.copy() if hasattr(data, 'copy') else dict(data)
        if data.get('attachment') in ['', 'null']:
            data['attachment'] = None
        if data.get('linked_event') in ['', 'null']:
            data['linked_event'] = None
        return super().to_internal_value(data)

    def get_is_read(self, obj):
        user = self.context['request'].user
        if user.is_anonymous:
            return False
        return ReadAnnouncement.objects.filter(user=user, announcement=obj).exists()


class NotificationSerializer(serializers.ModelSerializer):
    class Meta:
        model = Notification
        fields = [
            'id',
            'category',
            'severity',
            'title',
            'message',
            'link_url',
            'metadata',
            'is_read',
            'read_at',
            'created_at',
        ]
        read_only_fields = fields


class ResidentAttachmentSerializer(serializers.ModelSerializer):
    url = serializers.SerializerMethodField()
    is_pdf = serializers.SerializerMethodField()
    original_name = serializers.SerializerMethodField()

    class Meta:
        model = ResidentAttachment
        fields = [
            'id',
            'url',
            'original_name',
            'mime_type',
            'file_size',
            'scope',
            'is_pdf',
            'created_at',
        ]
        read_only_fields = fields

    def get_url(self, obj):
        return obj.file.url if obj.file else None

    def get_original_name(self, obj):
        if obj.original_name:
            return obj.original_name
        return os.path.basename(obj.file.name) if obj.file else ''

    def get_is_pdf(self, obj):
        mime = (obj.mime_type or '').lower()
        name = (obj.file.name if obj.file else '') or obj.original_name or ''
        return mime == 'application/pdf' or name.lower().endswith('.pdf')


def serialize_resident_attachments(resident, scope='APPROVED'):
    """Returns serialized attachments for the given scope."""
    if not resident:
        return []
    scoped = [att for att in resident.attachments.all() if att.scope == scope]
    return ResidentAttachmentSerializer(scoped, many=True).data


def build_household_details(
    household,
    include_account_status=False,
    include_member_edit_details=False,
    viewer_user=None,
):
    """Returns a unified summary of a Household and its officially approved members."""
    if not household:
        return None
    approved_members = list(household.residents.filter(is_approved=True).select_related('alley'))
    for member in approved_members:
        member.household = household  # already loaded, with its alley
    approved_members.sort(key=lambda m: (0 if m.relationship_to_head == 'Head' else 1, m.last_name or '', m.first_name or '', m.id))
    head = next((m for m in approved_members if m.relationship_to_head == 'Head'), None)
    today = timezone.localdate()
    viewer_user_id = getattr(viewer_user, 'id', None)
    members_data = []
    for m in approved_members:
        entry = {
            'id': m.id,
            'formatted_id': format_resident_id(m.id),
            'first_name': m.first_name,
            'middle_name': m.middle_name or '',
            'last_name': m.last_name,
            'suffix': m.suffix or '',
            'sex': m.sex,
            'civil_status': m.civil_status,
            'relationship_to_head': m.relationship_to_head,
        }
        if include_account_status:
            age = (
                today.year - m.birth_date.year - ((today.month, today.day) < (m.birth_date.month, m.birth_date.day))
                if m.birth_date
                else None
            )
            entry['has_user_account'] = bool(m.user_id)
            entry['has_pending_claim'] = bool(m.pending_user_id)
            entry['is_adult'] = bool(age is not None and age >= 18)
        if include_member_edit_details and (viewer_user_id is None or m.user_id != viewer_user_id):
            is_head_owned_update = (
                m.approval_type == 'UPDATE'
                and viewer_user_id is not None
                and (
                    m.update_requested_by_id == viewer_user_id
                    or (m.update_requested_by_id is None and m.user_id is None)
                )
            )
            entry.update({
                'inhabitant_type': m.inhabitant_type or 'NON-MIGRANT',
                'residency_start_date': m.residency_start_date.strftime('%Y-%m-%d') if m.residency_start_date else None,
                'years_of_residency': compute_years_of_residency(m.residency_start_date),
                'birth_date': m.birth_date.strftime('%Y-%m-%d') if m.birth_date else None,
                'birth_place': m.birth_place or '',
                'citizenship': m.citizenship or 'Filipino',
                'is_registered_voter': bool(m.is_registered_voter),
                'contact_number': m.contact_number or '',
                'email_address': m.email_address or '',
                'purok': m.purok,
                'occupation': m.occupation or '',
                'employment_status': m.employment_status or 'Not in Labor Force',
                'not_in_labor_force_reason': m.not_in_labor_force_reason or '',
                'highest_education': m.highest_education or '',
                'mothers_first_name': m.mothers_first_name or '',
                'mothers_middle_name': m.mothers_middle_name or '',
                'mothers_last_name': m.mothers_last_name or '',
                'household': m.household_id,
                'household_notes': m.household_notes or '',
                'is_4ps_beneficiary': bool(m.is_4ps_beneficiary),
                'is_senior_citizen': bool(m.is_senior_citizen),
                'is_pwd': bool(m.is_pwd),
                'is_solo_parent': bool(m.is_solo_parent),
                'is_indigenous': bool(m.is_indigenous),
                'is_ofw': bool(m.is_ofw),
                'is_out_of_school': bool(m.is_out_of_school),
                'request_status': m.request_status,
                'approval_type': m.approval_type,
                'update_requested_by': m.update_requested_by_id,
                'update_requested_by_username': m.update_requested_by.username if m.update_requested_by else None,
                'update_requested_by_display_name': (
                    resolve_user_display_name(m.update_requested_by) if m.update_requested_by else None
                ),
            })
            if is_head_owned_update:
                entry['rejection_reason'] = m.rejection_reason
                entry['pending_updates'] = m.pending_updates or {}
                entry['pending_attachments'] = serialize_resident_attachments(m, scope='PENDING')
        members_data.append(entry)
    return {
        'id': household.id,
        'formatted_id': format_household_id(household.id),
        'address': household.address,
        'purok': household.purok,
        'housing_status': household.housing_status,
        'dwelling_type': household.dwelling_type,
        'head_of_household': f"{head.first_name} {head.last_name}" if head else "No Head Assigned",
        'member_count': len(members_data),
        'residents': members_data,
    }


# 4 Sensitive PII Groups masked for non-Admin internal accounts (Welfare statuses remain visible to all internal roles)
SENSITIVE_RESIDENT_PII_FIELDS = (
    'contact_number',
    'email_address',
    'birth_date',
    'birth_place',
    'mothers_first_name',
    'mothers_middle_name',
    'mothers_last_name',
)


def _should_redact_resident_pii(request, instance):
    """
    Returns True when the 4 sensitive PII groups should be redacted for caller:
    - Unauthenticated / missing request: redact
    - superuser or ADMIN: unmasked
    - CAPTAIN: unmasked ONLY for Approval Queue items (PENDING_APPROVAL + ?queue=approval)
    - STAFF / legacy SECRETARY / other roles: always redact
    """
    if not request or not getattr(request, 'user', None) or not request.user.is_authenticated:
        return True
    if request.user.is_superuser:
        return False
    try:
        role = str(request.user.otp_profile.role).upper()
    except Exception:
        role = 'RESIDENT'

    if role == 'ADMIN':
        return False
    if role == 'CAPTAIN':
        params = getattr(request, 'query_params', getattr(request, 'GET', {}))
        queue = str(params.get('queue', '')).strip().lower()
        return not (queue == 'approval' and getattr(instance, 'request_status', None) == 'PENDING_APPROVAL')
    return True


class ResidentSerializer(serializers.ModelSerializer):
    formatted_id = serializers.ReadOnlyField()
    purok = serializers.CharField(max_length=50)
    id_picture = serializers.ImageField(read_only=True)
    pending_id_picture = serializers.ImageField(read_only=True)
    validated_by_username = serializers.CharField(source='validated_by.username', read_only=True, default=None)
    validated_by_display_name = serializers.SerializerMethodField()
    approved_by_username = serializers.CharField(source='approved_by.username', read_only=True, default=None)
    approved_by_display_name = serializers.SerializerMethodField()
    submitted_by_username = serializers.CharField(source='submitted_by.username', read_only=True, default=None)
    submitted_by_display_name = serializers.SerializerMethodField()
    update_requested_by_username = serializers.CharField(source='update_requested_by.username', read_only=True, default=None)
    update_requested_by_display_name = serializers.SerializerMethodField()
    linked_username = serializers.CharField(source='user.username', read_only=True, default=None)
    linked_display_name = serializers.SerializerMethodField()
    pending_user_username = serializers.CharField(source='pending_user.username', read_only=True, default=None)
    pending_user_display_name = serializers.SerializerMethodField()
    years_of_residency = serializers.SerializerMethodField()
    household_details = serializers.SerializerMethodField()
    attachments = serializers.SerializerMethodField()
    pending_attachments = serializers.SerializerMethodField()

    class Meta:
        model = Resident
        exclude = ('alley',)
        read_only_fields = (
            'adult_account_notified_at',
            'user',
            'pending_user',
            'validated_by',
            'validated_at',
            'approved_by',
            'approved_at',
            'submitted_by',
            'update_requested_by',
            'is_validated',
            'is_approved',
            'request_status',
            'approval_type',
            'pending_updates',
            'rejection_reason',
            'created_at',
            'updated_at',
        )

    def get_validated_by_display_name(self, obj):
        return resolve_user_display_name(obj.validated_by) if obj.validated_by else None

    def get_approved_by_display_name(self, obj):
        return resolve_user_display_name(obj.approved_by) if obj.approved_by else None

    def get_submitted_by_display_name(self, obj):
        return resolve_user_display_name(obj.submitted_by) if obj.submitted_by else None

    def get_update_requested_by_display_name(self, obj):
        return resolve_user_display_name(obj.update_requested_by) if obj.update_requested_by else None

    def get_linked_display_name(self, obj):
        return resolve_user_display_name(obj.user) if obj.user else None

    def get_pending_user_display_name(self, obj):
        return resolve_user_display_name(obj.pending_user) if obj.pending_user else None

    def get_years_of_residency(self, obj):
        return compute_years_of_residency(obj.residency_start_date)

    def get_household_details(self, obj):
        return build_household_details(obj.household)

    def get_attachments(self, obj):
        return serialize_resident_attachments(obj, scope='APPROVED')

    def get_pending_attachments(self, obj):
        return serialize_resident_attachments(obj, scope='PENDING')

    def to_representation(self, instance):
        ret = super().to_representation(instance)
        redact = _should_redact_resident_pii(self.context.get('request'), instance)
        ret['pii_redacted'] = redact
        if redact:
            for field in SENSITIVE_RESIDENT_PII_FIELDS:
                if field in ret:
                    ret[field] = None
            ret['id_picture'] = None
            ret['pending_id_picture'] = None
            ret['attachments'] = []
            ret['pending_attachments'] = []
            if isinstance(ret.get('pending_updates'), dict):
                ret['pending_updates'] = {
                    k: v
                    for k, v in ret['pending_updates'].items()
                    if k not in SENSITIVE_RESIDENT_PII_FIELDS
                }
        return ret

    def validate_purok(self, value):
        return validate_alley_name(value)

    def update(self, instance, validated_data):
        if 'household' in validated_data:
            instance.move_to_household(validated_data['household'])
        return super().update(instance, validated_data)

    def validate(self, data):
        for name_field in ('first_name', 'middle_name', 'last_name', 'suffix'):
            if name_field in data and isinstance(data[name_field], str):
                data[name_field] = normalize_whitespace(data[name_field])

        first_name = data.get('first_name', getattr(self.instance, 'first_name', ''))
        middle_name = data.get('middle_name', getattr(self.instance, 'middle_name', ''))
        last_name = data.get('last_name', getattr(self.instance, 'last_name', ''))
        suffix = data.get('suffix', getattr(self.instance, 'suffix', ''))
        birth_date = data.get('birth_date', getattr(self.instance, 'birth_date', None))

        exclude_pk = self.instance.pk if self.instance else None
        identity_changed = True
        if self.instance:
            old_key = (
                normalize_compare(self.instance.first_name),
                normalize_compare(self.instance.middle_name),
                normalize_compare(self.instance.last_name),
                normalize_compare(self.instance.suffix),
                self.instance.birth_date,
            )
            new_key = (
                normalize_compare(first_name),
                normalize_compare(middle_name),
                normalize_compare(last_name),
                normalize_compare(suffix),
                birth_date,
            )
            identity_changed = (old_key != new_key)

        if identity_changed or not self.instance:
            dup = find_duplicate_resident(
                first_name=first_name,
                middle_name=middle_name,
                last_name=last_name,
                suffix=suffix,
                birth_date=birth_date,
                exclude_pk=exclude_pk,
            )
            if dup:
                location_label = (
                    "the Resident Directory"
                    if dup.is_approved
                    else ("the Approval Queue" if dup.request_status == 'PENDING_APPROVAL' else "the Validation Queue")
                )
                raise serializers.ValidationError({
                    "error": (
                        f"Duplicate record detected: {first_name} {last_name} "
                        f"({birth_date}) already exists under {format_resident_id(dup.id)} in {location_label}."
                    )
                })

        household = data.get('household', getattr(self.instance, 'household', None))
        relationship = data.get('relationship_to_head', getattr(self.instance, 'relationship_to_head', 'Other'))
        validate_single_household_head(household, relationship, exclude_pk=exclude_pk)
        validate_alley_follows_household(
            data.get('purok', ''), household, getattr(self.instance, 'household_id', None),
        )

        effective_emp = data.get('employment_status', getattr(self.instance, 'employment_status', None))
        effective_reason = data.get('not_in_labor_force_reason', getattr(self.instance, 'not_in_labor_force_reason', ''))
        effective_occ = data.get('occupation', getattr(self.instance, 'occupation', ''))
        norm_emp, norm_reason, norm_occ = normalize_employment_and_reason(
            effective_emp,
            effective_reason,
            effective_occ,
        )
        if 'employment_status' in data or self.instance is None:
            data['employment_status'] = norm_emp
        if (
            'not_in_labor_force_reason' in data
            or 'employment_status' in data
            or norm_emp != 'Not in Labor Force'
        ):
            data['not_in_labor_force_reason'] = norm_reason
        if 'occupation' in data or norm_emp == 'Unemployed':
            data['occupation'] = norm_occ

        if 'residency_start_date' in data:
            data['residency_start_date'] = parse_residency_start_date(
                data.get('residency_start_date'),
                birth_date=birth_date,
            )
        elif 'birth_date' in data and self.instance and self.instance.residency_start_date:
            parse_residency_start_date(
                self.instance.residency_start_date,
                birth_date=birth_date,
            )

        if 'inhabitant_type' in data or 'residency_start_date' in data or not self.instance:
            effective_type = data.get('inhabitant_type', getattr(self.instance, 'inhabitant_type', 'NON-MIGRANT'))
            effective_start = data.get('residency_start_date', getattr(self.instance, 'residency_start_date', None))
            can_auto_promote = bool(self.instance and self.instance.is_approved)
            if can_auto_promote:
                next_type, _ = maybe_promote_migrant_type(effective_type, effective_start)
            else:
                next_type, _ = maybe_promote_migrant_type(effective_type, None)
            if 'inhabitant_type' in data or next_type != effective_type:
                data['inhabitant_type'] = next_type

        if 'contact_number' in data:
            raw_phone = normalize_whitespace(data.get('contact_number'))
            existing_phone = normalize_whitespace(getattr(self.instance, 'contact_number', '') or '') if self.instance else ''
            if not self.instance or raw_phone != existing_phone:
                data['contact_number'] = validate_contact_number(raw_phone, required=False, field_name='contact_number')

        validate_age_constrained_resident_fields(
            birth_date=birth_date,
            is_registered_voter=data.get('is_registered_voter', getattr(self.instance, 'is_registered_voter', False)),
            employment_status=norm_emp,
            occupation=norm_occ,
            civil_status=data.get('civil_status', getattr(self.instance, 'civil_status', '')),
            contact_number=None,
            enforce_phone_if_present=False,
        )

        return data


# --- 2. User-Facing Profile Serializer ---
class ResidentProfileSerializer(serializers.ModelSerializer):
    formatted_id = serializers.ReadOnlyField()
    id_picture = serializers.ImageField(read_only=True)
    pending_id_picture = serializers.ImageField(read_only=True)
    validated_by_username = serializers.CharField(source='validated_by.username', read_only=True, default=None)
    validated_by_display_name = serializers.SerializerMethodField()
    approved_by_username = serializers.CharField(source='approved_by.username', read_only=True, default=None)
    approved_by_display_name = serializers.SerializerMethodField()
    years_of_residency = serializers.SerializerMethodField()
    household_details = serializers.SerializerMethodField()
    attachments = serializers.SerializerMethodField()
    pending_attachments = serializers.SerializerMethodField()

    class Meta:
        model = Resident
        fields = [
            'id',
            'formatted_id',
            'inhabitant_type',
            'residency_start_date',
            'years_of_residency',
            'first_name',
            'middle_name',
            'last_name',
            'suffix',
            'birth_date',
            'birth_place',
            'civil_status',
            'citizenship',
            'sex',
            'is_registered_voter',
            'contact_number',
            'email_address',
            'purok',
            'occupation',
            'employment_status',
            'not_in_labor_force_reason',
            'highest_education',
            'mothers_first_name',
            'mothers_middle_name',
            'mothers_last_name',
            'household',
            'relationship_to_head',
            'household_notes',
            'household_details',
            'id_picture',
            'pending_id_picture',
            'attachments',
            'pending_attachments',
            'is_4ps_beneficiary',
            'is_senior_citizen',
            'is_pwd',
            'is_solo_parent',
            'is_indigenous',
            'is_ofw',
            'is_out_of_school',
            'is_approved',
            'is_validated',
            'validated_by_username',
            'validated_by_display_name',
            'approved_by_username',
            'approved_by_display_name',
            'request_status',
            'approval_type',
            'pending_updates',
            'rejection_reason',
        ]
        read_only_fields = fields

    def get_validated_by_display_name(self, obj):
        return resolve_user_display_name(obj.validated_by) if obj.validated_by else None

    def get_approved_by_display_name(self, obj):
        return resolve_user_display_name(obj.approved_by) if obj.approved_by else None

    def get_years_of_residency(self, obj):
        return compute_years_of_residency(obj.residency_start_date)

    def get_household_details(self, obj):
        is_verified_head = bool(obj.is_approved and obj.relationship_to_head == 'Head' and obj.user_id)
        return build_household_details(
            obj.household,
            include_account_status=is_verified_head,
            include_member_edit_details=is_verified_head,
            viewer_user=obj.user if is_verified_head else None,
        )

    def get_attachments(self, obj):
        return serialize_resident_attachments(obj, scope='APPROVED')

    def get_pending_attachments(self, obj):
        return serialize_resident_attachments(obj, scope='PENDING')


class HouseholdMemberSubmissionSerializer(ResidentProfileSerializer):
    """Lightweight read serializer for household-member drafts submitted by a verified Head."""

    class Meta(ResidentProfileSerializer.Meta):
        fields = [
            f for f in ResidentProfileSerializer.Meta.fields if f not in ('household_details', 'pending_attachments')
        ] + ['created_at', 'updated_at']
        read_only_fields = fields


# --- 3. Mini Resident Serializer (Nested inside the Map Details Panel) ---
class ResidentMiniSerializer(serializers.ModelSerializer):
    formatted_id = serializers.ReadOnlyField()

    class Meta:
        model = Resident
        fields = [
            'id', 'formatted_id', 'first_name', 'last_name', 'sex', 'civil_status', 'relationship_to_head',
            'is_4ps_beneficiary', 'is_senior_citizen', 'is_pwd', 'is_solo_parent',
            'is_indigenous', 'is_ofw', 'is_out_of_school'
        ]


class HouseholdSerializer(GeoFeatureModelSerializer):
    purok = serializers.CharField(max_length=50, required=False, allow_blank=True)
    residents = serializers.SerializerMethodField()

    head_of_household = serializers.SerializerMethodField()
    member_count = serializers.SerializerMethodField()
    is_4ps_beneficiary = serializers.SerializerMethodField()
    is_senior_citizen = serializers.SerializerMethodField()
    is_pwd = serializers.SerializerMethodField()
    is_solo_parent = serializers.SerializerMethodField()
    is_indigenous = serializers.SerializerMethodField()
    is_ofw = serializers.SerializerMethodField()
    is_out_of_school = serializers.SerializerMethodField()

    class Meta:
        model = Household
        geo_field = 'location'
        fields = [
            'id', 'address', 'purok', 'housing_status', 'dwelling_type',
            'head_of_household', 'member_count', 'residents',
            'is_4ps_beneficiary', 'is_senior_citizen', 'is_pwd', 'is_solo_parent',
            'is_indigenous', 'is_ofw', 'is_out_of_school'
        ]

    def validate_purok(self, value):
        return validate_alley_name(value)

    @transaction.atomic
    def update(self, instance, validated_data):
        old_alley_id = instance.alley_id
        household = super().update(instance, validated_data)
        if old_alley_id and not household.alley_id:
            # The members still live there, so they keep the alley themselves.
            household.residents.update(alley=old_alley_id)
        return household

    def _approved_residents(self, obj):
        return [r for r in obj.residents.all() if r.is_approved]

    def get_residents(self, obj):
        return ResidentMiniSerializer(self._approved_residents(obj), many=True).data

    def get_head_of_household(self, obj):
        head = next((r for r in self._approved_residents(obj) if r.relationship_to_head == 'Head'), None)
        if head:
            return f"{head.first_name} {head.last_name}"
        return "No Head Assigned"

    def get_member_count(self, obj):
        return len(self._approved_residents(obj))

    def get_is_4ps_beneficiary(self, obj):
        return any(r.is_4ps_beneficiary for r in self._approved_residents(obj))

    def get_is_senior_citizen(self, obj):
        return any(r.is_senior_citizen for r in self._approved_residents(obj))

    def get_is_pwd(self, obj):
        return any(r.is_pwd for r in self._approved_residents(obj))

    def get_is_solo_parent(self, obj):
        return any(r.is_solo_parent for r in self._approved_residents(obj))

    def get_is_indigenous(self, obj):
        return any(r.is_indigenous for r in self._approved_residents(obj))

    def get_is_ofw(self, obj):
        return any(r.is_ofw for r in self._approved_residents(obj))

    def get_is_out_of_school(self, obj):
        return any(r.is_out_of_school for r in self._approved_residents(obj))
    
class EventSerializer(serializers.ModelSerializer):
    class Meta:
        model = Event
        fields = '__all__'
        read_only_fields = ['organizer', 'created_at']

    def validate(self, data):
        start_time = data.get('start_time') or (self.instance.start_time if self.instance else None)
        end_time = data.get('end_time') or (self.instance.end_time if self.instance else None)

        # On create (not update of historical event), enforce start_time is present or future
        if not self.instance:
            if start_time and start_time < timezone.now() - datetime.timedelta(minutes=5):
                raise serializers.ValidationError({"start_time": "Event start time cannot be in the past."})

        if start_time and end_time:
            if end_time < start_time:
                raise serializers.ValidationError({"end_time": "Event end time cannot be before start time."})

        return data

class OfficialDocumentSerializer(serializers.ModelSerializer):
    uploaded_by_name = serializers.SerializerMethodField()
    uploaded_by_username = serializers.CharField(source='uploaded_by.username', read_only=True, default=None)
    uploaded_by_display_name = serializers.SerializerMethodField()
    file_name = serializers.SerializerMethodField()

    class Meta:
        model = OfficialDocument
        fields = [
            'id', 'title', 'file', 'file_name', 'document_type',
            'uploaded_by', 'uploaded_by_name', 'uploaded_by_username',
            'uploaded_by_display_name', 'uploaded_at', 'is_archived', 'admin_only',
        ]
        read_only_fields = ['uploaded_by', 'uploaded_at', 'admin_only']

    def get_uploaded_by_display_name(self, obj):
        return resolve_user_display_name(obj.uploaded_by) if obj.uploaded_by else None

    def get_uploaded_by_name(self, obj):
        if obj.uploaded_by:
            return resolve_user_display_name(obj.uploaded_by) or obj.uploaded_by.username
        return "Unknown"

    def get_file_name(self, obj):
        if obj.file:
            return obj.file.name.split('/')[-1]
        return None

class BarangaySettingsSerializer(serializers.ModelSerializer):
    captain_name = serializers.SerializerMethodField()
    secretary_name = serializers.SerializerMethodField()
    total_registered_residents = serializers.SerializerMethodField()
    live_residents_count = serializers.SerializerMethodField()

    class Meta:
        model = BarangaySettings
        fields = '__all__'

    def get_captain_name(self, obj):
        captain = find_active_captain()
        return captain.name if captain else ''

    def get_secretary_name(self, obj):
        secretary = find_active_secretary()
        return secretary.name if secretary else ''

    def get_live_residents_count(self, obj):
        from .models import Resident
        return Resident.objects.filter(is_approved=True).count()

    def get_total_registered_residents(self, obj):
        if obj.registered_residents_override and obj.registered_residents_override > 0:
            return obj.registered_residents_override
        return self.get_live_residents_count(obj)

    def validate_official_contact_number(self, value):
        raw_phone = normalize_whitespace(value)
        existing_phone = normalize_whitespace(getattr(self.instance, 'official_contact_number', '') or '') if self.instance else ''
        if self.instance and raw_phone == existing_phone:
            return value or ''
        return validate_contact_number(value, required=False, field_name='official_contact_number')

class EmergencyContactSerializer(serializers.ModelSerializer):
    class Meta:
        model = EmergencyContact
        fields = '__all__'

class AiQueryStatisticSerializer(serializers.ModelSerializer):
    class Meta:
        model = AiQueryStatistic
        # We include 'created_at' as it's required for the chart's monthly buckets
        fields = ['id', 'user', 'prompt', 'response', 'created_at']
class OfficialCommitteeMembershipSerializer(serializers.ModelSerializer):
    tab_name = serializers.ReadOnlyField(source='tab.name')
    reports_to_name = serializers.ReadOnlyField(source='reports_to.name')

    class Meta:
        model = OfficialCommitteeMembership
        fields = ['tab', 'tab_name', 'order', 'position', 'reports_to', 'reports_to_name']


class OfficialTabSerializer(serializers.ModelSerializer):
    officials_count = serializers.SerializerMethodField()

    class Meta:
        model = OfficialTab
        fields = ['id', 'name', 'description', 'order', 'is_active', 'officials_count', 'created_at']

    def get_officials_count(self, obj):
        return BarangayOfficial.objects.filter(
            Q(tab=obj) | Q(committee_memberships__tab=obj)
        ).distinct().count()

    def validate_name(self, value):
        return validate_official_tab_name_uniqueness(
            value,
            exclude_pk=self.instance.pk if self.instance else None,
        )


class BarangayOfficialSerializer(serializers.ModelSerializer):
    tab_name = serializers.ReadOnlyField(source='tab.name')
    reports_to = serializers.PrimaryKeyRelatedField(
        queryset=BarangayOfficial.objects.all(),
        required=False,
        allow_null=True,
    )
    reports_to_name = serializers.ReadOnlyField(source='reports_to.name')
    committee_tabs = serializers.PrimaryKeyRelatedField(
        many=True,
        queryset=OfficialTab.objects.all(),
        required=False,
    )
    committee = serializers.ReadOnlyField()
    committee_tab_names = serializers.SerializerMethodField()
    committee_memberships = OfficialCommitteeMembershipSerializer(many=True, read_only=True)

    class Meta:
        model = BarangayOfficial
        fields = '__all__'

    def get_committee_tab_names(self, obj):
        tabs = sorted(obj.committee_tabs.all(), key=lambda t: (natural_sort_key(t.name), t.id))
        return [{'id': t.id, 'name': t.name} for t in tabs]

    def validate_name(self, value):
        cleaned = normalize_whitespace(value)
        if not cleaned:
            raise serializers.ValidationError('Official name cannot be empty.')
        return cleaned

    def validate_position(self, value):
        cleaned = normalize_whitespace(value)
        if not cleaned:
            raise serializers.ValidationError('Position cannot be empty.')
        return cleaned

    def validate_contact_number(self, value):
        raw_phone = normalize_whitespace(value)
        existing_phone = normalize_whitespace(getattr(self.instance, 'contact_number', '') or '') if self.instance else ''
        if self.instance and raw_phone == existing_phone:
            return value or ''
        return validate_contact_number(value, required=False, field_name='contact_number')

    def to_internal_value(self, data):
        # Support FormData clearing committee_tabs or reports_to ("", "null", "undefined")
        has_get = hasattr(data, 'get')
        submitted_flag = str(data.get('committee_tabs_submitted') if has_get else '' or '').strip().lower() in ('1', 'true', 'yes')
        raw_reports_to = data.get('reports_to') if has_get and 'reports_to' in data else None
        needs_null_reports_to = (
            has_get
            and 'reports_to' in data
            and str(raw_reports_to or '').strip().lower() in ('', 'null', 'none', 'undefined')
        )
        if (submitted_flag or needs_null_reports_to) and has_get:
            mutable = data.copy()
            if submitted_flag and hasattr(mutable, 'getlist'):
                clean_ids = [val for val in mutable.getlist('committee_tabs') if str(val).strip() != '']
                mutable.setlist('committee_tabs', clean_ids)
            if needs_null_reports_to:
                if hasattr(mutable, 'setlist'):
                    mutable['reports_to'] = ''
                else:
                    mutable['reports_to'] = None
            data = mutable

        ret = super().to_internal_value(data)
        if needs_null_reports_to:
            ret['reports_to'] = None

        raw_assignments = data.get('committee_assignments') if has_get else None
        if raw_assignments is not None:
            if isinstance(raw_assignments, str):
                try:
                    loaded = json.loads(raw_assignments) if raw_assignments.strip() else []
                except json.JSONDecodeError:
                    raise serializers.ValidationError({'committee_assignments': 'Invalid JSON payload for committee assignments.'})
            else:
                loaded = raw_assignments

            if not isinstance(loaded, list):
                raise serializers.ValidationError({'committee_assignments': 'committee_assignments must be a list.'})

            primary_tab = ret.get('tab', self.instance.tab if self.instance else None)
            primary_tab_id = primary_tab.id if primary_tab else None
            valid_tabs_by_id = {t.id: t for t in OfficialTab.objects.all()}
            seen_tabs = set()
            parsed_assignments = []

            for entry in loaded:
                if not isinstance(entry, dict):
                    raise serializers.ValidationError({'committee_assignments': 'Each committee assignment must be an object.'})
                try:
                    tab_id = int(entry.get('tab'))
                except (TypeError, ValueError):
                    raise serializers.ValidationError({'committee_assignments': 'Invalid committee tab ID.'})
                if tab_id not in valid_tabs_by_id:
                    raise serializers.ValidationError({'committee_assignments': f'Committee tab ID {tab_id} does not exist.'})
                if primary_tab_id and tab_id == primary_tab_id:
                    continue
                if tab_id in seen_tabs:
                    continue
                seen_tabs.add(tab_id)

                raw_order = entry.get('order', 1)
                try:
                    order_val = int(raw_order)
                except (TypeError, ValueError):
                    raise serializers.ValidationError({'committee_assignments': f'Hierarchy order for tab {tab_id} must be an integer.'})
                if order_val < 0:
                    raise serializers.ValidationError({'committee_assignments': 'Hierarchy order cannot be negative.'})

                raw_sub_parent = entry.get('reports_to', None)
                if raw_sub_parent is None or str(raw_sub_parent).strip().lower() in ('', 'null', 'none', 'undefined'):
                    sub_parent_id = None
                else:
                    try:
                        sub_parent_id = int(raw_sub_parent)
                    except (TypeError, ValueError):
                        raise serializers.ValidationError({'committee_assignments': f'Invalid supervisor ID for committee tab {tab_id}.'})
                    if not BarangayOfficial.objects.filter(pk=sub_parent_id).exists():
                        raise serializers.ValidationError({'committee_assignments': f'Supervisor official ID {sub_parent_id} does not exist.'})
                    if self.instance and sub_parent_id == self.instance.pk:
                        raise serializers.ValidationError({'committee_assignments': 'An official cannot report to themselves within a committee.'})

                pos_val = normalize_whitespace(entry.get('position') or '')[:100]
                parsed_assignments.append({
                    'tab_id': tab_id,
                    'order': order_val,
                    'position': pos_val,
                    'reports_to_id': sub_parent_id,
                })

            ret['_committee_assignments'] = parsed_assignments
            ret['committee_tabs'] = [valid_tabs_by_id[item['tab_id']] for item in parsed_assignments]

        return ret

    def validate(self, attrs):
        attrs = super().validate(attrs)

        name_changed = (not self.instance) or (
            'name' in attrs
            and normalize_official_name_key(attrs['name']) != normalize_official_name_key(self.instance.name)
        )
        became_primary_captain = (
            ('position' in attrs or not self.instance)
            and is_captain_position_title(attrs.get('position', ''))
            and (not self.instance or not is_captain_position_title(self.instance.position))
        )

        parsed_assignments = attrs.get('_committee_assignments')
        new_captain_committee_positions = []
        if parsed_assignments:
            existing_mem_positions = {}
            if self.instance:
                existing_mem_positions = {
                    m.tab_id: m.position for m in self.instance.committee_memberships.all()
                }
            for item in parsed_assignments:
                pos = item.get('position') or ''
                if is_captain_position_title(pos):
                    prev_pos = existing_mem_positions.get(item['tab_id'], '')
                    if not is_captain_position_title(prev_pos):
                        new_captain_committee_positions.append(pos)

        conflict_errors = find_barangay_official_conflicts(
            name=attrs.get('name', ''),
            check_name=name_changed,
            check_primary_captain=became_primary_captain,
            committee_positions=new_captain_committee_positions,
            exclude_pk=self.instance.pk if self.instance else None,
        )
        if conflict_errors:
            raise serializers.ValidationError(conflict_errors)

        if not self.instance:
            return attrs

        official_id = self.instance.pk
        primary_parent = attrs.get('reports_to', self.instance.reports_to)
        if primary_parent is not None:
            if primary_parent.pk == official_id:
                raise serializers.ValidationError({'reports_to': 'An official cannot report to themselves.'})
            parent_lookup = dict(BarangayOfficial.objects.values_list('id', 'reports_to_id'))
            parent_lookup[official_id] = primary_parent.pk
            seen = set()
            cursor = official_id
            while cursor is not None:
                if cursor in seen:
                    raise serializers.ValidationError({
                        'reports_to': 'Circular reporting hierarchy detected. Choose a different supervisor.'
                    })
                seen.add(cursor)
                cursor = parent_lookup.get(cursor)

        if parsed_assignments:
            all_primary_parents = dict(BarangayOfficial.objects.values_list('id', 'reports_to_id'))
            all_primary_tabs = dict(BarangayOfficial.objects.values_list('id', 'tab_id'))
            for item in parsed_assignments:
                sub_parent_id = item.get('reports_to_id')
                if not sub_parent_id:
                    continue
                tab_id = item['tab_id']
                tab_parent_map = {}
                for oid, ptid in all_primary_tabs.items():
                    if ptid == tab_id and all_primary_parents.get(oid):
                        tab_parent_map[oid] = all_primary_parents[oid]
                for mem in OfficialCommitteeMembership.objects.filter(tab_id=tab_id).values('official_id', 'reports_to_id'):
                    if mem['reports_to_id']:
                        tab_parent_map[mem['official_id']] = mem['reports_to_id']
                tab_parent_map[official_id] = sub_parent_id
                seen = set()
                cursor = official_id
                while cursor is not None:
                    if cursor in seen:
                        raise serializers.ValidationError({
                            'committee_assignments': f'Circular reporting hierarchy detected inside committee tab {tab_id}.'
                        })
                    seen.add(cursor)
                    cursor = tab_parent_map.get(cursor)

        return attrs

    def _save_committees(self, instance, assignments, tabs):
        """Stores the committee list given as detailed assignments or as plain tabs (None = not sent)."""
        memberships = instance.committee_memberships
        if instance.tab_id:
            memberships.filter(tab_id=instance.tab_id).delete()
        if assignments is not None:
            memberships.exclude(tab_id__in=[item['tab_id'] for item in assignments]).delete()
            for item in assignments:
                memberships.update_or_create(
                    tab_id=item['tab_id'],
                    defaults={key: item[key] for key in ('order', 'position', 'reports_to_id')},
                )
        elif tabs is not None:
            memberships.exclude(tab__in=tabs).delete()
            for tab in tabs:
                if tab.pk != instance.tab_id:
                    memberships.get_or_create(tab=tab)
        # The view prefetched these before the change.
        getattr(instance, '_prefetched_objects_cache', {}).clear()

    def create(self, validated_data):
        assignments = validated_data.pop('_committee_assignments', None)
        tabs = validated_data.pop('committee_tabs', None)
        instance = super().create(validated_data)
        self._save_committees(instance, assignments, tabs)
        return instance

    def update(self, instance, validated_data):
        assignments = validated_data.pop('_committee_assignments', None)
        tabs = validated_data.pop('committee_tabs', None)
        instance = super().update(instance, validated_data)
        self._save_committees(instance, assignments, tabs)
        return instance


class BarangayFAQSerializer(serializers.ModelSerializer):
    category_display = serializers.CharField(source='get_category_display', read_only=True)

    class Meta:
        model = BarangayFAQ
        fields = ['id', 'question', 'answer', 'category', 'category_display', 'order', 'is_active', 'created_at', 'updated_at']


class AlleySerializer(serializers.ModelSerializer):
    class Meta:
        model = Alley
        fields = ['id', 'name', 'is_active', 'created_at']

    def validate_name(self, value):
        cleaned = normalize_whitespace(value)
        if not cleaned:
            raise serializers.ValidationError('Alley name cannot be empty.')
        if cleaned.lower() == 'unassigned':
            raise serializers.ValidationError('"Unassigned" is reserved and cannot be created as an Alley.')
        qs = Alley.objects.filter(name__iexact=cleaned)
        if self.instance:
            qs = qs.exclude(pk=self.instance.pk)
        if qs.exists():
            raise serializers.ValidationError(f'Alley "{cleaned}" already exists.')
        return cleaned
