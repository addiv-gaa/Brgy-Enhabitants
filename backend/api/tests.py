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
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import override_settings
from rest_framework import status
from rest_framework.test import APITestCase

from .models import Alley, BarangayOfficial, Household, OfficialTab, Resident, UserProfile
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


@override_settings(MEDIA_ROOT=TEST_MEDIA_ROOT)
class ResidentLifecycleAndDeduplicationTests(APITestCase):
    @classmethod
    def tearDownClass(cls):
        super().tearDownClass()
        shutil.rmtree(TEST_MEDIA_ROOT, ignore_errors=True)

    def setUp(self):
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
        # 1. Fresh account registration returns user_id
        self.client.force_authenticate(user=None)
        reg_resp = self.client.post(
            '/api/auth/register/',
            {'username': 'fresh_resident', 'email': 'fresh@test.local', 'password': 'Password123!'},
            format='json',
        )
        self.assertEqual(reg_resp.status_code, status.HTTP_200_OK)
        self.assertIn('user_id', reg_resp.data)

        # 2. Resend OTP works cleanly at /api/auth/resend-otp/
        resend_resp = self.client.post('/api/auth/resend-otp/', {'user_id': reg_resp.data['user_id']}, format='json')
        self.assertEqual(resend_resp.status_code, status.HTTP_200_OK)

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

        # 2. Resend sends a newer OTP email
        resend_resp = self.client.post('/api/auth/resend-otp/', {'user_id': reg_resp.data['user_id']}, format='json')
        self.assertEqual(resend_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(len(mail.outbox), 2)

        otp_match = re.search(r'Verification Code:\s*(\d{6})', mail.outbox[1].body)
        self.assertIsNotNone(otp_match)
        otp_code = otp_match.group(1)

        # 3. Verify succeeds with emailed OTP
        verify_resp = self.client.post(
            '/api/auth/verify-otp/',
            {'user_id': reg_resp.data['user_id'], 'otp': otp_code},
            format='json',
        )
        self.assertEqual(verify_resp.status_code, status.HTTP_200_OK)

        # 4. Forgot Password sends OTP email for active user
        forgot_resp = self.client.post('/api/auth/forgot-password/', {'email': 'mailtester@test.local'}, format='json')
        self.assertEqual(forgot_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(len(mail.outbox), 3)

        # 5. Simulated SMTP failure on new registration rolls back user creation and returns 503
        with patch('api.email_utils.EmailMultiAlternatives.send', side_effect=OSError('SMTP connection refused')):
            fail_resp = self.client.post(
                '/api/auth/register/',
                {'username': 'smtp_fail_user', 'email': 'smtpfail@test.local', 'password': 'Password123!'},
                format='json',
            )
            self.assertEqual(fail_resp.status_code, status.HTTP_503_SERVICE_UNAVAILABLE)
            self.assertFalse(User.objects.filter(username='smtp_fail_user').exists())

    def test_international_e164_phone_validation_and_legacy_tolerance(self):
        # 1. Profile registration rejects missing country code, +63 with leading 0, malformed, or blank phone
        self.client.force_authenticate(user=self.resident_user)
        for bad_phone in (
            '09171234567',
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

        # 2. Direct contact PATCH on verified resident enforces country code and accepts PH & international E.164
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
        no_cc_patch = self.client.patch('/api/user/profile/', {'contact_number': '09181234567'}, format='json')
        self.assertEqual(no_cc_patch.status_code, status.HTTP_400_BAD_REQUEST)
        good_ph_patch = self.client.patch('/api/user/profile/', {'contact_number': '+639181234567'}, format='json')
        self.assertEqual(good_ph_patch.status_code, status.HTTP_200_OK)
        verified.refresh_from_db()
        self.assertEqual(verified.contact_number, '+639181234567')

        good_intl_patch = self.client.patch('/api/user/profile/', {'contact_number': '+14155552671'}, format='json')
        self.assertEqual(good_intl_patch.status_code, status.HTTP_200_OK)
        verified.refresh_from_db()
        self.assertEqual(verified.contact_number, '+14155552671')

        # 3. Staff ResidentSerializer rejects edited bad phones, tolerates untouched legacy strings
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
        # Changing contact_number to another invalid phone without country code fails with 400
        bad_staff_edit = self.client.patch(
            f'/api/residents/{legacy_res.id}/',
            {'contact_number': '09179998888'},
            format='json',
        )
        self.assertEqual(bad_staff_edit.status_code, status.HTTP_400_BAD_REQUEST)
        good_staff_edit = self.client.patch(
            f'/api/residents/{legacy_res.id}/',
            {'contact_number': '+639179998888'},
            format='json',
        )
        self.assertEqual(good_staff_edit.status_code, status.HTTP_200_OK)

        # 4. Barangay Officials: empty allowed (optional), missing + rejected, E.164 accepted, untouched legacy tolerated
        council_tab = OfficialTab.objects.create(name='Barangay Council', order=1)
        bad_off = self.client.post(
            '/api/barangay-officials/',
            {'tab': council_tab.id, 'name': 'Kagawad Test', 'position': 'Kagawad', 'contact_number': '09171234567'},
            format='multipart',
        )
        self.assertEqual(bad_off.status_code, status.HTTP_400_BAD_REQUEST)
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
            contact_number='09171234567',
            order=2,
        )
        ok_off_patch = self.client.patch(
            f'/api/barangay-officials/{legacy_off.id}/',
            {'position': 'Barangay Kagawad', 'contact_number': '09171234567'},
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
        self.assertEqual(by_id[hh_two.id]['member_count'], 1)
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
            {'first_name': 'Child', 'last_name': 'Head', 'birth_date': '2018-02-02', 'relationship_to_head': 'Child', 'contact_number': '09171234567'},
        ):
            bad_resp = self.client.post('/api/user/profile/household-members/', bad_payload, format='multipart')
            self.assertEqual(bad_resp.status_code, status.HTTP_400_BAD_REQUEST, msg=f"Expected 400 for {bad_payload!r}")

        # 3. Valid dependent added without phone/ID, Unemployed clears occupation, inherits Head household + resolved Alley
        ok_resp = self.client.post(
            '/api/user/profile/household-members/',
            {
                'first_name': 'Ana',
                'last_name': 'Head',
                'birth_date': '2018-05-12',
                'sex': 'female',
                'relationship_to_head': 'child',
                'employment_status': 'Unemployed',
                'occupation': 'ShouldClear',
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
        self.assertEqual(ana_obj.occupation, '')
        self.assertEqual(ana_obj.email_address, '')
        self.assertEqual(ana_obj.request_status, 'PENDING_VALIDATION')
        self.assertEqual(ana_obj.approval_type, 'NEW')

        # Duplicate against approved member in household & pending member in household fail with RES-XXXXX
        dup_app = self.client.post(
            '/api/user/profile/household-members/',
            {'first_name': 'Maria', 'last_name': 'Spouse', 'birth_date': '1987-06-15', 'relationship_to_head': 'Spouse'},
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
            id_picture=make_test_image('census_secret.png'),
            is_approved=True,
            is_validated=True,
        )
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
            id_picture=make_test_image('import_row.png'),
            is_approved=False,
        )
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
            {'first_name': 'Miguel', 'last_name': 'HeadA', 'birth_date': '2004-07-04', 'relationship_to_head': 'Child'},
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


