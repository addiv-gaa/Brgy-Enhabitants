import io
import json
import os
import re
import shutil
import tempfile
from datetime import date, timedelta
from unittest.mock import patch

import openpyxl
from django.contrib.auth.models import User
from django.contrib.gis.geos import Point
from django.core import mail
from django.core.cache import cache
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import override_settings
from rest_framework import status
from rest_framework.test import APITestCase

from .models import (
    Alley,
    Announcement,
    AnnouncementCategory,
    AnnouncementTag,
    BarangayOfficial,
    Household,
    OfficialTab,
    Resident,
    UserProfile,
)
from .validators import format_resident_id, natural_sort_key

TEST_MEDIA_ROOT = tempfile.mkdtemp(prefix='brgy_test_media_')


def make_test_image(name='valid_id.png'):
    # Minimal valid 1x1 PNG bytes
    png_bytes = (
        b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01'
        b'\x08\x06\x00\x00\x00\x1f\x15c4\x00\x00\x00\nIDATx\x9cc`\x00\x00\x00'
        b'\x02\x00\x01H\xaf\xa4q\x00\x00\x00\x00IEND\xaeB`\x82'
    )
    return SimpleUploadedFile(name, png_bytes, content_type='image/png')


def create_announcement(*, categories=(), tags=(), **fields):
    announcement = Announcement.objects.create(**fields)
    announcement.categories.set([AnnouncementCategory.objects.get_or_create(name=name)[0] for name in categories])
    announcement.tags.set([AnnouncementTag.objects.get_or_create(name=name)[0] for name in tags])
    return announcement


@override_settings(MEDIA_ROOT=TEST_MEDIA_ROOT)
class ResidentLifecycleAndDeduplicationTests(APITestCase):
    @classmethod
    def tearDownClass(cls):
        super().tearDownClass()
        shutil.rmtree(TEST_MEDIA_ROOT, ignore_errors=True)

    def setUp(self):
        cache.clear()
        self.addCleanup(cache.clear)
        self.admin_user = User.objects.create_user(username='admin_user', email='admin@test.local', password='Password123!')
        UserProfile.objects.create(user=self.admin_user, role='ADMIN')

        self.captain_user = User.objects.create_user(username='captain_user', email='captain@test.local', password='Password123!')
        UserProfile.objects.create(user=self.captain_user, role='CAPTAIN')

        self.staff_user = User.objects.create_user(username='staff_user', email='staff@test.local', password='Password123!')
        UserProfile.objects.create(user=self.staff_user, role='STAFF')

        self.resident_user = User.objects.create_user(username='res_juan', email='juan@test.local', password='Password123!')
        UserProfile.objects.create(user=self.resident_user, role='RESIDENT')

        self.other_resident_user = User.objects.create_user(username='res_maria', email='maria@test.local', password='Password123!')
        UserProfile.objects.create(user=self.other_resident_user, role='RESIDENT')

        self.household = Household.objects.create(
            address='123 Rizal St., Alley 1',
            location=Point(120.88, 14.38),
            housing_status='Owned',
            dwelling_type='Concrete',
        )

    def _base_profile_payload(self, **overrides):
        data = {
            'first_name': 'Pedro',
            'middle_name': 'Santos',
            'last_name': 'Reyes',
            'suffix': '',
            'birth_date': '1995-05-12',
            'birth_place': 'General Trias',
            'sex': 'Male',
            'civil_status': 'Single',
            'citizenship': 'Filipino',
            'purok': 'Alley 1',
            'contact_number': '+639171234567',
            'occupation': 'Technician',
            'employment_status': 'Employed',
            'relationship_to_head': 'Head',
            'household': str(self.household.id),
            'id_picture': make_test_image('pedro_id.png'),
        }
        data.update(overrides)
        return data

    def test_manual_post_residents_disabled_for_all_roles(self):
        for user in (self.admin_user, self.captain_user, self.staff_user, self.resident_user):
            self.client.force_authenticate(user=user)
            resp = self.client.post('/api/residents/', {'first_name': 'Test', 'last_name': 'User', 'purok': 'Alley 1'}, format='json')
            self.assertEqual(resp.status_code, status.HTTP_403_FORBIDDEN)

    def test_new_resident_registration_two_step_validation_and_approval(self):
        # 1. Resident submits RBI form
        self.client.force_authenticate(user=self.resident_user)
        resp = self.client.post('/api/user/profile/', self._base_profile_payload(), format='multipart')
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED)
        self.assertEqual(resp.data['approval_status'], 'PENDING_VALIDATION')
        res_id = resp.data['id']
        expected_formatted_id = format_resident_id(res_id)
        self.assertEqual(resp.data['formatted_id'], expected_formatted_id)

        # Population and household count must still be 0 before approval
        self.client.force_authenticate(user=self.admin_user)
        stats_resp = self.client.get('/api/dashboard-stats/')
        self.assertEqual(stats_resp.data['total_residents'], 0)
        hh_resp = self.client.get('/api/households/')
        self.assertEqual(hh_resp.data['features'][0]['properties']['member_count'], 0)

        # Validation Queue shows new record; Directory does not
        val_q = self.client.get('/api/residents/?queue=validation')
        self.assertEqual(len(val_q.data['results']), 1)
        self.assertEqual(val_q.data['results'][0]['formatted_id'], expected_formatted_id)

        # 2. Captain CANNOT approve prior to Admin validation
        self.client.force_authenticate(user=self.captain_user)
        premature_resp = self.client.patch('/api/residents/bulk-approve/', {'ids': [res_id]}, format='json')
        self.assertEqual(premature_resp.status_code, status.HTTP_400_BAD_REQUEST)

        # 3. Admin validates
        self.client.force_authenticate(user=self.admin_user)
        val_resp = self.client.patch('/api/residents/bulk-validate/', {'ids': [res_id]}, format='json')
        self.assertEqual(val_resp.status_code, status.HTTP_200_OK)

        # Appears in Approval Queue with Admin username
        self.client.force_authenticate(user=self.captain_user)
        app_q = self.client.get('/api/residents/?queue=approval')
        self.assertEqual(len(app_q.data['results']), 1)
        self.assertEqual(app_q.data['results'][0]['validated_by_username'], 'admin_user')

        # 4. Captain approves
        approve_resp = self.client.patch('/api/residents/bulk-approve/', {'ids': [res_id]}, format='json')
        self.assertEqual(approve_resp.status_code, status.HTTP_200_OK)

        # Directory now shows resident with both Validated By & Approved By + population == 1
        dir_resp = self.client.get(f'/api/residents/?search={expected_formatted_id}')
        self.assertEqual(len(dir_resp.data['results']), 1)
        row = dir_resp.data['results'][0]
        self.assertEqual(row['formatted_id'], expected_formatted_id)
        self.assertEqual(row['validated_by_username'], 'admin_user')
        self.assertEqual(row['approved_by_username'], 'captain_user')

        stats_after = self.client.get('/api/dashboard-stats/')
        self.assertEqual(stats_after.data['total_residents'], 1)

        # Resident sees verified RBI + My Household card
        self.client.force_authenticate(user=self.resident_user)
        prof_resp = self.client.get('/api/user/profile/')
        self.assertEqual(prof_resp.data['approval_status'], 'APPROVED')
        self.assertTrue(prof_resp.data['is_verified_resident'])
        self.assertIsNotNone(prof_resp.data['household_details'])
        self.assertEqual(prof_resp.data['household_details']['member_count'], 1)
        self.assertEqual(prof_resp.data['validated_by_username'], 'admin_user')
        self.assertEqual(prof_resp.data['approved_by_username'], 'captain_user')

    def test_account_claim_links_existing_record_without_double_counting(self):
        existing = Resident.objects.create(
            first_name='Juan',
            middle_name='Mendoza',
            last_name='Dela Cruz',
            birth_date=date(1990, 1, 15),
            purok='Alley 2',
            sex='Male',
            civil_status='Single',
            is_approved=True,
            is_validated=True,
            request_status='NONE',
        )

        # Resident registers using messy casing/spacing
        self.client.force_authenticate(user=self.resident_user)
        resp = self.client.post(
            '/api/user/profile/',
            self._base_profile_payload(
                first_name='  juan ',
                middle_name='MENDOZA',
                last_name=' dela   cruz ',
                birth_date='1990-01-15',
                purok='Alley 2',
                household='',
                relationship_to_head='Head',
                contact_number='+639180000001',
            ),
            format='multipart',
        )
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED)
        self.assertEqual(Resident.objects.count(), 1)
        self.assertEqual(resp.data['id'], existing.id)
        self.assertEqual(resp.data['approval_type'], 'CLAIM')
        self.assertFalse(resp.data['is_verified_resident'])
        # Privacy: claimer must NOT see household_details before approval
        self.assertIsNone(resp.data['household_details'])

        # Second account cannot also claim the same census record
        self.client.force_authenticate(user=self.other_resident_user)
        dup_claim = self.client.post(
            '/api/user/profile/',
            self._base_profile_payload(
                first_name='Juan',
                middle_name='Mendoza',
                last_name='Dela Cruz',
                birth_date='1990-01-15',
                purok='Alley 2',
                household='',
            ),
            format='multipart',
        )
        self.assertEqual(dup_claim.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn(format_resident_id(existing.id), str(dup_claim.data))

        # Admin validates -> Captain approves
        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-validate/', {'ids': [existing.id]}, format='json').status_code, 200)
        self.client.force_authenticate(user=self.captain_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-approve/', {'ids': [existing.id]}, format='json').status_code, 200)

        existing.refresh_from_db()
        self.assertEqual(existing.user_id, self.resident_user.id)
        self.assertIsNone(existing.pending_user)
        self.assertEqual(existing.validated_by_id, self.admin_user.id)
        self.assertEqual(existing.approved_by_id, self.captain_user.id)
        self.assertEqual(existing.contact_number, '+639180000001')
        self.assertEqual(Resident.objects.filter(is_approved=True).count(), 1)

    def test_denial_preserves_reason_own_media_and_resubmission(self):
        self.client.force_authenticate(user=self.resident_user)
        create_resp = self.client.post('/api/user/profile/', self._base_profile_payload(), format='multipart')
        self.assertEqual(create_resp.status_code, status.HTTP_201_CREATED)
        res_id = create_resp.data['id']
        res_obj = Resident.objects.get(id=res_id)

        # Own ID is accessible to owner, blocked to other resident
        media_url = f'/media/{res_obj.id_picture.name}'
        self.assertEqual(self.client.get(media_url).status_code, status.HTTP_200_OK)
        self.client.force_authenticate(user=self.other_resident_user)
        self.assertEqual(self.client.get(media_url).status_code, status.HTTP_403_FORBIDDEN)

        # Admin rejects with reason
        self.client.force_authenticate(user=self.admin_user)
        reject_resp = self.client.post(
            '/api/residents/bulk-reject-validation/',
            {'ids': [res_id], 'reason': 'Blurry Valid ID photo'},
            format='json',
        )
        self.assertEqual(reject_resp.status_code, status.HTTP_200_OK)

        # Resident sees rejection reason and resubmits without re-uploading optional picture
        self.client.force_authenticate(user=self.resident_user)
        prof_resp = self.client.get('/api/user/profile/')
        self.assertEqual(prof_resp.data['approval_status'], 'REJECTED')
        self.assertEqual(prof_resp.data['rejection_reason'], 'Blurry Valid ID photo')

        resubmit_payload = self._base_profile_payload(occupation='Master Electrician')
        resubmit_payload.pop('id_picture')
        resubmit_resp = self.client.post('/api/user/profile/', resubmit_payload, format='multipart')
        self.assertEqual(resubmit_resp.status_code, status.HTTP_201_CREATED)
        self.assertEqual(resubmit_resp.data['approval_status'], 'PENDING_VALIDATION')
        self.assertEqual(resubmit_resp.data['occupation'], 'Master Electrician')

    def test_verified_profile_update_request_and_single_head_rule(self):
        head_res = Resident.objects.create(
            user=self.resident_user,
            first_name='Elena',
            last_name='Cruz',
            birth_date=date(1988, 3, 10),
            purok='Alley 1',
            civil_status='Single',
            household=self.household,
            relationship_to_head='Head',
            is_approved=True,
            is_validated=True,
            validated_by=self.admin_user,
            approved_by=self.captain_user,
        )

        # Other user cannot submit registration claiming 'Head' for self.household
        self.client.force_authenticate(user=self.other_resident_user)
        head_conflict = self.client.post(
            '/api/user/profile/',
            self._base_profile_payload(first_name='Mario', last_name='Cruz', household=str(self.household.id), relationship_to_head='Head'),
            format='multipart',
        )
        self.assertEqual(head_conflict.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn(format_resident_id(head_res.id), str(head_conflict.data))

        # Verified resident submits Profile Update Request
        self.client.force_authenticate(user=self.resident_user)
        upd_resp = self.client.patch(
            '/api/user/profile/',
            {'request_update': 'true', 'civil_status': 'Married', 'occupation': 'Nurse'},
            format='json',
        )
        self.assertEqual(upd_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(upd_resp.data['request_status'], 'PENDING_VALIDATION')
        self.assertEqual(upd_resp.data['approval_type'], 'UPDATE')

        # Live field stays unchanged until Admin validates & Captain approves
        head_res.refresh_from_db()
        self.assertEqual(head_res.civil_status, 'Single')

        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-validate/', {'ids': [head_res.id]}, format='json').status_code, 200)
        self.client.force_authenticate(user=self.captain_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-approve/', {'ids': [head_res.id]}, format='json').status_code, 200)

        head_res.refresh_from_db()
        self.assertEqual(head_res.civil_status, 'Married')
        self.assertEqual(head_res.occupation, 'Nurse')
        self.assertEqual(head_res.request_status, 'NONE')

    def test_excel_import_deduplicates_and_queues_for_validation(self):
        Resident.objects.create(
            first_name='Ana',
            middle_name='L',
            last_name='Torres',
            birth_date=date(1980, 6, 20),
            purok='Alley 3',
            is_approved=True,
            is_validated=True,
        )

        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = 'DATA'
        ws.append([
            'INHABITANT TYPE', 'LAST NAME', 'FIRST NAME', 'MIDDLE NAME', 'SUFFIX',
            'BIRTH PLACE', 'BIRTHDATE (YYYY-MM-DD)', 'SEX', 'CIVIL STATUS', 'CITIZENSHIP',
            'PROFESSION/ OCCUPATION', 'CONTACT NUMBER', 'EMAIL ADDRESS',
            'HIGHEST EDUCATIONAL ATTAINMENT', "MOTHER'S FIRST NAME", "MOTHER'S MIDDLE NAME", "MOTHER'S LAST NAME"
        ])
        # Matches existing (case/whitespace normalized)
        ws.append(['NON-MIGRANT', ' torres ', ' ANA ', 'l', '', 'Cavite', '1980-06-20', 'Female', 'Married', 'Filipino', 'Teacher', '09179999999', '', '', '', '', ''])
        # Brand new row
        ws.append(['NON-MIGRANT', 'Bautista', 'Carlo', 'D', '', 'Cavite', '2001-09-01', 'Male', 'Single', 'Filipino', 'Student', '', '', '', '', '', ''])
        # Duplicate inside same file
        ws.append(['NON-MIGRANT', 'bautista', 'carlo', 'd', '', 'Cavite', '2001-09-01', 'Male', 'Single', 'Filipino', 'IT Intern', '', '', '', '', '', ''])

        buf = io.BytesIO()
        wb.save(buf)
        buf.seek(0)
        excel_file = SimpleUploadedFile('residents.xlsx', buf.read(), content_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')

        self.client.force_authenticate(user=self.admin_user)
        resp = self.client.post('/api/residents/import-excel/', {'file': excel_file}, format='multipart')
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        self.assertEqual(Resident.objects.count(), 2)
        queued = Resident.objects.get(last_name='Bautista')
        self.assertFalse(queued.is_approved)
        self.assertEqual(queued.request_status, 'PENDING_VALIDATION')
        self.assertEqual(queued.approval_type, 'IMPORT')
        self.assertEqual(queued.occupation, 'IT Intern')

    def test_edit_duplicate_blocked_and_strict_rbac_enforced(self):
        r1 = Resident.objects.create(first_name='Jose', last_name='Rizal', birth_date=date(1992, 6, 19), purok='Alley 1', is_approved=True, is_validated=True)
        r2 = Resident.objects.create(first_name='Andres', last_name='Bonifacio', birth_date=date(1993, 11, 30), purok='Alley 2', is_approved=True, is_validated=True)

        # Admin editing r2 into r1's identity fails citing r1's RES-xxxxx
        self.client.force_authenticate(user=self.admin_user)
        edit_resp = self.client.patch(
            f'/api/residents/{r2.id}/',
            {'first_name': ' jose ', 'last_name': 'RIZAL', 'birth_date': '1992-06-19'},
            format='json',
        )
        self.assertEqual(edit_resp.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn(format_resident_id(r1.id), str(edit_resp.data))

        # RBAC enforcement
        r1.is_approved = False
        r1.request_status = 'PENDING_VALIDATION'
        r1.save()

        # Staff cannot validate or approve or import
        self.client.force_authenticate(user=self.staff_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-validate/', {'ids': [r1.id]}, format='json').status_code, 403)
        self.assertEqual(self.client.patch('/api/residents/bulk-approve/', {'ids': [r1.id]}, format='json').status_code, 403)

        # Captain cannot validate
        self.client.force_authenticate(user=self.captain_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-validate/', {'ids': [r1.id]}, format='json').status_code, 403)

        # Admin cannot approve
        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-approve/', {'ids': [r1.id]}, format='json').status_code, 403)

        # Resident cannot access internal endpoints
        self.client.force_authenticate(user=self.resident_user)
        self.assertEqual(self.client.get('/api/residents/').status_code, 403)
        self.assertEqual(self.client.get('/api/households/').status_code, 403)
        self.assertEqual(self.client.get('/api/residents/export_excel/').status_code, 403)

    def test_cancel_rejected_claim_and_rbi_form_c_excludes_unapproved(self):
        census_res = Resident.objects.create(
            first_name='Clara',
            last_name='Ocampo',
            birth_date=date(1998, 4, 22),
            purok='Alley 4',
            is_approved=True,
            is_validated=True,
        )

        # Unapproved new registration should NOT be counted in RBI Form C
        self.client.force_authenticate(user=self.other_resident_user)
        new_resp = self.client.post(
            '/api/user/profile/',
            self._base_profile_payload(
                first_name='Lucas',
                last_name='Tan',
                birth_date='1999-08-08',
                purok='Alley 5',
                household='',
                relationship_to_head='Other',
            ),
            format='multipart',
        )
        self.assertEqual(new_resp.status_code, 201)

        self.client.force_authenticate(user=self.admin_user)
        rbi_resp = self.client.get('/api/reports/rbi-form-c/')
        self.assertEqual(rbi_resp.status_code, 200)
        self.assertEqual(rbi_resp.data['totals']['inhabitants'], 1)

        # Resident claims Clara -> Admin rejects claim -> Resident cancels claim via DELETE
        self.client.force_authenticate(user=self.resident_user)
        self.assertEqual(
            self.client.post(
                '/api/user/profile/',
                self._base_profile_payload(
                    first_name='Clara',
                    middle_name='',
                    last_name='Ocampo',
                    birth_date='1998-04-22',
                    purok='Alley 4',
                    household='',
                    relationship_to_head='Head',
                ),
                format='multipart',
            ).status_code,
            201,
        )
        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(
            self.client.post(
                '/api/residents/bulk-reject-validation/',
                {'ids': [census_res.id], 'reason': 'Wrong middle name'},
                format='json',
            ).status_code,
            200,
        )
        self.client.force_authenticate(user=self.resident_user)
        del_resp = self.client.delete('/api/user/profile/')
        self.assertEqual(del_resp.status_code, 200)
        self.assertEqual(del_resp.data['approval_status'], 'UNLINKED')

        census_res.refresh_from_db()
        self.assertTrue(census_res.is_approved)
        self.assertIsNone(census_res.pending_user)
        self.assertEqual(census_res.request_status, 'NONE')

    def test_auth_registration_duplicate_username_and_active_email_handling(self):
        from .models import EmailOTPChallenge, PendingRegistration

        # 1. Fresh account registration returns opaque challenge_token + masked_email (staged in PendingRegistration)
        self.client.force_authenticate(user=None)
        reg_resp = self.client.post(
            '/api/auth/register/',
            {'username': 'fresh_resident', 'email': 'fresh@test.local', 'password': 'Password123!'},
            format='json',
        )
        self.assertEqual(reg_resp.status_code, status.HTTP_200_OK)
        self.assertIn('challenge_token', reg_resp.data)
        self.assertNotIn('user_id', reg_resp.data)
        self.assertIn('masked_email', reg_resp.data)
        self.assertTrue(PendingRegistration.objects.filter(username='fresh_resident').exists())
        self.assertFalse(User.objects.filter(username='fresh_resident').exists())

        # 2. Resend OTP enforces 60s cooldown (429), then succeeds cleanly at /api/auth/resend-otp/ after cooldown
        cooldown_resp = self.client.post(
            '/api/auth/resend-otp/', {'challenge_token': reg_resp.data['challenge_token']}, format='json'
        )
        self.assertEqual(cooldown_resp.status_code, status.HTTP_429_TOO_MANY_REQUESTS)

        from django.utils import timezone
        EmailOTPChallenge.objects.filter(target_email='fresh@test.local').update(
            created_at=timezone.now() - timedelta(seconds=65)
        )
        resend_resp = self.client.post(
            '/api/auth/resend-otp/', {'challenge_token': reg_resp.data['challenge_token']}, format='json'
        )
        self.assertEqual(resend_resp.status_code, status.HTTP_200_OK)
        self.assertIn('challenge_token', resend_resp.data)

        # 3. Duplicate username returns clean 400 (never 500 IntegrityError)
        dup_username_resp = self.client.post(
            '/api/auth/register/',
            {'username': 'res_juan', 'email': 'another_unique@test.local', 'password': 'Password123!'},
            format='json',
        )
        self.assertEqual(dup_username_resp.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn('error', dup_username_resp.data)

        # 4. Already-active email returns anti-enumeration 200 message cleanly
        active_email_resp = self.client.post(
            '/api/auth/register/',
            {'username': 'newname123', 'email': 'juan@test.local', 'password': 'Password123!'},
            format='json',
        )
        self.assertEqual(active_email_resp.status_code, status.HTTP_200_OK)
        self.assertIn('message', active_email_resp.data)

    def test_otp_emails_sent_and_verified_plus_smtp_failure_rollback(self):
        from django.utils import timezone
        from .models import EmailOTPChallenge, PendingRegistration

        mail.outbox.clear()
        self.client.force_authenticate(user=None)

        # 1. Registration sends email containing 6-digit OTP & HTML alternative
        reg_resp = self.client.post(
            '/api/auth/register/',
            {'username': 'mail_tester', 'email': 'mailtester@test.local', 'password': 'Password123!'},
            format='json',
        )
        self.assertEqual(reg_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(len(mail.outbox), 1)
        sent_msg = mail.outbox[0]
        self.assertEqual(sent_msg.to, ['mailtester@test.local'])
        self.assertEqual(len(sent_msg.alternatives), 1)

        # 2. Resend after cooldown sends a newer OTP email
        EmailOTPChallenge.objects.filter(target_email='mailtester@test.local').update(
            created_at=timezone.now() - timedelta(seconds=65)
        )
        resend_resp = self.client.post(
            '/api/auth/resend-otp/', {'challenge_token': reg_resp.data['challenge_token']}, format='json'
        )
        self.assertEqual(resend_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(len(mail.outbox), 2)

        otp_match = re.search(r'Verification Code:\s*(\d{6})', mail.outbox[1].body)
        self.assertIsNotNone(otp_match)
        otp_code = otp_match.group(1)

        # 3. Verify succeeds with emailed OTP and materializes the real User
        verify_resp = self.client.post(
            '/api/auth/verify-otp/',
            {'challenge_token': resend_resp.data['challenge_token'], 'otp': otp_code},
            format='json',
        )
        self.assertEqual(verify_resp.status_code, status.HTTP_200_OK)
        self.assertTrue(User.objects.filter(username='mail_tester').exists())
        self.assertFalse(PendingRegistration.objects.filter(email='mailtester@test.local').exists())

        # 4. Forgot Password sends OTP email for active user
        forgot_resp = self.client.post('/api/auth/forgot-password/', {'email': 'mailtester@test.local'}, format='json')
        self.assertEqual(forgot_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(len(mail.outbox), 3)

        # 5. Simulated SMTP failure on new registration cleans up PendingRegistration & challenge and returns 503
        with patch('api.email_utils.EmailMultiAlternatives.send', side_effect=OSError('SMTP connection refused')):
            fail_resp = self.client.post(
                '/api/auth/register/',
                {'username': 'smtp_fail_user', 'email': 'smtpfail@test.local', 'password': 'Password123!'},
                format='json',
            )
            self.assertEqual(fail_resp.status_code, status.HTTP_503_SERVICE_UNAVAILABLE)
            self.assertFalse(User.objects.filter(username='smtp_fail_user').exists())
            self.assertFalse(PendingRegistration.objects.filter(username='smtp_fail_user').exists())

    def test_international_e164_phone_validation_and_legacy_tolerance(self):
        # 1. Profile registration accepts 11-digit domestic and E.164 numbers, and rejects malformed or blank phones
        self.client.force_authenticate(user=self.resident_user)
        for bad_phone in (
            '0917123456',
            '091712345678',
            '9206896304',
            '+6309171234567',
            '+639171234',
            '+638171234567',
            '+63917123456a',
            '+0123456789',
            '+123',
            '',
        ):
            bad_resp = self.client.post(
                '/api/user/profile/',
                self._base_profile_payload(contact_number=bad_phone),
                format='multipart',
            )
            self.assertEqual(bad_resp.status_code, status.HTTP_400_BAD_REQUEST, msg=f"Expected 400 for {bad_phone!r}")

        # 2. Direct contact PATCH on verified resident accepts 11-digit domestic & international E.164, rejects malformed
        verified = Resident.objects.create(
            user=self.resident_user,
            first_name='Pedro',
            last_name='Penduko',
            birth_date=date(1992, 3, 10),
            purok='Alley 1',
            contact_number='+639171234567',
            is_approved=True,
            is_validated=True,
            request_status='NONE',
        )
        bad_len_patch = self.client.patch('/api/user/profile/', {'contact_number': '9181234567'}, format='json')
        self.assertEqual(bad_len_patch.status_code, status.HTTP_400_BAD_REQUEST)
        good_local_patch = self.client.patch('/api/user/profile/', {'contact_number': '09181234567'}, format='json')
        self.assertEqual(good_local_patch.status_code, status.HTTP_200_OK)
        good_ph_patch = self.client.patch('/api/user/profile/', {'contact_number': '+639181234567'}, format='json')
        self.assertEqual(good_ph_patch.status_code, status.HTTP_200_OK)
        verified.refresh_from_db()
        self.assertEqual(verified.contact_number, '+639181234567')

        good_intl_patch = self.client.patch('/api/user/profile/', {'contact_number': '+14155552671'}, format='json')
        self.assertEqual(good_intl_patch.status_code, status.HTTP_200_OK)
        verified.refresh_from_db()
        self.assertEqual(verified.contact_number, '+14155552671')

        # 3. Staff ResidentSerializer rejects edited bad phones, accepts 11-digit / E.164, tolerates untouched legacy strings
        legacy_res = Resident.objects.create(
            first_name='Lola',
            last_name='Basyang',
            birth_date=date(1950, 1, 1),
            purok='Alley 3',
            contact_number='9206896304',
            is_approved=True,
            is_validated=True,
        )
        self.client.force_authenticate(user=self.admin_user)
        # Unrelated update (occupation) without changing legacy phone succeeds
        ok_legacy = self.client.patch(
            f'/api/residents/{legacy_res.id}/',
            {'occupation': 'Retired'},
            format='json',
        )
        self.assertEqual(ok_legacy.status_code, status.HTTP_200_OK)
        # Changing contact_number to malformed phone fails with 400
        bad_staff_edit = self.client.patch(
            f'/api/residents/{legacy_res.id}/',
            {'contact_number': '9179998888'},
            format='json',
        )
        self.assertEqual(bad_staff_edit.status_code, status.HTTP_400_BAD_REQUEST)
        good_local_staff_edit = self.client.patch(
            f'/api/residents/{legacy_res.id}/',
            {'contact_number': '09179998888'},
            format='json',
        )
        self.assertEqual(good_local_staff_edit.status_code, status.HTTP_200_OK)
        good_staff_edit = self.client.patch(
            f'/api/residents/{legacy_res.id}/',
            {'contact_number': '+639179998888'},
            format='json',
        )
        self.assertEqual(good_staff_edit.status_code, status.HTTP_200_OK)

        # 4. Barangay Officials: empty allowed (optional), 11-digit & E.164 accepted, malformed rejected, untouched legacy tolerated
        council_tab = OfficialTab.objects.create(name='Barangay Council', order=1)
        bad_off = self.client.post(
            '/api/barangay-officials/',
            {'tab': council_tab.id, 'name': 'Kagawad Test', 'position': 'Kagawad', 'contact_number': '0917123'},
            format='multipart',
        )
        self.assertEqual(bad_off.status_code, status.HTTP_400_BAD_REQUEST)
        good_local_off = self.client.post(
            '/api/barangay-officials/',
            {'tab': council_tab.id, 'name': 'Kagawad Local', 'position': 'Kagawad', 'contact_number': '09171234567'},
            format='multipart',
        )
        self.assertEqual(good_local_off.status_code, status.HTTP_201_CREATED)
        blank_off = self.client.post(
            '/api/barangay-officials/',
            {'tab': council_tab.id, 'name': 'Kagawad Blank', 'position': 'Kagawad', 'contact_number': ''},
            format='multipart',
        )
        self.assertEqual(blank_off.status_code, status.HTTP_201_CREATED)

        legacy_off = BarangayOfficial.objects.create(
            tab=council_tab,
            name='Hon. Legacy Official',
            position='Kagawad',
            contact_number='920-689-6304',
            order=2,
        )
        ok_off_patch = self.client.patch(
            f'/api/barangay-officials/{legacy_off.id}/',
            {'position': 'Barangay Kagawad', 'contact_number': '920-689-6304'},
            format='multipart',
        )
        self.assertEqual(ok_off_patch.status_code, status.HTTP_200_OK)
        intl_off_patch = self.client.patch(
            f'/api/barangay-officials/{legacy_off.id}/',
            {'contact_number': '+6581234567'},
            format='multipart',
        )
        self.assertEqual(intl_off_patch.status_code, status.HTTP_200_OK)

    def test_unemployed_employment_status_clears_occupation_across_lifecycles(self):
        # 1. Registration with Unemployed clears any supplied occupation
        self.client.force_authenticate(user=self.resident_user)
        reg_resp = self.client.post(
            '/api/user/profile/',
            self._base_profile_payload(
                employment_status='Unemployed',
                occupation='Technician',
            ),
            format='multipart',
        )
        self.assertEqual(reg_resp.status_code, status.HTTP_201_CREATED)
        self.assertEqual(reg_resp.data['occupation'], '')

        res_id = reg_resp.data['id']
        # 2. Staff partial PATCH changing Employed + Nurse -> Unemployed (without occupation key) clears occupation
        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(
            self.client.patch(
                f'/api/residents/{res_id}/',
                {'employment_status': 'Employed', 'occupation': 'Nurse'},
                format='json',
            ).status_code,
            status.HTTP_200_OK,
        )
        clear_resp = self.client.patch(
            f'/api/residents/{res_id}/',
            {'employment_status': 'Unemployed'},
            format='json',
        )
        self.assertEqual(clear_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(clear_resp.data['occupation'], '')

        # 3. Verified resident submits partial update request changing back from Employed/Nurse -> Unemployed
        res_obj = Resident.objects.get(id=res_id)
        res_obj.employment_status = 'Employed'
        res_obj.occupation = 'Nurse'
        res_obj.is_approved = True
        res_obj.is_validated = True
        res_obj.request_status = 'NONE'
        res_obj.save()

        self.client.force_authenticate(user=self.resident_user)
        upd_resp = self.client.patch(
            '/api/user/profile/',
            {'request_update': 'true', 'employment_status': 'Unemployed'},
            format='multipart',
        )
        self.assertEqual(upd_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(upd_resp.data['pending_updates'].get('occupation'), '')

        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-validate/', {'ids': [res_id]}, format='json').status_code, 200)
        self.client.force_authenticate(user=self.captain_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-approve/', {'ids': [res_id]}, format='json').status_code, 200)
        res_obj.refresh_from_db()
        self.assertEqual(res_obj.employment_status, 'Unemployed')
        self.assertEqual(res_obj.occupation, '')

    def test_barangay_official_committee_tabs_auto_sync_and_clear(self):
        self.client.force_authenticate(user=self.admin_user)
        council_tab = OfficialTab.objects.create(name='Barangay Council', order=1)
        peace_tab = OfficialTab.objects.create(name='Barangay Peace and Order Committee', order=2)
        bcpc_tab = OfficialTab.objects.create(name='Barangay Council for the Protection of Children', order=3)

        # Add official with Primary Tab = Barangay Council and Committee Tabs = Peace + BCPC via multipart FormData
        create_resp = self.client.post(
            '/api/barangay-officials/',
            {
                'tab': str(council_tab.id),
                'name': 'Hon. Allan Pedraza',
                'position': 'Kagawad',
                'contact_number': '+639171112233',
                'order': '2',
                'committee_tabs_submitted': '1',
                'committee_tabs': [str(peace_tab.id), str(bcpc_tab.id)],
            },
            format='multipart',
        )
        self.assertEqual(create_resp.status_code, status.HTTP_201_CREATED)
        official_id = create_resp.data['id']
        self.assertEqual(BarangayOfficial.objects.count(), 1)
        self.assertEqual(sorted(create_resp.data['committee_tabs']), sorted([peace_tab.id, bcpc_tab.id]))
        self.assertIn('Barangay Peace and Order Committee', create_resp.data['committee'])

        # Filtering by committee tab automatically includes this official
        peace_list = self.client.get(f'/api/barangay-officials/?tab={peace_tab.id}')
        self.assertEqual(peace_list.status_code, status.HTTP_200_OK)
        self.assertEqual([o['id'] for o in peace_list.data], [official_id])

        bcpc_list = self.client.get(f'/api/barangay-officials/?tab={bcpc_tab.id}')
        self.assertEqual([o['id'] for o in bcpc_list.data], [official_id])

        # OfficialTab officials_count counts primary + committee membership accurately
        tabs_resp = self.client.get('/api/official-tabs/')
        counts = {t['id']: t['officials_count'] for t in tabs_resp.data}
        self.assertEqual(counts[council_tab.id], 1)
        self.assertEqual(counts[peace_tab.id], 1)
        self.assertEqual(counts[bcpc_tab.id], 1)

        # PUT FormData with committee_tabs_submitted=1 and no committee_tabs clears all committee memberships cleanly
        clear_resp = self.client.put(
            f'/api/barangay-officials/{official_id}/',
            {
                'tab': str(council_tab.id),
                'name': 'Hon. Allan Pedraza',
                'position': 'Kagawad',
                'contact_number': '+639171112233',
                'order': '2',
                'committee_tabs_submitted': '1',
            },
            format='multipart',
        )
        self.assertEqual(clear_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(clear_resp.data['committee_tabs'], [])
        self.assertEqual(clear_resp.data['committee'], '')
        self.assertEqual(self.client.get(f'/api/barangay-officials/?tab={peace_tab.id}').data, [])

    def test_barangay_official_per_tab_committee_hierarchy_and_role_override(self):
        self.client.force_authenticate(user=self.admin_user)
        council_tab = OfficialTab.objects.create(name='Barangay Council', order=1)
        peace_tab = OfficialTab.objects.create(name='Barangay Peace and Order Committee', order=2)
        bcpc_tab = OfficialTab.objects.create(name='Barangay Council for the Protection of Children', order=3)

        # Kagawad is order=2 in Barangay Council, but order=1 (Committee Chairperson) in Peace & Order, and order=3 in BCPC
        assignments = [
            {'tab': peace_tab.id, 'order': 1, 'position': 'Committee Chairperson'},
            {'tab': bcpc_tab.id, 'order': 3, 'position': ''},
        ]
        create_resp = self.client.post(
            '/api/barangay-officials/',
            {
                'tab': str(council_tab.id),
                'name': 'Hon. Cristopher Torres',
                'position': 'Sangguniang Barangay Member',
                'contact_number': '+639172223344',
                'order': '2',
                'committee_tabs_submitted': '1',
                'committee_assignments': json.dumps(assignments),
            },
            format='multipart',
        )
        self.assertEqual(create_resp.status_code, status.HTTP_201_CREATED)
        self.assertEqual(create_resp.data['order'], 2)
        self.assertEqual(sorted(create_resp.data['committee_tabs']), sorted([peace_tab.id, bcpc_tab.id]))
        memberships = {m['tab']: m for m in create_resp.data['committee_memberships']}
        self.assertEqual(memberships[peace_tab.id]['order'], 1)
        self.assertEqual(memberships[peace_tab.id]['position'], 'Committee Chairperson')
        self.assertEqual(memberships[bcpc_tab.id]['order'], 3)
        self.assertEqual(memberships[bcpc_tab.id]['position'], '')

        # Invalid negative hierarchy order is rejected with 400
        official_id = create_resp.data['id']
        bad_resp = self.client.put(
            f'/api/barangay-officials/{official_id}/',
            {
                'tab': str(council_tab.id),
                'name': 'Hon. Cristopher Torres',
                'position': 'Sangguniang Barangay Member',
                'contact_number': '+639172223344',
                'order': '2',
                'committee_assignments': json.dumps([{'tab': peace_tab.id, 'order': -1, 'position': ''}]),
            },
            format='multipart',
        )
        self.assertEqual(bad_resp.status_code, status.HTTP_400_BAD_REQUEST)

        # Updating assignment hierarchy (0 allowed) and removing BCPC updates memberships & counts cleanly
        update_resp = self.client.put(
            f'/api/barangay-officials/{official_id}/',
            {
                'tab': str(council_tab.id),
                'name': 'Hon. Cristopher Torres',
                'position': 'Sangguniang Barangay Member',
                'contact_number': '+639172223344',
                'order': '2',
                'committee_assignments': json.dumps([{'tab': peace_tab.id, 'order': 0, 'position': 'Chair'}]),
            },
            format='multipart',
        )
        self.assertEqual(update_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(update_resp.data['committee_tabs'], [peace_tab.id])
        updated_memberships = {m['tab']: m for m in update_resp.data['committee_memberships']}
        self.assertEqual(updated_memberships[peace_tab.id]['order'], 0)
        self.assertEqual(updated_memberships[peace_tab.id]['position'], 'Chair')
        self.assertNotIn(bcpc_tab.id, updated_memberships)

    def test_available_households_enriched_with_alleys_natural_sort_and_no_pii(self):
        hh_ten = Household.objects.create(
            address='House #10 Dummy St.',
            location=Point(120.881, 14.381),
            housing_status='Owned',
            dwelling_type='Concrete',
        )
        hh_two = Household.objects.create(
            address='House #2 Abbey Rd.',
            location=Point(120.882, 14.382),
            housing_status='Owned',
            dwelling_type='Concrete',
        )
        # Approved resident on Alley 10 inside House #10 Dummy St. (address does NOT mention Alley)
        Resident.objects.create(
            household=hh_ten,
            first_name='Secret',
            last_name='NeighborTen',
            birth_date=date(1985, 5, 5),
            purok='Alley 10',
            is_approved=True,
            is_validated=True,
        )
        Resident.objects.create(
            household=hh_two,
            first_name='Secret',
            last_name='NeighborTwo',
            birth_date=date(1986, 6, 6),
            purok='Alley 2',
            is_approved=True,
            is_validated=True,
        )
        # Unapproved draft in hh_two must NOT pollute approved alley metadata
        Resident.objects.create(
            household=hh_two,
            first_name='Unapproved',
            last_name='Draft',
            birth_date=date(1999, 1, 1),
            purok='Alley 12',
            is_approved=False,
        )

        self.client.force_authenticate(user=self.resident_user)
        resp = self.client.get('/api/user/profile/')
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        households = resp.data['available_households']

        # Natural sort: House #2 < House #10 < 123 Rizal? Wait: digits first -> '123' then 'House #2' then 'House #10'
        addresses = [h['address'] for h in households]
        self.assertLess(addresses.index('House #2 Abbey Rd.'), addresses.index('House #10 Dummy St.'))
        self.assertEqual(
            natural_sort_key('Alley 2') < natural_sort_key('Alley 10'),
            True,
        )

        by_id = {h['id']: h for h in households}
        self.assertEqual(by_id[hh_ten.id]['alleys'], ['Alley 10'])
        self.assertEqual(by_id[hh_ten.id]['alley_summary'], 'Alley 10')
        self.assertEqual(by_id[hh_two.id]['alleys'], ['Alley 2'])
        self.assertNotIn('member_count', by_id[hh_two.id])
        # Privacy check: neighbor names must never appear in available_households
        serialized = str(households)
        self.assertNotIn('NeighborTen', serialized)
        self.assertNotIn('NeighborTwo', serialized)

    def test_alley_crud_permissions_case_insensitive_uniqueness_and_rename_cascade(self):
        # 1. Seeded Alley 1..12 are returned naturally sorted (Alley 2 before Alley 10)
        self.client.force_authenticate(user=None)
        list_resp = self.client.get('/api/alleys/')
        self.assertEqual(list_resp.status_code, status.HTTP_200_OK)
        names = [item['name'] for item in list_resp.data]
        self.assertIn('Alley 1', names)
        self.assertLess(names.index('Alley 2'), names.index('Alley 10'))

        # 2. Resident cannot create Alleys (403); Staff/Admin can
        self.client.force_authenticate(user=self.resident_user)
        res_create = self.client.post('/api/alleys/', {'name': 'Alley 13'}, format='json')
        self.assertEqual(res_create.status_code, status.HTTP_403_FORBIDDEN)

        self.client.force_authenticate(user=self.staff_user)
        staff_create = self.client.post('/api/alleys/', {'name': 'Alley 13'}, format='json')
        self.assertEqual(staff_create.status_code, status.HTTP_201_CREATED)
        alley_id = staff_create.data['id']

        # Case-insensitive duplicate & reserved 'Unassigned' rejected
        dup_resp = self.client.post('/api/alleys/', {'name': '  alley   13 '}, format='json')
        self.assertEqual(dup_resp.status_code, status.HTTP_400_BAD_REQUEST)
        unassigned_resp = self.client.post('/api/alleys/', {'name': 'Unassigned'}, format='json')
        self.assertEqual(unassigned_resp.status_code, status.HTTP_400_BAD_REQUEST)

        # Staff cannot rename or delete existing Alleys
        self.assertEqual(
            self.client.patch(f'/api/alleys/{alley_id}/', {'name': 'Sitio New'}, format='json').status_code,
            status.HTTP_403_FORBIDDEN,
        )
        self.assertEqual(self.client.delete(f'/api/alleys/{alley_id}/').status_code, status.HTTP_403_FORBIDDEN)

        # 3. Assign Resident + Household to 'Alley 13', then Admin renames -> cascades to both!
        hh_13 = Household.objects.create(
            address='Lot 9 Phase 1',
            purok='Alley 13',
            location=Point(120.885, 14.385),
            housing_status='Owned',
            dwelling_type='Concrete',
        )
        res_13 = Resident.objects.create(
            household=hh_13,
            first_name='Marco',
            last_name='Polo',
            birth_date=date(1991, 4, 12),
            purok='Alley 13',
            is_approved=True,
            is_validated=True,
        )

        self.client.force_authenticate(user=self.admin_user)
        rename_resp = self.client.patch(
            f'/api/alleys/{alley_id}/',
            {'name': 'Sitio Maligaya'},
            format='json',
        )
        self.assertEqual(rename_resp.status_code, status.HTTP_200_OK)
        hh_13.refresh_from_db()
        res_13.refresh_from_db()
        self.assertEqual(hh_13.purok, 'Sitio Maligaya')
        self.assertEqual(res_13.purok, 'Sitio Maligaya')

        # Audit logs expose Alley target cleanly
        audit_resp = self.client.get('/api/admin/audit-logs/?model=Alley')
        self.assertEqual(audit_resp.status_code, status.HTTP_200_OK)
        targets = [row['target'] for row in audit_resp.data['results']]
        self.assertIn('Sitio Maligaya', targets)

        # 4. Deleting a referenced Alley is blocked (400); deactivating works and hides from default list
        del_blocked = self.client.delete(f'/api/alleys/{alley_id}/')
        self.assertEqual(del_blocked.status_code, status.HTTP_400_BAD_REQUEST)
        deact_resp = self.client.patch(f'/api/alleys/{alley_id}/', {'is_active': False}, format='json')
        self.assertEqual(deact_resp.status_code, status.HTTP_200_OK)
        active_names = [item['name'] for item in self.client.get('/api/alleys/').data]
        self.assertNotIn('Sitio Maligaya', active_names)
        all_names = [item['name'] for item in self.client.get('/api/alleys/?include_inactive=1').data]
        self.assertIn('Sitio Maligaya', all_names)

        # Unreferenced Alley can be deleted cleanly
        temp_alley = Alley.objects.create(name='Temp Unused Alley')
        self.assertEqual(self.client.delete(f'/api/alleys/{temp_alley.id}/').status_code, status.HTTP_204_NO_CONTENT)

    def test_household_purok_persistence_filter_and_available_households_sync(self):
        self.client.force_authenticate(user=self.staff_user)
        create_hh = self.client.post(
            '/api/households/',
            {
                'type': 'Feature',
                'geometry': {'type': 'Point', 'coordinates': [120.889, 14.389]},
                'properties': {
                    'address': 'Block 7 Lot 12 Sunset St.',
                    'purok': 'Alley 5',
                    'housing_status': 'Owned',
                    'dwelling_type': 'Concrete',
                },
            },
            format='json',
        )
        self.assertEqual(create_hh.status_code, status.HTTP_201_CREATED)
        hh_id = create_hh.data['id']
        self.assertEqual(create_hh.data['properties']['purok'], 'Alley 5')

        # Filter /api/households/?purok=Alley 5 returns strictly matching GeoJSON features
        filtered = self.client.get('/api/households/?purok=Alley%205')
        self.assertEqual(filtered.status_code, status.HTTP_200_OK)
        returned_ids = [f['id'] for f in filtered.data['features']]
        self.assertIn(hh_id, returned_ids)
        self.assertNotIn(self.household.id, returned_ids)

        # Resident profile payload includes curated available_alleys and household purok + primary_alley
        self.client.force_authenticate(user=self.resident_user)
        profile_resp = self.client.get('/api/user/profile/')
        self.assertEqual(profile_resp.status_code, status.HTTP_200_OK)
        self.assertIn('Alley 5', profile_resp.data['available_alleys'])
        hh_by_id = {h['id']: h for h in profile_resp.data['available_households']}
        self.assertEqual(hh_by_id[hh_id]['purok'], 'Alley 5')
        self.assertEqual(hh_by_id[hh_id]['primary_alley'], 'Alley 5')
        self.assertIn('Alley 5', hh_by_id[hh_id]['alleys'])

    def test_head_of_household_member_submission_permissions_validation_and_media(self):
        # Set up households: household (purok='Unassigned') -> resolves to Head's valid purok 'Alley 2'
        hh_unassigned = Household.objects.create(
            address='Lot 9 Phase 1',
            purok='Unassigned',
            location=Point(120.881, 14.381),
        )
        head_res = Resident.objects.create(
            user=self.resident_user,
            first_name='Juan',
            last_name='Head',
            birth_date=date(1985, 4, 10),
            purok='Alley 2',
            household=hh_unassigned,
            relationship_to_head='Head',
            is_approved=True,
            is_validated=True,
            request_status='NONE',
        )
        spouse_res = Resident.objects.create(
            user=self.other_resident_user,
            first_name='Maria',
            last_name='Spouse',
            birth_date=date(1987, 6, 15),
            purok='Alley 2',
            household=hh_unassigned,
            relationship_to_head='Spouse',
            is_approved=True,
            is_validated=True,
            request_status='NONE',
        )

        unapproved_user = User.objects.create_user(username='unapproved_u', email='unapp@test.local', password='Password123!')
        UserProfile.objects.create(user=unapproved_user, role='RESIDENT')

        # 1. Non-Head approved resident and unapproved user get 403; unlinked Head gets 400
        for forbidden_user in (self.other_resident_user, unapproved_user):
            self.client.force_authenticate(user=forbidden_user)
            resp = self.client.post(
                '/api/user/profile/household-members/',
                {'first_name': 'Baby', 'last_name': 'Test', 'birth_date': '2022-01-01', 'relationship_to_head': 'Child'},
                format='multipart',
            )
            self.assertEqual(resp.status_code, status.HTTP_403_FORBIDDEN)

        unlinked_head_user = User.objects.create_user(username='unlinked_head', email='uh@test.local', password='Password123!')
        UserProfile.objects.create(user=unlinked_head_user, role='RESIDENT')
        Resident.objects.create(
            user=unlinked_head_user,
            first_name='Lito',
            last_name='Solo',
            birth_date=date(1980, 1, 1),
            purok='Alley 1',
            household=None,
            relationship_to_head='Head',
            is_approved=True,
            is_validated=True,
        )
        self.client.force_authenticate(user=unlinked_head_user)
        unlinked_resp = self.client.post(
            '/api/user/profile/household-members/',
            {'first_name': 'Baby', 'last_name': 'Solo', 'birth_date': '2022-01-01', 'relationship_to_head': 'Child'},
            format='multipart',
        )
        self.assertEqual(unlinked_resp.status_code, status.HTTP_400_BAD_REQUEST)

        # 2. Input validation as verified linked Head
        self.client.force_authenticate(user=self.resident_user)
        future_date = (date.today() + timedelta(days=5)).strftime('%Y-%m-%d')
        for bad_payload in (
            {'first_name': 'Child', 'last_name': 'Head', 'birth_date': '2018-02-02', 'relationship_to_head': 'head'},
            {'first_name': 'Child', 'last_name': 'Head', 'birth_date': '2018-02-02', 'relationship_to_head': ''},
            {'first_name': 'Child', 'last_name': 'Head', 'birth_date': '2018-02-02', 'relationship_to_head': 'Cousin'},
            {'first_name': 'Child', 'last_name': 'Head', 'birth_date': future_date, 'relationship_to_head': 'Child'},
            {'first_name': 'Child', 'last_name': 'Head', 'birth_date': '2018-02-02', 'sex': 'Unknown', 'relationship_to_head': 'Child'},
            {'first_name': 'Child', 'last_name': 'Head', 'birth_date': '2018-02-02', 'relationship_to_head': 'Child', 'contact_number': '12345'},
        ):
            bad_resp = self.client.post('/api/user/profile/household-members/', bad_payload, format='multipart')
            self.assertEqual(bad_resp.status_code, status.HTTP_400_BAD_REQUEST, msg=f"Expected 400 for {bad_payload!r}")

        # 3. Valid dependent (< 15) added without phone/ID, blocks underage Unemployed, inherits Head household + resolved Alley
        under15_unemp = self.client.post(
            '/api/user/profile/household-members/',
            {
                'first_name': 'Ana',
                'last_name': 'Head',
                'birth_date': '2018-05-12',
                'sex': 'female',
                'relationship_to_head': 'child',
                'employment_status': 'Unemployed',
                'contact_number': '',
            },
            format='multipart',
        )
        self.assertEqual(under15_unemp.status_code, status.HTTP_400_BAD_REQUEST)

        ok_resp = self.client.post(
            '/api/user/profile/household-members/',
            {
                'first_name': 'Ana',
                'last_name': 'Head',
                'birth_date': '2018-05-12',
                'sex': 'female',
                'relationship_to_head': 'child',
                'employment_status': 'Not in Labor Force',
                'not_in_labor_force_reason': 'Student',
                'occupation': 'Student',
                'contact_number': '',
            },
            format='multipart',
        )
        self.assertEqual(ok_resp.status_code, status.HTTP_201_CREATED)
        subs = ok_resp.data['household_member_submissions']
        self.assertEqual(len(subs), 1)
        ana_id = subs[0]['id']
        ana_obj = Resident.objects.get(id=ana_id)
        self.assertIsNone(ana_obj.user)
        self.assertEqual(ana_obj.submitted_by_id, self.resident_user.id)
        self.assertEqual(ana_obj.household_id, hh_unassigned.id)
        self.assertEqual(ana_obj.purok, 'Alley 2')
        self.assertEqual(ana_obj.relationship_to_head, 'Child')
        self.assertEqual(ana_obj.sex, 'Female')
        self.assertEqual(ana_obj.employment_status, 'Not in Labor Force')
        self.assertEqual(ana_obj.not_in_labor_force_reason, 'Student')
        self.assertEqual(ana_obj.occupation, 'Student')
        self.assertEqual(ana_obj.email_address, '')
        self.assertEqual(ana_obj.request_status, 'PENDING_VALIDATION')
        self.assertEqual(ana_obj.approval_type, 'NEW')

        # Duplicate against approved member in household & pending member in household fail with RES-XXXXX
        dup_app = self.client.post(
            '/api/user/profile/household-members/',
            {
                'first_name': 'Maria',
                'last_name': 'Spouse',
                'birth_date': '1987-06-15',
                'relationship_to_head': 'Spouse',
                'contact_number': '09171234567',
            },
            format='multipart',
        )
        self.assertEqual(dup_app.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn(format_resident_id(spouse_res.id), str(dup_app.data))

        dup_pend = self.client.post(
            '/api/user/profile/household-members/',
            {'first_name': 'Ana', 'last_name': 'Head', 'birth_date': '2018-05-12', 'relationship_to_head': 'Child'},
            format='multipart',
        )
        self.assertEqual(dup_pend.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn(format_resident_id(ana_id), str(dup_pend.data))

        # 4. Media access across multiple Head submissions + CLAIM non-leakage
        second_resp = self.client.post(
            '/api/user/profile/household-members/',
            {
                'first_name': 'Bong',
                'last_name': 'Head',
                'birth_date': '2015-08-20',
                'relationship_to_head': 'Child',
                'id_picture': make_test_image('bong_id.png'),
            },
            format='multipart',
        )
        self.assertEqual(second_resp.status_code, status.HTTP_201_CREATED)
        bong_sub = next(s for s in second_resp.data['household_member_submissions'] if s['first_name'] == 'Bong')
        bong_media_path = bong_sub['id_picture']

        media_ok = self.client.get(bong_media_path)
        self.assertEqual(media_ok.status_code, status.HTTP_200_OK)
        b''.join(media_ok.streaming_content)
        if getattr(media_ok, 'file_to_stream', None):
            media_ok.file_to_stream.close()

        # Unrelated user gets 403; pending CLAIM user cannot read existing census resident's id_picture
        self.client.force_authenticate(user=self.other_resident_user)
        self.assertEqual(self.client.get(bong_media_path).status_code, status.HTTP_403_FORBIDDEN)

        census_target = Resident.objects.create(
            first_name='Census',
            last_name='Target',
            birth_date=date(1994, 9, 9),
            purok='Alley 1',
            is_approved=True,
            is_validated=True,
        )
        census_target.attachments.create(file=make_test_image('census_secret.png'))
        claimer = User.objects.create_user(username='claimer_u', email='claim@test.local', password='Password123!')
        UserProfile.objects.create(user=claimer, role='RESIDENT')
        self.client.force_authenticate(user=claimer)
        self.assertEqual(
            self.client.post(
                '/api/user/profile/',
                self._base_profile_payload(first_name='Census', last_name='Target', birth_date='1994-09-09', purok='Alley 1'),
                format='multipart',
            ).status_code,
            status.HTTP_201_CREATED,
        )
        secret_resp = self.client.get(census_target.id_picture.url)
        self.assertEqual(secret_resp.status_code, status.HTTP_403_FORBIDDEN)
        self.client.force_authenticate(user=self.admin_user)
        admin_media = self.client.get(bong_media_path)
        self.assertEqual(admin_media.status_code, status.HTTP_200_OK)
        b''.join(admin_media.streaming_content)
        if getattr(admin_media, 'file_to_stream', None):
            admin_media.file_to_stream.close()

    def test_head_member_denial_resubmit_withdraw_idor_import_claim_and_stale_sync(self):
        hh_one = Household.objects.create(address='Block 1 Lot 1', purok='Alley 1', location=Point(120.882, 14.382))
        hh_two = Household.objects.create(address='Block 2 Lot 2', purok='Alley 4', location=Point(120.883, 14.383))

        # Make admin_user also a verified Head of hh_one to test Excel IMPORT isolation
        admin_head = Resident.objects.create(
            user=self.admin_user,
            first_name='Admin',
            last_name='Head',
            birth_date=date(1979, 1, 1),
            purok='Alley 1',
            household=hh_one,
            relationship_to_head='Head',
            is_approved=True,
            is_validated=True,
        )
        head_a = Resident.objects.create(
            user=self.resident_user,
            first_name='Carlos',
            last_name='HeadA',
            birth_date=date(1982, 2, 2),
            purok='Alley 1',
            household=hh_one,
            relationship_to_head='Head',
            is_approved=True,
            is_validated=True,
        )
        head_b = Resident.objects.create(
            user=self.other_resident_user,
            first_name='Dante',
            last_name='HeadB',
            birth_date=date(1983, 3, 3),
            purok='Alley 4',
            household=hh_two,
            relationship_to_head='Head',
            is_approved=True,
            is_validated=True,
        )

        # Create unapproved IMPORT draft submitted_by admin_user; must NOT leak into admin_user's household_member_submissions
        import_row = Resident.objects.create(
            first_name='Excel',
            last_name='ImportRow',
            birth_date=date(2000, 1, 1),
            purok='Alley 1',
            submitted_by=self.admin_user,
            approval_type='IMPORT',
            request_status='PENDING_VALIDATION',
            is_approved=False,
        )
        import_row.attachments.create(file=make_test_image('import_row.png'))
        self.client.force_authenticate(user=self.admin_user)
        admin_prof = self.client.get('/api/user/profile/')
        self.assertEqual(admin_prof.data.get('household_member_submissions'), [])
        self.assertEqual(
            self.client.patch(
                f'/api/user/profile/household-members/{import_row.id}/',
                {'first_name': 'X', 'last_name': 'Y', 'birth_date': '2000-01-01', 'relationship_to_head': 'Child'},
                format='multipart',
            ).status_code,
            status.HTTP_404_NOT_FOUND,
        )
        self.assertEqual(
            self.client.delete(f'/api/user/profile/household-members/{import_row.id}/').status_code,
            status.HTTP_404_NOT_FOUND,
        )

        # Third-party CLAIM targeting IMPORT vs NEW draft gets distinct messages
        son_user = User.objects.create_user(username='son_future', email='son@test.local', password='Password123!')
        UserProfile.objects.create(user=son_user, role='RESIDENT')
        self.client.force_authenticate(user=son_user)
        claim_import = self.client.post(
            '/api/user/profile/',
            self._base_profile_payload(first_name='Excel', middle_name='', last_name='ImportRow', birth_date='2000-01-01'),
            format='multipart',
        )
        self.assertEqual(claim_import.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn('pending Barangay verification', str(claim_import.data))

        # Head A submits son Miguel
        self.client.force_authenticate(user=self.resident_user)
        sub_resp = self.client.post(
            '/api/user/profile/household-members/',
            {
                'first_name': 'Miguel',
                'last_name': 'HeadA',
                'birth_date': '2004-07-04',
                'sex': 'Male',
                'relationship_to_head': 'Child',
                'contact_number': '09171234567',
                'id_picture': make_test_image('miguel_v1.png'),
            },
            format='multipart',
        )
        self.assertEqual(sub_resp.status_code, status.HTTP_201_CREATED)
        miguel_id = sub_resp.data['household_member_submissions'][0]['id']

        # IDOR isolation: Head B gets 404 on Head A's submission
        self.client.force_authenticate(user=self.other_resident_user)
        self.assertEqual(
            self.client.patch(
                f'/api/user/profile/household-members/{miguel_id}/',
                {'first_name': 'X', 'last_name': 'Y', 'birth_date': '2004-07-04', 'relationship_to_head': 'Child'},
                format='multipart',
            ).status_code,
            status.HTTP_404_NOT_FOUND,
        )
        self.assertEqual(self.client.delete(f'/api/user/profile/household-members/{miguel_id}/').status_code, status.HTTP_404_NOT_FOUND)

        # While pending validation: Head A cannot PATCH (400), son_future cannot CLAIM (400 'awaiting household head revision')
        self.client.force_authenticate(user=self.resident_user)
        self.assertEqual(
            self.client.patch(
                f'/api/user/profile/household-members/{miguel_id}/',
                {'first_name': 'Miguel', 'last_name': 'HeadA', 'birth_date': '2004-07-04', 'relationship_to_head': 'Child'},
                format='multipart',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.client.force_authenticate(user=son_user)
        early_claim = self.client.post(
            '/api/user/profile/',
            self._base_profile_payload(first_name='Miguel', middle_name='', last_name='HeadA', birth_date='2004-07-04'),
            format='multipart',
        )
        self.assertEqual(early_claim.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn('awaiting household head revision', str(early_claim.data))

        # Admin denies Miguel in Validation Queue -> NOT deleted, preserved as REJECTED
        self.client.force_authenticate(user=self.admin_user)
        reject_resp = self.client.post(
            '/api/residents/bulk-reject-validation/',
            {'ids': [miguel_id], 'reason': 'Birthdate typo'},
            format='json',
        )
        self.assertEqual(reject_resp.status_code, status.HTTP_200_OK)
        miguel = Resident.objects.get(id=miguel_id)
        self.assertEqual(miguel.request_status, 'REJECTED')
        self.assertEqual(miguel.rejection_reason, 'Birthdate typo')

        # Duplicate check sees own REJECTED draft
        self.client.force_authenticate(user=self.resident_user)
        rej_dup = self.client.post(
            '/api/user/profile/household-members/',
            {
                'first_name': 'Miguel',
                'last_name': 'HeadA',
                'birth_date': '2004-07-04',
                'relationship_to_head': 'Child',
                'contact_number': '09171234567',
            },
            format='multipart',
        )
        self.assertEqual(rej_dup.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn('returned submission', str(rej_dup.data))

        # If Head A is temporarily unlinked/demoted: GET exposes draft and DELETE still works; PATCH fails
        head_a.household = None
        head_a.save()
        unlinked_prof = self.client.get('/api/user/profile/')
        self.assertEqual(len(unlinked_prof.data.get('household_member_submissions', [])), 1)
        self.assertEqual(
            self.client.patch(
                f'/api/user/profile/household-members/{miguel_id}/',
                {'first_name': 'Miguel', 'last_name': 'HeadA', 'birth_date': '2004-07-05', 'relationship_to_head': 'Child'},
                format='multipart',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        head_a.household = hh_one
        head_a.save()

        # Head A edits & resubmits with fixed birthdate and clears optional ID
        resub_resp = self.client.patch(
            f'/api/user/profile/household-members/{miguel_id}/',
            {
                'first_name': 'Miguel',
                'last_name': 'HeadA',
                'birth_date': '2004-07-05',
                'sex': 'Male',
                'relationship_to_head': 'Child',
                'contact_number': '09171234567',
                'clear_id_picture': 'true',
            },
            format='multipart',
        )
        self.assertEqual(resub_resp.status_code, status.HTTP_200_OK)
        miguel.refresh_from_db()
        self.assertEqual(miguel.birth_date, date(2004, 7, 5))
        self.assertEqual(miguel.request_status, 'PENDING_VALIDATION')
        self.assertIsNone(miguel.rejection_reason)
        self.assertFalse(bool(miguel.id_picture))

        # Stale-household sync: if Head A moves to hh_two before Admin validates, Miguel re-syncs cleanly
        head_a.household = hh_two
        head_a.purok = 'Alley 4'
        head_a.save()

        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-validate/', {'ids': [miguel_id]}, format='json').status_code, 200)
        miguel.refresh_from_db()
        self.assertEqual(miguel.household_id, hh_two.id)
        self.assertEqual(miguel.purok, 'Alley 4')

        # Cannot withdraw after Admin validation (PENDING_APPROVAL) -> 400
        self.client.force_authenticate(user=self.resident_user)
        self.assertEqual(self.client.delete(f'/api/user/profile/household-members/{miguel_id}/').status_code, status.HTTP_400_BAD_REQUEST)

        # If Head A is demoted before Captain approves -> bulk-approve blocks (400), restore -> approves cleanly!
        head_a.relationship_to_head = 'Other'
        head_a.save()
        self.client.force_authenticate(user=self.captain_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-approve/', {'ids': [miguel_id]}, format='json').status_code, status.HTTP_400_BAD_REQUEST)
        head_a.relationship_to_head = 'Head'
        head_a.save()
        self.assertEqual(self.client.patch('/api/residents/bulk-approve/', {'ids': [miguel_id]}, format='json').status_code, 200)

        # Approved member joins household_details (with purok) and future son account claims seamlessly
        self.client.force_authenticate(user=self.resident_user)
        head_after = self.client.get('/api/user/profile/')
        self.assertEqual(head_after.data['household_details']['purok'], 'Alley 4')
        member_ids = [m['id'] for m in head_after.data['household_details']['residents']]
        self.assertIn(miguel_id, member_ids)
        self.assertEqual(head_after.data['household_member_submissions'], [])

        self.client.force_authenticate(user=son_user)
        claim_ok = self.client.post(
            '/api/user/profile/',
            self._base_profile_payload(first_name='Miguel', middle_name='', last_name='HeadA', birth_date='2004-07-05', household=str(hh_two.id), purok='Alley 4', relationship_to_head='Child'),
            format='multipart',
        )
        self.assertEqual(claim_ok.status_code, status.HTTP_201_CREATED)
        self.assertEqual(claim_ok.data['approval_type'], 'CLAIM')
        self.assertEqual(claim_ok.data['id'], miguel_id)

        # Withdraw draft while still PENDING_VALIDATION removes it cleanly (and works even if unlinked)
        self.client.force_authenticate(user=self.resident_user)
        temp_sub = self.client.post(
            '/api/user/profile/household-members/',
            {'first_name': 'Temp', 'last_name': 'Member', 'birth_date': '2020-01-01', 'relationship_to_head': 'Child'},
            format='multipart',
        )
        temp_id = temp_sub.data['household_member_submissions'][0]['id']
        head_a.household = None
        head_a.save()
        del_resp = self.client.delete(f'/api/user/profile/household-members/{temp_id}/')
        self.assertEqual(del_resp.status_code, status.HTTP_200_OK)
        self.assertFalse(Resident.objects.filter(id=temp_id).exists())


@override_settings(MEDIA_ROOT=TEST_MEDIA_ROOT)
class FeatureImprovementsAndSecurityTests(APITestCase):
    def setUp(self):
        from .models import BarangaySettings, Household

        cache.clear()
        self.addCleanup(cache.clear)

        self.admin_user = User.objects.create_user(username='fi_admin', email='fi_admin@test.local', password='Password123!')
        UserProfile.objects.create(user=self.admin_user, role='ADMIN', display_name='Chief Admin')

        # Explicitly set is_staff=True on Captain and Staff to verify admin_only checks do NOT leak to is_staff
        self.captain_user = User.objects.create_user(
            username='fi_captain', email='fi_captain@test.local', password='Password123!', is_staff=True
        )
        UserProfile.objects.create(user=self.captain_user, role='CAPTAIN', display_name='Punong Barangay')

        self.staff_user = User.objects.create_user(
            username='fi_staff', email='fi_staff@test.local', password='Password123!', is_staff=True
        )
        UserProfile.objects.create(user=self.staff_user, role='STAFF', display_name='Records Clerk')

        self.household = Household.objects.create(address='Alley 2 Blk 9', purok='Alley 2')
        BarangaySettings.objects.update_or_create(pk=1, defaults={'migrant_to_nonmigrant_years': 5})

    def test_pii_redaction_welfare_visibility_and_captain_locks(self):
        # 1. Approved resident with sensitive PII + welfare flags
        approved_res = Resident.objects.create(
            first_name='Elena',
            last_name='Reyes',
            birth_date=date(1995, 5, 15),
            birth_place='General Trias',
            sex='Female',
            civil_status='Single',
            citizenship='Filipino',
            contact_number='09171234567',
            email_address='elena@test.local',
            mothers_first_name='Rosa',
            mothers_middle_name='Dizon',
            mothers_last_name='Cruz',
            household=self.household,
            purok='Alley 2',
            inhabitant_type='NON-MIGRANT',
            employment_status='Employed',
            occupation='Teacher',
            is_4ps_beneficiary=True,
            is_pwd=True,
            is_approved=True,
            request_status='APPROVED',
        )
        other_res = Resident.objects.create(
            first_name='Marco',
            last_name='Santos',
            birth_date=date(1975, 1, 10),
            birth_place='Cavite City',
            sex='Male',
            civil_status='Married',
            citizenship='Filipino',
            contact_number='09189998888',
            email_address='marco@test.local',
            mothers_first_name='Lorna',
            mothers_last_name='Gomez',
            household=self.household,
            purok='Alley 2',
            relationship_to_head='Spouse',
            inhabitant_type='NON-MIGRANT',
            employment_status='Unemployed',
            is_senior_citizen=True,
            is_approved=True,
            request_status='APPROVED',
        )

        # Pending approval NEW and UPDATE residents for Captain queue verification
        pending_new = Resident.objects.create(
            first_name='Paolo',
            last_name='Garcia',
            birth_date=date(2002, 8, 20),
            birth_place='Imus',
            sex='Male',
            civil_status='Single',
            citizenship='Filipino',
            contact_number='09201112233',
            email_address='paolo@test.local',
            mothers_first_name='Nora',
            mothers_last_name='Lim',
            household=self.household,
            purok='Alley 2',
            relationship_to_head='Child',
            inhabitant_type='MIGRANT',
            employment_status='Not in Labor Force',
            not_in_labor_force_reason='Student',
            is_approved=False,
            request_status='PENDING_APPROVAL',
            approval_type='NEW',
        )
        approved_with_pending = Resident.objects.create(
            first_name='Clara',
            last_name='Vega',
            birth_date=date(1990, 3, 4),
            birth_place='Dasmarinas',
            sex='Female',
            civil_status='Single',
            citizenship='Filipino',
            contact_number='09150001122',
            email_address='clara@test.local',
            mothers_first_name='Ana',
            mothers_last_name='Bautista',
            household=self.household,
            purok='Alley 2',
            relationship_to_head='Other',
            inhabitant_type='MIGRANT',
            employment_status='Employed',
            is_approved=True,
            request_status='PENDING_APPROVAL',
            approval_type='UPDATE',
            pending_updates={
                'contact_number': '09998887777',
                'birth_date': '1990-03-05',
                'occupation': 'Accountant',
            },
        )

        # Verify STAFF sees redacted 4 PII groups, VISIBLE welfare statuses, and stripped pending_updates PII
        self.client.force_authenticate(user=self.staff_user)
        staff_detail = self.client.get(f'/api/residents/{approved_res.id}/')
        self.assertEqual(staff_detail.status_code, status.HTTP_200_OK)
        self.assertTrue(staff_detail.data['pii_redacted'])
        self.assertIsNone(staff_detail.data['birth_date'])
        self.assertIsNone(staff_detail.data['birth_place'])
        self.assertIsNone(staff_detail.data['contact_number'])
        self.assertIsNone(staff_detail.data['email_address'])
        self.assertIsNone(staff_detail.data['mothers_first_name'])
        self.assertIsNone(staff_detail.data['mothers_middle_name'])
        self.assertIsNone(staff_detail.data['mothers_last_name'])
        self.assertTrue(staff_detail.data['is_4ps_beneficiary'])
        self.assertTrue(staff_detail.data['is_pwd'])

        staff_pending_detail = self.client.get(f'/api/residents/{approved_with_pending.id}/?queue=approval')
        self.assertEqual(staff_pending_detail.status_code, status.HTTP_200_OK)
        self.assertTrue(staff_pending_detail.data['pii_redacted'])
        self.assertNotIn('contact_number', staff_pending_detail.data['pending_updates'])
        self.assertNotIn('birth_date', staff_pending_detail.data['pending_updates'])
        self.assertEqual(staff_pending_detail.data['pending_updates']['occupation'], 'Accountant')

        # Staff DOB search/filter/ordering locked; welfare filter works
        self.assertEqual(self.client.get('/api/residents/?search=1995-05-15').data['count'], 0)
        youth_list = self.client.get('/api/residents/?is_youth=true').data['results']
        self.assertEqual(len(youth_list), 3)  # is_youth ignored for Staff -> returns all 3 approved rows
        pwd_list = self.client.get('/api/residents/?is_pwd=true').data['results']
        self.assertEqual([r['id'] for r in pwd_list], [approved_res.id])

        # Verify CAPTAIN on approved list sees redacted PII + visible Welfare
        self.client.force_authenticate(user=self.captain_user)
        cap_approved = self.client.get(f'/api/residents/{approved_res.id}/')
        self.assertTrue(cap_approved.data['pii_redacted'])
        self.assertIsNone(cap_approved.data['birth_date'])
        self.assertIsNone(cap_approved.data['contact_number'])
        self.assertTrue(cap_approved.data['is_4ps_beneficiary'])

        # CAPTAIN cannot query DOB on approved registry
        self.assertEqual(self.client.get('/api/residents/?search=1995-05-15').data['count'], 0)

        # CAPTAIN on ?queue=approval sees unmasked PII strictly on PENDING_APPROVAL rows (NEW and UPDATE)
        cap_queue = self.client.get('/api/residents/?queue=approval')
        self.assertEqual(cap_queue.status_code, status.HTTP_200_OK)
        q_by_id = {row['id']: row for row in cap_queue.data['results']}
        self.assertFalse(q_by_id[pending_new.id]['pii_redacted'])
        self.assertEqual(q_by_id[pending_new.id]['birth_date'], '2002-08-20')
        self.assertEqual(q_by_id[pending_new.id]['contact_number'], '09201112233')
        self.assertFalse(q_by_id[approved_with_pending.id]['pii_redacted'])
        self.assertEqual(q_by_id[approved_with_pending.id]['pending_updates']['contact_number'], '09998887777')

        # CAPTAIN and STAFF are blocked from direct edit / delete / bulk_update_welfare (403)
        for actor in (self.captain_user, self.staff_user):
            self.client.force_authenticate(user=actor)
            self.assertEqual(
                self.client.patch(f'/api/residents/{approved_res.id}/', {'is_pwd': False}, format='json').status_code,
                status.HTTP_403_FORBIDDEN,
            )
            self.assertEqual(
                self.client.put(f'/api/residents/{approved_res.id}/', {'first_name': 'Hacked'}, format='json').status_code,
                status.HTTP_403_FORBIDDEN,
            )
            self.assertEqual(
                self.client.delete(f'/api/residents/{approved_res.id}/').status_code,
                status.HTTP_403_FORBIDDEN,
            )
            self.assertEqual(
                self.client.post(
                    '/api/residents/bulk_update_welfare/',
                    {'ids': [approved_res.id], 'flags': {'is_ofw': True}},
                    format='json',
                ).status_code,
                status.HTTP_403_FORBIDDEN,
            )

        # ADMIN gets full PII, DOB search works, and direct edit + bulk_update_welfare succeed
        self.client.force_authenticate(user=self.admin_user)
        admin_res = self.client.get(f'/api/residents/{approved_res.id}/')
        self.assertFalse(admin_res.data['pii_redacted'])
        self.assertEqual(admin_res.data['birth_date'], '1995-05-15')
        self.assertEqual(admin_res.data['mothers_last_name'], 'Cruz')
        self.assertEqual(self.client.get('/api/residents/?search=1995-05-15').data['count'], 1)
        self.assertEqual(
            self.client.post(
                '/api/residents/bulk_update_welfare/',
                {'ids': [other_res.id], 'flags': {'is_ofw': True}},
                format='json',
            ).status_code,
            status.HTTP_200_OK,
        )
        other_res.refresh_from_db()
        self.assertTrue(other_res.is_ofw)

    def test_selective_export_and_admin_only_documents(self):
        import io
        import os
        import openpyxl
        from .models import OfficialDocument

        Resident.objects.create(
            first_name='Lina',
            last_name='Mendoza',
            birth_date=date(1998, 6, 12),
            birth_place='Manila',
            sex='Female',
            civil_status='Single',
            citizenship='Filipino',
            contact_number='09175554433',
            email_address='lina@test.local',
            mothers_first_name='Bea',
            mothers_last_name='Cruz',
            household=self.household,
            purok='Alley 2',
            inhabitant_type='NON-MIGRANT',
            employment_status='Not in Labor Force',
            not_in_labor_force_reason='Homemaker',
            residency_start_date=date(2024, 1, 10),
            is_pwd=True,
            is_approved=True,
            request_status='APPROVED',
        )

        # Staff/Captain blocked if requesting any PII field
        for actor in (self.staff_user, self.captain_user):
            self.client.force_authenticate(user=actor)
            blocked = self.client.post(
                '/api/residents/export_excel/',
                {'fields': ['last_name', 'birth_date']},
                format='json',
            )
            self.assertEqual(blocked.status_code, status.HTTP_403_FORBIDDEN)

        # Staff succeeds with non-PII + Welfare + Residency + Labor Reason fields -> admin_only=False
        self.client.force_authenticate(user=self.staff_user)
        staff_exp = self.client.post(
            '/api/residents/export_excel/',
            {'fields': ['formatted_id', 'last_name', 'is_pwd', 'not_in_labor_force_reason', 'years_of_residency']},
            format='json',
        )
        self.assertEqual(staff_exp.status_code, status.HTTP_200_OK)
        wb_staff = openpyxl.load_workbook(io.BytesIO(staff_exp.content))
        ws_staff = wb_staff.active
        headers = [c.value for c in ws_staff[1]]
        self.assertEqual(
            headers,
            ['RESIDENT ID', 'LAST NAME', 'PWD', 'NOT IN LABOR FORCE REASON', 'YEARS OF RESIDENCY'],
        )
        row_vals = [c.value for c in ws_staff[2]]
        self.assertEqual(row_vals[1], 'Mendoza')
        self.assertEqual(row_vals[3], 'Homemaker')

        staff_doc = OfficialDocument.objects.filter(admin_only=False).latest('id')
        cap_docs_before = self.client.get('/api/official-documents/')
        self.assertIn(staff_doc.id, [d['id'] for d in cap_docs_before.data['results']])

        # Admin exports with PII -> admin_only=True
        self.client.force_authenticate(user=self.admin_user)
        admin_exp = self.client.post(
            '/api/residents/export_excel/',
            {'fields': ['last_name', 'contact_number', 'birth_date']},
            format='json',
        )
        self.assertEqual(admin_exp.status_code, status.HTTP_200_OK)
        admin_doc = OfficialDocument.objects.filter(admin_only=True).latest('id')
        admin_file_path = admin_doc.file.name
        self.assertTrue(os.path.exists(admin_doc.file.path))

        # Both Staff and Captain (even with is_staff=True) cannot see or download admin_only export
        for actor in (self.staff_user, self.captain_user):
            self.client.force_authenticate(user=actor)
            docs_list = self.client.get('/api/official-documents/').data['results']
            self.assertNotIn(admin_doc.id, [d['id'] for d in docs_list])
            self.assertEqual(
                self.client.get(f'/api/official-documents/{admin_doc.id}/').status_code,
                status.HTTP_404_NOT_FOUND,
            )
            media_resp = self.client.get(f'/media/{admin_file_path}')
            self.assertEqual(media_resp.status_code, status.HTTP_403_FORBIDDEN)

        # Admin can download via /media/... and delete removes disk file
        self.client.force_authenticate(user=self.admin_user)
        admin_media = self.client.get(f'/media/{admin_file_path}')
        self.assertEqual(admin_media.status_code, status.HTTP_200_OK)
        self.assertGreater(len(b''.join(admin_media.streaming_content)), 0)
        for closer in list(getattr(admin_media, '_resource_closers', [])):
            if getattr(closer, '__name__', '') != 'close_old_connections':
                closer()

        disk_path = admin_doc.file.path
        with self.captureOnCommitCallbacks(execute=True):
            del_resp = self.client.delete(f'/api/official-documents/{admin_doc.id}/')
        self.assertEqual(del_resp.status_code, status.HTTP_204_NO_CONTENT)
        self.assertFalse(os.path.exists(disk_path))

    def test_display_names_across_register_profile_staff_and_audit_logs(self):
        from unittest.mock import patch
        from .models import EmailOTPChallenge, PendingRegistration

        mail.outbox.clear()
        # 1. Register stages display_name in PendingRegistration, then materializes UserProfile on verify
        reg_resp = self.client.post(
            '/api/auth/register/',
            {
                'username': 'new_res_dn',
                'email': 'new_res_dn@test.local',
                'password': 'Password123!',
                'display_name': 'Juan Dela Cruz',
            },
            format='json',
        )
        self.assertEqual(reg_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(PendingRegistration.objects.get(username='new_res_dn').display_name, 'Juan Dela Cruz')
        otp_match = re.search(r'Verification Code:\s*(\d{6})', mail.outbox[-1].body)
        self.assertIsNotNone(otp_match)
        ver_resp = self.client.post(
            '/api/auth/verify-otp/',
            {'challenge_token': reg_resp.data['challenge_token'], 'otp': otp_match.group(1)},
            format='json',
        )
        self.assertEqual(ver_resp.status_code, status.HTTP_200_OK)
        reg_user = User.objects.get(username='new_res_dn')
        self.assertEqual(reg_user.otp_profile.display_name, 'Juan Dela Cruz')

        # 2. User edits own display_name via PATCH /api/auth/me/
        self.client.force_authenticate(user=self.staff_user)
        me_patch = self.client.patch('/api/auth/me/', {'display_name': 'Clerk Maria'}, format='json')
        self.assertEqual(me_patch.status_code, status.HTTP_200_OK)
        self.assertEqual(me_patch.data['display_name'], 'Clerk Maria')
        self.assertEqual(me_patch.data['custom_display_name'], 'Clerk Maria')

        # 3. Admin updates staff display_name via AdminHub endpoint
        self.client.force_authenticate(user=self.admin_user)
        rename_resp = self.client.patch(
            '/api/admin/staff-management/',
            {
                'user_id': self.staff_user.id,
                'action_type': 'update_display_name',
                'display_name': 'Kagawad Records',
            },
            format='json',
        )
        self.assertEqual(rename_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(rename_resp.data['display_name'], 'Kagawad Records')

        # 4. Announcement exposes author_display_name & Audit Logs filter by display_name
        ann_resp = self.client.post(
            '/api/announcements/',
            {
                'title': 'Barangay Cleanup',
                'content': 'This Saturday at 7AM.',
                'categories': ['General'],
            },
            format='json',
        )
        self.assertEqual(ann_resp.status_code, status.HTTP_201_CREATED)
        self.assertEqual(ann_resp.data['author_display_name'], 'Chief Admin')

        audit_staff = self.client.get('/api/admin/audit-logs/?user=Kagawad+Records')
        self.assertEqual(audit_staff.status_code, status.HTTP_200_OK)
        self.assertGreaterEqual(audit_staff.data['count'], 1)
        staff_details = ' '.join(row['details'] for row in audit_staff.data['results'])
        self.assertIn('Updated account display name', staff_details)

        audit_admin = self.client.get('/api/admin/audit-logs/?user=Chief+Admin')
        self.assertEqual(audit_admin.status_code, status.HTTP_200_OK)
        self.assertGreaterEqual(audit_admin.data['count'], 1)
        admin_logs_text = ' '.join(f"{row.get('target', '')} {row.get('details', '')}" for row in audit_admin.data['results'])
        self.assertIn('Admin updated display name for fi_staff', admin_logs_text)

    def test_residency_start_date_promotion_and_claim_flow(self):
        from datetime import timedelta
        from django.utils import timezone
        from .models import BarangaySettings
        from .validators import promote_elapsed_migrants

        today = timezone.localdate()

        # Non-admin (Captain even with is_staff=True) cannot change migrant_to_nonmigrant_years
        self.client.force_authenticate(user=self.captain_user)
        self.assertEqual(
            self.client.post('/api/system/settings/', {'migrant_to_nonmigrant_years': 3}, format='json').status_code,
            status.HTTP_403_FORBIDDEN,
        )

        # Admin updates threshold to 3 years -> triggers promotion on eligible approved MIGRANTs
        migrant_eligible = Resident.objects.create(
            first_name='Alvin',
            last_name='Torres',
            birth_date=date(1992, 2, 2),
            sex='Male',
            civil_status='Single',
            citizenship='Filipino',
            household=self.household,
            purok='Alley 2',
            relationship_to_head='Other',
            inhabitant_type='MIGRANT',
            residency_start_date=today - timedelta(days=366 * 4),
            employment_status='Employed',
            is_approved=True,
            request_status='APPROVED',
        )
        transient_old = Resident.objects.create(
            first_name='Leo',
            last_name='Dy',
            birth_date=date(1993, 3, 3),
            sex='Male',
            civil_status='Single',
            citizenship='Filipino',
            household=self.household,
            purok='Alley 2',
            relationship_to_head='Other',
            inhabitant_type='TRANSIENT',
            residency_start_date=today - timedelta(days=366 * 8),
            employment_status='Employed',
            is_approved=True,
            request_status='APPROVED',
        )
        migrant_null_start = Resident.objects.create(
            first_name='Gina',
            last_name='Ramos',
            birth_date=date(1994, 4, 4),
            sex='Female',
            civil_status='Single',
            citizenship='Filipino',
            household=self.household,
            purok='Alley 2',
            relationship_to_head='Spouse',
            inhabitant_type='MIGRANT',
            residency_start_date=None,
            employment_status='Employed',
            is_approved=True,
            request_status='APPROVED',
        )

        self.client.force_authenticate(user=self.admin_user)
        set_resp = self.client.post('/api/system/settings/', {'migrant_to_nonmigrant_years': 3}, format='json')
        self.assertEqual(set_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(BarangaySettings.objects.get(pk=1).migrant_to_nonmigrant_years, 3)

        migrant_eligible.refresh_from_db()
        transient_old.refresh_from_db()
        migrant_null_start.refresh_from_db()
        self.assertEqual(migrant_eligible.inhabitant_type, 'NON-MIGRANT')
        self.assertEqual(transient_old.inhabitant_type, 'TRANSIENT')
        self.assertEqual(migrant_null_start.inhabitant_type, 'MIGRANT')

        # Auto-promotion records _history_user=None ('System') and change reason in audit logs
        promo_hist = migrant_eligible.history.order_by('-history_date').first()
        self.assertIsNone(promo_hist.history_user)
        self.assertIn('Auto-promoted MIGRANT to NON-MIGRANT', promo_hist.history_change_reason)

        # Pending MIGRANT is NOT promoted until approved
        pending_mig = Resident.objects.create(
            first_name='Rico',
            last_name='Bautista',
            birth_date=date(1996, 6, 6),
            sex='Male',
            civil_status='Single',
            citizenship='Filipino',
            household=self.household,
            purok='Alley 2',
            relationship_to_head='Child',
            inhabitant_type='MIGRANT',
            residency_start_date=today - timedelta(days=366 * 6),
            employment_status='Employed',
            is_validated=True,
            is_approved=False,
            request_status='PENDING_APPROVAL',
            approval_type='NEW',
        )
        promote_elapsed_migrants()
        pending_mig.refresh_from_db()
        self.assertEqual(pending_mig.inhabitant_type, 'MIGRANT')

        self.client.force_authenticate(user=self.captain_user)
        app_resp = self.client.patch('/api/residents/bulk-approve/', {'ids': [pending_mig.id]}, format='json')
        self.assertEqual(app_resp.status_code, status.HTTP_200_OK)
        pending_mig.refresh_from_db()
        self.assertTrue(pending_mig.is_approved)
        self.assertEqual(pending_mig.inhabitant_type, 'NON-MIGRANT')

        # Validation rejects future or pre-birth residency_start_date
        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(
            self.client.patch(
                f'/api/residents/{migrant_null_start.id}/',
                {'residency_start_date': str(today + timedelta(days=5))},
                format='json',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.patch(
                f'/api/residents/{migrant_null_start.id}/',
                {'residency_start_date': '1990-01-01'},
                format='json',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )

        # Resident CLAIM stores residency_start_date in pending_updates (JSON safe) and promotes on approve
        claimer = User.objects.create_user(username='claim_mig_u', email='claim_mig@test.local', password='Password123!')
        UserProfile.objects.create(user=claimer, role='RESIDENT')
        unclaimed_mig = Resident.objects.create(
            first_name='Dante',
            last_name='Navarro',
            birth_date=date(1991, 7, 7),
            sex='Male',
            civil_status='Single',
            citizenship='Filipino',
            household=self.household,
            purok='Alley 2',
            inhabitant_type='MIGRANT',
            employment_status='Employed',
            is_approved=True,
            request_status='APPROVED',
        )
        self.client.force_authenticate(user=claimer)
        claim_resp = self.client.post(
            '/api/user/profile/',
            {
                'first_name': 'Dante',
                'last_name': 'Navarro',
                'birth_date': '1991-07-07',
                'birth_place': 'Cavite',
                'sex': 'Male',
                'civil_status': 'Single',
                'citizenship': 'Filipino',
                'household': str(self.household.id),
                'purok': 'Alley 2',
                'relationship_to_head': 'Head',
                'inhabitant_type': 'MIGRANT',
                'residency_start_date': str(today - timedelta(days=366 * 4)),
                'employment_status': 'Employed',
                'occupation': 'Driver',
                'highest_education': 'High School',
                'contact_number': '+639171112233',
                'email_address': 'claim_mig@test.local',
                'id_picture': make_test_image('dante_id.png'),
            },
            format='multipart',
        )
        self.assertEqual(claim_resp.status_code, status.HTTP_201_CREATED)
        unclaimed_mig.refresh_from_db()
        self.assertEqual(unclaimed_mig.approval_type, 'CLAIM')
        self.assertIsInstance(unclaimed_mig.pending_updates.get('residency_start_date'), str)

        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-validate/', {'ids': [unclaimed_mig.id]}, format='json').status_code, 200)
        self.client.force_authenticate(user=self.captain_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-approve/', {'ids': [unclaimed_mig.id]}, format='json').status_code, 200)
        unclaimed_mig.refresh_from_db()
        self.assertEqual(unclaimed_mig.inhabitant_type, 'NON-MIGRANT')

    def test_labor_force_reason_normalization_and_rbi_form_c(self):
        student = Resident.objects.create(
            first_name='Kiko',
            last_name='Luna',
            birth_date=date(2005, 9, 9),
            sex='Male',
            civil_status='Single',
            citizenship='Filipino',
            household=self.household,
            purok='Alley 2',
            relationship_to_head='Child',
            inhabitant_type='NON-MIGRANT',
            employment_status='Not in Labor Force',
            not_in_labor_force_reason='Student',
            is_approved=True,
            request_status='APPROVED',
        )
        worker = Resident.objects.create(
            first_name='Mina',
            last_name='Solis',
            birth_date=date(1988, 10, 10),
            sex='Female',
            civil_status='Married',
            citizenship='Filipino',
            household=self.household,
            purok='Alley 2',
            relationship_to_head='Spouse',
            inhabitant_type='NON-MIGRANT',
            employment_status='Employed',
            occupation='Nurse',
            is_approved=True,
            request_status='APPROVED',
        )

        # Invalid reason rejected; switching to Employed clears not_in_labor_force_reason
        self.client.force_authenticate(user=self.admin_user)
        bad_reason = self.client.patch(
            f'/api/residents/{student.id}/',
            {'not_in_labor_force_reason': 'InvalidChoice'},
            format='json',
        )
        self.assertEqual(bad_reason.status_code, status.HTTP_400_BAD_REQUEST)

        # Unemployed clears both occupation and not_in_labor_force_reason
        unemp_patch = self.client.patch(
            f'/api/residents/{worker.id}/',
            {'employment_status': 'Unemployed', 'occupation': 'Nurse', 'not_in_labor_force_reason': 'Retired'},
            format='json',
        )
        self.assertEqual(unemp_patch.status_code, status.HTTP_200_OK)
        worker.refresh_from_db()
        self.assertEqual(worker.occupation, '')
        self.assertEqual(worker.not_in_labor_force_reason, '')

        # RBI Form C keeps labor_force rollup intact and returns not_in_labor_force_breakdown
        rbi_resp = self.client.get('/api/reports/rbi-form-c/')
        self.assertEqual(rbi_resp.status_code, status.HTTP_200_OK)
        self.assertIn('labor_force', rbi_resp.data['sectors'])
        self.assertEqual(rbi_resp.data['not_in_labor_force_breakdown']['Student'], 1)

    def test_put_edit_household_and_alley_with_existing_id_images_succeeds(self):
        from .models import Household

        target_hh = Household.objects.create(address='Alley 5 Blk 1', purok='Alley 5')
        res = Resident.objects.create(
            first_name='Sonia',
            last_name='Castillo',
            birth_date=date(1985, 4, 12),
            sex='Female',
            civil_status='Married',
            citizenship='Filipino',
            household=self.household,
            purok='Alley 2',
            relationship_to_head='Other',
            inhabitant_type='NON-MIGRANT',
            employment_status='Employed',
            occupation='Vendor',
            is_approved=True,
            is_validated=True,
            request_status='NONE',
        )
        res.attachments.create(file=make_test_image('sonia_id.png'))
        res.attachments.create(file=make_test_image('sonia_pending.png'), scope='PENDING')
        orig_id_pic = res.id_picture.name
        orig_pending_pic = res.pending_id_picture.name

        self.client.force_authenticate(user=self.admin_user)
        serialized = self.client.get(f'/api/residents/{res.id}/').data
        self.assertIsInstance(serialized.get('id_picture'), str)

        # Echo full serialized payload (including string image URLs and read-only workflow flags)
        payload = dict(serialized)
        payload['household'] = target_hh.id
        payload['purok'] = 'Alley 5'
        payload['is_approved'] = False

        put_resp = self.client.put(f'/api/residents/{res.id}/', payload, format='json')
        self.assertEqual(put_resp.status_code, status.HTTP_200_OK, put_resp.data)

        res.refresh_from_db()
        self.assertEqual(res.household_id, target_hh.id)
        self.assertEqual(res.purok, 'Alley 5')
        self.assertTrue(res.is_approved)
        self.assertEqual(res.id_picture.name, orig_id_pic)
        self.assertEqual(res.pending_id_picture.name, orig_pending_pic)

    def test_role_scoped_multifield_search_and_export_pii_lock(self):
        import io
        import openpyxl
        from .models import Household

        hh_search = Household.objects.create(address='Sampaguita St Blk 9', purok='Alley 4')
        linked_acct = User.objects.create_user(username='search_linked_u', email='sl@test.local', password='Password123!')
        UserProfile.objects.create(user=linked_acct, role='RESIDENT', display_name='UniquePortalAlias')

        target_res = Resident.objects.create(
            user=linked_acct,
            first_name='Carlo',
            middle_name='Mendoza',
            last_name='Navarro',
            suffix='Jr.',
            birth_date=date(1991, 8, 22),
            birth_place='Calamba Laguna',
            sex='Male',
            civil_status='Married',
            citizenship='Japanese-Filipino',
            contact_number='+639175551234',
            email_address='carlo.navarro@secret.local',
            mothers_first_name='Teresita',
            mothers_middle_name='Aquino',
            mothers_last_name='Valdez',
            household=hh_search,
            purok='Alley 4',
            relationship_to_head='Head',
            household_notes='Corner blue gate',
            inhabitant_type='MIGRANT',
            residency_start_date=date(2023, 1, 15),
            employment_status='Employed',
            occupation='Electrician',
            highest_education='Vocational',
            is_solo_parent=True,
            is_pwd=True,
            validated_by=self.admin_user,
            approved_by=self.captain_user,
            is_approved=True,
            is_validated=True,
            request_status='NONE',
        )
        female_nonmigrant = Resident.objects.create(
            first_name='Lorna',
            last_name='Villanueva',
            birth_date=date(1989, 2, 10),
            birth_place='Tacloban',
            sex='Female',
            civil_status='Single',
            citizenship='Filipino',
            contact_number='+639181119999',
            email_address='lorna@secret.local',
            household=self.household,
            purok='Alley 2',
            relationship_to_head='Other',
            inhabitant_type='NON-MIGRANT',
            employment_status='Not in Labor Force',
            not_in_labor_force_reason='Homemaker',
            validated_by=self.admin_user,
            approved_by=self.captain_user,
            is_approved=True,
            is_validated=True,
            request_status='NONE',
        )
        pending_app = Resident.objects.create(
            first_name='Nino',
            last_name='Soriano',
            birth_date=date(2000, 11, 5),
            birth_place='Baguio SecretOrigin',
            sex='Male',
            civil_status='Single',
            citizenship='Filipino',
            contact_number='+639229990000',
            email_address='nino.secret@test.local',
            mothers_last_name='Pascual',
            household=self.household,
            purok='Alley 2',
            relationship_to_head='Child',
            inhabitant_type='MIGRANT',
            employment_status='Unemployed',
            is_validated=True,
            is_approved=False,
            request_status='PENDING_APPROVAL',
            approval_type='NEW',
        )

        # 1. STAFF can search across all non-PII fields, HH ID, formatted dates, welfare phrases/tokens, and exact choices
        self.client.force_authenticate(user=self.staff_user)
        staff_queries = [
            ('Mendoza', [target_res.id]),
            ('Jr.', [target_res.id]),
            ('Electrician', [target_res.id]),
            ('Vocational', [target_res.id]),
            ('Sampaguita', [target_res.id]),
            (f'HH-{hh_search.id:05d}', [target_res.id]),
            ('Corner blue gate', [target_res.id]),
            ('Japanese-Filipino', [target_res.id]),
            ('UniquePortalAlias', [target_res.id]),
            ('Jan 15, 2023', [target_res.id]),
            ('solo parent Carlo', [target_res.id]),
            ('pwd', [target_res.id]),
            ('Homemaker', [female_nonmigrant.id]),
            ('not in labor force', [female_nonmigrant.id]),
            ('non migrant', [female_nonmigrant.id]),
            ('Alley 4 Electrician', [target_res.id]),
        ]
        for query, expected_ids in staff_queries:
            res = self.client.get('/api/residents/', {'search': query})
            self.assertEqual(res.status_code, status.HTTP_200_OK, query)
            self.assertEqual([r['id'] for r in res.data['results']], expected_ids, f'Failed query: {query}')

        # Sex and inhabitant_type exact tokens avoid substring leakage ('male' !-> Female, 'migrant' !-> NON-MIGRANT)
        male_ids = [r['id'] for r in self.client.get('/api/residents/', {'search': 'male'}).data['results']]
        self.assertIn(target_res.id, male_ids)
        self.assertNotIn(female_nonmigrant.id, male_ids)

        migrant_ids = [r['id'] for r in self.client.get('/api/residents/', {'search': 'migrant'}).data['results']]
        self.assertEqual(migrant_ids, [target_res.id])

        # Searching Admin/Captain display name MUST NOT flood results via validated_by / approved_by
        self.assertEqual(self.client.get('/api/residents/', {'search': 'Chief Admin'}).data['count'], 0)
        self.assertEqual(self.client.get('/api/residents/', {'search': 'Punong Barangay'}).data['count'], 0)

        # 2. STAFF cannot probe ANY of the 4 hidden PII groups via search
        for pii_probe in ('09175551234', '5551234', 'carlo.navarro@secret.local', 'Calamba', 'Teresita', 'Valdez', '1991-08-22', 'Aug 22, 1991'):
            blocked = self.client.get('/api/residents/', {'search': pii_probe})
            self.assertEqual(blocked.data['count'], 0, f'PII leaked for Staff on probe: {pii_probe}')

        # 3. CAPTAIN cannot probe PII on approved directory OR via export_excel?queue=approval
        self.client.force_authenticate(user=self.captain_user)
        for pii_probe in ('09175551234', 'carlo.navarro@secret.local', 'Calamba', 'Valdez', '1991-08-22'):
            self.assertEqual(self.client.get('/api/residents/', {'search': pii_probe}).data['count'], 0)
            exp_bypass = self.client.post(
                '/api/residents/export_excel/?queue=approval',
                {'fields': ['formatted_id', 'last_name'], 'search': pii_probe},
                format='json',
            )
            self.assertEqual(exp_bypass.status_code, status.HTTP_200_OK)
            ws = openpyxl.load_workbook(io.BytesIO(exp_bypass.content)).active
            self.assertEqual(ws.max_row, 1, f'Captain export_excel leaked PII search row for {pii_probe}')

        # CAPTAIN CAN search PII strictly inside ?queue=approval list for PENDING_APPROVAL rows
        for q_probe in ('SecretOrigin', 'nino.secret@test.local', '09229990000', 'Pascual', '2000-11-05'):
            cap_q = self.client.get('/api/residents/', {'queue': 'approval', 'search': q_probe})
            self.assertEqual([r['id'] for r in cap_q.data['results']], [pending_app.id], f'Captain approval search failed: {q_probe}')

        # 4. ADMIN can search across ALL 4 PII groups (including PH 09... phone normalization)
        self.client.force_authenticate(user=self.admin_user)
        for admin_probe in ('09175551234', '0917-555-1234', 'carlo.navarro@secret.local', 'Calamba', 'Valdez', '1991-08-22', 'Aug 22, 1991'):
            adm_res = self.client.get('/api/residents/', {'search': admin_probe})
            self.assertEqual([r['id'] for r in adm_res.data['results']], [target_res.id], f'Admin PII search failed: {admin_probe}')

    def test_username_and_display_name_standards_and_legacy_login(self):
        from unittest.mock import patch
        from django.contrib.auth.hashers import make_password

        res_user = User.objects.create_user(username='res_ident_u', email='res_ident@test.local', password='Password123!')
        UserProfile.objects.create(user=res_user, role='RESIDENT')

        # 1. Public registration enforces 3-30 ASCII rules, reserved handles, case-insensitive uniqueness, and NIST password check
        self.client.force_authenticate(user=None)
        bad_usernames = [
            'ab',                   # < 3
            'a' * 31,               # > 30
            'juan cruz',            # space
            'juan@mail',            # @ symbol
            '..badname',            # leading / consecutive dots
            '_badname',             # leading separator
            'badname_',             # trailing separator
            'bad..name',            # consecutive dots
            'admin',                # reserved public handle
            'captain',              # reserved public handle
            'ad.min',               # separator-collapsed reserved handle
            'FI_STAFF',             # case-insensitive duplicate
            'RES_IDENT_U',          # case-insensitive duplicate
        ]
        with patch('api.email_utils.send_otp_email', return_value=True):
            for idx, uname in enumerate(bad_usernames):
                resp = self.client.post(
                    '/api/auth/register/',
                    {'username': uname, 'email': f'bad_u_{idx}@test.local', 'password': 'Password123!'},
                    format='json',
                )
                self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST, f'Accepted bad username: {uname}')

            # Password containing username is rejected
            pwd_uname = self.client.post(
                '/api/auth/register/',
                {'username': 'freshuser_01', 'email': 'pwdcheck@test.local', 'password': 'Myfreshuser_01!'},
                format='json',
            )
            self.assertEqual(pwd_uname.status_code, status.HTTP_400_BAD_REQUEST)

            # Active email returns anti-enumeration 200 even if valid username passed
            anti_enum = self.client.post(
                '/api/auth/register/',
                {'username': 'valid_fresh_99', 'email': 'fi_admin@test.local', 'password': 'Password123!'},
                format='json',
            )
            self.assertEqual(anti_enum.status_code, status.HTTP_200_OK)
            self.assertIn('message', anti_enum.data)

        # Legacy /api/register/ endpoint is disabled (410 Gone); UserSerializer still enforces username & password rules
        self.assertEqual(
            self.client.post('/api/register/', {'username': 'bad user', 'password': 'Password123!'}, format='json').status_code,
            status.HTTP_410_GONE,
        )
        from .serializers import UserSerializer
        bad_u_ser = UserSerializer(data={'username': 'bad user', 'password': 'Password123!'})
        self.assertFalse(bad_u_ser.is_valid())
        bad_p_ser = UserSerializer(data={'username': 'legacy_ok1', 'password': 'MyLegacy_OK1!'})
        self.assertFalse(bad_p_ser.is_valid())

        # 2. Admin Hub staff creation enforces username rules, iexact uniqueness, and NIST password check
        self.client.force_authenticate(user=self.admin_user)
        for bad_staff_u, pwd in (
            ('new staff', 'TempPass123!'),
            ('FI_STAFF', 'TempPass123!'),
            ('system', 'TempPass123!'),
            ('staff_new1', 'Pwdstaff_new1!'),
        ):
            r = self.client.post(
                '/api/admin/staff-management/',
                {'username': bad_staff_u, 'email': 'stafftest@test.local', 'password': pwd, 'role': 'STAFF'},
                format='json',
            )
            self.assertEqual(r.status_code, status.HTTP_400_BAD_REQUEST, f'Accepted bad staff create: {bad_staff_u}/{pwd}')

        # Staff password reset, temp-password change, and OTP reset all block username in password
        self.assertEqual(
            self.client.patch(
                '/api/admin/staff-management/',
                {'user_id': self.staff_user.id, 'action_type': 'reset_password', 'new_password': 'Newfi_staff99'},
                format='json',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.client.force_authenticate(user=self.staff_user)
        self.assertEqual(
            self.client.post(
                '/api/auth/change-temporary-password/',
                {'new_password': 'myfi_staffPassword', 'confirm_password': 'myfi_staffPassword'},
                format='json',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        from django.utils import timezone
        from .models import EmailOTPChallenge
        EmailOTPChallenge.objects.create(
            purpose='password_reset',
            target_email=res_user.email,
            user=res_user,
            code_hash=make_password('123456'),
            expires_at=timezone.now() + timedelta(minutes=10),
        )
        self.client.force_authenticate(user=None)
        self.assertEqual(
            self.client.post(
                '/api/auth/reset-password/',
                {'email': 'res_ident@test.local', 'otp': '123456', 'new_password': 'myRES_IDENT_U99'},
                format='json',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )

        # 3. Display Name validation across Resident (/api/auth/me/) & Admin Hub
        self.client.force_authenticate(user=res_user)
        valid_names = [
            'Maica Ann M. Mendoza',
            "José Niño O'Connor, Jr.",
            '',  # clear allowed
        ]
        for valid_dn in valid_names:
            ok = self.client.patch('/api/auth/me/', {'display_name': valid_dn}, format='json')
            self.assertEqual(ok.status_code, status.HTTP_200_OK, f'Rejected valid display name: {valid_dn!r}')

        bad_resident_dns = [
            'AB',                       # < 3 chars
            'AB ',                      # trailing-space collapses to 2 chars (< 3)
            'Z' * 31,                   # > 30 chars
            'Juan\u202eCruz',           # Bidi override
            'Juan\u200bCruz',           # zero-width space
            'Juan\nCruz',               # newline control char
            '<script>alert(1)</script>',
            'Jua\u043d',                # Cyrillic 'н' homoglyph
            'Juan \u0661\u0662',        # non-ASCII Arabic-Indic digits
            '...',                      # punctuation only
            'Barangay Captain',         # resident impersonation
            'A.d.m.i.n',                # obfuscated impersonation
            'Punong-Barangay',          # hyphenated impersonation
        ]
        for bad_dn in bad_resident_dns:
            bad = self.client.patch('/api/auth/me/', {'display_name': bad_dn}, format='json')
            self.assertEqual(bad.status_code, status.HTTP_400_BAD_REQUEST, f'Accepted bad display name: {bad_dn!r}')

        # Staff/Captain may still receive official titles via Admin Hub, while Bidi/XSS/Cyrillic remain blocked
        self.client.force_authenticate(user=self.admin_user)
        cap_ok = self.client.patch(
            '/api/admin/staff-management/',
            {'user_id': self.captain_user.id, 'action_type': 'update_display_name', 'display_name': 'Punong Barangay Mateo'},
            format='json',
        )
        self.assertEqual(cap_ok.status_code, status.HTTP_200_OK)
        cap_bad = self.client.patch(
            '/api/admin/staff-management/',
            {'user_id': self.captain_user.id, 'action_type': 'update_display_name', 'display_name': 'Mateo\u202eCap'},
            format='json',
        )
        self.assertEqual(cap_bad.status_code, status.HTTP_400_BAD_REQUEST)

        # 4. Legacy usernames containing spaces remain able to log in seamlessly
        legacy_cap = User.objects.create_user(username='Brgy. LegacyCap', email='legcap@test.local', password='Password123!')
        UserProfile.objects.create(user=legacy_cap, role='CAPTAIN')
        self.client.force_authenticate(user=None)
        login_resp = self.client.post('/api/token/', {'username': 'Brgy. LegacyCap', 'password': 'Password123!'}, format='json')
        self.assertEqual(login_resp.status_code, status.HTTP_200_OK)


import json
import shutil
import tempfile
from datetime import datetime, timedelta, timezone as dt_timezone
from django.core import mail
from django.core.files.storage import default_storage
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import override_settings
from django.utils import timezone
from .minor_adult_notifications import check_and_notify_unlinked_adult_members, sub_years
from .models import Announcement, Event, Notification, ResidentAttachment
from .validators import archive_due_announcements


def _make_valid_png_upload(name='id.png'):
    data = (
        b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01'
        b'\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc`\x00\x00'
        b'\x00\x02\x00\x01H\xaf\xa4q\x00\x00\x00\x00IEND\xaeB`\x82'
    )
    return SimpleUploadedFile(name, data, content_type='image/png')


def _make_valid_webp_upload(name='id.webp'):
    data = b'RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00\x10\x00\x00\x9d\x01*\x01\x00\x01\x00'
    return SimpleUploadedFile(name, data, content_type='image/webp')


def _make_valid_pdf_upload(name='proof.pdf'):
    data = b'%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'
    return SimpleUploadedFile(name, data, content_type='application/pdf')


class AnnouncementArchiveFacetsAndSortingTests(APITestCase):
    def setUp(self):
        self.admin_user = User.objects.create_user(username='arch_admin', email='arch_admin@test.local', password='Password123!')
        UserProfile.objects.create(user=self.admin_user, role='ADMIN')

        self.staff_user = User.objects.create_user(username='arch_staff', email='arch_staff@test.local', password='Password123!')
        UserProfile.objects.create(user=self.staff_user, role='STAFF')

        self.captain_user = User.objects.create_user(username='arch_cap', email='arch_cap@test.local', password='Password123!')
        UserProfile.objects.create(user=self.captain_user, role='CAPTAIN')

        self.resident_user = User.objects.create_user(username='arch_res', email='arch_res@test.local', password='Password123!')
        UserProfile.objects.create(user=self.resident_user, role='RESIDENT')

        self.active_ann = create_announcement(
            title='Active Advisory',
            content='Active live bulletin.',
            categories=['Announcement'],
            author=self.admin_user,
        )
        # 2026-03-31 18:00:00 UTC == 2026-04-01 02:00:00 Asia/Manila
        self.apr_manila_ann = create_announcement(
            title='Manila April Archive',
            content='Posted just past Manila midnight.',
            categories=['Emergency', 'Welfare'],
            archived_at=timezone.now(),
            author=self.admin_user,
        )
        Announcement.objects.filter(pk=self.apr_manila_ann.pk).update(
            created_at=datetime(2026, 3, 31, 18, 0, 0, tzinfo=dt_timezone.utc),
        )

        self.old_ann = create_announcement(
            title='2025 Event Archive',
            content='Older 2025 cleanup drive.',
            categories=['Event'],
            archived_at=timezone.now(),
            author=self.staff_user,
        )
        Announcement.objects.filter(pk=self.old_ann.pk).update(
            created_at=datetime(2025, 11, 15, 10, 0, 0, tzinfo=dt_timezone.utc),
        )

    def test_archive_rbac_facets_manila_month_filtering_and_sort(self):
        # Residents cannot view archived lists, facets, or archived item details
        self.client.force_authenticate(user=self.resident_user)
        self.assertEqual(self.client.get('/api/announcements/?archived=true').status_code, status.HTTP_403_FORBIDDEN)
        self.assertEqual(self.client.get('/api/announcements/archive-facets/').status_code, status.HTTP_403_FORBIDDEN)
        self.assertIn(
            self.client.get(f'/api/announcements/{self.apr_manila_ann.id}/').status_code,
            (status.HTTP_403_FORBIDDEN, status.HTTP_404_NOT_FOUND),
        )
        active_list = self.client.get('/api/announcements/')
        self.assertEqual(active_list.status_code, status.HTTP_200_OK)
        active_rows = active_list.data.get('results') if isinstance(active_list.data, dict) else active_list.data
        active_ids = [item['id'] for item in active_rows]
        self.assertEqual(active_ids, [self.active_ann.id])

        # Staff / Captain / Admin can query archive facets & filtered archive posts
        self.client.force_authenticate(user=self.staff_user)
        facets = self.client.get('/api/announcements/archive-facets/')
        self.assertEqual(facets.status_code, status.HTTP_200_OK)
        self.assertEqual(facets.data['years'], [2026, 2025])
        # UTC March 31 18:00 resolves cleanly into Manila April (month 4), not March (month 3)
        self.assertEqual(facets.data['months_by_year']['2026'], [4])
        self.assertEqual(facets.data['months_by_year']['2025'], [11])

        apr_resp = self.client.get('/api/announcements/?archived=true&year=2026&month=4')
        self.assertEqual(apr_resp.status_code, status.HTTP_200_OK)
        apr_rows = apr_resp.data.get('results') if isinstance(apr_resp.data, dict) else apr_resp.data
        self.assertEqual([r['id'] for r in apr_rows], [self.apr_manila_ann.id])

        mar_resp = self.client.get('/api/announcements/?archived=true&year=2026&month=3')
        mar_rows = mar_resp.data.get('results') if isinstance(mar_resp.data, dict) else mar_resp.data
        self.assertEqual(mar_rows, [])

        cat_resp = self.client.get('/api/announcements/?archived=true&category=Emergency')
        cat_rows = cat_resp.data.get('results') if isinstance(cat_resp.data, dict) else cat_resp.data
        self.assertEqual([r['id'] for r in cat_rows], [self.apr_manila_ann.id])

        oldest_resp = self.client.get('/api/announcements/?archived=true&sort=oldest')
        oldest_rows = oldest_resp.data.get('results') if isinstance(oldest_resp.data, dict) else oldest_resp.data
        self.assertEqual([r['id'] for r in oldest_rows], [self.old_ann.id, self.apr_manila_ann.id])

        # Manual archive, unarchive, and editing are all rejected cleanly (Delete only in archive)
        self.client.force_authenticate(user=self.resident_user)
        self.assertEqual(
            self.client.post(f'/api/announcements/{self.apr_manila_ann.id}/unarchive/').status_code,
            status.HTTP_403_FORBIDDEN,
        )

        self.client.force_authenticate(user=self.captain_user)
        self.assertEqual(
            self.client.post(f'/api/announcements/{self.active_ann.id}/archive/').status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.active_ann.refresh_from_db()
        self.assertFalse(self.active_ann.is_archived)
        self.assertIsNone(self.active_ann.archived_at)

        self.assertEqual(
            self.client.post(f'/api/announcements/{self.apr_manila_ann.id}/unarchive/').status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.apr_manila_ann.refresh_from_db()
        self.assertTrue(self.apr_manila_ann.is_archived)

        self.assertEqual(
            self.client.patch(
                f'/api/announcements/{self.active_ann.id}/',
                {'title': 'Should Not Edit'},
                format='json',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.put(
                f'/api/announcements/{self.apr_manila_ann.id}/',
                {'title': 'Should Not Edit Archived'},
                format='json',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )

        self.assertEqual(
            self.client.delete(f'/api/announcements/{self.old_ann.id}/').status_code,
            status.HTTP_204_NO_CONTENT,
        )
        self.assertFalse(Announcement.objects.filter(pk=self.old_ann.id).exists())

    def test_announcement_cancel_no_edit_no_manual_archive_and_auto_archive_lifecycle(self):
        now = timezone.now()

        # 1. Cannot create an announcement linked to an already-ended Event
        past_event = Event.objects.create(
            title='Finished Cleanup',
            event_type='ACTIVITY',
            start_time=now - timedelta(hours=4),
            end_time=now - timedelta(hours=1),
            organizer=self.admin_user,
        )
        self.client.force_authenticate(user=self.admin_user)
        past_create_resp = self.client.post(
            '/api/announcements/',
            {
                'title': 'Stale Event Link',
                'content': 'Should reject past event link.',
                'categories': json.dumps(['Event']),
                'linked_event': past_event.id,
            },
            format='multipart',
        )
        self.assertEqual(past_create_resp.status_code, status.HTTP_400_BAD_REQUEST)

        # 2. Ended event announcement auto-archives on read & leaves Event intact; ongoing stays active
        ongoing_event = Event.objects.create(
            title='Ongoing Vaccination Drive',
            event_type='ACTIVITY',
            start_time=now - timedelta(minutes=30),
            end_time=now + timedelta(hours=2),
            organizer=self.admin_user,
        )
        ended_event = Event.objects.create(
            title='Ended Assembly',
            event_type='ACTIVITY',
            start_time=now - timedelta(hours=3),
            end_time=now - timedelta(minutes=10),
            organizer=self.admin_user,
        )
        ongoing_ann = create_announcement(
            title='Vaccination Ongoing Post',
            content='Visit hall until 2h later.',
            categories=['Event'],
            linked_event=ongoing_event,
            author=self.admin_user,
        )
        ended_ann = create_announcement(
            title='Assembly Ended Post',
            content='Already concluded.',
            categories=['Event'],
            linked_event=ended_event,
            author=self.admin_user,
        )

        self.client.force_authenticate(user=self.resident_user)
        feed_resp = self.client.get('/api/announcements/')
        self.assertEqual(feed_resp.status_code, status.HTTP_200_OK)
        feed_rows = feed_resp.data.get('results') if isinstance(feed_resp.data, dict) else feed_resp.data
        feed_ids = {item['id'] for item in feed_rows}
        self.assertIn(ongoing_ann.id, feed_ids)
        self.assertNotIn(ended_ann.id, feed_ids)

        ended_ann.refresh_from_db()
        self.assertTrue(ended_ann.is_archived)
        self.assertEqual(ended_ann.archived_at, ended_event.end_time)
        self.assertIsNone(ended_ann.history.first().history_user)
        self.assertTrue(Event.objects.filter(pk=ended_event.id).exists())
        self.assertEqual(archive_due_announcements(), 0)
        self.assertEqual(self.client.get(f'/api/announcements/{ended_ann.id}/').status_code, status.HTTP_403_FORBIDDEN)

        self.client.force_authenticate(user=self.staff_user)
        staff_detail = self.client.get(f'/api/announcements/{ended_ann.id}/')
        self.assertEqual(staff_detail.status_code, status.HTTP_200_OK)
        self.assertTrue(staff_detail.data['is_archived'])

        # 3. Cancelling an ongoing (near-term < 24h) event deletes Event & uses min(end_time, +24h) = end_time
        self.client.force_authenticate(user=self.resident_user)
        self.assertEqual(
            self.client.post(f'/api/announcements/{ongoing_ann.id}/cancel/', {'cancellation_reason': 'Nope'}).status_code,
            status.HTTP_403_FORBIDDEN,
        )

        self.client.force_authenticate(user=self.staff_user)
        cancel_ongoing_resp = self.client.post(
            f'/api/announcements/{ongoing_ann.id}/cancel/',
            {'cancellation_reason': '  Rainout   at   the plaza  '},
            format='json',
        )
        self.assertEqual(cancel_ongoing_resp.status_code, status.HTTP_200_OK)
        ongoing_ann.refresh_from_db()
        self.assertTrue(ongoing_ann.is_cancelled)
        self.assertFalse(ongoing_ann.is_archived)
        self.assertIsNone(ongoing_ann.linked_event_id)
        self.assertEqual(ongoing_ann.cancelled_by, self.staff_user)
        self.assertEqual(ongoing_ann.cancellation_reason, 'Rainout at the plaza')
        self.assertEqual(ongoing_ann.cancelled_event_start, ongoing_event.start_time)
        self.assertEqual(ongoing_ann.cancelled_event_end, ongoing_event.end_time)
        self.assertEqual(ongoing_ann.auto_archive_at, ongoing_event.end_time)
        self.assertFalse(Event.objects.filter(pk=ongoing_event.id).exists())
        self.assertTrue(
            Notification.objects.filter(
                recipient=self.resident_user,
                category='ANNOUNCEMENT',
                dedup_key=f'ann-cancelled-{ongoing_ann.id}',
            ).exists()
        )
        self.assertFalse(
            Notification.objects.filter(
                recipient=self.staff_user,
                dedup_key=f'ann-cancelled-{ongoing_ann.id}',
            ).exists()
        )
        # Duplicate cancel or edit on cancelled post is rejected
        self.assertEqual(
            self.client.post(f'/api/announcements/{ongoing_ann.id}/cancel/').status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.patch(f'/api/announcements/{ongoing_ann.id}/', {'title': 'Nope'}, format='json').status_code,
            status.HTTP_400_BAD_REQUEST,
        )

        # Auto-archives once auto_archive_at elapses
        archive_due_announcements(reference_now=ongoing_event.end_time + timedelta(seconds=1))
        ongoing_ann.refresh_from_db()
        self.assertTrue(ongoing_ann.is_archived)
        self.assertEqual(ongoing_ann.archived_at, ongoing_event.end_time)

        # 4. Cancelling a far-future event (> 24h away) sets auto_archive_at = cancelled_at + 24h
        future_event = Event.objects.create(
            title='Next Month Fiesta',
            event_type='ACTIVITY',
            start_time=now + timedelta(days=5),
            end_time=now + timedelta(days=5, hours=6),
            organizer=self.admin_user,
        )
        future_ann = create_announcement(
            title='Fiesta Announcement',
            content='Next week.',
            categories=['Event'],
            linked_event=future_event,
            author=self.admin_user,
        )
        cancel_future_resp = self.client.post(
            f'/api/announcements/{future_ann.id}/cancel/',
            {'cancellation_reason': 'Moved next month'},
            format='json',
        )
        self.assertEqual(cancel_future_resp.status_code, status.HTTP_200_OK)
        future_ann.refresh_from_db()
        self.assertFalse(Event.objects.filter(pk=future_event.id).exists())
        self.assertEqual(future_ann.auto_archive_at, future_ann.cancelled_at + timedelta(hours=24))
        self.assertEqual(archive_due_announcements(reference_now=future_ann.cancelled_at + timedelta(hours=23)), 0)
        self.assertGreaterEqual(archive_due_announcements(reference_now=future_ann.auto_archive_at + timedelta(seconds=1)), 1)
        future_ann.refresh_from_db()
        self.assertTrue(future_ann.is_archived)
        self.assertEqual(future_ann.archived_at, future_ann.auto_archive_at)

        # 5. Cancelling a non-event post uses 24h window; uncancelled non-event stays active indefinitely
        cancel_nonevent_resp = self.client.post(
            f'/api/announcements/{self.active_ann.id}/cancel/',
            {},
            format='json',
        )
        self.assertEqual(cancel_nonevent_resp.status_code, status.HTTP_200_OK)
        self.active_ann.refresh_from_db()
        self.assertTrue(self.active_ann.is_cancelled)
        self.assertIsNone(self.active_ann.cancelled_event_start)
        self.assertEqual(self.active_ann.auto_archive_at, self.active_ann.cancelled_at + timedelta(hours=24))
        uncancelled_notice = create_announcement(
            title='Permanent Hotline Notice',
            content='Emergency lines open 24/7.',
            categories=['Announcement'],
            author=self.admin_user,
        )
        archive_due_announcements(reference_now=self.active_ann.auto_archive_at + timedelta(days=30))
        self.active_ann.refresh_from_db()
        uncancelled_notice.refresh_from_db()
        self.assertTrue(self.active_ann.is_archived)
        self.assertFalse(uncancelled_notice.is_archived)

        # 6. Shortening an active linked event's end_time past now auto-archives via EventViewSet.perform_update
        short_event = Event.objects.create(
            title='Shortened Event',
            event_type='ACTIVITY',
            start_time=now - timedelta(hours=1),
            end_time=now + timedelta(hours=2),
            organizer=self.admin_user,
        )
        short_ann = create_announcement(
            title='Shortened Event Post',
            content='Active until shortened.',
            categories=['Event'],
            linked_event=short_event,
            author=self.admin_user,
        )
        new_end = (now - timedelta(minutes=5)).isoformat()
        upd_event_resp = self.client.patch(
            f'/api/events/{short_event.id}/',
            {'end_time': new_end},
            format='json',
        )
        self.assertEqual(upd_event_resp.status_code, status.HTTP_200_OK)
        short_ann.refresh_from_db()
        self.assertTrue(short_ann.is_archived)
        # Boundary guard: cannot cancel an announcement whose linked event already ended
        short_ann_boundary_event = Event.objects.create(
            title='Boundary Ended Event',
            event_type='ACTIVITY',
            start_time=now - timedelta(hours=2),
            end_time=now - timedelta(minutes=1),
            organizer=self.admin_user,
        )
        boundary_ann = create_announcement(
            title='Boundary Post',
            content='Ended before cancel click.',
            categories=['Event'],
            linked_event=short_ann_boundary_event,
            author=self.admin_user,
        )
        boundary_cancel = self.client.post(f'/api/announcements/{boundary_ann.id}/cancel/', {}, format='json')
        self.assertEqual(boundary_cancel.status_code, status.HTTP_400_BAD_REQUEST)
        boundary_ann.refresh_from_db()
        self.assertTrue(boundary_ann.is_archived)
        self.assertFalse(boundary_ann.is_cancelled)
        self.assertTrue(Event.objects.filter(pk=short_ann_boundary_event.id).exists())


class NotificationSystemAndSSETests(APITestCase):
    def setUp(self):
        self.admin_user = User.objects.create_user(username='notif_admin', email='na@test.local', password='Password123!')
        UserProfile.objects.create(user=self.admin_user, role='ADMIN')

        self.staff_user = User.objects.create_user(username='notif_staff', email='ns@test.local', password='Password123!')
        UserProfile.objects.create(user=self.staff_user, role='STAFF')

        self.captain_user = User.objects.create_user(username='notif_cap', email='nc@test.local', password='Password123!')
        UserProfile.objects.create(user=self.captain_user, role='CAPTAIN')

        self.resident1 = User.objects.create_user(username='notif_res1', email='nr1@test.local', password='Password123!')
        UserProfile.objects.create(user=self.resident1, role='RESIDENT')

        self.resident2 = User.objects.create_user(username='notif_res2', email='nr2@test.local', password='Password123!')
        UserProfile.objects.create(user=self.resident2, role='RESIDENT')

    def test_announcements_events_resident_workflow_bulk_validate_and_sse_snapshot(self):
        # 1. Urgent Announcement notifies everyone except actor
        self.client.force_authenticate(user=self.admin_user)
        ann_resp = self.client.post(
            '/api/announcements/',
            {
                'title': 'Typhoon Signal Advisory',
                'content': 'Prepare emergency kits immediately.',
                'categories': json.dumps(['Emergency']),
                'is_urgent': 'true',
            },
            format='multipart',
        )
        self.assertEqual(ann_resp.status_code, status.HTTP_201_CREATED)
        self.assertFalse(Notification.objects.filter(recipient=self.admin_user, category='ANNOUNCEMENT').exists())
        res1_ann = Notification.objects.get(recipient=self.resident1, category='ANNOUNCEMENT')
        self.assertEqual(res1_ann.severity, 'urgent')
        self.assertEqual(res1_ann.link_url, '/announcements')

        # 2. Public ACTIVITY event notifies residents; internal AGENDA notifies officials only
        self.client.force_authenticate(user=self.staff_user)
        now = timezone.now().replace(microsecond=0)
        act_start = now + timedelta(days=2)
        act_end = act_start + timedelta(hours=4)
        agenda_start = now + timedelta(days=3)
        agenda_end = agenda_start + timedelta(hours=2)

        act_resp = self.client.post(
            '/api/events/',
            {
                'title': 'Medical Mission',
                'event_type': 'ACTIVITY',
                'description': 'Free checkups at Barangay Hall',
                'start_time': act_start.isoformat(),
                'end_time': act_end.isoformat(),
            },
            format='json',
        )
        self.assertEqual(act_resp.status_code, status.HTTP_201_CREATED)
        self.assertTrue(
            Notification.objects.filter(recipient=self.resident1, category='CALENDAR_EVENT', link_url='/resident/schedule').exists()
        )

        agenda_resp = self.client.post(
            '/api/events/',
            {
                'title': 'Closed Session Budget Review',
                'event_type': 'AGENDA',
                'description': 'Officials only meeting',
                'start_time': agenda_start.isoformat(),
                'end_time': agenda_end.isoformat(),
            },
            format='json',
        )
        self.assertEqual(agenda_resp.status_code, status.HTTP_201_CREATED)
        self.assertTrue(
            Notification.objects.filter(recipient=self.captain_user, category='CALENDAR_EVENT', link_url='/barangaycalendarstaff').exists()
        )
        self.assertFalse(
            Notification.objects.filter(recipient=self.resident1, title__icontains='Closed Session').exists()
        )

        # 3. Resident submissions -> Admin Queue; Bulk Validate -> Single batched Captain notice + Resident notices
        for user, fname in ((self.resident1, 'Carlo'), (self.resident2, 'Diana')):
            self.client.force_authenticate(user=user)
            r = self.client.post(
                '/api/user/profile/',
                {
                    'first_name': fname,
                    'last_name': 'Tester',
                    'birth_date': '1998-05-05',
                    'purok': 'Alley 1',
                    'relationship_to_head': 'Head',
                    'contact_number': '+639171112233',
                    'employment_status': 'Employed',
                    'id_documents': _make_valid_png_upload(f'{fname}.png'),
                },
                format='multipart',
            )
            self.assertEqual(r.status_code, status.HTTP_201_CREATED)

        self.assertEqual(
            Notification.objects.filter(recipient=self.admin_user, category='STAFF_QUEUE', link_url='/residents?tab=validation').count(),
            2,
        )

        pending_ids = list(Resident.objects.filter(request_status='PENDING_VALIDATION').values_list('id', flat=True))
        self.client.force_authenticate(user=self.admin_user)
        bv = self.client.patch('/api/residents/bulk-validate/', {'ids': pending_ids}, format='json')
        self.assertEqual(bv.status_code, status.HTTP_200_OK)

        # Captain receives ONE batched notice for all validated records
        cap_val_notifs = Notification.objects.filter(recipient=self.captain_user, category='STAFF_QUEUE', link_url='/residents?tab=approval')
        self.assertEqual(cap_val_notifs.count(), 1)
        self.assertIn('2 resident submissions', cap_val_notifs.first().message)

        # Captain approves -> Residents get success alert; Return on another -> warning alert
        self.client.force_authenticate(user=self.captain_user)
        ba = self.client.patch('/api/residents/bulk-approve/', {'ids': pending_ids}, format='json')
        self.assertEqual(ba.status_code, status.HTTP_200_OK)
        self.assertTrue(
            Notification.objects.filter(recipient=self.resident1, category='RESIDENT_WORKFLOW', severity='success').exists()
        )

        # 4. API permissions, mark-read, mark-all-read & bounded SSE ?once=1 snapshot
        self.client.force_authenticate(user=None)
        self.assertEqual(self.client.get('/api/notifications/').status_code, status.HTTP_401_UNAUTHORIZED)
        self.assertEqual(self.client.get('/api/notifications/stream/?once=1').status_code, status.HTTP_401_UNAUTHORIZED)

        self.client.force_authenticate(user=self.resident1)
        list_resp = self.client.get('/api/notifications/')
        self.assertEqual(list_resp.status_code, status.HTTP_200_OK)
        self.assertGreaterEqual(list_resp.data['unread_count'], 4)

        # User cannot mark another user's notification read
        other_notif = Notification.objects.filter(recipient=self.resident2).first()
        self.assertEqual(
            self.client.post(f'/api/notifications/{other_notif.id}/mark-read/').status_code,
            status.HTTP_404_NOT_FOUND,
        )

        first_own = list_resp.data['results'][0]['id']
        mark_resp = self.client.post(f'/api/notifications/{first_own}/mark-read/')
        self.assertEqual(mark_resp.status_code, status.HTTP_200_OK)
        self.assertTrue(Notification.objects.get(pk=first_own).is_read)

        # SSE stream (?once=1) returns event: snapshot over text/event-stream with JWT auth
        from rest_framework_simplejwt.tokens import RefreshToken
        access_tok = str(RefreshToken.for_user(self.resident1).access_token)
        sse_resp = self.client.get(
            '/api/notifications/stream/?after_id=0&once=1',
            HTTP_AUTHORIZATION=f'Bearer {access_tok}',
        )
        self.assertEqual(sse_resp.status_code, status.HTTP_200_OK)
        self.assertIn('text/event-stream', sse_resp['Content-Type'])
        sse_body = b''.join(sse_resp.streaming_content).decode('utf-8')
        self.assertIn('event: snapshot', sse_body)
        self.assertIn('"unread_count"', sse_body)

        mark_all_resp = self.client.post('/api/notifications/mark-all-read/')
        self.assertEqual(mark_all_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(mark_all_resp.data['unread_count'], 0)


class ResidentMultiAttachmentAndSecurityTests(APITestCase):
    def setUp(self):
        self.temp_media = tempfile.mkdtemp(prefix='test_res_media_')
        self.media_override = override_settings(MEDIA_ROOT=self.temp_media)
        self.media_override.enable()

        self.admin_user = User.objects.create_user(username='att_admin', email='aa@test.local', password='Password123!')
        UserProfile.objects.create(user=self.admin_user, role='ADMIN')

        self.staff_user = User.objects.create_user(username='att_staff', email='as@test.local', password='Password123!')
        UserProfile.objects.create(user=self.staff_user, role='STAFF')

        self.captain_user = User.objects.create_user(username='att_cap', email='ac@test.local', password='Password123!')
        UserProfile.objects.create(user=self.captain_user, role='CAPTAIN')

        self.res_user = User.objects.create_user(username='att_res', email='ar@test.local', password='Password123!')
        UserProfile.objects.create(user=self.res_user, role='RESIDENT')

        self.other_user = User.objects.create_user(username='att_other', email='ao@test.local', password='Password123!')
        UserProfile.objects.create(user=self.other_user, role='RESIDENT')

    def tearDown(self):
        self.media_override.disable()
        shutil.rmtree(self.temp_media, ignore_errors=True)
        super().tearDown()

    def test_multi_attachment_magic_bytes_update_promotion_cleanup_and_rbac(self):
        self.client.force_authenticate(user=self.res_user)

        # Rejects spoofed magic bytes disguised as .jpg or .pdf
        bad_payload = {
            'first_name': 'Liza',
            'last_name': 'Santos',
            'birth_date': '1991-08-20',
            'purok': 'Alley 1',
            'relationship_to_head': 'Head',
            'contact_number': '+639171234567',
            'employment_status': 'Employed',
            'id_documents': SimpleUploadedFile('spoof.jpg', b'#!/bin/sh\necho hack\n', content_type='image/jpeg'),
        }
        self.assertEqual(self.client.post('/api/user/profile/', bad_payload, format='multipart').status_code, status.HTTP_400_BAD_REQUEST)

        # Rejects > 5 attachments
        too_many = [_make_valid_png_upload(f'f{i}.png') for i in range(6)]
        over_payload = dict(bad_payload)
        over_payload['id_documents'] = too_many
        self.assertEqual(self.client.post('/api/user/profile/', over_payload, format='multipart').status_code, status.HTTP_400_BAD_REQUEST)

        # Accepts mixed PNG + WEBP + PDF (3 attachments)
        good_payload = dict(bad_payload)
        good_payload['id_documents'] = [
            _make_valid_png_upload('front.png'),
            _make_valid_webp_upload('back.webp'),
            _make_valid_pdf_upload('barangay_cert.pdf'),
        ]
        create_resp = self.client.post('/api/user/profile/', good_payload, format='multipart')
        self.assertEqual(create_resp.status_code, status.HTTP_201_CREATED)
        res_id = create_resp.data['id']
        self.assertEqual(len(create_resp.data['attachments']), 3)
        att_ids = [a['id'] for a in create_resp.data['attachments']]
        att_paths = list(ResidentAttachment.objects.filter(resident_id=res_id).values_list('file', flat=True))
        self.assertEqual(len(att_paths), 3)
        for p in att_paths:
            self.assertTrue(default_storage.exists(p))

        # RBAC while pending validation: owner and Admin can access media; other resident, Staff, and pre-validation Captain are blocked
        sample_media_url = f'/media/{att_paths[0]}'
        self.client.force_authenticate(user=self.res_user)
        self.assertEqual(self.client.get(sample_media_url).status_code, status.HTTP_200_OK)

        self.client.force_authenticate(user=self.other_user)
        self.assertEqual(self.client.get(sample_media_url).status_code, status.HTTP_403_FORBIDDEN)

        self.client.force_authenticate(user=self.staff_user)
        self.assertEqual(self.client.get(sample_media_url).status_code, status.HTTP_403_FORBIDDEN)

        self.client.force_authenticate(user=self.captain_user)
        self.assertEqual(self.client.get(sample_media_url).status_code, status.HTTP_403_FORBIDDEN)

        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(self.client.get(sample_media_url).status_code, status.HTTP_200_OK)

        # Admin validates -> Captain can inspect media during PENDING_APPROVAL and approve initial record
        self.assertEqual(self.client.patch('/api/residents/bulk-validate/', {'ids': [res_id]}, format='json').status_code, status.HTTP_200_OK)
        self.client.force_authenticate(user=self.captain_user)
        self.assertEqual(self.client.get(sample_media_url).status_code, status.HTTP_200_OK)
        self.assertEqual(self.client.patch('/api/residents/bulk-approve/', {'ids': [res_id]}, format='json').status_code, status.HTTP_200_OK)

        # Masked STAFF querying Approved Directory sees empty attachment lists & still gets 403 on ProtectedMediaView
        self.client.force_authenticate(user=self.staff_user)
        staff_res = self.client.get(f'/api/residents/?search={create_resp.data["formatted_id"]}')
        self.assertEqual(staff_res.status_code, status.HTTP_200_OK)
        self.assertEqual(len(staff_res.data['results']), 1)
        self.assertEqual(staff_res.data['results'][0]['attachments'], [])
        self.assertIsNone(staff_res.data['results'][0]['id_picture'])
        self.assertEqual(self.client.get(sample_media_url).status_code, status.HTTP_403_FORBIDDEN)

        # Resident stages Profile Update removing att_ids[0] and adding a new PDF -> live APPROVED remains intact until approval
        first_att_path = ResidentAttachment.objects.get(pk=att_ids[0]).file.name
        self.client.force_authenticate(user=self.res_user)
        upd_resp = self.client.patch(
            '/api/user/profile/',
            {
                'request_update': 'true',
                'occupation': 'Engineer',
                'remove_attachment_ids': json.dumps([att_ids[0]]),
                'id_documents': _make_valid_pdf_upload('updated_proof.pdf'),
            },
            format='multipart',
        )
        self.assertEqual(upd_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(len(upd_resp.data['attachments']), 3)
        self.assertEqual(len(upd_resp.data['pending_attachments']), 1)
        self.assertTrue(default_storage.exists(first_att_path))

        # Admin validates -> Captain approves UPDATE -> removed file deleted from storage & PDF promoted
        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-validate/', {'ids': [res_id]}, format='json').status_code, status.HTTP_200_OK)
        self.client.force_authenticate(user=self.captain_user)
        with self.captureOnCommitCallbacks(execute=True):
            self.assertEqual(self.client.patch('/api/residents/bulk-approve/', {'ids': [res_id]}, format='json').status_code, status.HTTP_200_OK)

        self.assertFalse(default_storage.exists(first_att_path))
        approved_atts = ResidentAttachment.objects.filter(resident_id=res_id, scope='APPROVED')
        self.assertEqual(approved_atts.count(), 3)
        self.assertEqual(ResidentAttachment.objects.filter(resident_id=res_id, scope='PENDING').count(), 0)


class MinorToAdultHeadNotificationTests(APITestCase):
    def setUp(self):
        self.admin_user = User.objects.create_user(username='mta_admin', email='ma@test.local', password='Password123!')
        UserProfile.objects.create(user=self.admin_user, role='ADMIN')

        self.captain_user = User.objects.create_user(username='mta_cap', email='mc@test.local', password='Password123!')
        UserProfile.objects.create(user=self.captain_user, role='CAPTAIN')

        self.head_user = User.objects.create_user(username='mta_head', email='head@test.local', password='Password123!')
        UserProfile.objects.create(user=self.head_user, role='RESIDENT')

        self.claimant_user = User.objects.create_user(username='mta_child', email='child@test.local', password='Password123!')
        UserProfile.objects.create(user=self.claimant_user, role='RESIDENT')

        self.household = Household.objects.create(
            address='Block 9 Lot 10',
            purok='Alley 1',
            housing_status='Owned',
            dwelling_type='Concrete',
        )
        self.head_res = Resident.objects.create(
            user=self.head_user,
            first_name='Rosa',
            last_name='Vega',
            birth_date=date(1975, 4, 1),
            sex='Female',
            civil_status='Married',
            citizenship='Filipino',
            household=self.household,
            purok='Alley 1',
            relationship_to_head='Head',
            is_approved=True,
            is_validated=True,
            request_status='APPROVED',
            email_address='head@test.local',
        )

    @override_settings(EMAIL_BACKEND='django.core.mail.backends.locmem.EmailBackend')
    def test_adult_member_notifies_head_once_and_auto_reads_on_claim_approval(self):
        today = timezone.localdate()
        # Leap-day helper check (2024-02-29 minus 18 years -> 2006-02-28 safely)
        self.assertEqual(sub_years(date(2024, 2, 29), 18), date(2006, 2, 28))

        turned_adult = Resident.objects.create(
            first_name='Marco',
            last_name='Vega',
            birth_date=sub_years(today, 18),
            sex='Male',
            civil_status='Single',
            citizenship='Filipino',
            household=self.household,
            purok='Alley 1',
            relationship_to_head='Child',
            is_approved=True,
            is_validated=True,
            request_status='APPROVED',
        )
        still_minor = Resident.objects.create(
            first_name='Mia',
            last_name='Vega',
            birth_date=sub_years(today, 17),
            sex='Female',
            civil_status='Single',
            citizenship='Filipino',
            household=self.household,
            purok='Alley 1',
            relationship_to_head='Child',
            is_approved=True,
            is_validated=True,
            request_status='APPROVED',
        )

        # Daily / catch-up check notifies Head once & queues email
        with self.captureOnCommitCallbacks(execute=True):
            count = check_and_notify_unlinked_adult_members()
        self.assertEqual(count, 1)
        self.assertEqual(len(mail.outbox), 1)
        self.assertIn('Marco Vega', mail.outbox[0].body)

        turned_adult.refresh_from_db()
        still_minor.refresh_from_db()
        self.assertIsNotNone(turned_adult.adult_account_notified_at)
        self.assertIsNone(still_minor.adult_account_notified_at)

        notif = Notification.objects.get(
            recipient=self.head_user,
            category='ADULT_MEMBER_ELIGIBILITY',
            dedup_key=f'adult_member_{turned_adult.id}',
        )
        self.assertEqual(notif.link_url, '/profile?tab=household')
        self.assertFalse(notif.is_read)
        self.assertNotIn(turned_adult.birth_date.strftime('%Y-%m-%d'), notif.message)

        # Second invocation & Head /api/user/profile/ GET produce 0 duplicates, while exposing My Household flags
        self.assertEqual(check_and_notify_unlinked_adult_members(target_head_user=self.head_user), 0)
        self.assertEqual(Notification.objects.filter(recipient=self.head_user, category='ADULT_MEMBER_ELIGIBILITY').count(), 1)

        self.client.force_authenticate(user=self.head_user)
        head_prof = self.client.get('/api/user/profile/')
        self.assertEqual(head_prof.status_code, status.HTTP_200_OK)
        hh_members = {m['id']: m for m in head_prof.data['household_details']['residents']}
        self.assertTrue(hh_members[turned_adult.id]['is_adult'])
        self.assertFalse(hh_members[turned_adult.id]['has_user_account'])
        self.assertFalse(hh_members[still_minor.id]['is_adult'])

        # Turned adult claims account -> once approved, Head's alert auto-marks as read
        self.client.force_authenticate(user=self.claimant_user)
        claim_resp = self.client.post(
            '/api/user/profile/',
            {
                'first_name': 'Marco',
                'last_name': 'Vega',
                'birth_date': turned_adult.birth_date.strftime('%Y-%m-%d'),
                'purok': 'Alley 1',
                'relationship_to_head': 'Child',
                'contact_number': '+639175556677',
                'employment_status': 'Employed',
                'id_documents': _make_valid_png_upload('marco_id.png'),
            },
            format='multipart',
        )
        self.assertEqual(claim_resp.status_code, status.HTTP_201_CREATED)
        self.assertEqual(claim_resp.data['id'], turned_adult.id)
        self.assertEqual(claim_resp.data['approval_type'], 'CLAIM')

        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-validate/', {'ids': [turned_adult.id]}, format='json').status_code, status.HTTP_200_OK)
        self.client.force_authenticate(user=self.captain_user)
        self.assertEqual(self.client.patch('/api/residents/bulk-approve/', {'ids': [turned_adult.id]}, format='json').status_code, status.HTTP_200_OK)

        notif.refresh_from_db()
        self.assertTrue(notif.is_read)
        self.assertIsNotNone(notif.read_at)


class BarangayOfficialOrgHierarchyTests(APITestCase):
    def setUp(self):
        self.admin_user = User.objects.create_user(username='org_admin', email='org@test.local', password='Password123!')
        UserProfile.objects.create(user=self.admin_user, role='ADMIN')

        self.council_tab = OfficialTab.objects.create(name='Barangay Council', order=0)
        self.peace_tab = OfficialTab.objects.create(name='Barangay Peace and Order Committee', order=1)

    def test_org_chart_roles_reports_to_cycle_guards_and_committee_supervisors(self):
        self.client.force_authenticate(user=self.admin_user)

        # 1. Create Punong Barangay (root), Secretary (STAFF), Kagawad (Chair in Peace & Order), and Tanod
        pb_resp = self.client.post(
            '/api/barangay-officials/',
            {'tab': str(self.council_tab.id), 'name': 'Hon. Punong', 'position': 'Punong Barangay', 'order': '1', 'org_chart_role': 'LINE'},
            format='multipart',
        )
        self.assertEqual(pb_resp.status_code, status.HTTP_201_CREATED)
        pb_id = pb_resp.data['id']

        sec_resp = self.client.post(
            '/api/barangay-officials/',
            {'tab': str(self.council_tab.id), 'name': 'Sec. Maria', 'position': 'Barangay Secretary', 'order': '2', 'org_chart_role': 'STAFF', 'reports_to': str(pb_id)},
            format='multipart',
        )
        self.assertEqual(sec_resp.status_code, status.HTTP_201_CREATED)
        self.assertEqual(sec_resp.data['org_chart_role'], 'STAFF')
        self.assertEqual(sec_resp.data['reports_to'], pb_id)
        self.assertEqual(sec_resp.data['reports_to_name'], 'Hon. Punong')

        kag_resp = self.client.post(
            '/api/barangay-officials/',
            {
                'tab': str(self.council_tab.id),
                'name': 'Kag. Marco',
                'position': 'Sangguniang Barangay Member',
                'order': '3',
                'org_chart_role': 'LINE',
                'reports_to': str(pb_id),
                'committee_tabs_submitted': '1',
                'committee_assignments': json.dumps([
                    {'tab': self.peace_tab.id, 'order': 1, 'position': 'Committee Chairperson', 'reports_to': None}
                ]),
            },
            format='multipart',
        )
        self.assertEqual(kag_resp.status_code, status.HTTP_201_CREATED)
        kag_id = kag_resp.data['id']

        tanod_resp = self.client.post(
            '/api/barangay-officials/',
            {
                'tab': str(self.peace_tab.id),
                'name': 'Tanod Rey',
                'position': 'Chief Tanod',
                'order': '2',
                'reports_to': str(kag_id),
            },
            format='multipart',
        )
        self.assertEqual(tanod_resp.status_code, status.HTTP_201_CREATED)
        tanod_id = tanod_resp.data['id']
        self.assertEqual(tanod_resp.data['reports_to'], kag_id)

        # 2. Self-reporting and multi-hop circular reporting must be rejected with 400
        self_loop = self.client.put(
            f'/api/barangay-officials/{kag_id}/',
            {'tab': str(self.council_tab.id), 'name': 'Kag. Marco', 'position': 'Sangguniang Barangay Member', 'order': '3', 'reports_to': str(kag_id)},
            format='multipart',
        )
        self.assertEqual(self_loop.status_code, status.HTTP_400_BAD_REQUEST)

        multi_cycle = self.client.put(
            f'/api/barangay-officials/{pb_id}/',
            {'tab': str(self.council_tab.id), 'name': 'Hon. Punong', 'position': 'Punong Barangay', 'order': '1', 'reports_to': str(tanod_id)},
            format='multipart',
        )
        self.assertEqual(multi_cycle.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn('reports_to', multi_cycle.data)

        # Intra-committee supervisor override + cycle guard on committee_assignments
        sub_kag_resp = self.client.post(
            '/api/barangay-officials/',
            {
                'tab': str(self.council_tab.id),
                'name': 'Kag. Rosa',
                'position': 'Sangguniang Barangay Member',
                'order': '3',
                'reports_to': str(pb_id),
                'committee_tabs_submitted': '1',
                'committee_assignments': json.dumps([
                    {'tab': self.peace_tab.id, 'order': 2, 'position': 'Vice Chair', 'reports_to': kag_id}
                ]),
            },
            format='multipart',
        )
        self.assertEqual(sub_kag_resp.status_code, status.HTTP_201_CREATED)
        rosa_id = sub_kag_resp.data['id']
        self.assertEqual(sub_kag_resp.data['committee_memberships'][0]['reports_to'], kag_id)
        self.assertEqual(sub_kag_resp.data['committee_memberships'][0]['reports_to_name'], 'Kag. Marco')

        comm_cycle = self.client.put(
            f'/api/barangay-officials/{kag_id}/',
            {
                'tab': str(self.council_tab.id),
                'name': 'Kag. Marco',
                'position': 'Sangguniang Barangay Member',
                'order': '3',
                'reports_to': str(pb_id),
                'committee_tabs_submitted': '1',
                'committee_assignments': json.dumps([
                    {'tab': self.peace_tab.id, 'order': 1, 'position': 'Chair', 'reports_to': rosa_id}
                ]),
            },
            format='multipart',
        )
        self.assertEqual(comm_cycle.status_code, status.HTTP_400_BAD_REQUEST)

        # 3. Clearing reports_to via FormData empty string sets NULL cleanly, and deleting supervisor uses SET_NULL
        clear_resp = self.client.put(
            f'/api/barangay-officials/{tanod_id}/',
            {'tab': str(self.peace_tab.id), 'name': 'Tanod Rey', 'position': 'Chief Tanod', 'order': '2', 'reports_to': ''},
            format='multipart',
        )
        self.assertEqual(clear_resp.status_code, status.HTTP_200_OK)
        self.assertIsNone(clear_resp.data['reports_to'])

        self.assertEqual(self.client.delete(f'/api/barangay-officials/{kag_id}/').status_code, status.HTTP_204_NO_CONTENT)
        rosa_obj = BarangayOfficial.objects.get(pk=rosa_id)
        self.assertEqual(rosa_obj.committee_memberships.first().reports_to, None)

    def test_barangay_council_duplicate_prevention(self):
        self.client.force_authenticate(user=self.admin_user)

        # 1. Tab duplicate names (case/space-insensitive) and reserved 'All Officials' must return 400
        for bad_tab in ('barangay  council', '  ALL OFFICIALS  '):
            dup_tab_resp = self.client.post(
                '/api/official-tabs/',
                {'name': bad_tab, 'description': 'Duplicate', 'order': 9},
                format='json',
            )
            self.assertEqual(dup_tab_resp.status_code, status.HTTP_400_BAD_REQUEST, bad_tab)

        # Renaming a distinct tab to another existing tab name must fail, while duplicate order across unique names is fine
        other_tab_resp = self.client.post(
            '/api/official-tabs/',
            {'name': 'Committee on Health', 'description': '', 'order': 1},
            format='json',
        )
        self.assertEqual(other_tab_resp.status_code, status.HTTP_201_CREATED)
        other_tab_id = other_tab_resp.data['id']
        self.assertEqual(
            self.client.put(
                f'/api/official-tabs/{other_tab_id}/',
                {'name': 'Barangay Peace and Order Committee', 'order': 1},
                format='json',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.put(
                f'/api/official-tabs/{other_tab_id}/',
                {'name': 'committee  on  health', 'order': 2},
                format='json',
            ).status_code,
            status.HTTP_200_OK,
        )

        # 2. Existing Punong Barangay with is_active=False still prevents a second Barangay Captain across all aliases
        existing_cap = BarangayOfficial.objects.create(
            tab=self.council_tab,
            name='Allan A. Pedraza',
            position='Punong Barangay',
            order=1,
            is_active=False,
        )
        blocked_captain_titles = [
            'Punong Barangay',
            'Barangay Captain',
            'Brgy. Captain',
            'Hon. Barangay Captain',
            'Punong Barangay / Barangay Captain',
            'Barangay Captain (Punong Barangay)',
            'Captain',
            'Barangay Chairman',
            'Punong Brgy.',
            'Kapitan',
        ]
        for idx, bad_pos in enumerate(blocked_captain_titles):
            resp = self.client.post(
                '/api/barangay-officials/',
                {'tab': str(self.peace_tab.id), 'name': f'Challenger {idx}', 'position': bad_pos, 'order': '1'},
                format='multipart',
            )
            self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST, bad_pos)
            self.assertIn('position', resp.data)

        # 3. Duplicate normalized Full Name (periods, commas, spaces, casing) is blocked on POST, PUT, PATCH
        for dup_name in ('allan a pedraza', '  ALLAN   A.  PEDRAZA,  '):
            dup_name_resp = self.client.post(
                '/api/barangay-officials/',
                {'tab': str(self.council_tab.id), 'name': dup_name, 'position': 'Kagawad', 'order': '3'},
                format='multipart',
            )
            self.assertEqual(dup_name_resp.status_code, status.HTTP_400_BAD_REQUEST, dup_name)
            self.assertIn('name', dup_name_resp.data)

        # 4. Multi-seat, rank-1 committee chairs, and qualified roles still succeed
        allowed_roles = [
            ('Sec. Maria', 'Barangay Secretary', self.council_tab.id, 2),
            ('Kag. Marco', 'Sangguniang Barangay Member', self.council_tab.id, 3),
            ('Kag. Rosa', 'Sangguniang Barangay Member', self.council_tab.id, 3),
            ('Hon. SK', 'SK Chairperson', self.council_tab.id, 3),
            ('Acting Cap Leo', 'Acting Barangay Captain', self.peace_tab.id, 1),
            ('Dep Cap Rey', 'Deputy Captain', self.peace_tab.id, 2),
        ]
        created_ids = {}
        for o_name, o_pos, o_tab, o_order in allowed_roles:
            ok_resp = self.client.post(
                '/api/barangay-officials/',
                {'tab': str(o_tab), 'name': o_name, 'position': o_pos, 'order': str(o_order)},
                format='multipart',
            )
            self.assertEqual(ok_resp.status_code, status.HTTP_201_CREATED, (o_name, ok_resp.data))
            created_ids[o_name] = ok_resp.data['id']

        marco_id = created_ids['Kag. Marco']

        # Assigning Barangay Captain in another official's committee_assignments must also return 400
        comm_cap_resp = self.client.put(
            f'/api/barangay-officials/{marco_id}/',
            {
                'tab': str(self.council_tab.id),
                'name': 'Kag. Marco',
                'position': 'Sangguniang Barangay Member',
                'order': '3',
                'committee_tabs_submitted': '1',
                'committee_assignments': json.dumps([
                    {'tab': self.peace_tab.id, 'order': 1, 'position': 'Barangay Captain', 'reports_to': None}
                ]),
            },
            format='multipart',
        )
        self.assertEqual(comm_cap_resp.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn('committee_assignments', comm_cap_resp.data)

        # PATCH renaming or promoting an existing official to Captain or duplicate name returns 400
        self.assertEqual(
            self.client.patch(
                f'/api/barangay-officials/{marco_id}/',
                {'name': 'Allan A. Pedraza'},
                format='multipart',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.patch(
                f'/api/barangay-officials/{marco_id}/',
                {'position': 'Brgy. Captain'},
                format='multipart',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )

        # 5. Existing Punong Barangay can update own fields & committees, and releasing the title allows transfer
        self_update = self.client.put(
            f'/api/barangay-officials/{existing_cap.id}/',
            {
                'tab': str(self.council_tab.id),
                'name': 'Allan  A.  Pedraza',
                'position': 'Punong Barangay',
                'contact_number': '+639171234567',
                'order': '1',
                'committee_tabs_submitted': '1',
                'committee_assignments': json.dumps([
                    {'tab': self.peace_tab.id, 'order': 1, 'position': 'Committee Chairperson', 'reports_to': None}
                ]),
            },
            format='multipart',
        )
        self.assertEqual(self_update.status_code, status.HTTP_200_OK)
        self.assertEqual(self_update.data['name'], 'Allan A. Pedraza')

        # Demote old captain -> another official can now assume Barangay Captain cleanly
        self.assertEqual(
            self.client.patch(
                f'/api/barangay-officials/{existing_cap.id}/',
                {'position': 'Former Punong Barangay'},
                format='multipart',
            ).status_code,
            status.HTTP_200_OK,
        )
        self.assertEqual(
            self.client.patch(
                f'/api/barangay-officials/{marco_id}/',
                {'position': 'Punong Barangay'},
                format='multipart',
            ).status_code,
            status.HTTP_200_OK,
        )


class StaffDemographicsAiTests(APITestCase):
    def setUp(self):
        from django.core.cache import cache

        cache.clear()
        self.addCleanup(cache.clear)

        self.admin_user = User.objects.create_user(
            username='ai_admin',
            email='ai_admin@test.local',
            password='Password123!',
        )
        UserProfile.objects.create(user=self.admin_user, role='ADMIN')

        self.staff_user = User.objects.create_user(
            username='ai_staff',
            email='ai_staff@test.local',
            password='Password123!',
        )
        UserProfile.objects.create(user=self.staff_user, role='STAFF')

        self.captain_user = User.objects.create_user(
            username='ai_cap',
            email='ai_cap@test.local',
            password='Password123!',
        )
        UserProfile.objects.create(user=self.captain_user, role='CAPTAIN')

        self.resident_user = User.objects.create_user(
            username='ai_res',
            email='ai_res@test.local',
            password='Password123!',
        )
        UserProfile.objects.create(user=self.resident_user, role='RESIDENT')

        self.superuser = User.objects.create_superuser(
            username='ai_super',
            email='ai_super@test.local',
            password='Password123!',
        )

    def test_empty_db_safety_and_rbac(self):
        from .demographics_analytics import get_cached_demographics_analytics

        analytics = get_cached_demographics_analytics()
        self.assertEqual(analytics['briefing']['summary_meta']['total_residents'], 0)
        self.assertEqual(analytics['briefing']['summary_meta']['unemployment_rate_pct'], 0.0)

        # Unauthenticated -> 401
        self.assertEqual(self.client.get('/api/reports/demographics-ai/').status_code, status.HTTP_401_UNAUTHORIZED)
        self.assertEqual(
            self.client.post('/api/reports/demographics-ai/', {'prompt': 'Hello'}, format='json').status_code,
            status.HTTP_401_UNAUTHORIZED,
        )

        # Resident -> 403
        self.client.force_authenticate(user=self.resident_user)
        self.assertEqual(self.client.get('/api/reports/demographics-ai/').status_code, status.HTTP_403_FORBIDDEN)
        self.assertEqual(
            self.client.post('/api/reports/demographics-ai/', {'prompt': 'Hello'}, format='json').status_code,
            status.HTTP_403_FORBIDDEN,
        )

        # Authorized internal roles + superuser -> 200 on GET
        for user in (self.staff_user, self.captain_user, self.admin_user, self.superuser):
            self.client.force_authenticate(user=user)
            resp = self.client.get('/api/reports/demographics-ai/')
            self.assertEqual(resp.status_code, status.HTTP_200_OK)
            self.assertIn('kpis', resp.data)
            self.assertIn('suggested_prompts', resp.data)

    def test_non_pii_form_c_parity_alley_normalization_and_cache_invalidation(self):
        from datetime import date as dt_date
        from .demographics_analytics import get_cached_demographics_analytics
        from .models import Alley, DemographicSnapshot, Household
        from .reports import get_rbi_form_c_data

        Alley.objects.get_or_create(name='Alley 1', defaults={'is_active': True})
        Alley.objects.get_or_create(name='Alley 2', defaults={'is_active': True})

        hh1 = Household.objects.create(
            address='Secret 123 Mabini Street',
            purok='  alley 1  ',
            housing_status='Informal Settler',
            dwelling_type='Light Materials',
        )
        hh2 = Household.objects.create(
            address='Confidential 456 Bonifacio Ave',
            purok='Alley 2',
            housing_status='Owned',
            dwelling_type='Concrete',
        )

        # Approved residents with varied ages (including Feb 29 leap year), legacy occupation, and PII
        Resident.objects.create(
            first_name='ConfidentialJuan',
            last_name='DelaCruzPrivate',
            contact_number='+639179998888',
            email_address='juan.private@test.local',
            birth_date=dt_date(1960, 2, 29),
            sex='Male',
            purok='alley 1',
            household=hh1,
            employment_status='Unemployed',
            is_senior_citizen=True,
            is_pwd=True,
            is_registered_voter=True,
            inhabitant_type='NON-MIGRANT',
            is_approved=True,
        )
        Resident.objects.create(
            first_name='HiddenMaria',
            last_name='SantosPrivate',
            birth_date=dt_date(2005, 5, 10),
            sex='Female',
            purok='Alley 2',
            household=hh2,
            employment_status='',
            occupation='Student',
            is_out_of_school=True,
            inhabitant_type='MIGRANT',
            is_approved=True,
        )
        # Unapproved pending resident MUST be excluded completely
        Resident.objects.create(
            first_name='UnapprovedGhost',
            last_name='PendingOnly',
            birth_date=dt_date(1995, 1, 1),
            sex='Male',
            purok='Alley 1',
            employment_status='Employed',
            is_approved=False,
        )

        DemographicSnapshot.objects.create(
            snapshot_date=dt_date(2025, 12, 31),
            adults=8,
            seniors=2,
            pwd=1,
            registered_voters=5,
        )
        DemographicSnapshot.objects.create(
            snapshot_date=dt_date(2026, 10, 31),
            adults=9,
            seniors=3,
            pwd=1,
            registered_voters=7,
        )

        self.client.force_authenticate(user=self.staff_user)
        briefing_resp = self.client.get('/api/reports/demographics-ai/')
        self.assertEqual(briefing_resp.status_code, status.HTTP_200_OK)

        analytics = get_cached_demographics_analytics()
        ctx = analytics['prompt_context']
        form_c = get_rbi_form_c_data()

        # Exact Form C & unapproved parity checks
        self.assertEqual(analytics['briefing']['summary_meta']['total_residents'], 2)
        self.assertEqual(analytics['briefing']['summary_meta']['labor_force'], form_c['sectors']['labor_force']['total'])
        self.assertEqual(analytics['briefing']['summary_meta']['unemployed'], form_c['sectors']['unemployed']['total'])
        self.assertEqual(analytics['briefing']['summary_meta']['unemployment_rate_pct'], 100.0)
        self.assertIn('Total Approved Residents: 2', ctx)
        self.assertIn('Alley 1: Pop=1', ctx)
        self.assertIn('Student: 1', ctx)
        self.assertIn('PRE-COMPUTED MoM DELTA (2025-12-31 -> 2026-10-31): Total=+2', ctx)

        # Strict Zero-PII check
        for sensitive in (
            'ConfidentialJuan',
            'DelaCruzPrivate',
            '+639179998888',
            'juan.private@test.local',
            'Secret 123 Mabini Street',
            'Confidential 456 Bonifacio Ave',
            'UnapprovedGhost',
        ):
            self.assertNotIn(sensitive, ctx)
            self.assertNotIn(sensitive, json.dumps(briefing_resp.data))

        # Signal invalidation on Resident creation/update
        Resident.objects.create(
            first_name='ApprovedNew',
            last_name='Worker',
            birth_date=dt_date(1992, 6, 15),
            sex='Female',
            purok='Alley 1',
            employment_status='Employed',
            is_approved=True,
        )
        updated_analytics = get_cached_demographics_analytics()
        self.assertEqual(updated_analytics['briefing']['summary_meta']['total_residents'], 3)
        self.assertEqual(updated_analytics['briefing']['summary_meta']['labor_force'], 2)
        self.assertEqual(updated_analytics['briefing']['summary_meta']['unemployment_rate_pct'], 50.0)

    def test_post_validation_multiturn_gemini_mock_error_handling_and_throttle(self):
        from unittest.mock import MagicMock, patch

        self.client.force_authenticate(user=self.admin_user)

        # 1. Empty and oversized prompts return 400 before calling Gemini
        self.assertEqual(
            self.client.post('/api/reports/demographics-ai/', {'prompt': '   '}, format='json').status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.post('/api/reports/demographics-ai/', {'prompt': 'x' * 1001}, format='json').status_code,
            status.HTTP_400_BAD_REQUEST,
        )

        # 2. Missing GOOGLE_API_KEY returns 503
        with override_settings(GOOGLE_API_KEY=''):
            no_key_resp = self.client.post(
                '/api/reports/demographics-ai/',
                {'prompt': 'Summarize labor force.'},
                format='json',
            )
            self.assertEqual(no_key_resp.status_code, status.HTTP_503_SERVICE_UNAVAILABLE)

        # 3. Valid multi-turn conversation forwards normalized contents + 25s timeout
        mock_part = MagicMock()
        mock_part.text = '### Executive Summary\n- **Total Residents:** 0'
        mock_candidate = MagicMock()
        mock_candidate.content.parts = [mock_part]
        mock_response = MagicMock()
        mock_response.candidates = [mock_candidate]

        mock_model_instance = MagicMock()
        mock_model_instance.generate_content.return_value = mock_response

        with override_settings(GOOGLE_API_KEY='test-key-present'):
            with patch('api.views.genai.GenerativeModel', return_value=mock_model_instance):
                ok_resp = self.client.post(
                    '/api/reports/demographics-ai/',
                    {
                        'prompt': 'Drill into Alley 1 only.',
                        'history': [
                            {'role': 'user', 'text': 'Initial query'},
                            {'role': 'assistant', 'text': 'Initial answer'},
                            {'role': 'invalid_role', 'text': 'Should be ignored'},
                        ],
                    },
                    format='json',
                )
                self.assertEqual(ok_resp.status_code, status.HTTP_200_OK)
                self.assertIn('Executive Summary', ok_resp.data['reply'])
                call_args, call_kwargs = mock_model_instance.generate_content.call_args
                self.assertEqual(
                    call_args[0],
                    [
                        {'role': 'user', 'parts': ['Initial query']},
                        {'role': 'model', 'parts': ['Initial answer']},
                        {'role': 'user', 'parts': ['Drill into Alley 1 only.']},
                    ],
                )
                self.assertEqual(call_kwargs.get('request_options'), {'timeout': 25})

            # 4. Safety-blocked / empty candidate handles ValueError on .text gracefully -> 503
            blocked_response = MagicMock()
            blocked_response.candidates = []
            type(blocked_response).text = property(lambda _self: (_ for _ in ()).throw(ValueError('Blocked')))
            mock_model_instance.generate_content.return_value = blocked_response
            with patch('api.views.genai.GenerativeModel', return_value=mock_model_instance):
                blocked_resp = self.client.post(
                    '/api/reports/demographics-ai/',
                    {'prompt': 'Blocked test'},
                    format='json',
                )
                self.assertEqual(blocked_resp.status_code, status.HTTP_503_SERVICE_UNAVAILABLE)

            # 5. Burst past 15/min POST throttle returns 429 while GET briefing remains unthrottled
            mock_model_instance.generate_content.return_value = mock_response
            with patch('api.views.genai.GenerativeModel', return_value=mock_model_instance):
                hit_429 = False
                for _ in range(18):
                    r = self.client.post('/api/reports/demographics-ai/', {'prompt': 'Rate check'}, format='json')
                    if r.status_code == status.HTTP_429_TOO_MANY_REQUESTS:
                        hit_429 = True
                        break
                self.assertTrue(hit_429)
                self.assertEqual(self.client.get('/api/reports/demographics-ai/').status_code, status.HTTP_200_OK)


class AiAssistantAnnouncementGroundingTests(APITestCase):
    def setUp(self):
        from django.core.cache import cache

        cache.clear()
        self.addCleanup(cache.clear)
        self.test_media_root = tempfile.mkdtemp(prefix='brgy_ai_ann_media_')
        self.addCleanup(shutil.rmtree, self.test_media_root, True)
        self.staff_user = User.objects.create_user(
            username='secret_ann_staff',
            email='ann_staff@test.local',
            password='Password123!',
        )
        UserProfile.objects.create(user=self.staff_user, role='STAFF', display_name='Brgy. Staff')
        self.resident_user = User.objects.create_user(
            username='public_res',
            email='public_res@test.local',
            password='Password123!',
        )
        UserProfile.objects.create(user=self.resident_user, role='RESIDENT')

    def test_announcements_context_strictly_grounded_and_auto_archived(self):
        with override_settings(MEDIA_ROOT=self.test_media_root):
            self._run_announcements_context_grounding_test()

    def _run_announcements_context_grounding_test(self):
        from unittest.mock import MagicMock
        from django.utils import timezone
        from .models import AiQueryStatistic, Announcement, BarangaySettings, Event

        BarangaySettings.objects.create(
            barangay_name='Barangay San Gabriel',
            ai_chatbot_enabled=True,
        )

        now = timezone.now()

        # 1. Ongoing and Upcoming scheduled announcements
        ongoing_evt = Event.objects.create(
            title='Community Health Checkup',
            description='Free blood pressure screening at covered court.',
            event_type='ACTIVITY',
            tags='HEALTH',
            start_time=now - timedelta(hours=1),
            end_time=now + timedelta(hours=3),
            organizer=self.staff_user,
        )
        create_announcement(
            title='Medical Mission Ongoing Advisory',
            content='Bring your barangay ID for free consultation.',
            categories=['Announcement', 'Event', 'Welfare'],
            tags=['Medical', 'Senior'],
            is_urgent=True,
            attachment=make_test_image('poster.png'),
            linked_event=ongoing_evt,
            author=self.staff_user,
        )

        upcoming_evt = Event.objects.create(
            title='SK Clean-Up Assembly',
            description='Meet at Barangay Hall gate at 7:00 AM.',
            event_type='ACTIVITY',
            tags='SK',
            start_time=now + timedelta(days=2),
            end_time=now + timedelta(days=2, hours=4),
            organizer=self.staff_user,
        )
        upcoming_ann = create_announcement(
            title='Upcoming Barangay Clean-Up Drive',
            content='Volunteers are welcome to join this Saturday morning.',
            categories=['Event', 'SK'],
            linked_event=upcoming_evt,
            author=self.staff_user,
        )

        # Backdate upcoming_ann and add 22 newer undated notices so priority ordering keeps upcoming_ann
        Announcement.objects.filter(pk=upcoming_ann.pk).update(created_at=now - timedelta(days=30))
        for i in range(22):
            create_announcement(
                title=f'General Notice #{i}',
                content=f'Routine advisory content {i}',
                categories=['Announcement'],
                author=self.staff_user,
            )

        # 2. Active cancelled advisory (still visible before auto_archive_at)
        create_announcement(
            title='Cancelled Anti-Rabies Drive',
            content='Free vaccination drive originally set at Plaza.',
            categories=['Event', 'Welfare'],
            cancelled_at=now - timedelta(hours=2),
            cancellation_reason='Vaccine delivery delayed until next month.',
            auto_archive_at=now + timedelta(days=2),
            cancelled_event_start=now + timedelta(days=1),
            cancelled_event_end=now + timedelta(days=1, hours=3),
            author=self.staff_user,
        )

        # 3. Expired linked event announcement (must be auto-archived before Gemini sees context)
        ended_evt = Event.objects.create(
            title='Yesterday Assembly',
            description='Already ended',
            event_type='ACTIVITY',
            start_time=now - timedelta(days=2),
            end_time=now - timedelta(hours=1),
            organizer=self.staff_user,
        )
        expired_ann = create_announcement(
            title='Ended General Assembly Announcement',
            content='This event ended an hour ago.',
            categories=['Announcement', 'Event'],
            linked_event=ended_evt,
            author=self.staff_user,
        )

        # 4. Archived announcement (staff-only archive) and standalone unannounced Events
        create_announcement(
            title='Secret Staff Archived Post 2024',
            content='Old archived data not for public chatbot.',
            categories=['Announcement'],
            archived_at=now - timedelta(days=10),
            author=self.staff_user,
        )
        Event.objects.create(
            title='Internal Council Closed Session Agenda',
            description='Private staff agenda',
            event_type='AGENDA',
            start_time=now + timedelta(days=1),
            end_time=now + timedelta(days=1, hours=2),
            organizer=self.staff_user,
        )
        Event.objects.create(
            title='Unannounced Barangay Calendar Activity',
            description='Never posted on Announcements page',
            event_type='ACTIVITY',
            start_time=now + timedelta(days=3),
            end_time=now + timedelta(days=3, hours=2),
            organizer=self.staff_user,
        )

        captured = {}

        def _capture_model(*_args, **kwargs):
            captured['system_instruction'] = kwargs.get('system_instruction', '')
            mock_part = MagicMock()
            mock_part.text = 'The **Upcoming Barangay Clean-Up Drive** is scheduled in two days.'
            mock_cand = MagicMock()
            mock_cand.content.parts = [mock_part]
            mock_resp = MagicMock()
            mock_resp.candidates = [mock_cand]
            inst = MagicMock()
            inst.generate_content.return_value = mock_resp
            captured['instance'] = inst
            return inst

        with override_settings(GOOGLE_API_KEY='test-key-present'):
            with patch('api.views.genai.GenerativeModel', side_effect=_capture_model):
                # Public unauthenticated resident request with conversation history
                resp = self.client.post(
                    '/api/ai-assistant/',
                    {
                        'prompt': 'When is the clean-up drive?',
                        'history': [
                            {'role': 'user', 'text': 'What events are coming up?'},
                            {'role': 'assistant', 'text': 'There is a Clean-Up Drive.'},
                        ],
                    },
                    format='json',
                )

        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        self.assertIn('Clean-Up Drive', resp.data['reply'])

        # Expired event announcement was auto-archived cleanly
        expired_ann.refresh_from_db()
        self.assertTrue(expired_ann.is_archived)

        # Prompt grounding verification
        sys_inst = captured['system_instruction']
        self.assertIn('[ACTIVE BARANGAY ANNOUNCEMENTS & UPCOMING EVENTS]', sys_inst)
        self.assertIn('STRICT ANNOUNCEMENT & EVENT GROUNDING RULE', sys_inst)
        self.assertIn('[URGENT] [ONGOING EVENT] Title: Medical Mission Ongoing Advisory', sys_inst)
        self.assertIn('Attachment: A file or image is attached on the Announcements page', sys_inst)
        self.assertIn('[UPCOMING EVENT] Title: Upcoming Barangay Clean-Up Drive', sys_inst)
        self.assertIn('[CANCELLED] Title: Cancelled Anti-Rabies Drive', sys_inst)
        self.assertIn('Vaccine delivery delayed until next month.', sys_inst)

        # Excluded items must NEVER appear in Gemini context
        self.assertNotIn('Ended General Assembly Announcement', sys_inst)
        self.assertNotIn('Secret Staff Archived Post 2024', sys_inst)
        self.assertNotIn('Internal Council Closed Session Agenda', sys_inst)
        self.assertNotIn('Unannounced Barangay Calendar Activity', sys_inst)
        self.assertNotIn('secret_ann_staff', sys_inst)

        # Forwarded history & timeout check + AiQueryStatistic persisted with user=None for public caller
        call_args, call_kwargs = captured['instance'].generate_content.call_args
        self.assertEqual(
            call_args[0],
            [
                {'role': 'user', 'parts': ['What events are coming up?']},
                {'role': 'model', 'parts': ['There is a Clean-Up Drive.']},
                {'role': 'user', 'parts': ['When is the clean-up drive?']},
            ],
        )
        self.assertEqual(call_kwargs.get('request_options'), {'timeout': 25})
        self.assertEqual(AiQueryStatistic.objects.count(), 1)
        self.assertIsNone(AiQueryStatistic.objects.first().user)

    def test_ai_assistant_validation_empty_fallback_disabled_flag_and_quota(self):
        from unittest.mock import MagicMock
        from .models import AiQueryStatistic, BarangaySettings

        # 1. Whitespace-only & > 1000-char prompts return 400
        self.assertEqual(
            self.client.post('/api/ai-assistant/', {'prompt': '   '}, format='json').status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.post('/api/ai-assistant/', {'prompt': 'a' * 1001}, format='json').status_code,
            status.HTTP_400_BAD_REQUEST,
        )

        # 2. Missing API key returns 503
        with override_settings(GOOGLE_API_KEY=''):
            self.assertEqual(
                self.client.post('/api/ai-assistant/', {'prompt': 'Any events?'}, format='json').status_code,
                status.HTTP_503_SERVICE_UNAVAILABLE,
            )

        # 3. Admin chatbot disabled toggle returns 503 without calling Gemini
        settings_obj = BarangaySettings.objects.create(
            barangay_name='Barangay San Gabriel',
            ai_chatbot_enabled=False,
        )
        with override_settings(GOOGLE_API_KEY='test-key-present'):
            with patch('api.views.genai.GenerativeModel') as mock_cls:
                disabled_resp = self.client.post(
                    '/api/ai-assistant/',
                    {'prompt': 'Any announcements?'},
                    format='json',
                )
                self.assertEqual(disabled_resp.status_code, status.HTTP_503_SERVICE_UNAVAILABLE)
                mock_cls.assert_not_called()

        settings_obj.ai_chatbot_enabled = True
        settings_obj.save()

        # 4. Empty active announcements DB still works cleanly and logs authenticated user query
        self.client.force_authenticate(user=self.resident_user)
        captured = {}

        def _capture_empty(*_args, **kwargs):
            captured['system_instruction'] = kwargs.get('system_instruction', '')
            part = MagicMock()
            part.text = 'There are no active announcements at the moment.'
            cand = MagicMock()
            cand.content.parts = [part]
            resp = MagicMock()
            resp.candidates = [cand]
            inst = MagicMock()
            inst.generate_content.return_value = resp
            return inst

        with override_settings(GOOGLE_API_KEY='test-key-present'):
            with patch('api.views.genai.GenerativeModel', side_effect=_capture_empty):
                ok_resp = self.client.post(
                    '/api/ai-assistant/',
                    {'prompt': 'Any upcoming events?'},
                    format='json',
                )
        self.assertEqual(ok_resp.status_code, status.HTTP_200_OK)
        self.assertIn('No active announcements or scheduled announcement events are currently posted', captured['system_instruction'])
        self.assertEqual(AiQueryStatistic.objects.filter(user=self.resident_user).count(), 1)

        # 5. Upstream 429 quota error maps cleanly to HTTP 429
        class QuotaResourceExhausted(Exception):
            pass

        err_inst = MagicMock()
        err_inst.generate_content.side_effect = QuotaResourceExhausted('429 ResourceExhausted quota')
        with override_settings(GOOGLE_API_KEY='test-key-present'):
            with patch('api.views.genai.GenerativeModel', return_value=err_inst):
                quota_resp = self.client.post(
                    '/api/ai-assistant/',
                    {'prompt': 'Retry query'},
                    format='json',
                )
        self.assertEqual(quota_resp.status_code, status.HTTP_429_TOO_MANY_REQUESTS)


class FullProfileAndHouseholdMemberUpdateTests(APITestCase):
    def setUp(self):
        cache.clear()
        self.addCleanup(cache.clear)
        self.temp_media = tempfile.mkdtemp(prefix='test_full_upd_media_')
        self.media_override = override_settings(MEDIA_ROOT=self.temp_media)
        self.media_override.enable()

        self.admin_user = User.objects.create_user(username='upd_admin', email='ua@test.local', password='Password123!')
        UserProfile.objects.create(user=self.admin_user, role='ADMIN')

        self.captain_user = User.objects.create_user(username='upd_captain', email='uc@test.local', password='Password123!')
        UserProfile.objects.create(user=self.captain_user, role='CAPTAIN')

        self.staff_user = User.objects.create_user(username='upd_staff', email='us@test.local', password='Password123!')
        UserProfile.objects.create(user=self.staff_user, role='STAFF')

        self.head_user = User.objects.create_user(username='upd_head', email='uh@test.local', password='Password123!')
        UserProfile.objects.create(user=self.head_user, role='RESIDENT')

        self.linked_member_user = User.objects.create_user(username='upd_spouse', email='usp@test.local', password='Password123!')
        UserProfile.objects.create(user=self.linked_member_user, role='RESIDENT')

        self.other_head_user = User.objects.create_user(username='upd_other_head', email='uoh@test.local', password='Password123!')
        UserProfile.objects.create(user=self.other_head_user, role='RESIDENT')

        self.hh1 = Household.objects.create(
            address='45 Sampaguita St., Alley 2',
            purok='Alley 2',
            location=Point(120.88, 14.38),
            housing_status='Owned',
            dwelling_type='Concrete',
        )
        self.hh2 = Household.objects.create(
            address='99 Rosal St., Alley 4',
            purok='Alley 4',
            location=Point(120.89, 14.39),
            housing_status='Rented',
            dwelling_type='Semi-Concrete',
        )

        self.head_res = Resident.objects.create(
            user=self.head_user,
            first_name='Marco',
            middle_name='Dizon',
            last_name='Bautista',
            suffix='Jr',
            birth_date=date(1975, 4, 10),
            sex='Male',
            civil_status='Married',
            purok='Alley 2',
            contact_number='+639171112233',
            employment_status='Employed',
            occupation='Driver',
            household=self.hh1,
            relationship_to_head='Head',
            household_notes='Corner house',
            is_approved=True,
            is_validated=True,
            validated_by=self.admin_user,
            approved_by=self.captain_user,
        )

    def tearDown(self):
        self.media_override.disable()
        shutil.rmtree(self.temp_media, ignore_errors=True)
        super().tearDown()

    def test_self_profile_update_all_fields_proof_rule_senior_recalc_and_dedup(self):
        from .models import ResidentAttachment

        existing_att = ResidentAttachment.objects.create(
            resident=self.head_res,
            file=make_test_image('old_id.png'),
            original_name='old_id.png',
            mime_type='image/png',
            file_size=100,
            scope='APPROVED',
            uploaded_by=self.head_user,
        )
        other_res = Resident.objects.create(
            first_name='Antonio',
            middle_name='',
            last_name='Luna',
            suffix='',
            birth_date=date(1980, 1, 1),
            sex='Male',
            purok='Alley 1',
            is_approved=True,
            is_validated=True,
        )

        self.client.force_authenticate(user=self.head_user)

        # Future birth date is rejected cleanly
        future_resp = self.client.patch(
            '/api/user/profile/',
            {
                'request_update': 'true',
                'birth_date': (date.today() + timedelta(days=5)).strftime('%Y-%m-%d'),
                'id_documents': make_test_image('proof.png'),
            },
            format='multipart',
        )
        self.assertEqual(future_resp.status_code, status.HTTP_400_BAD_REQUEST)

        # Changing identity field without a new PENDING doc fails even when APPROVED doc exists
        no_doc_resp = self.client.patch(
            '/api/user/profile/',
            {'request_update': 'true', 'first_name': 'Marcos'},
            format='json',
        )
        self.assertEqual(no_doc_resp.status_code, status.HTTP_400_BAD_REQUEST)

        # Colliding with existing resident name + birth_date is blocked
        dup_resp = self.client.patch(
            '/api/user/profile/',
            {
                'request_update': 'true',
                'first_name': 'Antonio',
                'middle_name': '',
                'last_name': 'Luna',
                'suffix': '',
                'birth_date': '1980-01-01',
                'id_documents': make_test_image('dup_proof.png'),
            },
            format='multipart',
        )
        self.assertEqual(dup_resp.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn(format_resident_id(other_res.id), str(dup_resp.data))

        # Non-identity update (including clearing household_notes) works without new document and stores only diffs
        non_id_resp = self.client.patch(
            '/api/user/profile/',
            {
                'request_update': 'true',
                'first_name': 'Marco',
                'occupation': 'Dispatcher',
                'household_notes': '',
            },
            format='json',
        )
        self.assertEqual(non_id_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(non_id_resp.data['pending_updates'], {'occupation': 'Dispatcher', 'household_notes': ''})

        # Admin returns it so resident can submit full identity update with PENDING doc
        self.client.force_authenticate(user=self.admin_user)
        deny_resp = self.client.post(
            '/api/residents/bulk-reject-validation/',
            {'ids': [self.head_res.id], 'reason': 'Please include ID'},
            format='json',
        )
        self.assertEqual(deny_resp.status_code, status.HTTP_200_OK)

        # Submit identity update (name, clearing middle_name/suffix, DOB >= 60, sex -> Female) WITH proof
        self.client.force_authenticate(user=self.head_user)
        id_resp = self.client.patch(
            '/api/user/profile/',
            {
                'request_update': 'true',
                'first_name': 'Maria',
                'middle_name': '',
                'last_name': 'Bautista-Reyes',
                'suffix': '',
                'birth_date': '1960-01-15',
                'sex': 'Female',
                'occupation': 'Entrepreneur',
                'id_documents': make_test_image('psa_cert.png'),
            },
            format='multipart',
        )
        self.assertEqual(id_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(len(id_resp.data['pending_attachments']), 1)
        staged_att_id = id_resp.data['pending_attachments'][0]['id']

        # Admin returns again -> resident resubmits WITHOUT re-uploading PSA doc (staged PENDING doc is preserved!)
        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(
            self.client.post(
                '/api/residents/bulk-reject-validation/',
                {'ids': [self.head_res.id], 'reason': 'Minor typo in occupation'},
                format='json',
            ).status_code,
            status.HTTP_200_OK,
        )
        self.client.force_authenticate(user=self.head_user)
        resubmit_resp = self.client.patch(
            '/api/user/profile/',
            {
                'request_update': 'true',
                'first_name': 'Maria',
                'middle_name': '',
                'last_name': 'Bautista-Reyes',
                'suffix': '',
                'birth_date': '1960-01-15',
                'sex': 'Female',
                'occupation': 'Shop Owner',
            },
            format='json',
        )
        self.assertEqual(resubmit_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(resubmit_resp.data['pending_attachments'][0]['id'], staged_att_id)

        # Admin validates -> Captain approves
        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(
            self.client.patch('/api/residents/bulk-validate/', {'ids': [self.head_res.id]}, format='json').status_code,
            status.HTTP_200_OK,
        )
        self.client.force_authenticate(user=self.captain_user)
        self.assertEqual(
            self.client.patch('/api/residents/bulk-approve/', {'ids': [self.head_res.id]}, format='json').status_code,
            status.HTTP_200_OK,
        )

        self.head_res.refresh_from_db()
        self.assertEqual(self.head_res.first_name, 'Maria')
        self.assertEqual(self.head_res.middle_name, '')
        self.assertEqual(self.head_res.last_name, 'Bautista-Reyes')
        self.assertEqual(self.head_res.suffix, '')
        self.assertEqual(self.head_res.birth_date, date(1960, 1, 15))
        self.assertEqual(self.head_res.sex, 'Female')
        self.assertTrue(self.head_res.is_senior_citizen)
        self.assertEqual(self.head_res.occupation, 'Shop Owner')
        self.assertIsNone(self.head_res.update_requested_by)
        self.assertTrue(ResidentAttachment.objects.filter(pk=existing_att.id, scope='APPROVED').exists())
        self.assertTrue(ResidentAttachment.objects.filter(pk=staged_att_id, scope='APPROVED').exists())

    def test_household_member_update_permissions_proof_cap_withdraw_privacy_and_notifications(self):
        from .models import Notification, ResidentAttachment

        member_unlinked = Resident.objects.create(
            user=None,
            first_name='Leo',
            middle_name='Dizon',
            last_name='Bautista',
            birth_date=date(2012, 8, 20),
            sex='Male',
            purok='Alley 2',
            household=self.hh1,
            relationship_to_head='Child',
            is_approved=True,
            is_validated=True,
        )
        # Pre-populate 5 APPROVED docs on unlinked member to ensure Head isn't quota-blocked on mandatory ID change proof
        for idx in range(5):
            ResidentAttachment.objects.create(
                resident=member_unlinked,
                file=make_test_image(f'member_app_{idx}.png'),
                original_name=f'member_app_{idx}.png',
                mime_type='image/png',
                file_size=100,
                scope='APPROVED',
            )

        member_linked = Resident.objects.create(
            user=self.linked_member_user,
            first_name='Elena',
            last_name='Bautista',
            birth_date=date(1978, 2, 14),
            sex='Female',
            civil_status='Married',
            purok='Alley 2',
            contact_number='+639179998877',
            household=self.hh1,
            relationship_to_head='Spouse',
            is_approved=True,
            is_validated=True,
        )
        member_private_doc = ResidentAttachment.objects.create(
            resident=member_linked,
            file=make_test_image('spouse_private.png'),
            original_name='spouse_private.png',
            mime_type='image/png',
            file_size=100,
            scope='APPROVED',
            uploaded_by=self.linked_member_user,
        )

        other_head_res = Resident.objects.create(
            user=self.other_head_user,
            first_name='Ramon',
            last_name='Santos',
            birth_date=date(1982, 3, 5),
            sex='Male',
            purok='Alley 4',
            household=self.hh2,
            relationship_to_head='Head',
            is_approved=True,
            is_validated=True,
        )

        # Non-Head member gets 403 and does not receive include_member_edit_details PII
        self.client.force_authenticate(user=self.linked_member_user)
        spouse_profile = self.client.get('/api/user/profile/')
        self.assertEqual(spouse_profile.status_code, status.HTTP_200_OK)
        self.assertNotIn('birth_date', spouse_profile.data['household_details']['residents'][0])
        self.assertEqual(
            self.client.patch(
                f'/api/user/profile/household-members/{member_unlinked.id}/',
                {'civil_status': 'Single'},
                format='json',
            ).status_code,
            status.HTTP_403_FORBIDDEN,
        )

        # Other household's Head gets 404 (IDOR blocked)
        self.client.force_authenticate(user=self.other_head_user)
        self.assertEqual(
            self.client.patch(
                f'/api/user/profile/household-members/{member_unlinked.id}/',
                {'civil_status': 'Single'},
                format='json',
            ).status_code,
            status.HTTP_404_NOT_FOUND,
        )

        # Verified Head cannot update Self via household-members endpoint, nor promote member to 'Head'
        self.client.force_authenticate(user=self.head_user)
        self.assertEqual(
            self.client.patch(
                f'/api/user/profile/household-members/{self.head_res.id}/',
                {'occupation': 'Chef'},
                format='json',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.patch(
                f'/api/user/profile/household-members/{member_unlinked.id}/',
                {'relationship_to_head': 'Head'},
                format='json',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )

        # Member identity change requires PENDING doc, and 5 pre-existing APPROVED docs do NOT block upload
        self.assertEqual(
            self.client.patch(
                f'/api/user/profile/household-members/{member_unlinked.id}/',
                {'first_name': 'Leonardo'},
                format='json',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        upd_unlinked = self.client.patch(
            f'/api/user/profile/household-members/{member_unlinked.id}/',
            {
                'first_name': 'Leonardo',
                'highest_education': 'Grade 8',
                'relationship_to_head': 'Child',
                'purok': 'Alley 9',  # Ignored / locked to hh1 Alley 2
                'id_documents': make_test_image('leo_birthcert.png'),
            },
            format='multipart',
        )
        self.assertEqual(upd_unlinked.status_code, status.HTTP_200_OK)

        # ProtectedMediaView lets Head see PENDING doc they uploaded, NOT member_linked's private APPROVED doc
        pending_doc = ResidentAttachment.objects.get(resident=member_unlinked, scope='PENDING')
        self.assertEqual(self.client.get(f'/media/{pending_doc.file.name}').status_code, status.HTTP_200_OK)
        self.assertEqual(self.client.get(f'/media/{member_private_doc.file.name}').status_code, status.HTTP_403_FORBIDDEN)

        # Head can withdraw in PENDING_VALIDATION, resubmit after REJECTED, and is blocked once PENDING_APPROVAL
        self.assertEqual(
            self.client.delete(f'/api/user/profile/household-members/{member_unlinked.id}/').status_code,
            status.HTTP_200_OK,
        )
        member_unlinked.refresh_from_db()
        self.assertEqual(member_unlinked.request_status, 'NONE')
        self.assertEqual(member_unlinked.first_name, 'Leo')

        # Re-submit on linked spouse -> Admin validates -> DELETE blocked -> Captain approves -> both notified
        self.assertEqual(
            self.client.patch(
                f'/api/user/profile/household-members/{member_linked.id}/',
                {'occupation': 'Pharmacist', 'household_notes': 'Night shift'},
                format='json',
            ).status_code,
            status.HTTP_200_OK,
        )
        self.client.force_authenticate(user=self.admin_user)
        self.assertEqual(
            self.client.patch('/api/residents/bulk-validate/', {'ids': [member_linked.id]}, format='json').status_code,
            status.HTTP_200_OK,
        )

        self.client.force_authenticate(user=self.head_user)
        self.assertEqual(
            self.client.delete(f'/api/user/profile/household-members/{member_linked.id}/').status_code,
            status.HTTP_400_BAD_REQUEST,
        )

        self.client.force_authenticate(user=self.captain_user)
        self.assertEqual(
            self.client.patch('/api/residents/bulk-approve/', {'ids': [member_linked.id]}, format='json').status_code,
            status.HTTP_200_OK,
        )

        member_linked.refresh_from_db()
        self.assertEqual(member_linked.occupation, 'Pharmacist')
        self.assertEqual(member_linked.household_notes, 'Night shift')
        self.assertEqual(member_linked.purok, 'Alley 2')
        self.assertTrue(
            Notification.objects.filter(recipient=self.head_user, link_url='/profile?tab=household').exists()
        )
        self.assertTrue(
            Notification.objects.filter(recipient=self.linked_member_user, title='Profile Updated by Household Head').exists()
        )












@override_settings(MEDIA_ROOT=TEST_MEDIA_ROOT)
class RemediationPlanVerificationTests(APITestCase):
    def setUp(self):
        cache.clear()
        self.addCleanup(cache.clear)
        mail.outbox.clear()

        self.admin_user = User.objects.create_user(
            username='rem_admin', email='rem_admin@test.local', password='Password123!'
        )
        UserProfile.objects.create(user=self.admin_user, role='ADMIN', display_name='Rem Admin')

        self.staff_user = User.objects.create_user(
            username='rem_staff', email='rem_staff@test.local', password='Password123!'
        )
        UserProfile.objects.create(user=self.staff_user, role='STAFF', display_name='Rem Staff', must_change_password=True)

        self.captain_user = User.objects.create_user(
            username='rem_captain', email='rem_captain@test.local', password='Password123!'
        )
        UserProfile.objects.create(user=self.captain_user, role='CAPTAIN', display_name='Rem Captain')

        self.resident_user = User.objects.create_user(
            username='rem_res', email='rem_res@test.local', password='Password123!'
        )
        UserProfile.objects.create(user=self.resident_user, role='RESIDENT', display_name='Rem Resident')

    def test_eight_char_password_policy_across_all_endpoints(self):
        # 1. Public registration enforces >= 8 chars + complexity
        self.client.force_authenticate(user=None)
        too_short = self.client.post(
            '/api/auth/register/',
            {'username': 'pw_short1', 'email': 'pwshort1@test.local', 'password': 'Aa1!xyz'},
            format='json',
        )
        self.assertEqual(too_short.status_code, status.HTTP_400_BAD_REQUEST)

        exact_eight = self.client.post(
            '/api/auth/register/',
            {'username': 'user_acct8', 'email': 'pwvalid8@test.local', 'password': 'C0mpl3x!'},
            format='json',
        )
        self.assertEqual(exact_eight.status_code, status.HTTP_200_OK)

        # 2. Admin staff creation & password reset enforce 8-char complexity
        self.client.force_authenticate(user=self.admin_user)
        staff_short = self.client.post(
            '/api/admin/staff-management/',
            {'username': 'stf_short', 'email': 'stfshort@test.local', 'password': 'Aa1!xyz', 'role': 'STAFF'},
            format='json',
        )
        self.assertEqual(staff_short.status_code, status.HTTP_400_BAD_REQUEST)

        staff_reset_short = self.client.patch(
            '/api/admin/staff-management/',
            {'user_id': self.staff_user.id, 'action_type': 'reset_password', 'new_password': 'Aa1!xyz'},
            format='json',
        )
        self.assertEqual(staff_reset_short.status_code, status.HTTP_400_BAD_REQUEST)

        # 3. Change temporary password & ChangePasswordView enforce 8-char complexity
        self.client.force_authenticate(user=self.staff_user)
        temp_short = self.client.post(
            '/api/auth/change-temporary-password/',
            {'new_password': 'Aa1!xyz', 'confirm_password': 'Aa1!xyz'},
            format='json',
        )
        self.assertEqual(temp_short.status_code, status.HTTP_400_BAD_REQUEST)

        temp_ok = self.client.post(
            '/api/auth/change-temporary-password/',
            {'new_password': 'Valid8!a', 'confirm_password': 'Valid8!a'},
            format='json',
        )
        self.assertEqual(temp_ok.status_code, status.HTTP_200_OK)

        chg_short = self.client.post(
            '/api/auth/change-password/',
            {'current_password': 'Valid8!a', 'new_password': 'Aa1!xyz', 'confirm_password': 'Aa1!xyz'},
            format='json',
        )
        self.assertEqual(chg_short.status_code, status.HTTP_400_BAD_REQUEST)

    def test_scoped_otp_resend_overlap_cooldown_and_attempt_lockout(self):
        from django.utils import timezone
        from .models import EmailOTPChallenge, PendingRegistration

        self.client.force_authenticate(user=None)
        reg = self.client.post(
            '/api/auth/register/',
            {'username': 'otp_flow1', 'email': 'otpflow1@test.local', 'password': 'Password123!'},
            format='json',
        )
        self.assertEqual(reg.status_code, status.HTTP_200_OK)
        token_1 = reg.data['challenge_token']
        code_1 = re.search(r'Verification Code:\s*(\d{6})', mail.outbox[0].body).group(1)

        # Cooldown blocks immediate resend
        too_soon = self.client.post('/api/auth/resend-otp/', {'challenge_token': token_1}, format='json')
        self.assertEqual(too_soon.status_code, status.HTTP_429_TOO_MANY_REQUESTS)

        # Backdate -> resend #2 (now 2 overlapping valid codes exist)
        EmailOTPChallenge.objects.filter(target_email='otpflow1@test.local').update(
            created_at=timezone.now() - timedelta(seconds=65)
        )
        resend_2 = self.client.post('/api/auth/resend-otp/', {'challenge_token': token_1}, format='json')
        self.assertEqual(resend_2.status_code, status.HTTP_200_OK)
        code_2 = re.search(r'Verification Code:\s*(\d{6})', mail.outbox[1].body).group(1)

        # Backdate -> resend #3 (keeps latest 2: code_2 + code_3; invalidates code_1!)
        EmailOTPChallenge.objects.filter(target_email='otpflow1@test.local').update(
            created_at=timezone.now() - timedelta(seconds=65)
        )
        resend_3 = self.client.post(
            '/api/auth/resend-otp/', {'challenge_token': resend_2.data['challenge_token']}, format='json'
        )
        self.assertEqual(resend_3.status_code, status.HTTP_200_OK)
        token_3 = resend_3.data['challenge_token']

        # Invalidated oldest code_1 fails, whereas earlier overlapping code_2 succeeds (late Gmail delivery tolerance!)
        fail_old = self.client.post(
            '/api/auth/verify-otp/',
            {'challenge_token': token_3, 'otp': code_1},
            format='json',
        )
        self.assertEqual(fail_old.status_code, status.HTTP_400_BAD_REQUEST)

        ok_overlap = self.client.post(
            '/api/auth/verify-otp/',
            {'challenge_token': token_3, 'otp': code_2},
            format='json',
        )
        self.assertEqual(ok_overlap.status_code, status.HTTP_200_OK)
        self.assertTrue(User.objects.filter(username='otp_flow1').exists())
        self.assertFalse(PendingRegistration.objects.filter(email='otpflow1@test.local').exists())

        # Attempt lockout: 5 wrong OTP attempts invalidate batch and return 429 on Forgot Password reset
        forgot = self.client.post('/api/auth/forgot-password/', {'email': 'otpflow1@test.local'}, format='json')
        self.assertEqual(forgot.status_code, status.HTTP_200_OK)
        # Anti-enumeration check on non-existent email returns identical 200
        forgot_missing = self.client.post('/api/auth/forgot-password/', {'email': 'nobody_here@test.local'}, format='json')
        self.assertEqual(forgot_missing.status_code, status.HTTP_200_OK)
        self.assertEqual(forgot.data['message'], forgot_missing.data['message'])

        for _ in range(4):
            bad_try = self.client.post(
                '/api/auth/reset-password/',
                {'email': 'otpflow1@test.local', 'otp': '000000', 'new_password': 'NewValid123!'},
                format='json',
            )
            self.assertEqual(bad_try.status_code, status.HTTP_400_BAD_REQUEST)

        fifth_try = self.client.post(
            '/api/auth/reset-password/',
            {'email': 'otpflow1@test.local', 'otp': '000000', 'new_password': 'NewValid123!'},
            format='json',
        )
        self.assertEqual(fifth_try.status_code, status.HTTP_429_TOO_MANY_REQUESTS)

    def test_authenticated_change_password_and_change_email_with_otp(self):
        from .models import SessionLog

        self.client.force_authenticate(user=self.resident_user)

        # Wrong current password & mismatched confirm rejected
        self.assertEqual(
            self.client.post(
                '/api/auth/change-password/',
                {'current_password': 'WrongPass1!', 'new_password': 'UpdatedPass1!', 'confirm_password': 'UpdatedPass1!'},
                format='json',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.post(
                '/api/auth/change-password/',
                {'current_password': 'Password123!', 'new_password': 'UpdatedPass1!', 'confirm_password': 'DifferentPass1!'},
                format='json',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )

        # Valid change password succeeds + old password fails login + new password logs in
        ok_pwd = self.client.post(
            '/api/auth/change-password/',
            {'current_password': 'Password123!', 'new_password': 'UpdatedPass1!', 'confirm_password': 'UpdatedPass1!'},
            format='json',
        )
        self.assertEqual(ok_pwd.status_code, status.HTTP_200_OK)
        self.assertTrue(SessionLog.objects.filter(user=self.resident_user, action='Changed Account Password').exists())

        self.client.force_authenticate(user=None)
        self.assertEqual(
            self.client.post('/api/token/', {'username': 'rem_res', 'password': 'Password123!'}, format='json').status_code,
            status.HTTP_401_UNAUTHORIZED,
        )
        self.assertEqual(
            self.client.post('/api/token/', {'username': 'rem_res', 'password': 'UpdatedPass1!'}, format='json').status_code,
            status.HTTP_200_OK,
        )

        # Authenticated change login email OTP workflow
        self.client.force_authenticate(user=self.resident_user)
        # Duplicate email blocked
        dup_email_req = self.client.post(
            '/api/auth/change-email/request/',
            {'current_password': 'UpdatedPass1!', 'new_email': 'rem_admin@test.local'},
            format='json',
        )
        self.assertEqual(dup_email_req.status_code, status.HTTP_400_BAD_REQUEST)

        # Valid request dispatches OTP without changing email prematurely
        mail.outbox.clear()
        email_req = self.client.post(
            '/api/auth/change-email/request/',
            {'current_password': 'UpdatedPass1!', 'new_email': 'rem_res_new@test.local'},
            format='json',
        )
        self.assertEqual(email_req.status_code, status.HTTP_200_OK)
        self.resident_user.refresh_from_db()
        self.assertEqual(self.resident_user.email, 'rem_res@test.local')
        otp_code = re.search(r'Verification Code:\s*(\d{6})', mail.outbox[0].body).group(1)

        confirm_resp = self.client.post(
            '/api/auth/change-email/confirm/',
            {'challenge_token': email_req.data['challenge_token'], 'otp': otp_code},
            format='json',
        )
        self.assertEqual(confirm_resp.status_code, status.HTTP_200_OK)
        self.resident_user.refresh_from_db()
        self.assertEqual(self.resident_user.email, 'rem_res_new@test.local')
        self.assertTrue(SessionLog.objects.filter(user=self.resident_user, action='Updated Login Email').exists())

        me_resp = self.client.get('/api/auth/me/')
        self.assertEqual(me_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(me_resp.data['email'], 'rem_res_new@test.local')

    def test_portal_adult_enforcement_and_census_minor_age_guards(self):
        from .models import Household, SessionLog

        minor_bdate = (date.today() - timedelta(days=365 * 10)).strftime('%Y-%m-%d')
        teen_16_bdate = (date.today() - timedelta(days=365 * 16)).strftime('%Y-%m-%d')
        adult_bdate = (date.today() - timedelta(days=365 * 25)).strftime('%Y-%m-%d')
        hh = Household.objects.create(address='Test Street 1, Alley 1', purok='Alley 1', location=Point(120.88, 14.38))

        # 1. Self-registering portal account holder (< 18) is strictly blocked
        self.client.force_authenticate(user=self.resident_user)
        under18_portal = self.client.post(
            '/api/user/profile/',
            {
                'first_name': 'Young',
                'last_name': 'Portal',
                'birth_date': teen_16_bdate,
                'sex': 'Male',
                'civil_status': 'Single',
                'citizenship': 'Filipino',
                'purok': 'Alley 1',
                'contact_number': '09171234567',
                'relationship_to_head': 'Head',
                'household': str(hh.id),
                'employment_status': 'Not in Labor Force',
                'not_in_labor_force_reason': 'Student',
            },
            format='multipart',
        )
        self.assertEqual(under18_portal.status_code, status.HTTP_400_BAD_REQUEST)

        # 2. Admin census (ResidentSerializer & PATCH /api/residents/<id>/): minor (<18/<15) guards + adult required phone
        self.client.force_authenticate(user=self.admin_user)
        teen_res = Resident.objects.create(
            first_name='Teen',
            last_name='Minor',
            birth_date=date.today() - timedelta(days=365 * 16),
            sex='Male',
            civil_status='Single',
            citizenship='Filipino',
            purok='Alley 1',
            household=hh,
            relationship_to_head='Child',
            is_approved=True,
            is_validated=True,
        )
        child_res = Resident.objects.create(
            first_name='Bata',
            last_name='Child',
            birth_date=date.today() - timedelta(days=365 * 10),
            sex='Female',
            civil_status='Single',
            citizenship='Filipino',
            purok='Alley 1',
            household=hh,
            relationship_to_head='Child',
            is_approved=True,
            is_validated=True,
        )
        adult_res = Resident.objects.create(
            first_name='Adult',
            last_name='Head',
            birth_date=date.today() - timedelta(days=365 * 25),
            sex='Female',
            civil_status='Single',
            citizenship='Filipino',
            purok='Alley 1',
            household=hh,
            relationship_to_head='Head',
            contact_number='09171234567',
            is_approved=True,
            is_validated=True,
        )

        self.assertEqual(
            self.client.patch(f'/api/residents/{teen_res.id}/', {'is_registered_voter': True}, format='json').status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.patch(f'/api/residents/{teen_res.id}/', {'civil_status': 'Married'}, format='json').status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.patch(
                f'/api/residents/{child_res.id}/',
                {'employment_status': 'Employed', 'occupation': 'Helper'},
                format='json',
            ).status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        self.assertEqual(
            self.client.patch(f'/api/residents/{adult_res.id}/', {'contact_number': '12345'}, format='json').status_code,
            status.HTTP_400_BAD_REQUEST,
        )
        # Household member submission requires contact_number for 18+ adults
        head_user = User.objects.create_user(username='hh_adult_chk', email='hhachk@test.local', password='Password123!')
        UserProfile.objects.create(user=head_user, role='RESIDENT')
        Resident.objects.create(
            user=head_user,
            first_name='Head',
            last_name='Checker',
            birth_date=date.today() - timedelta(days=365 * 30),
            purok='Alley 1',
            contact_number='09171234567',
            household=hh,
            relationship_to_head='Head',
            is_approved=True,
            is_validated=True,
        )
        self.client.force_authenticate(user=head_user)
        hh_adult_no_phone = self.client.post(
            '/api/user/profile/household-members/',
            {
                'first_name': 'Adult',
                'last_name': 'MemberNoPhone',
                'birth_date': adult_bdate,
                'sex': 'Female',
                'relationship_to_head': 'Spouse',
                'contact_number': '',
            },
            format='multipart',
        )
        self.assertEqual(hh_adult_no_phone.status_code, status.HTTP_400_BAD_REQUEST)
        self.client.force_authenticate(user=self.admin_user)

        # Valid minor (< 15) update without phone succeeds
        minor_ok = self.client.patch(
            f'/api/residents/{child_res.id}/',
            {
                'employment_status': 'Not in Labor Force',
                'not_in_labor_force_reason': 'Student',
                'occupation': 'Student',
                'contact_number': '',
            },
            format='json',
        )
        self.assertEqual(minor_ok.status_code, status.HTTP_200_OK)

        # bulk_update_welfare blocks marking a minor as registered voter
        bulk_voter_minor = self.client.post(
            '/api/residents/bulk_update_welfare/',
            {'ids': [child_res.id], 'flags': {'is_registered_voter': True}},
            format='json',
        )
        self.assertEqual(bulk_voter_minor.status_code, status.HTTP_400_BAD_REQUEST)

        # import_excel enforces age rules + writes SessionLog
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = 'DATA'
        ws.append([
            'INHABITANT TYPE', 'LAST NAME', 'FIRST NAME', 'MIDDLE NAME', 'SUFFIX',
            'BIRTH PLACE', 'BIRTHDATE (YYYY-MM-DD)', 'SEX', 'CIVIL STATUS', 'CITIZENSHIP',
            'PROFESSION/ OCCUPATION', 'CONTACT NUMBER', 'EMAIL ADDRESS',
            'HIGHEST EDUCATIONAL ATTAINMENT', "MOTHER'S FIRST NAME", "MOTHER'S MIDDLE NAME", "MOTHER'S LAST NAME"
        ])
        # Invalid row: minor < 15 with Baker occupation
        ws.append(['NON-MIGRANT', 'BadChild', 'Kid', '', '', 'Cavite', minor_bdate, 'Male', 'Single', 'Filipino', 'Baker', '', '', '', '', '', ''])
        # Valid row: minor < 15 student
        ws.append(['NON-MIGRANT', 'GoodChild', 'Nene', '', '', 'Cavite', minor_bdate, 'Female', 'Single', 'Filipino', 'Student', '', '', '', '', '', ''])
        buf = io.BytesIO()
        wb.save(buf)
        buf.seek(0)
        xlsx = SimpleUploadedFile('c.xlsx', buf.read(), content_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        imp_resp = self.client.post('/api/residents/import-excel/', {'file': xlsx}, format='multipart')
        self.assertEqual(imp_resp.status_code, status.HTTP_200_OK)
        self.assertTrue(Resident.objects.filter(last_name='GoodChild').exists())
        self.assertFalse(Resident.objects.filter(last_name='BadChild').exists())
        self.assertTrue(SessionLog.objects.filter(user=self.admin_user, action__icontains='Excel').exists())

    def test_announcement_media_whitelist_and_magic_bytes(self):
        self.client.force_authenticate(user=self.admin_user)

        # Rejects non-media extension (.pcap) & spoofed magic bytes (.png with PCAP header)
        pcap = SimpleUploadedFile('capture.pcap', b'\xd4\xc3\xb2\xa1\x02\x00\x04\x00', content_type='application/octet-stream')
        bad_ext = self.client.post(
            '/api/announcements/',
            {'title': 'Bad', 'content': 'Desc', 'categories': json.dumps(['Announcement']), 'attachment': pcap},
            format='multipart',
        )
        self.assertEqual(bad_ext.status_code, status.HTTP_400_BAD_REQUEST)

        spoofed_png = SimpleUploadedFile('fake.png', b'\xd4\xc3\xb2\xa1notapng', content_type='image/png')
        bad_magic = self.client.post(
            '/api/announcements/',
            {'title': 'Spoofed', 'content': 'Desc', 'categories': json.dumps(['Announcement']), 'attachment': spoofed_png},
            format='multipart',
        )
        self.assertEqual(bad_magic.status_code, status.HTTP_400_BAD_REQUEST)

        # Accepts valid PNG & valid MP4 header
        ok_png = self.client.post(
            '/api/announcements/',
            {'title': 'Valid Img', 'content': 'Desc', 'categories': json.dumps(['Announcement']), 'attachment': make_test_image('ok.png')},
            format='multipart',
        )
        self.assertEqual(ok_png.status_code, status.HTTP_201_CREATED)

        mp4 = SimpleUploadedFile('clip.mp4', b'\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom', content_type='video/mp4')
        ok_mp4 = self.client.post(
            '/api/announcements/',
            {'title': 'Valid Vid', 'content': 'Desc', 'categories': json.dumps(['Announcement']), 'attachment': mp4},
            format='multipart',
        )
        self.assertEqual(ok_mp4.status_code, status.HTTP_201_CREATED)

    def test_dashboard_form_c_ai_vulnerable_parity_and_staff_minor_filter(self):
        from .demographics_analytics import get_cached_demographics_analytics
        from .reports import get_rbi_form_c_data

        minor_bdate = date.today() - timedelta(days=365 * 10)
        senior_bdate = date.today() - timedelta(days=365 * 65)
        adult1_bdate = date.today() - timedelta(days=365 * 30)
        adult2_bdate = date.today() - timedelta(days=365 * 35)

        # Overlap: minor ALSO has PWD -> must count once across all 3 aggregates (total vulnerable = 3)
        minor_pwd = Resident.objects.create(
            first_name='Minor', last_name='Pwd', birth_date=minor_bdate, sex='Male', purok='Alley 1',
            is_pwd=True, is_approved=True, is_validated=True,
        )
        senior_res = Resident.objects.create(
            first_name='Lola', last_name='Senior', birth_date=senior_bdate, sex='Female', purok='Alley 1',
            is_senior_citizen=True, is_approved=True, is_validated=True,
        )
        adult_pwd = Resident.objects.create(
            first_name='Adult', last_name='Pwd', birth_date=adult1_bdate, sex='Male', purok='Alley 1',
            is_pwd=True, is_approved=True, is_validated=True,
        )
        non_vuln = Resident.objects.create(
            first_name='Plain', last_name='Voter', birth_date=adult2_bdate, sex='Female', purok='Alley 1',
            is_registered_voter=True, is_approved=True, is_validated=True,
        )

        self.client.force_authenticate(user=self.staff_user)
        stats_resp = self.client.get('/api/dashboard-stats/')
        self.assertEqual(stats_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(stats_resp.data['total_residents'], 4)
        self.assertEqual(stats_resp.data['welfare_beneficiaries'], 3)
        self.assertEqual(stats_resp.data['registered_voters'], 1)

        minors_chart = next(row for row in stats_resp.data['charts']['welfare'] if row['name'] == 'Minors (<18)')
        self.assertEqual(minors_chart['value'], 1)

        form_c = get_rbi_form_c_data()
        analytics = get_cached_demographics_analytics()
        self.assertEqual(form_c['sectors']['vulnerable']['total'], 3)
        self.assertEqual(analytics['briefing']['summary_meta']['vulnerable_total'], 3)

        # Staff can filter by is_minor=true and is_vulnerable=true, while birth_date stays redacted (None)!
        minor_filter = self.client.get('/api/residents/?is_minor=true')
        self.assertEqual(minor_filter.status_code, status.HTTP_200_OK)
        minor_results = minor_filter.data.get('results', minor_filter.data)
        self.assertEqual([r['id'] for r in minor_results], [minor_pwd.id])
        self.assertIsNone(minor_results[0]['birth_date'])

        vuln_filter = self.client.get('/api/residents/?is_vulnerable=true')
        vuln_ids = {r['id'] for r in vuln_filter.data.get('results', vuln_filter.data)}
        self.assertEqual(vuln_ids, {minor_pwd.id, senior_res.id, adult_pwd.id})

        # Admin bulk_update_welfare updates history + invalidates dashboard cache
        self.client.force_authenticate(user=self.admin_user)
        upd_resp = self.client.post(
            '/api/residents/bulk_update_welfare/',
            {'ids': [non_vuln.id], 'flags': {'is_4ps_beneficiary': True}},
            format='json',
        )
        self.assertEqual(upd_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(non_vuln.history.count(), 2)
        stats_after = self.client.get('/api/dashboard-stats/')
        self.assertEqual(stats_after.data['welfare_beneficiaries'], 4)

    def test_audit_logs_coverage_filters_and_media_download_only_logging(self):
        from urllib.parse import urlparse
        from .models import BarangayOfficial, OfficialCommitteeMembership, OfficialTab, SessionLog

        self.client.force_authenticate(user=self.admin_user)
        ann = self.client.post(
            '/api/announcements/',
            {'title': 'Media Audit', 'content': 'Desc', 'categories': json.dumps(['Announcement']), 'attachment': make_test_image('audit_pic.png')},
            format='multipart',
        )
        self.assertEqual(ann.status_code, status.HTTP_201_CREATED)
        att_path = urlparse(ann.data['attachment']).path

        # Inline GET does NOT record Downloaded file log
        SessionLog.objects.filter(action__startswith='Downloaded file:').delete()
        inline_resp = self.client.get(att_path)
        self.assertEqual(inline_resp.status_code, status.HTTP_200_OK)
        b''.join(inline_resp.streaming_content)
        if getattr(inline_resp, 'file_to_stream', None):
            inline_resp.file_to_stream.close()
        self.assertFalse(SessionLog.objects.filter(action__startswith='Downloaded file:').exists())

        # Explicit ?download=1 DOES record Downloaded file log
        dl_resp = self.client.get(f'{att_path}?download=1')
        self.assertEqual(dl_resp.status_code, status.HTTP_200_OK)
        b''.join(dl_resp.streaming_content)
        if getattr(dl_resp, 'file_to_stream', None):
            dl_resp.file_to_stream.close()
        self.assertTrue(SessionLog.objects.filter(user=self.admin_user, action__startswith='Downloaded file:').exists())

        # Failed login writes anonymous SessionLog with 'Anonymous / Unknown' actor & filters cleanly via Session Event
        self.client.force_authenticate(user=None)
        self.client.post('/api/token/', {'username': 'unknown_ghost', 'password': 'WrongPassword1!'}, format='json')

        self.client.force_authenticate(user=self.admin_user)
        sess_logs = self.client.get('/api/admin/audit-logs/?action=Session+Event')
        self.assertEqual(sess_logs.status_code, status.HTTP_200_OK)
        sess_results = sess_logs.data.get('results', [])
        self.assertTrue(any(r['action'] == 'Session Event' for r in sess_results))
        self.assertTrue(all(r['action'] == 'Session Event' for r in sess_results))
        self.assertTrue(any(r['user'] == 'Anonymous / Unknown' for r in sess_results))

        # Newly audited model (OfficialCommitteeMembership) appears under its model filter
        tab = OfficialTab.objects.create(name='Council Audit', order=1)
        off = BarangayOfficial.objects.create(tab=tab, name='Hon. Audit', position='Kagawad', order=1)
        OfficialCommitteeMembership.objects.create(official=off, tab=tab, position='Chairman')
        comm_logs = self.client.get('/api/admin/audit-logs/?model=OfficialCommitteeMembership')
        self.assertEqual(comm_logs.status_code, status.HTTP_200_OK)
        self.assertGreaterEqual(len(comm_logs.data.get('results', [])), 1)
