"""Rules the normalized schema depends on."""

import io
from datetime import date
from importlib import import_module

import openpyxl
from django.contrib.auth.models import User
from django.core.exceptions import ValidationError
from django.core.files.uploadedfile import SimpleUploadedFile
from django.db import IntegrityError, connection, transaction
from django.test import TestCase
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from .models import (
    Alley, Announcement, BarangayOfficial, BarangaySettings, DemographicSnapshot, Household, OfficialTab,
    Resident, ResidentAttachment, UserProfile,
)
from .scheduler import generate_monthly_snapshot
from .validators import is_captain_position_title


class NormalizedSchemaTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.admin = User.objects.create_user('norm_admin', password='Password123!')
        UserProfile.objects.create(user=cls.admin, role='ADMIN')
        cls.alley_1 = Alley.objects.get(name='Alley 1')
        cls.alley_2 = Alley.objects.get(name='Alley 2')

    def setUp(self):
        self.client = APIClient()
        self.client.force_authenticate(self.admin)

    def resident(self, name='Ana', **fields):
        fields = {'birth_date': date(1990, 1, 1), 'is_approved': True, **fields}
        return Resident.objects.create(first_name=name, last_name='Cruz', **fields)

    def test_household_is_the_only_place_a_member_alley_is_stored(self):
        household = Household.objects.create(address='A', purok='alley 1')
        member = self.resident(household=household, purok='Alley 2')
        self.assertIsNone(Resident.objects.get(pk=member.pk).alley)
        self.assertEqual(member.purok, 'Alley 1')

        household.purok = 'Alley 2'
        household.save()
        self.assertEqual(Resident.objects.get(pk=member.pk).purok, 'Alley 2')

        # A member without a household alley keeps their own until the household gets one.
        other_home = Household.objects.create(address='B')
        other = self.resident('Ben', household=other_home, purok='Alley 2')
        self.assertEqual(Resident.objects.get(pk=other.pk).purok, 'Alley 2')
        other_home.alley = self.alley_1
        other_home.save()
        self.assertEqual(Resident.objects.get(pk=other.pk).purok, 'Alley 1')
        self.assertIsNone(Resident.objects.get(pk=other.pk).alley)

    def test_leaving_or_deleting_a_household_keeps_the_alley(self):
        household = Household.objects.create(address='A', alley=self.alley_1)
        leaver, stayer = self.resident(household=household), self.resident('Ben', household=household)
        response = self.client.patch(f'/api/residents/{leaver.pk}/', {'household': None}, format='json')
        self.assertEqual((response.status_code, response.data['purok']), (200, 'Alley 1'))
        household.delete()
        self.assertEqual(Resident.objects.get(pk=stayer.pk).purok, 'Alley 1')

    def test_alley_names_are_checked_and_filter_sort_and_search_by_effective_alley(self):
        household = Household.objects.create(address='A', alley=self.alley_1)
        member = self.resident(household=household)
        solo = self.resident('Ben', alley=self.alley_2)
        with self.assertRaises(ValidationError):
            Alley.resolve('No Such Alley')
        for payload in ({'purok': 'No Such Alley'}, {'purok': 'Alley 2'}):
            response = self.client.patch(f'/api/residents/{member.pk}/', payload, format='json')
            self.assertEqual(response.status_code, 400, payload)
            self.assertIn('purok', response.data)

        def names(query):
            return [row['first_name'] for row in self.client.get(f'/api/residents/?{query}').data['results']]

        self.assertEqual(names('purok=Alley 1'), ['Ana'])
        self.assertEqual(names('ordering=-purok'), ['Ben', 'Ana'])
        charts = self.client.get('/api/dashboard-stats/').data['charts']
        self.assertEqual({row['name']: row['value'] for row in charts['purok']}, {'Alley 1': 1, 'Alley 2': 1})
        self.assertEqual(solo.purok, 'Alley 2')
        mangga = Alley.objects.create(name='Sitio Mangga')
        self.resident('Cara', household=Household.objects.create(address='C', alley=mangga))
        self.resident('Dan', alley=mangga)
        self.assertEqual(sorted(names('search=mangga')), ['Cara', 'Dan'])

    def test_alley_rename_is_one_update_and_reaches_waiting_requests(self):
        household = Household.objects.create(address='A', alley=self.alley_1)
        for number in range(3):
            self.resident(f'R{number}', household=household)
        waiting = self.resident('Waiting', pending_updates={'purok': 'Alley 1'}, request_status='PENDING_APPROVAL')
        with CaptureQueriesContext(connection) as queries:
            self.client.patch(f'/api/alleys/{self.alley_1.pk}/', {'name': 'Sitio Uno'}, format='json')
        updates = [q['sql'] for q in queries if q['sql'].startswith('UPDATE')]
        self.assertEqual(len(updates), 2, updates)  # the alley itself and the one waiting request
        self.assertEqual({r.purok for r in Resident.objects.filter(household=household)}, {'Sitio Uno'})
        waiting.refresh_from_db()
        self.assertEqual(waiting.pending_updates['purok'], 'Sitio Uno')

    def test_announcement_labels_round_trip_with_one_history_row(self):
        for categories in (['Event', 'event', 'New One'], '["Event", "New One"]'):
            response = self.client.post('/api/announcements/', {
                'title': 'T', 'content': 'C', 'categories': categories, 'tags': 'Water, Relief ,water',
            }, format='json' if isinstance(categories, list) else 'multipart')
            self.assertEqual(response.status_code, 201, response.data)
            self.assertEqual(response.data['categories'], ['Event', 'New One'])
            self.assertEqual(response.data['tags'], 'water, Relief')
            history = Announcement.objects.get(pk=response.data['id']).history.all()
            self.assertEqual([row.history_type for row in history], ['+'])
            self.assertEqual(history[0].categories.count(), 2)
        self.assertEqual(len(self.client.get('/api/announcements/?category=New One').data), 2)
        bad = self.client.post('/api/announcements/', {'title': 'T', 'content': 'C', 'categories': {'a': 1}}, format='json')
        self.assertEqual(bad.status_code, 400)

    def test_id_picture_is_the_first_image_attachment(self):
        resident = self.resident()
        self.assertIsNone(resident.id_picture)
        for name in ('scan.pdf', 'first.png', 'second.png'):
            ResidentAttachment.objects.create(resident=resident, file=f'residents/ids/{name}')
        self.assertEqual(resident.id_picture.name, 'residents/ids/first.png')
        self.assertIsNone(resident.pending_id_picture)

    def test_committee_text_and_captain_name_are_derived(self):
        BarangaySettings.objects.create()
        tab = OfficialTab.objects.create(name='Health')
        official = BarangayOfficial.objects.create(name='Hon. Reyes', position='Punong Barangay')
        response = self.client.patch(
            f'/api/barangay-officials/{official.pk}/', {'committee_assignments': [{'tab': tab.pk}]}, format='json',
        )
        self.assertEqual(response.data['committee'], 'Health')
        self.assertEqual(response.data['committee_tabs'], [tab.pk])
        tab.name = 'Health and Nutrition'
        tab.save()
        official.refresh_from_db()
        self.assertEqual(official.committee, 'Health and Nutrition')
        self.assertEqual(self.client.get('/api/system/settings/').data['captain_name'], 'Hon. Reyes')

    def test_snapshot_counts_add_up_and_rerun_replaces(self):
        household = Household.objects.create(address='A', alley=self.alley_1)
        self.resident(household=household)
        self.resident('Ben', alley=self.alley_2)
        self.resident('Cy')
        self.assertTrue(generate_monthly_snapshot())
        self.assertTrue(generate_monthly_snapshot())
        snapshot = DemographicSnapshot.objects.get()
        self.assertEqual(snapshot.total_residents, 3)
        counts = {row.alley_id: row.residents for row in snapshot.alley_counts.all()}
        self.assertEqual(counts, {self.alley_1.pk: 1, self.alley_2.pk: 1, None: 1})
        with self.assertRaises(IntegrityError), transaction.atomic():
            snapshot.alley_counts.create(alley=None, residents=9)
        self.assertEqual(self.client.delete(f'/api/alleys/{self.alley_2.pk}/').status_code, 400)

    def test_clearing_a_household_alley_keeps_it_on_the_members(self):
        household = Household.objects.create(address='A', alley=self.alley_1)
        member = self.resident(household=household)
        response = self.client.patch(f'/api/households/{household.pk}/', {'purok': ''}, format='json')
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(Resident.objects.get(pk=member.pk).purok, 'Alley 1')

    def test_alley_named_in_a_waiting_request_cannot_be_deleted(self):
        alley = Alley.objects.create(name='Sitio Hintay')
        self.resident(pending_updates={'purok': 'sitio hintay'}, request_status='PENDING_APPROVAL')
        self.assertEqual(self.client.delete(f'/api/alleys/{alley.pk}/').status_code, 400)

    def test_secretary_is_never_the_sk_or_assistant_secretary(self):
        BarangaySettings.objects.create()
        for order, (name, position) in enumerate((
            ('Sam', 'SK Secretary'), ('Ada', 'Assistant Barangay Secretary'), ('Sol', 'Barangay Secretary'),
        )):
            BarangayOfficial.objects.create(name=name, position=position, order=order)
        self.assertEqual(self.client.get('/api/system/settings/').data['secretary_name'], 'Sol')

    def test_excel_import_keeps_unknown_alleys_inactive_and_drops_failed_rows(self):
        home = Household.objects.create(address='A', alley=self.alley_1)
        member = self.resident('Mia', household=home)
        book = openpyxl.Workbook()
        sheet = book.active
        sheet.title = 'DATA'
        sheet.append(['FIRST NAME', 'LAST NAME', 'BIRTHDATE (YYYY-MM-DD)', 'ALLEY', 'SUFFIX'])
        sheet.append(['New', 'Person', '1990-01-01', 'Aley Typo', ''])
        sheet.append(['Bad', 'Row', '1990-01-01', 'Ghost', 'x' * 300])
        sheet.append(['Mia', 'Cruz', '1990-01-01', 'Alley 2', ''])
        data = io.BytesIO()
        book.save(data)
        upload = SimpleUploadedFile('r.xlsx', data.getvalue())
        response = self.client.post('/api/residents/import-excel/', {'file': upload}, format='multipart')
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(Resident.objects.get(first_name='New').purok, 'Aley Typo')
        self.assertFalse(Alley.objects.get(name='Aley Typo').is_active)
        self.assertFalse(Alley.objects.filter(name='Ghost').exists())
        self.assertEqual(Resident.objects.get(pk=member.pk).purok, 'Alley 1')
        self.assertEqual(len(response.data['errors']), 3, response.data['errors'])

    def test_migration_reads_captain_and_secretary_titles_like_the_app(self):
        step = import_module('api.migrations.0063_normalize_move_data')
        for title in ('Punong Barangay / Barangay Captain', 'Hon. Brgy. Captain', 'Kapitan', 'Chairman',
                      'Acting Barangay Captain', 'Kagawad', 'Barangay Chairman'):
            self.assertEqual(step._holds(title, step.CAPTAIN), is_captain_position_title(title), title)
        self.assertTrue(step._holds('Barangay Secretary', step.SECRETARY))
        self.assertFalse(step._holds('SK Secretary', step.SECRETARY))
