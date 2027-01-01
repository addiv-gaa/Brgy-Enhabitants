import os
import uuid
from django.contrib.gis.db import models
from django.contrib.auth.models import User
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.files.storage import default_storage
from django.core.validators import MaxValueValidator, MinValueValidator
from django.db import transaction
from django.db.models import Value
from django.db.models.functions import Coalesce
from django.db.models.signals import post_delete, pre_delete
from django.dispatch import receiver
from simple_history.models import HistoricalRecords
from datetime import date

IMAGE_EXTENSIONS = {'.jpg', '.jpeg', '.png', '.webp'}


class UserProfile(models.Model):
    # --- NEW: User Roles for RBAC ---
    ROLE_CHOICES = [
        ('RESIDENT', 'Resident'),
        ('STAFF', 'Staff'),
        ('ADMIN', 'Admin'),
        ('CAPTAIN', 'Captain'),
    ]

    user = models.OneToOneField(User, on_delete=models.CASCADE, related_name='otp_profile')
    role = models.CharField(max_length=20, choices=ROLE_CHOICES, default='RESIDENT') # New Role Field
    display_name = models.CharField(max_length=100, blank=True, default='')
    must_change_password = models.BooleanField(default=False)
    
    history = HistoricalRecords()

    def __str__(self):
        return f"{self.user.email} - {self.get_role_display()}"


class AiQueryStatistic(models.Model):
    user = models.ForeignKey(User, on_delete=models.SET_NULL, null=True, blank=True)
    prompt = models.TextField()
    response = models.TextField()
    created_at = models.DateTimeField(auto_now_add=True)
    history = HistoricalRecords()

    def __str__(self):
        return f"Query by {self.user} at {self.created_at}"


class Event(models.Model):
    TAG_CHOICES = [
        ('GENERAL', 'General'),
        ('SK', 'Sangguniang Kabataan'),
        ('HEALTH', 'Health & Medical'),
        ('SENIOR', 'Senior Citizens'),
        ('WELFARE', 'Social Welfare'),
    ]
    
    title = models.CharField(max_length=255)
    description = models.TextField(blank=True, null=True)
    event_type = models.CharField(max_length=20, choices=[('ACTIVITY', 'Barangay Activity'), ('ABSENCE', 'Official Absence'), ('AGENDA', 'Barangay Official Events / Agenda')], default='ACTIVITY') 
    
    # NEW FIELDS
    tags = models.CharField(max_length=20, choices=TAG_CHOICES, default='GENERAL')
    image_banner = models.ImageField(upload_to='event_banners/', blank=True, null=True)
    
    start_time = models.DateTimeField()
    end_time = models.DateTimeField()
    organizer = models.ForeignKey(User, on_delete=models.SET_NULL, null=True)
    created_at = models.DateTimeField(auto_now_add=True)
    history = HistoricalRecords()

    def __str__(self):
        return f"[{self.get_tags_display()}] {self.title}"


class AnnouncementCategory(models.Model):
    name = models.CharField(max_length=100, unique=True)

    class Meta:
        ordering = ['id']
        verbose_name_plural = 'Announcement categories'

    def __str__(self):
        return self.name


class AnnouncementTag(models.Model):
    name = models.CharField(max_length=255, unique=True)

    class Meta:
        ordering = ['id']

    def __str__(self):
        return self.name


announcement_history = HistoricalRecords(m2m_fields=['categories', 'tags'])


class Announcement(models.Model):
    title = models.CharField(max_length=255)
    content = models.TextField()
    
    categories = models.ManyToManyField(AnnouncementCategory, blank=True, related_name='announcements')
    
    # --- Rich Features ---
    is_urgent = models.BooleanField(default=False, help_text="Will highlight the announcement in red on the feed")
    tags = models.ManyToManyField(AnnouncementTag, blank=True, related_name='announcements')
    attachment = models.FileField(upload_to='announcement_media/', blank=True, null=True)
    
    # YES: This links directly to your existing Event model for the Calendar!
    linked_event = models.ForeignKey(
        Event, 
        on_delete=models.SET_NULL, 
        null=True, 
        blank=True, 
        related_name='announcements',
        help_text="Optional: Link this announcement to a specific calendar event"
    )

    created_at = models.DateTimeField(auto_now_add=True)
    author = models.ForeignKey(User, on_delete=models.CASCADE)
    archived_at = models.DateTimeField(null=True, blank=True)
    cancelled_at = models.DateTimeField(null=True, blank=True)
    cancelled_by = models.ForeignKey(
        User,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='cancelled_announcements',
    )
    cancellation_reason = models.TextField(blank=True, default='')
    auto_archive_at = models.DateTimeField(null=True, blank=True)
    cancelled_event_start = models.DateTimeField(null=True, blank=True)
    cancelled_event_end = models.DateTimeField(null=True, blank=True)
    history = announcement_history

    class Meta:
        ordering = ['-created_at']

    @property
    def is_archived(self):
        return self.archived_at is not None

    @property
    def is_cancelled(self):
        return self.cancelled_at is not None

    @property
    def category_names(self):
        return [category.name for category in self.categories.all()]

    @property
    def tag_names(self):
        return [tag.name for tag in self.tags.all()]

    def __str__(self):
        urgent_flag = "[URGENT] " if self.is_urgent else ""
        return f"{urgent_flag}{self.title}"


class ReadAnnouncement(models.Model):
    user = models.ForeignKey(User, on_delete=models.CASCADE)
    announcement = models.ForeignKey(Announcement, on_delete=models.CASCADE)
    read_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        unique_together = ('user', 'announcement')


class Alley(models.Model):
    name = models.CharField(max_length=50, unique=True)
    is_active = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)
    history = HistoricalRecords()

    class Meta:
        verbose_name_plural = 'Alleys'
        ordering = ['name', 'id']

    def __str__(self):
        return self.name

    @classmethod
    def resolve(cls, name, *, create=False):
        """Finds an Alley by name, ignoring case and extra spaces. Blank or "Unassigned" means none.

        With create, an unknown name is added as inactive until staff confirm it.
        """
        cleaned = ' '.join(str(name or '').split())
        if not cleaned or cleaned.lower() == 'unassigned':
            return None
        alley = cls.objects.filter(name__iexact=cleaned).first()
        if alley is None and create:
            alley = cls.objects.create(name=cleaned, is_active=False)
        if alley is None:
            raise ValidationError({'purok': f'Alley "{cleaned}" does not exist.'})
        return alley


class Household(models.Model):
    HOUSING_CHOICES = [
        ('Owned', 'Owned'),
        ('Rented', 'Rented'),
        ('Informal Settler', 'Informal Settler'),
        ('Caretaker', 'Caretaker'),
    ]
    
    DWELLING_CHOICES = [
        ('Concrete', 'Concrete'),
        ('Semi-Concrete', 'Semi-Concrete'),
        ('Light Materials', 'Light Materials (Wood/Nipa)'),
    ]

    address = models.TextField()
    alley = models.ForeignKey(Alley, on_delete=models.PROTECT, null=True, blank=True, related_name='households')
    location = models.PointField(srid=4326, blank=True, null=True) 
    housing_status = models.CharField(max_length=50, choices=HOUSING_CHOICES, blank=True, null=True)
    dwelling_type = models.CharField(max_length=50, choices=DWELLING_CHOICES, blank=True, null=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    
    history = HistoricalRecords()

    @property
    def purok(self):
        """Alley name, under the key the API has always used."""
        return self.alley.name if self.alley else ''

    @purok.setter
    def purok(self, value):
        self.alley = Alley.resolve(value)

    def save(self, *args, **kwargs):
        super().save(*args, **kwargs)
        if self.alley_id:
            # Members follow the household, so they must not keep a second copy.
            self.residents.filter(alley__isnull=False).update(alley=None)

    def __str__(self):
        return f"Household: {self.address[:30]}..."


@receiver(pre_delete, sender=Household)
def keep_member_alley_on_household_delete(sender, instance, **kwargs):
    if instance.alley_id:
        instance.residents.update(alley=instance.alley_id)


# SQL counterpart of Resident.purok, for filters, ordering and grouping.
RESIDENT_ALLEY_NAME = Coalesce('household__alley__name', 'alley__name', Value('Unassigned'))


class Resident(models.Model):
    RELATIONSHIP_CHOICES = [
        ('Head', 'Head of Household'),
        ('Spouse', 'Spouse'),
        ('Child', 'Child'),
        ('Parent', 'Parent'),
        ('Sibling', 'Sibling'),
        ('Other', 'Other Relative / Non-Relative'),
    ]

    SEX_CHOICES = [
        ('Male', 'Male'),
        ('Female', 'Female'),
    ]

    # Links to the auth account (Only verified users get linked here)
    user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True, related_name='resident_profile')
    
    # --- Basic Info ---
    inhabitant_type = models.CharField(max_length=50, default='NON-MIGRANT', help_text="e.g., NON-MIGRANT, MIGRANT, TRANSIENT")
    residency_start_date = models.DateField(null=True, blank=True, help_text="Optional date resident started residing in the barangay")
    first_name = models.CharField(max_length=100)
    middle_name = models.CharField(max_length=100, blank=True, null=True)
    last_name = models.CharField(max_length=100)
    suffix = models.CharField(max_length=10, blank=True, null=True, help_text="e.g., Jr., Sr., III")
    
    birth_date = models.DateField(null=True, blank=True)
    birth_place = models.CharField(max_length=255, blank=True, null=True)
    civil_status = models.CharField(max_length=50, default='Single')
    citizenship = models.CharField(max_length=100, default='Filipino')
    is_registered_voter = models.BooleanField(default=False)
    sex = models.CharField(max_length=10, choices=SEX_CHOICES, default='Male')
    contact_number = models.CharField(max_length=20, blank=True, null=True)
    alley = models.ForeignKey(
        Alley,
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name='residents',
        help_text="Only used when the resident's household has no alley (or there is no household).",
    )
    occupation = models.CharField(max_length=100, blank=True, null=True)
    EMPLOYMENT_STATUS_CHOICES = [
        ('Employed', 'Employed'),
        ('Unemployed', 'Unemployed'),
        ('Not in Labor Force', 'Not in Labor Force'),
    ]
    NOT_IN_LABOR_FORCE_REASON_CHOICES = [
        ('Student', 'Student'),
        ('Homemaker', 'Homemaker'),
        ('Retired', 'Retired'),
        ('Unable to Work', 'Unable to Work'),
        ('Minor/Dependent', 'Minor / Dependent'),
        ('Other', 'Other'),
    ]
    employment_status = models.CharField(max_length=50, choices=EMPLOYMENT_STATUS_CHOICES, blank=True, null=True)
    not_in_labor_force_reason = models.CharField(max_length=50, choices=NOT_IN_LABOR_FORCE_REASON_CHOICES, blank=True, default='')

    # --- Verification, Two-Step Queue & Claim Lifecycle ---
    REQUEST_STATUS_CHOICES = [
        ('NONE', 'None'),
        ('PENDING_VALIDATION', 'Pending Validation'),
        ('PENDING_APPROVAL', 'Pending Approval'),
        ('REJECTED', 'Rejected'),
    ]
    APPROVAL_TYPE_CHOICES = [
        ('NONE', 'None'),
        ('NEW', 'New Registration'),
        ('CLAIM', 'Account Claim'),
        ('UPDATE', 'Profile Update'),
        ('IMPORT', 'Excel Import'),
    ]

    is_validated = models.BooleanField(default=False)
    validated_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='validated_residents'
    )
    validated_at = models.DateTimeField(null=True, blank=True)

    is_approved = models.BooleanField(default=False)
    approved_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='approved_residents'
    )
    approved_at = models.DateTimeField(null=True, blank=True)

    submitted_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='submitted_residents'
    )
    pending_user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='pending_resident_claim'
    )
    update_requested_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='requested_resident_updates'
    )
    request_status = models.CharField(max_length=25, choices=REQUEST_STATUS_CHOICES, default='NONE')
    approval_type = models.CharField(max_length=20, choices=APPROVAL_TYPE_CHOICES, default='NONE')
    pending_updates = models.JSONField(default=dict, blank=True)
    rejection_reason = models.TextField(blank=True, null=True)
    household_notes = models.CharField(max_length=255, blank=True, null=True)

    email_address= models.EmailField(blank=True, null=True)
    highest_education = models.CharField(max_length=100, blank=True, null=True)
    mothers_first_name = models.CharField(max_length=100, blank=True, null=True)
    mothers_middle_name = models.CharField(max_length=100, blank=True, null=True)
    mothers_last_name = models.CharField(max_length=100, blank=True, null=True)
    
    household = models.ForeignKey(Household, on_delete=models.SET_NULL, null=True, blank=True, related_name='residents')
    relationship_to_head = models.CharField(max_length=20, choices=RELATIONSHIP_CHOICES, default='Head')

    # --- Official Records ---
    adult_account_notified_at = models.DateTimeField(null=True, blank=True)

    # --- Vulnerability & Welfare Flags ---
    is_4ps_beneficiary = models.BooleanField(default=False)
    is_senior_citizen = models.BooleanField(default=False)
    is_pwd = models.BooleanField(default=False)
    is_solo_parent = models.BooleanField(default=False)
    is_indigenous = models.BooleanField(default=False)
    is_ofw = models.BooleanField(default=False)
    is_out_of_school = models.BooleanField(default=False)

    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    
    history = HistoricalRecords()

    @property
    def effective_alley(self):
        return (self.household.alley if self.household_id else None) or self.alley

    @property
    def purok(self):
        """Alley name, under the key the API has always used."""
        alley = self.effective_alley
        return alley.name if alley else 'Unassigned'

    @purok.setter
    def purok(self, value):
        self.alley = Alley.resolve(value)

    def move_to_household(self, household):
        """Changes household, keeping the current alley in case the new one has none."""
        current_alley = self.effective_alley
        self.household = household
        self.alley = current_alley

    def _first_image(self, scope):
        return next((a.file for a in self.attachments.all() if a.scope == scope and a.is_image), None)

    @property
    def id_picture(self):
        return self._first_image('APPROVED')

    @property
    def pending_id_picture(self):
        return self._first_image('PENDING')

    def save(self, *args, **kwargs):
        if self.alley_id and self.household_id and self.household.alley_id:
            self.alley = None
            if kwargs.get('update_fields') is not None:
                kwargs['update_fields'] = {*kwargs['update_fields'], 'alley'}
        super().save(*args, **kwargs)

    @property
    def formatted_id(self):
        return f"RES-{self.id:05d}" if self.id else None

    def __str__(self):
        name = f"{self.first_name} {self.last_name}"
        if self.suffix:
            name += f" {self.suffix}"
        if self.id:
            return f"[{self.formatted_id}] {name}"
        return name


class OfficialDocument(models.Model):
    DOCUMENT_TYPES = [
        ('Ordinance', 'Ordinances (Mga Ordinansa)'),
        ('Resolution', 'Resolutions (Mga Resolusyon)'),
        ('EO', 'Executive Orders (EO)'),
        ('Memo', 'Memorandums'),
        ('Minutes', 'Meeting Minutes'),
        ('Financial', 'Financial & Procurement'),
        ('Report', 'Official Reports (Mga Ulat)'),
        ('Template', 'Templates & Forms'),
        ('Others', 'Others'),
    ]

    title = models.CharField(max_length=255)
    file = models.FileField(upload_to='official_documents/')
    document_type = models.CharField(max_length=50, choices=DOCUMENT_TYPES)
    uploaded_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, related_name='uploaded_documents')
    uploaded_at = models.DateTimeField(auto_now_add=True)
    is_archived = models.BooleanField(default=False)
    admin_only = models.BooleanField(default=False)
    history = HistoricalRecords()

    def __str__(self):
        return f"{self.title} ({self.document_type})"


class BarangaySettings(models.Model):
    # Barangay Identity & Metadata
    barangay_name = models.CharField(max_length=255, default="Barangay Magsaysay")
    barangay_hall_address = models.CharField(max_length=255, default="Barangay Hall, Main St.")
    official_contact_email = models.EmailField(default="official@magsaysay.gov.ph")
    official_contact_number = models.CharField(max_length=50, default="09123456789")
    barangay_seal = models.ImageField(upload_to='settings/', blank=True, null=True)

    # Operating Hours & Emergency Advisory
    operating_hours = models.CharField(max_length=255, default="Monday – Friday: 8:00 AM – 5:00 PM")
    show_advisory_banner = models.BooleanField(default=False)
    advisory_banner_text = models.CharField(max_length=500, blank=True, default="")

    # Homepage Content
    captain_image = models.FileField(upload_to='settings/', blank=True, null=True)
    captain_message = models.TextField(default="Mabuhay at maligayang pagdating sa opisyal na pahina ng Barangay! Ang aming layunin ay magbigay ng mabilis, tapat, at mapagkakatiwalaang serbisyo sa bawat residente.")
    
    barangay_classification = models.CharField(max_length=100, default="Urban Barangay")
    barangay_city = models.CharField(max_length=100, default="City of General Trias")
    barangay_province = models.CharField(max_length=100, default="Cavite")
    barangay_region = models.CharField(max_length=100, default="IV-A CALABARZON")
    registered_residents_override = models.PositiveIntegerField(null=True, blank=True, default=None, help_text="Custom population override for homepage display. If left blank or 0, live approved resident count is used.")
    
    history_text = models.TextField(default="Barangay San Gabriel is one of the barangays comprising the City...")
    location_geography_text = models.TextField(default="Situated within the city...")
    community_culture_text = models.TextField(default="Residents are known for their deep faith...")
    services_facilities_text = models.TextField(default="The Barangay Hall provides a full range of community services...")

    # Feature Toggles & Kill-Switches
    ai_chatbot_enabled = models.BooleanField(default=True)
    maintenance_mode = models.BooleanField(default=False)
    history = HistoricalRecords()

    # Workflow & Policy Limits
    migrant_to_nonmigrant_years = models.PositiveSmallIntegerField(
        default=5,
        validators=[MinValueValidator(1), MaxValueValidator(99)],
    )

    def save(self, *args, **kwargs):
        self.pk = 1  # Forces this model to only ever have a single row (ID 1)
        super(BarangaySettings, self).save(*args, **kwargs)
        
    def __str__(self):
        return f"Settings for {self.barangay_name}"


class BarangayFAQ(models.Model):
    CATEGORY_CHOICES = [
        ('FEES', 'Certificates, Permits & Fees'),
        ('SERVICES', 'Barangay Services & Requirements'),
        ('EMERGENCY', 'Disaster & Emergency'),
        ('SANITATION', 'Waste, Health & Sanitation'),
        ('GENERAL', 'General Information & Inquiries'),
    ]

    question = models.CharField(max_length=255)
    answer = models.TextField()
    category = models.CharField(max_length=50, choices=CATEGORY_CHOICES, default='FEES')
    order = models.IntegerField(default=0, help_text="Sort order for display")
    is_active = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    history = HistoricalRecords()

    class Meta:
        ordering = ['order', 'id']
        verbose_name = 'Barangay FAQ'
        verbose_name_plural = 'Barangay FAQs'

    def __str__(self):
        return f"[{self.category}] {self.question}"

class EmergencyContact(models.Model):
    CATEGORY_CHOICES = [
        ('Barangay', 'Barangay Contacts'),
        ('Municipal', 'Municipal / City Contacts'),
        ('National', 'National Hotlines'),
    ]
    name = models.CharField(max_length=255)
    description = models.CharField(max_length=255, blank=True, null=True)
    category = models.CharField(max_length=50, choices=CATEGORY_CHOICES, default='Barangay')
    phone = models.CharField(max_length=100)
    icon = models.CharField(max_length=50, default='phone')
    order = models.IntegerField(default=0)
    history = HistoricalRecords()
    
    def __str__(self):
        return f"{self.name} - {self.phone}"

class OfficialTab(models.Model):
    name = models.CharField(max_length=100)
    description = models.TextField(blank=True, null=True)
    order = models.IntegerField(default=0)
    is_active = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)
    history = HistoricalRecords()

    class Meta:
        ordering = ['order', 'id']

    def __str__(self):
        return self.name


class BarangayOfficial(models.Model):
    ORG_CHART_ROLE_CHOICES = [
        ('LINE', 'Line / Council Member'),
        ('STAFF', 'Executive Staff / Secretariat Side-Branch'),
    ]

    tab = models.ForeignKey(OfficialTab, on_delete=models.SET_NULL, null=True, blank=True, related_name='officials')
    committee_tabs = models.ManyToManyField(
        OfficialTab,
        through='OfficialCommitteeMembership',
        through_fields=('official', 'tab'),
        related_name='committee_officials',
    )
    reports_to = models.ForeignKey('self', on_delete=models.SET_NULL, null=True, blank=True, related_name='direct_reports')
    org_chart_role = models.CharField(max_length=16, choices=ORG_CHART_ROLE_CHOICES, default='LINE')
    name = models.CharField(max_length=255)
    position = models.CharField(max_length=100)
    contact_number = models.CharField(max_length=100, blank=True, null=True)
    image = models.ImageField(upload_to='officials/', blank=True, null=True)
    order = models.IntegerField(default=0)
    is_active = models.BooleanField(default=True)
    history = HistoricalRecords()

    @property
    def committee(self):
        """Comma-separated committee names, derived from the memberships."""
        return ', '.join(tab.name for tab in self.committee_tabs.all())

    def __str__(self):
        return f'{self.name} - {self.position}'


class OfficialCommitteeMembership(models.Model):
    official = models.ForeignKey(BarangayOfficial, on_delete=models.CASCADE, related_name='committee_memberships')
    tab = models.ForeignKey(OfficialTab, on_delete=models.CASCADE, related_name='committee_memberships')
    reports_to = models.ForeignKey(BarangayOfficial, on_delete=models.SET_NULL, null=True, blank=True, related_name='committee_subordinates')
    order = models.IntegerField(default=1)
    position = models.CharField(max_length=100, blank=True, default='')
    created_at = models.DateTimeField(auto_now_add=True)
    history = HistoricalRecords()

    class Meta:
        unique_together = ('official', 'tab')
        ordering = ['order', 'tab__order', 'id']

    def __str__(self):
        return f"{self.official.name} -> {self.tab.name} (#{self.order})"



class DemographicSnapshot(models.Model):
    snapshot_date = models.DateField(unique=True)

    # Age Brackets
    children = models.IntegerField(default=0)
    youth = models.IntegerField(default=0)
    adults = models.IntegerField(default=0)
    seniors = models.IntegerField(default=0)
    
    # Sectors
    four_ps = models.IntegerField(default=0)
    pwd = models.IntegerField(default=0)
    solo_parents = models.IntegerField(default=0)
    indigenous = models.IntegerField(default=0)
    ofw = models.IntegerField(default=0)
    out_of_school = models.IntegerField(default=0)
    registered_voters = models.IntegerField(default=0)
    
    # Gender
    male = models.IntegerField(default=0)
    female = models.IntegerField(default=0)

    created_at = models.DateTimeField(auto_now_add=True)
    history = HistoricalRecords()

    class Meta:
        ordering = ['-snapshot_date']

    @property
    def total_residents(self):
        return self.children + self.youth + self.adults + self.seniors

    def __str__(self):
        return f"Snapshot - {self.snapshot_date.strftime('%B %Y')}"


class DemographicSnapshotAlley(models.Model):
    """Resident count of one alley in one snapshot. A null alley counts the unassigned residents."""
    snapshot = models.ForeignKey(DemographicSnapshot, on_delete=models.CASCADE, related_name='alley_counts')
    alley = models.ForeignKey(Alley, on_delete=models.PROTECT, null=True, blank=True, related_name='snapshot_counts')
    residents = models.PositiveIntegerField(default=0)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['snapshot', 'alley'], name='uniq_snapshot_alley'),
            models.UniqueConstraint(
                fields=['snapshot'],
                condition=models.Q(alley__isnull=True),
                name='uniq_snapshot_unassigned',
            ),
        ]

    def __str__(self):
        return f"{self.snapshot_id} / {self.alley or 'Unassigned'}: {self.residents}"


class SessionLog(models.Model):
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True)
    action = models.CharField(max_length=50)
    history_date = models.DateTimeField(auto_now_add=True)
    
    @property
    def history_id(self):
        return f"sess-{self.id}"
        
    @property
    def history_user(self):
        return self.user
        
    @property
    def history_type(self):
        return '*'


class ResidentAttachment(models.Model):
    SCOPE_CHOICES = [
        ('APPROVED', 'Approved / Draft Attachment'),
        ('PENDING', 'Pending Claim / Update Attachment'),
    ]

    resident = models.ForeignKey(
        Resident,
        on_delete=models.CASCADE,
        related_name='attachments',
    )
    file = models.FileField(upload_to='residents/ids/')
    original_name = models.CharField(max_length=255, blank=True, default='')
    mime_type = models.CharField(max_length=100, blank=True, default='')
    file_size = models.PositiveIntegerField(default=0)
    scope = models.CharField(max_length=16, choices=SCOPE_CHOICES, default='APPROVED')
    uploaded_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name='uploaded_resident_attachments',
    )
    created_at = models.DateTimeField(auto_now_add=True)
    history = HistoricalRecords()

    class Meta:
        ordering = ['id']

    @property
    def is_image(self):
        ext = os.path.splitext(self.file.name or '')[1].lower()
        return ext in IMAGE_EXTENSIONS or (
            self.mime_type.lower().startswith('image/') and ext != '.pdf'
        )

    def __str__(self):
        return f"ResidentAttachment #{self.id} ({self.scope}) for Resident {self.resident_id}"


@receiver(post_delete, sender=ResidentAttachment)
def delete_resident_attachment_file(sender, instance, **kwargs):
    file_name = instance.file.name if instance.file else ''
    if file_name:
        transaction.on_commit(lambda name=file_name: default_storage.delete(name))


class Notification(models.Model):
    CATEGORY_CHOICES = [
        ('ANNOUNCEMENT', 'Announcement'),
        ('RESIDENT_WORKFLOW', 'Resident Workflow'),
        ('STAFF_QUEUE', 'Staff Verification Queue'),
        ('CALENDAR_EVENT', 'Calendar Event'),
        ('ADULT_MEMBER_ELIGIBILITY', 'Household Adult Eligibility'),
        ('SYSTEM', 'System'),
    ]
    SEVERITY_CHOICES = [
        ('info', 'Info'),
        ('success', 'Success'),
        ('warning', 'Warning'),
        ('urgent', 'Urgent'),
    ]

    recipient = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='notifications',
    )
    category = models.CharField(max_length=40, choices=CATEGORY_CHOICES, default='SYSTEM')
    severity = models.CharField(max_length=16, choices=SEVERITY_CHOICES, default='info')
    title = models.CharField(max_length=180)
    message = models.TextField()
    link_url = models.CharField(max_length=255, blank=True, default='')
    dedup_key = models.CharField(max_length=120, blank=True, null=True)
    metadata = models.JSONField(default=dict, blank=True)
    read_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['-created_at', '-id']
        indexes = [
            models.Index(
                fields=['recipient', '-created_at'],
                condition=models.Q(read_at__isnull=True),
                name='notif_recip_unread_idx',
            ),
            models.Index(fields=['recipient', 'id'], name='notif_recip_id_idx'),
        ]
        constraints = [
            models.UniqueConstraint(
                fields=['recipient', 'dedup_key'],
                condition=models.Q(dedup_key__isnull=False),
                name='uniq_notification_recipient_dedup_key',
            ),
        ]

    @property
    def is_read(self):
        return self.read_at is not None

    def __str__(self):
        return f"Notification #{self.id} -> {self.recipient_id} [{self.category}]"


class PendingRegistration(models.Model):
    """Stores unverified resident signups outside auth_user until email OTP succeeds."""
    token = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    email = models.EmailField(unique=True)
    username = models.CharField(max_length=150)
    display_name = models.CharField(max_length=100, blank=True, default='')
    password_hash = models.CharField(max_length=255)
    expires_at = models.DateTimeField()
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    def __str__(self):
        return f"PendingRegistration <{self.email}> ({self.username})"


class EmailOTPChallenge(models.Model):
    """Purpose-scoped, opaque-token OTP challenges with CSPRNG hashes and cooldown tracking."""
    PURPOSE_CHOICES = [
        ('registration', 'Registration'),
        ('password_reset', 'Password Reset'),
        ('email_change', 'Email Change'),
    ]

    challenge_id = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    purpose = models.CharField(max_length=24, choices=PURPOSE_CHOICES)
    target_email = models.EmailField(db_index=True)
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name='otp_challenges',
    )
    pending_registration = models.ForeignKey(
        PendingRegistration,
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name='otp_challenges',
    )
    code_hash = models.CharField(max_length=128)
    attempts = models.PositiveSmallIntegerField(default=0)
    is_consumed = models.BooleanField(default=False)
    is_invalidated = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)
    expires_at = models.DateTimeField()

    class Meta:
        indexes = [
            models.Index(fields=['purpose', 'target_email', '-created_at'], name='otp_purpose_email_idx'),
        ]

    def __str__(self):
        return f"OTPChallenge [{self.purpose}] -> {self.target_email}"
