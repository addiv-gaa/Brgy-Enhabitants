"""Normalization, step 2 of 3: copy the data into the new structure.

There is no reverse: step 3 drops the old columns. Back up the database first (pg_dump).
"""

import mimetypes
import os
import re

from django.db import migrations
from django.db.models import F, Min
from django.utils import timezone

CATEGORIES = ['Announcement', 'Emergency', 'Event', 'Welfare', 'Services', 'SK', 'PWD']


def _clean(value):
    return ' '.join(str(value or '').split())


def _report(message):
    print(f'\n  [normalize] {message}', end='')


def _name_resolver(model, max_length, **create_defaults):
    """Returns a function giving the id of the row with that name, creating it when missing."""
    ids = {row.name.lower(): row.pk for row in model.objects.order_by('-pk')}

    def resolve(raw_name):
        name = _clean(raw_name)[:max_length]
        if not name:
            return None
        if name.lower() not in ids:
            ids[name.lower()] = model.objects.create(name=name, **create_defaults).pk
        return ids[name.lower()]

    return resolve


def move_alleys(apps, resolve_alley):
    Resident = apps.get_model('api', 'Resident')
    HistoricalResident = apps.get_model('api', 'HistoricalResident')
    models = [
        apps.get_model('api', 'Household'), apps.get_model('api', 'HistoricalHousehold'),
        Resident, HistoricalResident,
    ]
    for model in models:
        for raw_purok in set(model.objects.order_by().values_list('purok', flat=True).distinct()):
            model.objects.filter(purok=raw_purok).update(alley_id=resolve_alley(raw_purok))

    # A member's alley follows from the household, so only the household keeps it.
    members = Resident.objects.filter(household__alley__isnull=False, alley__isnull=False)
    for pk, own, household_id, theirs in members.exclude(alley=F('household__alley')).values_list(
        'pk', 'alley__name', 'household_id', 'household__alley__name',
    ):
        _report(f'RES-{pk:05d} said "{own}" but HH-{household_id:05d} is in "{theirs}"; the household wins.')
    members.update(alley=None)
    HistoricalResident.objects.filter(alley=F('household__alley')).update(alley=None)

    # Requests still waiting for approval name an alley too; it must exist when they are approved.
    for updates in Resident.objects.filter(pending_updates__has_key='purok').values_list('pending_updates', flat=True):
        resolve_alley(updates['purok'])


def move_id_pictures(apps):
    Resident = apps.get_model('api', 'Resident')
    ResidentAttachment = apps.get_model('api', 'ResidentAttachment')
    for column, scope in (('id_picture', 'APPROVED'), ('pending_id_picture', 'PENDING')):
        rows = Resident.objects.exclude(**{column: ''}).exclude(**{f'{column}__isnull': True})
        for resident in rows:
            file_name = getattr(resident, column).name
            if ResidentAttachment.objects.filter(resident=resident, scope=scope, file=file_name).exists():
                continue
            attachment = ResidentAttachment.objects.create(
                resident=resident,
                file=file_name,
                original_name=os.path.basename(file_name)[:255],
                mime_type=mimetypes.guess_type(file_name)[0] or 'image/jpeg',
                scope=scope,
            )
            # A waiting request to remove the old picture must now point at its attachment.
            if scope == 'APPROVED' and resident.pending_updates.pop('remove_legacy_id_picture', None):
                resident.pending_updates.setdefault('remove_attachment_ids', []).append(attachment.pk)
                Resident.objects.filter(pk=resident.pk).update(pending_updates=resident.pending_updates)


def move_announcements(apps):
    Announcement = apps.get_model('api', 'Announcement')
    HistoricalAnnouncement = apps.get_model('api', 'HistoricalAnnouncement')
    resolve_category = _name_resolver(apps.get_model('api', 'AnnouncementCategory'), 100)
    resolve_tag = _name_resolver(apps.get_model('api', 'AnnouncementTag'), 255)
    for name in CATEGORIES:
        resolve_category(name)

    def labels(row):
        raw_categories = row.categories_old or []
        if isinstance(raw_categories, str):
            raw_categories = [raw_categories]
        categories = {resolve_category(name) for name in raw_categories} - {None}
        tags = {resolve_tag(name) for name in (row.tags_old or '').split(',')} - {None}
        return sorted(categories), sorted(tags)

    for row in Announcement.objects.all():
        categories, tags = labels(row)
        row.categories.set(categories)
        row.tags.set(tags)

    # Old history rows never had a link table, so their link id is 0.
    OldCategory = apps.get_model('api', 'HistoricalAnnouncement_categories')
    OldTag = apps.get_model('api', 'HistoricalAnnouncement_tags')
    for row in HistoricalAnnouncement.objects.iterator():
        categories, tags = labels(row)
        OldCategory.objects.bulk_create(
            OldCategory(id=0, history_id=row.pk, announcement_id=row.id, announcementcategory_id=pk)
            for pk in categories
        )
        OldTag.objects.bulk_create(
            OldTag(id=0, history_id=row.pk, announcement_id=row.id, announcementtag_id=pk) for pk in tags
        )


def move_flags_to_timestamps(apps):
    """Each flag is now "the timestamp is set", so make every pair agree, trusting the flag."""
    Announcement = apps.get_model('api', 'Announcement')
    HistoricalAnnouncement = apps.get_model('api', 'HistoricalAnnouncement')
    Notification = apps.get_model('api', 'Notification')

    for flag, stamp in (('is_archived', 'archived_at'), ('is_cancelled', 'cancelled_at')):
        for pk in Announcement.objects.filter(**{flag: True, f'{stamp}__isnull': True}).values_list('pk', flat=True):
            first_seen = HistoricalAnnouncement.objects.filter(id=pk, **{flag: True}).aggregate(
                at=Min('history_date'),
            )['at']
            Announcement.objects.filter(pk=pk).update(**{stamp: first_seen or timezone.now()})
        HistoricalAnnouncement.objects.filter(**{flag: True, f'{stamp}__isnull': True}).update(
            **{stamp: F('history_date')},
        )
        for model in (Announcement, HistoricalAnnouncement):
            model.objects.filter(**{flag: False, f'{stamp}__isnull': False}).update(**{stamp: None})

    Notification.objects.filter(is_read=True, read_at__isnull=True).update(read_at=F('created_at'))
    Notification.objects.filter(is_read=False, read_at__isnull=False).update(read_at=None)


def move_committees(apps):
    BarangayOfficial = apps.get_model('api', 'BarangayOfficial')
    Membership = apps.get_model('api', 'OfficialCommitteeMembership')
    OfficialTab = apps.get_model('api', 'OfficialTab')

    for official in BarangayOfficial.objects.select_related('tab').prefetch_related('committee_tabs'):
        for tab in official.committee_tabs.all():
            if tab.pk != official.tab_id:
                Membership.objects.get_or_create(official=official, tab=tab)

        # The label normally lists those same committees. Anything else in it was typed by hand: keep it.
        known = set(Membership.objects.filter(official=official).values_list('tab__name', flat=True))
        if official.tab:
            known.add(official.tab.name)
        label = _clean(official.committee)
        for name in sorted(map(_clean, known), key=len, reverse=True):
            # Whole items only: a tab "Health" must not cut into "Health and Sanitation".
            label = re.sub(rf'(?:^|,)\s*{re.escape(name)}\s*(?=,|$)', ',', label, flags=re.IGNORECASE)
        for name in (_clean(part)[:100] for part in label.split(',')):
            if name.lower() in ('', '-', 'none', 'n/a', 'na'):
                continue
            tab = OfficialTab.objects.filter(name__iexact=name).first()
            if tab is None:
                tab = OfficialTab.objects.create(name=name, is_active=False)
                _report(f'Created hidden council tab "{name}" from the committee text of {official.name}.')
            if tab.pk != official.tab_id:
                Membership.objects.get_or_create(official=official, tab=tab)


def move_snapshots(apps, resolve_alley):
    DemographicSnapshot = apps.get_model('api', 'DemographicSnapshot')
    SnapshotAlley = apps.get_model('api', 'DemographicSnapshotAlley')

    # The total is now the sum of the age groups. Adults were always the remainder, so restate them that way.
    other_ages = F('children') + F('youth') + F('seniors')
    for model in (DemographicSnapshot, apps.get_model('api', 'HistoricalDemographicSnapshot')):
        model.objects.filter(total_residents__gte=other_ages).update(adults=F('total_residents') - other_ages)
    for snapshot in DemographicSnapshot.objects.filter(total_residents__lt=other_ages):
        _report(f'Snapshot {snapshot.snapshot_date}: the age groups add up to more than its total '
                f'({snapshot.total_residents}); the sum is used from now on.')

    for snapshot in DemographicSnapshot.objects.all():
        counts = {}
        for name, residents in (snapshot.purok_data or {}).items():
            alley_id = resolve_alley(name)
            counts[alley_id] = counts.get(alley_id, 0) + int(residents or 0)
        SnapshotAlley.objects.bulk_create(
            SnapshotAlley(snapshot=snapshot, alley_id=alley_id, residents=residents)
            for alley_id, residents in counts.items()
        )


HONORIFIC = re.compile(r'^hon(orable)?\b\.?\s*', re.IGNORECASE)
QUALIFIERS = {
    'acting', 'assistant', 'asst', 'deputy', 'vice', 'former', 'oic', 'officer',
    'sk', 'sangguniang', 'kabataan', 'youth',
}
CAPTAIN = re.compile(
    r'punong (barangay|brgy)|(barangay|brgy) chairman|((barangay|brgy) )?(captain|kapitan)', re.IGNORECASE,
)
SECRETARY = re.compile(r'.*\bsecretary\b.*', re.IGNORECASE)


def _holds(position, pattern):
    """True when one part of a title such as "Punong Barangay / Barangay Captain" matches."""
    if QUALIFIERS & set(re.sub(r'[^a-z]+', ' ', str(position).lower()).split()):
        return False
    parts = (_clean(re.sub(r'[.,\-]+', ' ', part)) for part in re.split(r'[/|()]', str(position)))
    return any(pattern.fullmatch(HONORIFIC.sub('', part)) for part in parts)


def _same_person(name):
    return HONORIFIC.sub('', _clean(name)).lower()


def move_signatories(apps):
    BarangayOfficial = apps.get_model('api', 'BarangayOfficial')
    settings = apps.get_model('api', 'BarangaySettings').objects.first()
    if settings is None:
        return
    for setting_name, position, role, pattern in (
        (settings.captain_name, 'Punong Barangay', 'LINE', CAPTAIN),
        (settings.secretary_name, 'Barangay Secretary', 'STAFF', SECRETARY),
    ):
        name = _clean(setting_name)
        if name.lower() in ('', 'juan dela cruz', position.lower()):
            continue
        active = BarangayOfficial.objects.filter(is_active=True).order_by('order', 'id')
        official = next((row for row in active if _holds(row.position, pattern)), None)
        if official is None:
            everyone = BarangayOfficial.objects.order_by('-is_active', 'order', 'id')
            official = next((row for row in everyone if _same_person(row.name) == _same_person(name)), None)
            if official is None:
                BarangayOfficial.objects.create(name=name, position=position, org_chart_role=role)
                _report(f'Added {name} to Barangay Officials as {position} (was only in the settings).')
            else:
                _report(f'The settings name {name} as {position}, but the officials list has them as '
                        f'"{official.position}"{"" if official.is_active else " (inactive)"}. Please correct that record.')
        elif _same_person(official.name) != _same_person(name):
            _report(f'The settings name {name} as {position}, but the officials list has {official.name}; '
                    'the officials list is used from now on.')


def move_data(apps, schema_editor):
    resolve_name = _name_resolver(apps.get_model('api', 'Alley'), 50, is_active=False)

    def resolve_alley(raw_name):
        return None if _clean(raw_name).lower() == 'unassigned' else resolve_name(raw_name)

    move_alleys(apps, resolve_alley)
    move_id_pictures(apps)
    move_announcements(apps)
    move_flags_to_timestamps(apps)
    move_committees(apps)
    move_snapshots(apps, resolve_alley)
    move_signatories(apps)


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0062_normalize_add_tables'),
    ]

    operations = [
        migrations.RunPython(move_data),
    ]
