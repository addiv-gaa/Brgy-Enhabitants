import io
import json
import os
import re
import shutil
import tempfile
from datetime import date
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
            'contact_number': '09171234567',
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
                contact_number='09180000001',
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
        self.assertEqual(existing.contact_number, '09180000001')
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

    def test_ph_mobile_number_strict_validation_and_legacy_tolerance(self):
        # 1. Profile registration rejects short / non-09 / non-numeric mobile numbers
        self.client.force_authenticate(user=self.resident_user)
        for bad_phone in ('09171234', '9206896304', '08171234567', '0917123456a', ''):
            bad_resp = self.client.post(
                '/api/user/profile/',
                self._base_profile_payload(contact_number=bad_phone),
                format='multipart',
            )
            self.assertEqual(bad_resp.status_code, status.HTTP_400_BAD_REQUEST, msg=f"Expected 400 for {bad_phone!r}")

        # 2. Direct contact PATCH on verified resident enforces 11-digit 09XXXXXXXXX
        verified = Resident.objects.create(
            user=self.resident_user,
            first_name='Pedro',
            last_name='Penduko',
            birth_date=date(1992, 3, 10),
            purok='Alley 1',
            contact_number='09171234567',
            is_approved=True,
            is_validated=True,
            request_status='NONE',
        )
        short_patch = self.client.patch('/api/user/profile/', {'contact_number': '0917123'}, format='json')
        self.assertEqual(short_patch.status_code, status.HTTP_400_BAD_REQUEST)
        good_patch = self.client.patch('/api/user/profile/', {'contact_number': '09181234567'}, format='json')
        self.assertEqual(good_patch.status_code, status.HTTP_200_OK)
        verified.refresh_from_db()
        self.assertEqual(verified.contact_number, '09181234567')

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
        # Changing contact_number to another invalid phone fails with 400
        bad_staff_edit = self.client.patch(
            f'/api/residents/{legacy_res.id}/',
            {'contact_number': '091712'},
            format='json',
        )
        self.assertEqual(bad_staff_edit.status_code, status.HTTP_400_BAD_REQUEST)
        good_staff_edit = self.client.patch(
            f'/api/residents/{legacy_res.id}/',
            {'contact_number': '09179998888'},
            format='json',
        )
        self.assertEqual(good_staff_edit.status_code, status.HTTP_200_OK)

        # 4. Barangay Officials: empty allowed (optional), invalid rejected, 11-digit 09 accepted
        council_tab = OfficialTab.objects.create(name='Barangay Council', order=1)
        bad_off = self.client.post(
            '/api/barangay-officials/',
            {'tab': council_tab.id, 'name': 'Kagawad Test', 'position': 'Kagawad', 'contact_number': '0917123'},
            format='multipart',
        )
        self.assertEqual(bad_off.status_code, status.HTTP_400_BAD_REQUEST)
        blank_off = self.client.post(
            '/api/barangay-officials/',
            {'tab': council_tab.id, 'name': 'Kagawad Blank', 'position': 'Kagawad', 'contact_number': ''},
            format='multipart',
        )
        self.assertEqual(blank_off.status_code, status.HTTP_201_CREATED)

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
                'contact_number': '09171112233',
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
                'contact_number': '09171112233',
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
                'contact_number': '09172223344',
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
                'contact_number': '09172223344',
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
                'contact_number': '09172223344',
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

