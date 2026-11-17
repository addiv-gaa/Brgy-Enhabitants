import datetime
import json
from django.db.models import Q
from django.utils import timezone
from django.contrib.auth.models import User
from rest_framework import serializers
from rest_framework_simplejwt.serializers import TokenObtainPairSerializer
from rest_framework_gis.serializers import GeoFeatureModelSerializer

from .validators import (
    find_duplicate_resident,
    format_household_id,
    format_resident_id,
    natural_sort_key,
    normalize_compare,
    normalize_whitespace,
    validate_contact_number,
    validate_single_household_head,
)

from .models import (
    Alley,
    Announcement, 
    ReadAnnouncement, 
    Household, 
    Resident,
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
        extra_kwargs = {"password": {"write_only": True}}

    def create(self,validated_data):
        user = User.objects.create_user(**validated_data)
        return user
    
class EventNestedSerializer(serializers.ModelSerializer):
    class Meta:
        model = Event
        fields = ['start_time', 'end_time']

class AnnouncementSerializer(serializers.ModelSerializer):
    author_name = serializers.CharField(source='author.username', read_only=True)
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
            'author', 
            'author_name'
        ]
        read_only_fields = ['author', 'created_at']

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


def build_household_details(household):
    """Returns a unified summary of a Household and its officially approved members."""
    if not household:
        return None
    approved_members = list(household.residents.filter(is_approved=True))
    approved_members.sort(key=lambda m: (0 if m.relationship_to_head == 'Head' else 1, m.last_name or '', m.first_name or '', m.id))
    head = next((m for m in approved_members if m.relationship_to_head == 'Head'), None)
    members_data = [
        {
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
        for m in approved_members
    ]
    return {
        'id': household.id,
        'formatted_id': format_household_id(household.id),
        'address': household.address,
        'purok': normalize_whitespace(household.purok),
        'housing_status': household.housing_status,
        'dwelling_type': household.dwelling_type,
        'head_of_household': f"{head.first_name} {head.last_name}" if head else "No Head Assigned",
        'member_count': len(members_data),
        'residents': members_data,
    }


class ResidentSerializer(serializers.ModelSerializer):
    formatted_id = serializers.ReadOnlyField()
    validated_by_username = serializers.CharField(source='validated_by.username', read_only=True, default=None)
    approved_by_username = serializers.CharField(source='approved_by.username', read_only=True, default=None)
    submitted_by_username = serializers.CharField(source='submitted_by.username', read_only=True, default=None)
    linked_username = serializers.CharField(source='user.username', read_only=True, default=None)
    pending_user_username = serializers.CharField(source='pending_user.username', read_only=True, default=None)
    household_details = serializers.SerializerMethodField()

    class Meta:
        model = Resident
        fields = '__all__'

    def get_household_details(self, obj):
        return build_household_details(obj.household)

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

        if 'purok' in data and isinstance(data['purok'], str):
            data['purok'] = normalize_whitespace(data['purok'])

        effective_emp = data.get('employment_status', getattr(self.instance, 'employment_status', None))
        if effective_emp == 'Unemployed':
            data['occupation'] = ''

        if 'contact_number' in data:
            raw_phone = normalize_whitespace(data.get('contact_number'))
            existing_phone = normalize_whitespace(getattr(self.instance, 'contact_number', '') or '') if self.instance else ''
            if not self.instance or raw_phone != existing_phone:
                data['contact_number'] = validate_contact_number(raw_phone, required=False, field_name='contact_number')

        return data


# --- 2. User-Facing Profile Serializer ---
class ResidentProfileSerializer(serializers.ModelSerializer):
    formatted_id = serializers.ReadOnlyField()
    validated_by_username = serializers.CharField(source='validated_by.username', read_only=True, default=None)
    approved_by_username = serializers.CharField(source='approved_by.username', read_only=True, default=None)
    household_details = serializers.SerializerMethodField()

    class Meta:
        model = Resident
        fields = [
            'id',
            'formatted_id',
            'inhabitant_type',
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
            'approved_by_username',
            'request_status',
            'approval_type',
            'pending_updates',
            'rejection_reason',
        ]
        read_only_fields = fields

    def get_household_details(self, obj):
        return build_household_details(obj.household)


class HouseholdMemberSubmissionSerializer(ResidentProfileSerializer):
    """Lightweight read serializer for household-member drafts submitted by a verified Head."""

    class Meta(ResidentProfileSerializer.Meta):
        fields = [
            f for f in ResidentProfileSerializer.Meta.fields if f != 'household_details'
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
        return normalize_whitespace(value)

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
    file_name = serializers.SerializerMethodField()

    class Meta:
        model = OfficialDocument
        fields = [
            'id', 'title', 'file', 'file_name', 'document_type', 
            'uploaded_by', 'uploaded_by_name', 'uploaded_at', 'is_archived' 
        ]
        read_only_fields = ['uploaded_by', 'uploaded_at']

    def get_uploaded_by_name(self, obj):
        if obj.uploaded_by:
            name = f"{obj.uploaded_by.first_name} {obj.uploaded_by.last_name}".strip()
            return name if name else obj.uploaded_by.username
        return "Unknown"

    def get_file_name(self, obj):
        if obj.file:
            return obj.file.name.split('/')[-1]
        return None

class BarangaySettingsSerializer(serializers.ModelSerializer):
    total_registered_residents = serializers.SerializerMethodField()
    live_residents_count = serializers.SerializerMethodField()

    class Meta:
        model = BarangaySettings
        fields = '__all__'

    def get_live_residents_count(self, obj):
        from .models import Resident
        return Resident.objects.filter(is_approved=True).count()

    def get_total_registered_residents(self, obj):
        if obj.registered_residents_override and obj.registered_residents_override > 0:
            return obj.registered_residents_override
        return self.get_live_residents_count(obj)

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

    class Meta:
        model = OfficialCommitteeMembership
        fields = ['tab', 'tab_name', 'order', 'position']


class OfficialTabSerializer(serializers.ModelSerializer):
    officials_count = serializers.SerializerMethodField()

    class Meta:
        model = OfficialTab
        fields = ['id', 'name', 'description', 'order', 'is_active', 'officials_count', 'created_at']

    def get_officials_count(self, obj):
        return BarangayOfficial.objects.filter(
            Q(tab=obj) | Q(committee_tabs=obj) | Q(committee_memberships__tab=obj)
        ).distinct().count()


class BarangayOfficialSerializer(serializers.ModelSerializer):
    tab_name = serializers.ReadOnlyField(source='tab.name')
    committee_tabs = serializers.PrimaryKeyRelatedField(
        many=True,
        queryset=OfficialTab.objects.all(),
        required=False,
    )
    committee_tab_names = serializers.SerializerMethodField()
    committee_memberships = OfficialCommitteeMembershipSerializer(many=True, read_only=True)

    class Meta:
        model = BarangayOfficial
        fields = '__all__'

    def get_committee_tab_names(self, obj):
        tabs = sorted(obj.committee_tabs.all(), key=lambda t: (natural_sort_key(t.name), t.id))
        return [{'id': t.id, 'name': t.name} for t in tabs]

    def validate_contact_number(self, value):
        raw_phone = normalize_whitespace(value)
        existing_phone = normalize_whitespace(getattr(self.instance, 'contact_number', '') or '') if self.instance else ''
        if self.instance and raw_phone == existing_phone:
            return value or ''
        return validate_contact_number(value, required=False, field_name='contact_number')

    def to_internal_value(self, data):
        # Support FormData clearing all committee_tabs when committee_tabs_submitted=1 is sent without keys
        raw_submitted = data.get('committee_tabs_submitted') if hasattr(data, 'get') else None
        submitted_flag = str(raw_submitted or '').strip().lower() in ('1', 'true', 'yes')
        if submitted_flag and hasattr(data, 'getlist'):
            mutable = data.copy()
            clean_ids = [val for val in mutable.getlist('committee_tabs') if str(val).strip() != '']
            mutable.setlist('committee_tabs', clean_ids)
            data = mutable

        ret = super().to_internal_value(data)

        raw_assignments = data.get('committee_assignments') if hasattr(data, 'get') else None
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

                pos_val = normalize_whitespace(entry.get('position') or '')[:100]
                parsed_assignments.append({'tab_id': tab_id, 'order': order_val, 'position': pos_val})

            ret['_committee_assignments'] = parsed_assignments
            ret['committee_tabs'] = [valid_tabs_by_id[item['tab_id']] for item in parsed_assignments]

        return ret

    def _sync_committee_label(self, instance):
        tabs = sorted(instance.committee_tabs.all(), key=lambda t: (natural_sort_key(t.name), t.id))
        instance.committee = ', '.join(t.name for t in tabs if t.name)
        instance.save(update_fields=['committee'])

    def _sync_committee_memberships(self, instance, parsed_assignments, committee_tabs_provided):
        if instance.tab_id:
            OfficialCommitteeMembership.objects.filter(official=instance, tab_id=instance.tab_id).delete()
            if instance.committee_tabs.filter(id=instance.tab_id).exists():
                instance.committee_tabs.remove(instance.tab_id)

        if parsed_assignments is not None:
            target_tab_ids = {item['tab_id'] for item in parsed_assignments}
            OfficialCommitteeMembership.objects.filter(official=instance).exclude(tab_id__in=target_tab_ids).delete()
            for item in parsed_assignments:
                OfficialCommitteeMembership.objects.update_or_create(
                    official=instance,
                    tab_id=item['tab_id'],
                    defaults={'order': item['order'], 'position': item['position']},
                )
        elif committee_tabs_provided:
            selected_tab_ids = {
                t.id for t in instance.committee_tabs.all()
                if not instance.tab_id or t.id != instance.tab_id
            }
            if instance.tab_id and instance.committee_tabs.filter(id=instance.tab_id).exists():
                instance.committee_tabs.remove(instance.tab_id)
            OfficialCommitteeMembership.objects.filter(official=instance).exclude(tab_id__in=selected_tab_ids).delete()
            for tab_id in selected_tab_ids:
                OfficialCommitteeMembership.objects.get_or_create(
                    official=instance,
                    tab_id=tab_id,
                    defaults={'order': 1, 'position': ''},
                )

    def create(self, validated_data):
        parsed_assignments = validated_data.pop('_committee_assignments', None)
        committee_tabs_provided = 'committee_tabs' in validated_data
        instance = super().create(validated_data)
        self._sync_committee_memberships(instance, parsed_assignments, committee_tabs_provided)
        if parsed_assignments is not None or committee_tabs_provided:
            self._sync_committee_label(instance)
        return instance

    def update(self, instance, validated_data):
        parsed_assignments = validated_data.pop('_committee_assignments', None)
        committee_tabs_provided = 'committee_tabs' in validated_data
        instance = super().update(instance, validated_data)
        self._sync_committee_memberships(instance, parsed_assignments, committee_tabs_provided)
        if parsed_assignments is not None or committee_tabs_provided:
            self._sync_committee_label(instance)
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
