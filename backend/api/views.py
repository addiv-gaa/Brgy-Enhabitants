from django.conf import settings
import hashlib
import json
import logging
import math
import re
import secrets
import time
import uuid
from itertools import chain
from operator import attrgetter
from django.http import HttpResponse, StreamingHttpResponse
from django.utils import timezone
from django.views.decorators.cache import never_cache
from django.core.mail import send_mail
from rest_framework import viewsets, status, filters
from rest_framework.decorators import action, api_view
from rest_framework.response import Response
import google.generativeai as genai
import openpyxl
from datetime import date
from rest_framework.exceptions import PermissionDenied
from rest_framework.pagination import PageNumberPagination
from rest_framework.filters import OrderingFilter
from rest_framework.generics import RetrieveUpdateAPIView
from rest_framework.exceptions import NotFound
from datetime import datetime, timedelta

from django.contrib.auth.hashers import check_password, make_password
from django.core.exceptions import ValidationError as DjangoValidationError
from django.core.validators import validate_email as django_validate_email
from rest_framework.permissions import IsAuthenticated, AllowAny, IsAuthenticatedOrReadOnly
from rest_framework.throttling import AnonRateThrottle, UserRateThrottle
from .permissions import IsAdminUser, IsInternalUser
from .validators import (
    apply_residency_promotion_if_eligible,
    archive_announcement_as_system,
    archive_due_announcements,
    build_announcements_ai_context,
    build_vulnerable_resident_q,
    compute_years_of_residency,
    extract_validation_error_message,
    find_duplicate_resident,
    format_household_id,
    format_user_attribution,
    get_custom_display_name,
    maybe_promote_migrant_type,
    natural_sort_key,
    normalize_employment_and_reason,
    normalize_whitespace,
    parse_household_id_query,
    parse_residency_start_date,
    parse_resident_id_query,
    promote_elapsed_migrants,
    resolve_user_display_name,
    sub_years,
    validate_age_constrained_resident_fields,
    validate_contact_number,
    validate_display_name,
    validate_password_not_username,
    validate_password_strength,
    validate_username,
)
from .resident_lifecycle import (
    approve_queue_resident,
    build_user_profile_payload,
    cancel_household_member_submission,
    cancel_or_dismiss_household_member_update,
    create_household_member_submission,
    deny_queue_resident,
    get_user_role,
    patch_verified_resident_profile,
    reset_or_cancel_profile_request,
    resubmit_household_member_submission,
    submit_resident_profile,
    update_approved_household_member,
    validate_queue_resident,
)
from rest_framework.views import APIView
from .serializers import CustomTokenObtainPairSerializer
from rest_framework_simplejwt.views import TokenObtainPairView
from rest_framework_simplejwt.tokens import RefreshToken
from rest_framework import permissions

from django.shortcuts import render
from django.contrib.auth.models import User
from django.db import close_old_connections, transaction
from django.db.models import Count, F, Q, Sum
from django_filters.rest_framework import CharFilter, DjangoFilterBackend, FilterSet
from rest_framework import generics

from .minor_adult_notifications import check_and_notify_unlinked_adult_members
from .demographics_analytics import (
    DASHBOARD_STATS_CACHE_KEY,
    get_cached_demographics_analytics,
    invalidate_demographics_ai_cache,
)
from .notification_service import (
    notify_announcement_cancelled,
    notify_announcement_created,
    notify_calendar_event_created,
    notify_captains_bulk_validation,
    register_user_waiter,
    unregister_user_waiter,
)
from . import email_utils
from .models import (
    RESIDENT_ALLEY_NAME,
    Alley,
    AiQueryStatistic,
    Announcement,
    AnnouncementCategory,
    ReadAnnouncement,
    DemographicSnapshot,
    Household,
    Notification,
    Resident,
    ResidentAttachment,
    Event,
    OfficialCommitteeMembership,
    OfficialDocument,
    UserProfile,
    PendingRegistration,
    EmailOTPChallenge,
    SessionLog,
    BarangaySettings,
    EmergencyContact,
    BarangayOfficial,
    OfficialTab,
    BarangayFAQ,
)

from .serializers import (
    AlleySerializer,
    UserSerializer, 
    AnnouncementSerializer, 
    NotificationSerializer,
    HouseholdSerializer,
    ResidentSerializer,
    EventSerializer,
    OfficialDocumentSerializer,
    ResidentProfileSerializer,
    BarangaySettingsSerializer,
    AiQueryStatisticSerializer,
    EmergencyContactSerializer, BarangayOfficialSerializer,
    OfficialTabSerializer,
    BarangayFAQSerializer,
)

logger = logging.getLogger(__name__)
genai.configure(api_key=settings.GOOGLE_API_KEY)


# ==========================================
# 1. THROTTLING CLASSES
# ==========================================
class AiChatThrottle(UserRateThrottle):
    scope = 'ai_chat'

class StaffAiThrottle(UserRateThrottle):
    scope = 'staff_ai'

class IncidentReportThrottle(UserRateThrottle):
    scope = 'incident_report'

class AuthRegisterThrottle(AnonRateThrottle):
    scope = 'auth_register'

class AuthOtpVerifyThrottle(AnonRateThrottle):
    scope = 'auth_otp_verify'

class AuthOtpResendThrottle(AnonRateThrottle):
    scope = 'auth_otp_resend'

class AuthForgotPasswordThrottle(AnonRateThrottle):
    scope = 'auth_forgot_password'

class AuthResetPasswordThrottle(AnonRateThrottle):
    scope = 'auth_reset_password'

class AccountSecurityThrottle(UserRateThrottle):
    scope = 'auth_account_security'


OTP_EXPIRY_MINUTES = 10
OTP_MAX_ATTEMPTS = 5
OTP_RESEND_COOLDOWN_SECONDS = 60
OTP_MAX_OVERLAPPING_CHALLENGES = 2


def _mask_email_address(email):
    """Returns a UI-safe masked representation of an email address."""
    clean = str(email or '').strip()
    if '@' not in clean:
        return clean
    local, domain = clean.split('@', 1)
    if len(local) <= 1:
        masked_local = '*'
    elif len(local) == 2:
        masked_local = f"{local[0]}*"
    else:
        masked_local = f"{local[0]}***{local[-1]}"
    return f"{masked_local}@{domain}"


def _generate_otp_code():
    """Generates a cryptographically random 6-digit OTP string."""
    return f"{100000 + secrets.randbelow(900000):06d}"


def _parse_challenge_uuid(raw_token):
    """Parses a challenge UUID string safely, returning None on invalid input."""
    if not raw_token:
        return None
    try:
        return uuid.UUID(str(raw_token).strip())
    except (ValueError, TypeError, AttributeError):
        return None


def _issue_and_send_otp_challenge(
    *,
    purpose,
    target_email,
    email_purpose=None,
    user=None,
    pending_registration=None,
    invalidate_existing=False,
    enforce_cooldown=False,
    cleanup_pending_on_failure=False,
):
    """
    Stages a hashed OTP challenge in DB using a short transaction, then sends the email
    outside transaction.atomic() so slow SMTP handshakes never hold database locks.
    Keeps up to OTP_MAX_OVERLAPPING_CHALLENGES active codes for late-arriving emails.
    Returns (challenge, retry_after_seconds).
    """
    now = timezone.now()
    clean_email = str(target_email or '').strip().lower()

    if enforce_cooldown:
        latest_sent = (
            EmailOTPChallenge.objects.filter(purpose=purpose, target_email=clean_email)
            .order_by('-created_at', '-id')
            .first()
        )
        if latest_sent is not None:
            elapsed = (now - latest_sent.created_at).total_seconds()
            if elapsed < OTP_RESEND_COOLDOWN_SECONDS:
                retry_after = max(1, math.ceil(OTP_RESEND_COOLDOWN_SECONDS - elapsed))
                return None, retry_after

    raw_otp = _generate_otp_code()
    expires_at = now + timedelta(minutes=OTP_EXPIRY_MINUTES)

    with transaction.atomic():
        active_qs = EmailOTPChallenge.objects.filter(
            purpose=purpose,
            target_email=clean_email,
            is_consumed=False,
            is_invalidated=False,
            expires_at__gt=now,
        ).order_by('-created_at', '-id')

        if invalidate_existing:
            active_qs.update(is_invalidated=True)
        else:
            keep_ids = list(active_qs.values_list('id', flat=True)[: max(0, OTP_MAX_OVERLAPPING_CHALLENGES - 1)])
            if keep_ids:
                active_qs.exclude(id__in=keep_ids).update(is_invalidated=True)
            else:
                active_qs.update(is_invalidated=True)

        challenge = EmailOTPChallenge.objects.create(
            purpose=purpose,
            target_email=clean_email,
            user=user,
            pending_registration=pending_registration,
            code_hash=make_password(raw_otp),
            attempts=0,
            expires_at=expires_at,
        )

    try:
        email_utils.send_otp_email(clean_email, raw_otp, purpose=email_purpose or purpose)
    except Exception:
        EmailOTPChallenge.objects.filter(pk=challenge.pk).delete()
        if cleanup_pending_on_failure and pending_registration is not None:
            if not EmailOTPChallenge.objects.filter(pending_registration=pending_registration).exists():
                PendingRegistration.objects.filter(pk=pending_registration.pk).delete()
        raise

    return challenge, 0


def _validate_otp_for_target(*, purpose, target_email, entered_otp):
    """
    Validates entered_otp against up to OTP_MAX_OVERLAPPING_CHALLENGES recent active challenges
    for (purpose, target_email). Tracks attempts on the newest active challenge and invalidates
    the active batch after OTP_MAX_ATTEMPTS failures. Does not consume on match so callers can
    validate dependent inputs before committing atomically.
    """
    now = timezone.now()
    clean_email = str(target_email or '').strip().lower()
    code = str(entered_otp or '').strip()

    with transaction.atomic():
        active_list = list(
            EmailOTPChallenge.objects.select_for_update()
            .filter(
                purpose=purpose,
                target_email=clean_email,
                is_consumed=False,
                is_invalidated=False,
                expires_at__gt=now,
            )
            .order_by('-created_at', '-id')[:OTP_MAX_OVERLAPPING_CHALLENGES]
        )
        if not active_list:
            return None, Response(
                {"error": "OTP has expired or is invalid. Please request a new one."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        latest = active_list[0]
        if latest.attempts >= OTP_MAX_ATTEMPTS:
            EmailOTPChallenge.objects.filter(id__in=[c.id for c in active_list]).update(is_invalidated=True)
            return None, Response(
                {"error": "Too many invalid attempts. Please request a new OTP."},
                status=status.HTTP_429_TOO_MANY_REQUESTS,
            )

        matched = next((c for c in active_list if code and check_password(code, c.code_hash)), None)
        if matched is None:
            latest.attempts += 1
            if latest.attempts >= OTP_MAX_ATTEMPTS:
                latest.is_invalidated = True
                latest.save(update_fields=['attempts', 'is_invalidated'])
                EmailOTPChallenge.objects.filter(id__in=[c.id for c in active_list]).update(is_invalidated=True)
                return None, Response(
                    {"error": "Too many failed attempts. This OTP has been invalidated. Please request a new OTP."},
                    status=status.HTTP_429_TOO_MANY_REQUESTS,
                )
            latest.save(update_fields=['attempts'])
            remaining = OTP_MAX_ATTEMPTS - latest.attempts
            return None, Response(
                {"error": f"Invalid OTP code. {remaining} attempt(s) remaining."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        return matched, None


# ==========================================
# 2. AUTHENTICATION & REGISTRATION
# ==========================================
class CustomTokenObtainPairView(TokenObtainPairView):
    serializer_class = CustomTokenObtainPairSerializer

    def post(self, request, *args, **kwargs):
        from django.core.cache import cache
        username = str(request.data.get('username') or '').strip()
        username_norm = username.lower()
        username_digest = hashlib.sha256(username_norm.encode('utf-8')).hexdigest()
        lock_key = f"login_lock_{username_digest}"
        attempt_key = f"login_attempts_{username_digest}"
        label = username or 'unknown'

        if cache.get(lock_key):
            failed_user = User.objects.filter(username__iexact=username).first() if username else None
            SessionLog.objects.create(
                user=failed_user,
                action=f"Login blocked (locked): {label}"[:50],
            )
            return Response(
                {"detail": "Account locked: 5 consecutive failed login attempts. Please try again after 15 minutes."},
                status=status.HTTP_429_TOO_MANY_REQUESTS
            )

        serializer = self.get_serializer(data=request.data)
        try:
            serializer.is_valid(raise_exception=True)
        except Exception:
            failed_user = User.objects.filter(username__iexact=username).first() if username else None
            attempts = cache.get(attempt_key, 0) + 1
            if attempts >= 5:
                cache.set(lock_key, True, timeout=15 * 60)
                cache.delete(attempt_key)
                SessionLog.objects.create(
                    user=failed_user,
                    action=f"Account locked (5 failed logins): {label}"[:50],
                )
                return Response(
                    {"detail": "Account locked: 5 consecutive failed login attempts. Locked for 15 minutes."},
                    status=status.HTTP_429_TOO_MANY_REQUESTS
                )
            cache.set(attempt_key, attempts, timeout=15 * 60)
            SessionLog.objects.create(
                user=failed_user,
                action=f"Failed login ({attempts}/5): {label}"[:50],
            )
            return Response(
                {"detail": "No active account found with the given credentials."},
                status=status.HTTP_401_UNAUTHORIZED
            )

        # Clear failed login counters on successful authentication
        cache.delete(lock_key)
        cache.delete(attempt_key)

        user = serializer.user
        access_token = serializer.validated_data.get('access')
        refresh_token = serializer.validated_data.get('refresh')

        response = Response()

        # Set access token as HttpOnly cookie
        response.set_cookie(
            key='access_token',
            value=access_token,
            httponly=True,
            secure=True,   # True in production (HTTPS), False in dev
            samesite='None',
            max_age=30 * 60,             # 30 minutes (matches SIMPLE_JWT setting)
            path='/',
        )

        # Set refresh token as HttpOnly cookie
        response.set_cookie(
            key='refresh_token',
            value=refresh_token,
            httponly=True,
            secure=True,
            samesite='None',
            max_age=24 * 60 * 60,        # 1 day (matches SIMPLE_JWT setting)
            path='/',
        )

        # Get user info to send in the response body
        try:
            role = user.otp_profile.role
            must_change_password = user.otp_profile.must_change_password
        except Exception:
            role = 'RESIDENT'
            must_change_password = False

        from django.middleware.csrf import get_token
        get_token(request)

        response.data = {
            'detail': 'Login successful',
            'access': str(access_token),
            'refresh': str(refresh_token),
            'user': {
                'username': user.username,
                'email': user.email or '',
                'first_name': user.first_name,
                'display_name': resolve_user_display_name(user),
                'custom_display_name': get_custom_display_name(user),
                'role': role,
                'must_change_password': must_change_password,
            }
        }
        response.status_code = 200

        SessionLog.objects.create(user=user, action="Logged In")

        return response


class CustomTokenRefreshView(APIView):
    """Reads refresh token from HttpOnly cookie or request body and returns new access token."""
    permission_classes = [AllowAny]

    def post(self, request, *args, **kwargs):
        refresh_token = request.COOKIES.get('refresh_token') or request.data.get('refresh')

        if not refresh_token:
            return Response({'error': 'No refresh token found.'}, status=status.HTTP_401_UNAUTHORIZED)

        try:
            refresh = RefreshToken(refresh_token)
            new_access_token = str(refresh.access_token)

            response = Response({
                'detail': 'Token refreshed successfully.',
                'access': new_access_token
            })
            response.set_cookie(
                key='access_token',
                value=new_access_token,
                httponly=True,
                secure=True,
                samesite='None',
                max_age=30 * 60,
                path='/',
            )
            return response
        except Exception:
            response = Response({'error': 'Invalid or expired refresh token.'}, status=status.HTTP_401_UNAUTHORIZED)
            response.delete_cookie('access_token', path='/', samesite='None')
            response.delete_cookie('refresh_token', path='/', samesite='None')
            return response



class ForgotPasswordView(APIView):
    """Sends hashed password-reset OTP without leaking user existence (F-014, F-026)."""
    permission_classes = [AllowAny]
    throttle_classes = [AuthForgotPasswordThrottle]

    def post(self, request):
        from django.core.cache import cache

        email = str(request.data.get('email') or '').strip().lower()
        if not email:
            return Response({"error": "Email is required."}, status=status.HTTP_400_BAD_REQUEST)

        try:
            django_validate_email(email)
        except DjangoValidationError:
            return Response({"error": "Please enter a valid email address."}, status=status.HTTP_400_BAD_REQUEST)

        email_digest = hashlib.sha256(email.encode('utf-8')).hexdigest()
        cd_key = f"forgot_otp_cd_{email_digest}"
        now_ts = timezone.now().timestamp()
        last_ts = cache.get(cd_key)
        if last_ts is not None:
            elapsed = now_ts - float(last_ts)
            if elapsed < OTP_RESEND_COOLDOWN_SECONDS:
                retry_after = max(1, math.ceil(OTP_RESEND_COOLDOWN_SECONDS - elapsed))
                return Response(
                    {
                        "error": f"Please wait {retry_after} seconds before requesting another reset code.",
                        "retry_after": retry_after,
                    },
                    status=status.HTTP_429_TOO_MANY_REQUESTS,
                )

        user = User.objects.filter(email__iexact=email, is_active=True).first()
        if not user:
            time.sleep(0.4)  # Normalize timing to prevent account enumeration
            cache.set(cd_key, now_ts, timeout=OTP_RESEND_COOLDOWN_SECONDS)
            return Response({
                "message": "If an account exists with this email, an OTP has been sent.",
                "resend_after": OTP_RESEND_COOLDOWN_SECONDS,
            }, status=status.HTTP_200_OK)

        try:
            _issue_and_send_otp_challenge(
                purpose='password_reset',
                target_email=user.email,
                email_purpose='password_reset',
                user=user,
                enforce_cooldown=False,
            )
            cache.set(cd_key, now_ts, timeout=OTP_RESEND_COOLDOWN_SECONDS)
        except Exception:
            logger.exception("Failed to send password reset OTP email to %s", user.email)

        return Response({
            "message": "If an account exists with this email, an OTP has been sent.",
            "resend_after": OTP_RESEND_COOLDOWN_SECONDS,
        }, status=status.HTTP_200_OK)


class ResetPasswordView(APIView):
    """Verifies scoped OTP challenge and resets password without enumeration (F-014)."""
    permission_classes = [AllowAny]
    throttle_classes = [AuthResetPasswordThrottle]

    def post(self, request):
        email = str(request.data.get('email') or '').strip().lower()
        otp = str(request.data.get('otp') or '').strip()
        new_password = request.data.get('new_password')

        if not email or not otp or not new_password:
            return Response({"error": "Missing required fields."}, status=status.HTTP_400_BAD_REQUEST)

        try:
            django_validate_email(email)
        except DjangoValidationError:
            return Response({"error": "Please enter a valid email address."}, status=status.HTTP_400_BAD_REQUEST)

        user = User.objects.filter(email__iexact=email, is_active=True).first()
        if not user:
            return Response(
                {"error": "OTP has expired or is invalid. Please request a new one."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        matched, err_resp = _validate_otp_for_target(
            purpose='password_reset',
            target_email=user.email.lower(),
            entered_otp=otp,
        )
        if err_resp is not None:
            return err_resp

        from rest_framework import serializers as drf_serializers
        try:
            validate_password_strength(new_password, username=user.username)
        except drf_serializers.ValidationError as exc:
            return Response({"error": extract_validation_error_message(exc)}, status=status.HTTP_400_BAD_REQUEST)

        with transaction.atomic():
            locked_challenge = (
                EmailOTPChallenge.objects.select_for_update()
                .filter(
                    pk=matched.pk,
                    is_consumed=False,
                    is_invalidated=False,
                    expires_at__gt=timezone.now(),
                )
                .first()
            )
            if locked_challenge is None:
                return Response(
                    {"error": "This verification code has already been used or expired. Please request a new one."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            EmailOTPChallenge.objects.filter(
                purpose='password_reset',
                target_email=user.email.lower(),
                is_consumed=False,
            ).update(is_consumed=True)

            user.set_password(new_password)
            user.save()

            profile = getattr(user, 'otp_profile', None)
            if profile is not None:
                profile.must_change_password = False
                profile.save()

            SessionLog.objects.create(user=user, action="Password Reset")

        return Response({"message": "Password reset successfully.", "username": user.username}, status=status.HTTP_200_OK)


class ChangeTemporaryPasswordView(APIView):
    """Enforces first-login mandatory password change for staff accounts."""
    permission_classes = [IsAuthenticated]
    throttle_classes = [AccountSecurityThrottle]

    def post(self, request):
        new_password = request.data.get('new_password')
        confirm_password = request.data.get('confirm_password')

        if not new_password:
            return Response({"error": "New password is required."}, status=status.HTTP_400_BAD_REQUEST)

        if confirm_password is not None and new_password != confirm_password:
            return Response({"error": "Passwords do not match."}, status=status.HTTP_400_BAD_REQUEST)

        user = request.user
        from rest_framework import serializers as drf_serializers
        try:
            validate_password_strength(new_password, username=user.username)
        except drf_serializers.ValidationError as exc:
            return Response({"error": extract_validation_error_message(exc)}, status=status.HTTP_400_BAD_REQUEST)

        user.set_password(new_password)
        user.save()

        if hasattr(user, 'otp_profile'):
            profile = user.otp_profile
            profile.must_change_password = False
            profile.save()

        SessionLog.objects.create(user=user, action="Changed Temporary Password")

        return Response({"message": "Password changed successfully.", "must_change_password": False}, status=status.HTTP_200_OK)


class ChangePasswordView(APIView):
    """Allows an authenticated user to change their own password after verifying the current one."""
    permission_classes = [IsAuthenticated]
    throttle_classes = [AccountSecurityThrottle]

    def post(self, request):
        current_password = request.data.get('current_password') or ''
        new_password = request.data.get('new_password') or ''
        confirm_password = request.data.get('confirm_password')

        if not current_password or not new_password:
            return Response(
                {"error": "Current password and new password are required."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        if not request.user.check_password(current_password):
            return Response({"error": "Current password is incorrect."}, status=status.HTTP_400_BAD_REQUEST)

        if confirm_password is not None and new_password != confirm_password:
            return Response({"error": "New passwords do not match."}, status=status.HTTP_400_BAD_REQUEST)

        if current_password == new_password:
            return Response(
                {"error": "New password must be different from your current password."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        from rest_framework import serializers as drf_serializers
        try:
            validate_password_strength(new_password, username=request.user.username)
        except drf_serializers.ValidationError as exc:
            return Response({"error": extract_validation_error_message(exc)}, status=status.HTTP_400_BAD_REQUEST)

        request.user.set_password(new_password)
        request.user.save()

        profile = getattr(request.user, 'otp_profile', None)
        if profile is not None and profile.must_change_password:
            profile.must_change_password = False
            profile.save(update_fields=['must_change_password'])

        SessionLog.objects.create(user=request.user, action="Changed Account Password")

        return Response({"message": "Password updated successfully."}, status=status.HTTP_200_OK)


class ChangeEmailRequestView(APIView):
    """Starts an OTP challenge sent to the user's proposed new login email address."""
    permission_classes = [IsAuthenticated]
    throttle_classes = [AccountSecurityThrottle]

    def post(self, request):
        current_password = request.data.get('current_password') or ''
        new_email = str(request.data.get('new_email') or '').strip().lower()

        if not current_password or not new_email:
            return Response(
                {"error": "Current password and new email address are required."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        if not request.user.check_password(current_password):
            return Response({"error": "Current password is incorrect."}, status=status.HTTP_400_BAD_REQUEST)

        try:
            django_validate_email(new_email)
        except DjangoValidationError:
            return Response({"error": "Please enter a valid email address."}, status=status.HTTP_400_BAD_REQUEST)

        current_email = (request.user.email or '').strip().lower()
        if new_email == current_email:
            return Response(
                {"error": "Please enter a different email address from your current login email."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        now = timezone.now()
        if (
            User.objects.filter(email__iexact=new_email).exclude(pk=request.user.pk).exists()
            or PendingRegistration.objects.filter(email__iexact=new_email, expires_at__gt=now).exists()
        ):
            return Response(
                {"error": "This email address is already associated with another account."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        try:
            challenge, retry_after = _issue_and_send_otp_challenge(
                purpose='email_change',
                target_email=new_email,
                email_purpose='email_change',
                user=request.user,
                enforce_cooldown=True,
            )
        except Exception:
            logger.exception("Failed to send login email change OTP to %s", new_email)
            return Response(
                {"error": "Unable to send the verification email right now. Please try again shortly."},
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )

        if retry_after:
            return Response(
                {
                    "error": f"Please wait {retry_after} seconds before requesting another verification code.",
                    "retry_after": retry_after,
                },
                status=status.HTTP_429_TOO_MANY_REQUESTS,
            )

        return Response(
            {
                "message": "Verification code sent to your new email address.",
                "challenge_token": str(challenge.challenge_id),
                "masked_email": _mask_email_address(new_email),
                "resend_after": OTP_RESEND_COOLDOWN_SECONDS,
            },
            status=status.HTTP_200_OK,
        )


class ChangeEmailConfirmView(APIView):
    """Confirms the new login email OTP challenge and updates User.email atomically."""
    permission_classes = [IsAuthenticated]
    throttle_classes = [AccountSecurityThrottle]

    def post(self, request):
        challenge_uuid = _parse_challenge_uuid(request.data.get('challenge_token'))
        entered_otp = str(request.data.get('otp') or '').strip()

        if not challenge_uuid or not entered_otp:
            return Response(
                {"error": "Verification token and 6-digit OTP code are required."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        challenge = EmailOTPChallenge.objects.filter(
            challenge_id=challenge_uuid,
            purpose='email_change',
            user=request.user,
        ).first()
        if challenge is None:
            return Response(
                {"error": "Email verification session not found or expired. Please request a new code."},
                status=status.HTTP_404_NOT_FOUND,
            )

        matched, err_resp = _validate_otp_for_target(
            purpose='email_change',
            target_email=challenge.target_email.lower(),
            entered_otp=entered_otp,
        )
        if err_resp is not None:
            return err_resp

        with transaction.atomic():
            locked = (
                EmailOTPChallenge.objects.select_for_update()
                .filter(
                    pk=matched.pk,
                    user=request.user,
                    is_consumed=False,
                    is_invalidated=False,
                    expires_at__gt=timezone.now(),
                )
                .first()
            )
            if locked is None:
                return Response(
                    {"error": "This verification code has already been used or expired."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            target_email = locked.target_email.lower()
            if User.objects.filter(email__iexact=target_email).exclude(pk=request.user.pk).exists():
                return Response(
                    {"error": "This email address was claimed by another account."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            request.user.email = target_email
            request.user.save(update_fields=['email'])

            EmailOTPChallenge.objects.filter(
                purpose='email_change',
                user=request.user,
                is_consumed=False,
            ).update(is_consumed=True)

            SessionLog.objects.create(user=request.user, action="Updated Login Email")

        return Response(
            {"message": "Login email updated successfully.", "email": request.user.email},
            status=status.HTTP_200_OK,
        )


class LogoutView(APIView):
    """Clears the HttpOnly auth cookies and blacklists the refresh token (F-013)."""
    permission_classes = [AllowAny]

    def post(self, request, *args, **kwargs):
        if request.user and request.user.is_authenticated:
            from django.core.cache import cache
            cache_key = f"recent_logout_{request.user.id}"
            if not cache.get(cache_key):
                cache.set(cache_key, True, timeout=3)
                from .models import SessionLog
                SessionLog.objects.create(user=request.user, action='Logged Out')

        # Server-side token blacklist
        refresh_token = request.COOKIES.get('refresh_token') or request.data.get('refresh')
        if refresh_token:
            try:
                from rest_framework_simplejwt.tokens import RefreshToken
                token = RefreshToken(refresh_token)
                token.blacklist()
            except Exception:
                pass

        response = Response({'detail': 'Logged out successfully.'})
        response.delete_cookie('access_token', path='/', samesite='None')
        response.delete_cookie('refresh_token', path='/', samesite='None')
        return response


class GetCSRFTokenView(APIView):
    """Returns CSRF token and sets csrftoken cookie for SPA clients (F-013)."""
    permission_classes = [AllowAny]

    def get(self, request):
        from django.middleware.csrf import get_token
        token = get_token(request)
        return Response({'csrfToken': token})


class CurrentUserView(APIView):
    """Returns or updates the currently authenticated user's info and ensures CSRF cookie (F-013)."""
    permission_classes = [IsAuthenticated]

    def _build_me_payload(self, user):
        try:
            role = user.otp_profile.role
            must_change_password = user.otp_profile.must_change_password
        except Exception:
            role = 'RESIDENT'
            must_change_password = False

        return {
            'username': user.username,
            'email': user.email or '',
            'first_name': user.first_name,
            'display_name': resolve_user_display_name(user),
            'custom_display_name': get_custom_display_name(user),
            'role': role,
            'must_change_password': must_change_password,
        }

    def get(self, request):
        from django.middleware.csrf import get_token
        get_token(request)
        return Response(self._build_me_payload(request.user))

    def patch(self, request):
        if 'display_name' not in request.data:
            return Response(
                {'display_name': 'Display name is required.'},
                status=status.HTTP_400_BAD_REQUEST,
            )

        from rest_framework import serializers as drf_serializers
        try:
            clean_dn = validate_display_name(
                request.data.get('display_name'),
                role=get_user_role(request.user),
            )
        except drf_serializers.ValidationError as exc:
            return Response(
                {'display_name': extract_validation_error_message(exc)},
                status=status.HTTP_400_BAD_REQUEST,
            )

        profile, _ = UserProfile.objects.get_or_create(user=request.user)
        profile.display_name = clean_dn
        profile._change_reason = "Updated account display name"
        profile.save()
        request.user.otp_profile = profile

        return Response(self._build_me_payload(request.user), status=status.HTTP_200_OK)

class CreateUserView(APIView):
    """Legacy unverified signup endpoint disabled; all signups require email OTP."""
    permission_classes = [AllowAny]

    def post(self, request, *args, **kwargs):
        return Response(
            {"error": "Direct unverified registration is disabled. Please register via /api/auth/register/ and verify your email."},
            status=status.HTTP_410_GONE,
        )


class RegisterWithEmailView(APIView):
    """Stages unverified resident signups outside auth_user and sends scoped OTP (F-014, F-026)."""
    permission_classes = [AllowAny]
    throttle_classes = [AuthRegisterThrottle]

    def post(self, request):
        raw_username = request.data.get('username')
        email = str(request.data.get('email') or '').strip().lower()
        password = request.data.get('password')
        raw_display_name = request.data.get('display_name')

        if not str(raw_username or '').strip() or not email or not password:
            return Response({"error": "All fields are required."}, status=status.HTTP_400_BAD_REQUEST)

        try:
            django_validate_email(email)
        except DjangoValidationError:
            return Response({"error": "Please enter a valid email address."}, status=status.HTTP_400_BAD_REQUEST)

        from rest_framework import serializers as drf_serializers
        try:
            username = validate_username(raw_username, allow_reserved=False, check_unique=False)
            display_name = validate_display_name(raw_display_name, role='RESIDENT')
            validate_password_strength(password, username=username)
        except drf_serializers.ValidationError as exc:
            return Response({"error": extract_validation_error_message(exc)}, status=status.HTTP_400_BAD_REQUEST)

        now = timezone.now()
        PendingRegistration.objects.filter(expires_at__lte=now).delete()

        # Never modify or overwrite existing auth_user rows (neither active nor deactivated accounts).
        if User.objects.filter(email__iexact=email).exists():
            time.sleep(0.4)  # Normalize timing to mitigate account enumeration
            return Response({
                "message": "If this email is not yet registered, a verification code has been sent. Please check your email."
            }, status=status.HTTP_200_OK)

        try:
            username = validate_username(username, allow_reserved=False, check_unique=True)
        except drf_serializers.ValidationError as exc:
            return Response({"error": extract_validation_error_message(exc)}, status=status.HTTP_400_BAD_REQUEST)

        if PendingRegistration.objects.filter(username__iexact=username, expires_at__gt=now).exclude(email__iexact=email).exists():
            return Response(
                {"error": "This username is already taken. Please choose another."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        credentials_changed = False
        pending_expires = now + timedelta(minutes=60)
        with transaction.atomic():
            existing_pending = PendingRegistration.objects.select_for_update().filter(email__iexact=email).first()
            is_new_pending = existing_pending is None
            if existing_pending is not None:
                credentials_changed = (
                    existing_pending.username != username
                    or existing_pending.display_name != display_name
                    or not check_password(str(password), existing_pending.password_hash)
                )
                existing_pending.username = username
                existing_pending.display_name = display_name
                existing_pending.password_hash = make_password(str(password))
                existing_pending.expires_at = pending_expires
                if credentials_changed:
                    existing_pending.token = uuid.uuid4()
                existing_pending.save()
                pending_reg = existing_pending
            else:
                pending_reg = PendingRegistration.objects.create(
                    email=email,
                    username=username,
                    display_name=display_name,
                    password_hash=make_password(str(password)),
                    expires_at=pending_expires,
                )

        try:
            challenge, retry_after = _issue_and_send_otp_challenge(
                purpose='registration',
                target_email=email,
                email_purpose='registration',
                pending_registration=pending_reg,
                invalidate_existing=credentials_changed,
                enforce_cooldown=(not is_new_pending and not credentials_changed),
                cleanup_pending_on_failure=is_new_pending,
            )
        except Exception:
            logger.exception("Failed to send verification OTP email to %s", email)
            return Response(
                {"error": "Unable to send the verification email right now. Please verify your email address or mail server configuration and try again."},
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )

        if retry_after:
            return Response(
                {
                    "error": f"Please wait {retry_after} seconds before requesting another verification code.",
                    "retry_after": retry_after,
                },
                status=status.HTTP_429_TOO_MANY_REQUESTS,
            )

        return Response({
            "message": "Verification code sent. Please check your email.",
            "challenge_token": str(challenge.challenge_id),
            "masked_email": _mask_email_address(email),
            "resend_after": OTP_RESEND_COOLDOWN_SECONDS,
        }, status=status.HTTP_200_OK)


class VerifyEmailOTPView(APIView):
    """Verifies opaque OTP challenge token and promotes PendingRegistration into User."""
    permission_classes = [AllowAny]
    throttle_classes = [AuthOtpVerifyThrottle]

    def post(self, request):
        challenge_uuid = _parse_challenge_uuid(request.data.get('challenge_token'))
        entered_otp = str(request.data.get('otp') or '').strip()

        if not challenge_uuid or not entered_otp:
            return Response(
                {"error": "Verification token and 6-digit OTP code are required."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        challenge = (
            EmailOTPChallenge.objects.select_related('pending_registration')
            .filter(challenge_id=challenge_uuid, purpose='registration')
            .first()
        )
        if challenge is None or challenge.pending_registration is None:
            return Response(
                {"error": "Verification session not found or expired. Please register again."},
                status=status.HTTP_404_NOT_FOUND,
            )

        pending_reg = challenge.pending_registration
        now = timezone.now()
        if pending_reg.expires_at <= now:
            pending_reg.delete()
            return Response(
                {"error": "This registration session has expired. Please register again."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        matched, err_resp = _validate_otp_for_target(
            purpose='registration',
            target_email=pending_reg.email.lower(),
            entered_otp=entered_otp,
        )
        if err_resp is not None:
            return err_resp

        with transaction.atomic():
            locked_pending = PendingRegistration.objects.select_for_update().filter(pk=pending_reg.pk).first()
            if locked_pending is None:
                return Response(
                    {"error": "Account has already been verified. You can log in now."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            locked_challenge = (
                EmailOTPChallenge.objects.select_for_update()
                .filter(
                    pk=matched.pk,
                    pending_registration=locked_pending,
                    is_consumed=False,
                    is_invalidated=False,
                    expires_at__gt=timezone.now(),
                )
                .first()
            )
            if locked_challenge is None:
                return Response(
                    {"error": "This verification code has expired or been replaced. Please use your newest email code."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            if User.objects.filter(Q(email__iexact=locked_pending.email) | Q(username__iexact=locked_pending.username)).exists():
                locked_pending.delete()
                return Response(
                    {"error": "This username or email address has already been registered."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            user = User(
                username=locked_pending.username,
                email=locked_pending.email,
                password=locked_pending.password_hash,
                is_active=True,
            )
            user.save()
            UserProfile.objects.create(
                user=user,
                display_name=locked_pending.display_name,
            )

            EmailOTPChallenge.objects.filter(
                purpose='registration',
                target_email=locked_pending.email.lower(),
                is_consumed=False,
            ).update(is_consumed=True)
            locked_pending.delete()

            SessionLog.objects.create(user=user, action="Registered & Verified Account")

        return Response({"message": "Email successfully verified! You can now log in."}, status=status.HTTP_200_OK)


class ResendOTPView(APIView):
    """Resends a scoped OTP challenge with backend 60s cooldown and overlapping challenge support."""
    permission_classes = [AllowAny]
    throttle_classes = [AuthOtpResendThrottle]

    def post(self, request):
        challenge_uuid = _parse_challenge_uuid(request.data.get('challenge_token'))
        if not challenge_uuid:
            return Response({"error": "Verification token is required."}, status=status.HTTP_400_BAD_REQUEST)

        challenge = (
            EmailOTPChallenge.objects.select_related('pending_registration', 'user')
            .filter(challenge_id=challenge_uuid)
            .first()
        )
        if challenge is None:
            return Response({"error": "Verification session not found or expired."}, status=status.HTTP_404_NOT_FOUND)

        if challenge.purpose == 'registration':
            pending_reg = challenge.pending_registration
            if pending_reg is None or pending_reg.expires_at <= timezone.now():
                return Response(
                    {"error": "This registration session has expired. Please register again."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if User.objects.filter(email__iexact=pending_reg.email).exists():
                return Response({"error": "Account is already verified."}, status=status.HTTP_400_BAD_REQUEST)
            send_kwargs = {
                'purpose': 'registration',
                'target_email': pending_reg.email,
                'email_purpose': 'resend',
                'pending_registration': pending_reg,
            }
        elif challenge.purpose == 'email_change':
            if not request.user or not request.user.is_authenticated or challenge.user_id != request.user.id:
                return Response(
                    {"error": "Authentication is required to resend a login email verification code."},
                    status=status.HTTP_401_UNAUTHORIZED,
                )
            if User.objects.filter(email__iexact=challenge.target_email).exclude(pk=request.user.pk).exists():
                return Response(
                    {"error": "This email address is already associated with another account."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            send_kwargs = {
                'purpose': 'email_change',
                'target_email': challenge.target_email,
                'email_purpose': 'email_change',
                'user': request.user,
            }
        else:
            return Response({"error": "Unsupported verification session."}, status=status.HTTP_400_BAD_REQUEST)

        try:
            new_challenge, retry_after = _issue_and_send_otp_challenge(
                enforce_cooldown=True,
                **send_kwargs,
            )
        except Exception:
            logger.exception("Failed to resend verification OTP email to %s", challenge.target_email)
            return Response(
                {"error": "Unable to resend verification email right now. Please try again shortly."},
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )

        if retry_after:
            return Response(
                {
                    "error": f"Please wait {retry_after} seconds before requesting a new code.",
                    "retry_after": retry_after,
                },
                status=status.HTTP_429_TOO_MANY_REQUESTS,
            )

        return Response(
            {
                "message": "A new OTP has been sent.",
                "challenge_token": str(new_challenge.challenge_id),
                "masked_email": _mask_email_address(new_challenge.target_email),
                "resend_after": OTP_RESEND_COOLDOWN_SECONDS,
            },
            status=status.HTTP_200_OK,
        )


# ==========================================
# 3. RESIDENT IDENTITY & PROFILES
# ==========================================
def _collect_uploaded_id_files(request):
    collected = []
    seen = set()
    for key in ('id_documents', 'id_picture'):
        for f in request.FILES.getlist(key):
            if id(f) not in seen:
                seen.add(id(f))
                collected.append(f)
    return collected


class UserProfileView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        promote_elapsed_migrants()
        check_and_notify_unlinked_adult_members(target_head_user=request.user)
        return Response(build_user_profile_payload(request.user), status=status.HTTP_200_OK)

    def post(self, request):
        from rest_framework import serializers as drf_serializers
        try:
            payload = submit_resident_profile(
                user=request.user,
                data=request.data,
                uploaded_files=_collect_uploaded_id_files(request),
            )
            return Response(payload, status=status.HTTP_201_CREATED)
        except drf_serializers.ValidationError as exc:
            return Response(exc.detail, status=status.HTTP_400_BAD_REQUEST)

    def patch(self, request):
        from rest_framework import serializers as drf_serializers
        try:
            payload = patch_verified_resident_profile(
                user=request.user,
                data=request.data,
                uploaded_files=_collect_uploaded_id_files(request),
            )
            return Response(payload, status=status.HTTP_200_OK)
        except drf_serializers.ValidationError as exc:
            return Response(exc.detail, status=status.HTTP_400_BAD_REQUEST)

    def delete(self, request):
        from rest_framework import serializers as drf_serializers
        try:
            payload = reset_or_cancel_profile_request(request.user)
            return Response(payload, status=status.HTTP_200_OK)
        except drf_serializers.ValidationError as exc:
            return Response(exc.detail, status=status.HTTP_400_BAD_REQUEST)


class UserHouseholdMembersView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request):
        from rest_framework import serializers as drf_serializers
        try:
            payload = create_household_member_submission(
                user=request.user,
                data=request.data,
                uploaded_files=_collect_uploaded_id_files(request),
            )
            return Response(payload, status=status.HTTP_201_CREATED)
        except drf_serializers.ValidationError as exc:
            return Response(exc.detail, status=status.HTTP_400_BAD_REQUEST)


class UserHouseholdMemberDetailView(APIView):
    permission_classes = [IsAuthenticated]

    def patch(self, request, member_id):
        from rest_framework import serializers as drf_serializers
        try:
            is_approved_target = Resident.objects.filter(pk=member_id, is_approved=True).exists()
            if is_approved_target:
                payload = update_approved_household_member(
                    user=request.user,
                    member_id=member_id,
                    data=request.data,
                    uploaded_files=_collect_uploaded_id_files(request),
                )
            else:
                payload = resubmit_household_member_submission(
                    user=request.user,
                    member_id=member_id,
                    data=request.data,
                    uploaded_files=_collect_uploaded_id_files(request),
                )
            return Response(payload, status=status.HTTP_200_OK)
        except drf_serializers.ValidationError as exc:
            return Response(exc.detail, status=status.HTTP_400_BAD_REQUEST)

    def delete(self, request, member_id):
        from rest_framework import serializers as drf_serializers
        try:
            is_approved_target = Resident.objects.filter(pk=member_id, is_approved=True).exists()
            if is_approved_target:
                payload = cancel_or_dismiss_household_member_update(
                    user=request.user,
                    member_id=member_id,
                )
            else:
                payload = cancel_household_member_submission(
                    user=request.user,
                    member_id=member_id,
                )
            return Response(payload, status=status.HTTP_200_OK)
        except drf_serializers.ValidationError as exc:
            return Response(exc.detail, status=status.HTTP_400_BAD_REQUEST)


class HouseholdFilter(FilterSet):
    purok = CharFilter(field_name='alley__name')

    class Meta:
        model = Household
        fields = ['housing_status', 'dwelling_type']


class HouseholdViewSet(viewsets.ModelViewSet):
    permission_classes = [IsInternalUser]
    queryset = Household.objects.select_related('alley').prefetch_related('residents').all()
    serializer_class = HouseholdSerializer
    filter_backends = [filters.SearchFilter, DjangoFilterBackend]
    search_fields = ['address', 'alley__name', 'residents__first_name', 'residents__last_name']
    filterset_class = HouseholdFilter

    def filter_queryset(self, queryset):
        return super().filter_queryset(queryset).distinct()


class ResidentPagination(PageNumberPagination):
    page_size = 50
    page_size_query_param = 'page_size'

    def paginate_queryset(self, queryset, request, view=None):
        if request.query_params.get('paginate', '').lower() in ['false', '0', 'no']:
            return None
        return super().paginate_queryset(queryset, request, view)


def _can_query_sensitive_resident_fields(request, view=None):
    """
    Returns True when caller may search, filter, or sort on the 4 sensitive PII groups:
    - superuser or ADMIN
    - CAPTAIN inspecting Approval Queue (?queue=approval), excluding export_excel
      because Excel exports filter approved rows only.
    """
    user = getattr(request, 'user', None)
    if not user or not user.is_authenticated:
        return False
    if user.is_superuser:
        return True
    role = get_user_role(user)
    if role == 'ADMIN':
        return True
    if role == 'CAPTAIN':
        if getattr(view, 'action', None) == 'export_excel':
            return False
        params = getattr(request, 'query_params', getattr(request, 'GET', {}))
        return str(params.get('queue', '')).strip().lower() == 'approval'
    return False


class RoleAwareOrderingFilter(OrderingFilter):
    """Strips birth_date ordering for non-Admin callers outside Captain's Approval Queue."""

    def get_ordering(self, request, queryset, view):
        ordering = [
            field.replace('purok', 'alley_name') for field in super().get_ordering(request, queryset, view) or []
        ]
        if not ordering or _can_query_sensitive_resident_fields(request, view):
            return ordering
        return [field for field in ordering if field.lstrip('-') != 'birth_date'] or list(
            getattr(view, 'ordering', ['-id'])
        )


class ResidentSearchFilter(filters.SearchFilter):
    """
    Role-scoped multi-field search supporting Resident/Household IDs, non-PII profile/
    location/socioeconomic fields, welfare keyword phrases/tokens, and role-gated PII fields
    (blocked for non-Admin except Captain's Approval Queue list/retrieve).
    """

    DATE_FORMATS = (
        '%Y-%m-%d', '%m/%d/%Y', '%d/%m/%Y', '%m-%d-%Y', '%d-%m-%Y',
        '%B %d, %Y', '%b %d, %Y', '%B %d %Y', '%b %d %Y',
        '%d %B %Y', '%d %b %Y',
    )
    NAMED_DATE_REGEX = re.compile(
        r'\b(?:'
        r'(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|'
        r'Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)'
        r'\s+\d{1,2},?\s+\d{4}'
        r'|'
        r'\d{1,2}\s+'
        r'(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|'
        r'Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)'
        r'\s+\d{4}'
        r')\b',
        re.IGNORECASE,
    )
    PUBLIC_TEXT_FIELDS = (
        'first_name',
        'middle_name',
        'last_name',
        'suffix',
        'alley_name',
        'household__address',
        'household_notes',
        'relationship_to_head',
        'occupation',
        'highest_education',
        'employment_status',
        'not_in_labor_force_reason',
        'civil_status',
        'citizenship',
        'user__username',
        'user__otp_profile__display_name',
        'user__first_name',
        'user__last_name',
        'pending_user__username',
        'pending_user__otp_profile__display_name',
        'pending_user__first_name',
        'pending_user__last_name',
        'submitted_by__username',
        'submitted_by__otp_profile__display_name',
        'submitted_by__first_name',
        'submitted_by__last_name',
        'update_requested_by__username',
        'update_requested_by__otp_profile__display_name',
        'update_requested_by__first_name',
        'update_requested_by__last_name',
    )
    PII_TEXT_FIELDS = (
        'birth_place',
        'contact_number',
        'email_address',
        'mothers_first_name',
        'mothers_middle_name',
        'mothers_last_name',
    )
    EXACT_PHRASE_MAP = (
        ('not in labor force', {'employment_status__iexact': 'Not in Labor Force'}),
        ('registered voter', {'is_registered_voter': True}),
        ('indigenous person', {'is_indigenous': True}),
        ('senior citizen', {'is_senior_citizen': True}),
        ('out of school', {'is_out_of_school': True}),
        ('solo parent', {'is_solo_parent': True}),
        ('non migrant', {'inhabitant_type__iexact': 'NON-MIGRANT'}),
    )
    WELFARE_TOKEN_MAP = {
        'pwd': 'is_pwd',
        '4ps': 'is_4ps_beneficiary',
        '4p': 'is_4ps_beneficiary',
        'ofw': 'is_ofw',
        'senior': 'is_senior_citizen',
        'solo': 'is_solo_parent',
        'indigenous': 'is_indigenous',
        'osy': 'is_out_of_school',
        'osc': 'is_out_of_school',
        'voter': 'is_registered_voter',
    }

    @classmethod
    def _parse_date_candidates(cls, raw_text):
        cleaned = normalize_whitespace(raw_text)
        candidates = set()
        for fmt in cls.DATE_FORMATS:
            try:
                candidates.add(datetime.strptime(cleaned, fmt).date())
            except ValueError:
                pass
        return candidates

    def _extract_phrase_conditions(self, raw_search, can_query_pii):
        from django.db.models import Q

        conditions = []
        remainder = raw_search

        for match in self.NAMED_DATE_REGEX.finditer(raw_search):
            span_text = match.group(0)
            date_candidates = self._parse_date_candidates(span_text)
            if date_candidates:
                date_q = Q(residency_start_date__in=date_candidates)
                if can_query_pii:
                    date_q |= Q(birth_date__in=date_candidates)
                conditions.append(date_q)
                remainder = re.sub(re.escape(span_text), ' ', remainder, count=1)

        for phrase, kwargs in self.EXACT_PHRASE_MAP:
            pattern = re.compile(rf'\b{re.escape(phrase)}\b', re.IGNORECASE)
            if pattern.search(remainder):
                phrase_q = Q(**kwargs) | Q(household_notes__icontains=phrase) | Q(occupation__icontains=phrase)
                conditions.append(phrase_q)
                remainder = pattern.sub(' ', remainder)

        return conditions, remainder

    def _build_term_q(self, term, can_query_pii):
        from django.db.models import Q

        term_q = Q()
        for field_name in self.PUBLIC_TEXT_FIELDS:
            term_q |= Q(**{f'{field_name}__icontains': term})

        lowered = term.lower()
        if lowered in ('male', 'female'):
            term_q |= Q(sex__iexact=term)

        if lowered in ('migrant', 'non-migrant', 'transient'):
            term_q |= Q(inhabitant_type__iexact=lowered.upper())
        else:
            term_q |= Q(inhabitant_type__icontains=term)

        if lowered in self.WELFARE_TOKEN_MAP:
            term_q |= Q(**{self.WELFARE_TOKEN_MAP[lowered]: True})

        term_pk = parse_resident_id_query(term)
        if term_pk is not None:
            term_q |= Q(id=term_pk)

        term_hh_pk = parse_household_id_query(term)
        if term_hh_pk is not None:
            term_q |= Q(household_id=term_hh_pk)

        term_dates = self._parse_date_candidates(term)
        term_q |= Q(residency_start_date__icontains=term)
        if term_dates:
            term_q |= Q(residency_start_date__in=term_dates)

        if can_query_pii:
            for field_name in self.PII_TEXT_FIELDS:
                term_q |= Q(**{f'{field_name}__icontains': term})
            term_q |= Q(birth_date__icontains=term)
            if term_dates:
                term_q |= Q(birth_date__in=term_dates)

            stripped_phone = re.sub(r'[\s\-()]+', '', term)
            if stripped_phone:
                if stripped_phone != term:
                    term_q |= Q(contact_number__icontains=stripped_phone)
                if re.fullmatch(r'09\d+', stripped_phone):
                    term_q |= Q(contact_number__icontains=f'+63{stripped_phone[1:]}')

        return term_q

    def filter_queryset(self, request, queryset, view):
        raw_search = normalize_whitespace(request.query_params.get(self.search_param, ''))
        if not raw_search:
            return queryset

        from django.db.models import Q

        can_query_pii = _can_query_sensitive_resident_fields(request, view)

        # Standalone RES-00104 / #104 or HH-00026 lookup shortcuts
        upper_raw = raw_search.upper()
        if upper_raw.startswith('RES') or raw_search.startswith('#'):
            parsed_pk = parse_resident_id_query(raw_search)
            if parsed_pk is not None:
                return queryset.filter(Q(id=parsed_pk))
        if upper_raw.startswith('HH'):
            parsed_hh_pk = parse_household_id_query(raw_search)
            if parsed_hh_pk is not None:
                return queryset.filter(Q(household_id=parsed_hh_pk))

        conditions, remainder = self._extract_phrase_conditions(raw_search, can_query_pii)
        remaining_tokens = [tok.strip(',') for tok in remainder.split() if tok.strip(',')]
        for token in remaining_tokens:
            conditions.append(self._build_term_q(token, can_query_pii))

        for condition in conditions:
            queryset = queryset.filter(condition)

        return queryset


class ResidentFilter(FilterSet):
    purok = CharFilter(field_name='alley_name')

    class Meta:
        model = Resident
        fields = [
            'household',
            'relationship_to_head',
            'is_registered_voter',
            'sex',
            'civil_status',
            'inhabitant_type',
        ]


class ResidentViewSet(viewsets.ModelViewSet):
    permission_classes = [IsInternalUser]
    queryset = Resident.objects.annotate(alley_name=RESIDENT_ALLEY_NAME).select_related(
        'alley', 'household__alley',
        'validated_by', 'validated_by__otp_profile', 'validated_by__resident_profile',
        'approved_by', 'approved_by__otp_profile', 'approved_by__resident_profile',
        'submitted_by', 'submitted_by__otp_profile', 'submitted_by__resident_profile',
        'update_requested_by', 'update_requested_by__otp_profile', 'update_requested_by__resident_profile',
        'user', 'user__otp_profile', 'user__resident_profile',
        'pending_user', 'pending_user__otp_profile', 'pending_user__resident_profile',
    ).prefetch_related('attachments').all()
    serializer_class = ResidentSerializer
    pagination_class = ResidentPagination
    # Role-aware field search matrix is implemented directly in ResidentSearchFilter
    filter_backends = [ResidentSearchFilter, DjangoFilterBackend, RoleAwareOrderingFilter]
    filterset_class = ResidentFilter
    ordering_fields = ['first_name', 'last_name', 'purok', 'birth_date', 'id']
    ordering = ['-id']

    def get_permissions(self):
        if self.action in ['update', 'partial_update', 'destroy', 'bulk_update_welfare']:
            return [IsAdminUser()]
        return [IsInternalUser()]

    def list(self, request, *args, **kwargs):
        return super().list(request, *args, **kwargs)

    def retrieve(self, request, *args, **kwargs):
        return super().retrieve(request, *args, **kwargs)

    def create(self, request, *args, **kwargs):
        return Response(
            {
                "error": (
                    "Manual resident creation is disabled to prevent duplicate records. "
                    "New residents must register through their Resident Account or be imported via RBI Excel."
                )
            },
            status=status.HTTP_403_FORBIDDEN,
        )

    def destroy(self, request, *args, **kwargs):
        if get_user_role(request.user) != 'ADMIN':
            return Response(
                {"error": "Only the Admin can permanently delete residents from the directory."},
                status=status.HTTP_403_FORBIDDEN,
            )
        return super().destroy(request, *args, **kwargs)

    def get_queryset(self):
        qs = super().get_queryset()

        # Detail views & mutations bypass tab filters so modals work across all queues
        if getattr(self, 'detail', False) or self.action in ['retrieve', 'update', 'partial_update', 'destroy']:
            return qs

        queue = (self.request.query_params.get('queue') or '').strip().lower()
        if queue == 'validation':
            qs = qs.filter(request_status='PENDING_VALIDATION')
        elif queue == 'approval':
            qs = qs.filter(request_status='PENDING_APPROVAL')
        elif self.request.query_params.get('pending') == 'true':
            qs = qs.filter(request_status__in=['PENDING_VALIDATION', 'PENDING_APPROVAL'])
        else:
            qs = qs.filter(is_approved=True)

        # 1. Youth Filter (gated for non-Admin since it filters directly on birth_date)
        today = timezone.localdate()
        is_youth = self.request.query_params.get('is_youth')
        if is_youth == 'true' and _can_query_sensitive_resident_fields(self.request):
            age_15 = sub_years(today, 15)
            age_31 = sub_years(today, 31)
            qs = qs.filter(birth_date__lte=age_15, birth_date__gt=age_31)

        # 2. Unified Vulnerable Sector Shortcut
        if self.request.query_params.get('is_vulnerable') in ['True', 'true', '1']:
            qs = qs.filter(build_vulnerable_resident_q(today))

        # 3. Welfare & Sector 'OR' Filter (including Minors <18 and Senior 60+)
        welfare_q = Q()
        has_welfare = False

        if self.request.query_params.get('is_minor') in ['True', 'true', '1']:
            welfare_q |= Q(birth_date__gt=sub_years(today, 18))
            has_welfare = True

        for param in [
            'is_pwd', 'is_senior_citizen', 'is_solo_parent', 'is_4ps_beneficiary',
            'is_indigenous', 'is_ofw', 'is_out_of_school',
        ]:
            if self.request.query_params.get(param) in ['True', 'true', '1']:
                if param == 'is_senior_citizen':
                    welfare_q |= (Q(is_senior_citizen=True) | Q(birth_date__lte=sub_years(today, 60)))
                else:
                    welfare_q |= Q(**{param: True})
                has_welfare = True

        if has_welfare:
            qs = qs.filter(welfare_q)

        return qs

    @action(detail=False, methods=['patch'], url_path='bulk-validate')
    def bulk_validate(self, request):
        if get_user_role(request.user) != 'ADMIN':
            return Response(
                {"error": "Only the Barangay Admin can validate submissions in the Validation Queue."},
                status=status.HTTP_403_FORBIDDEN,
            )
        ids = request.data.get('ids', [])
        if not ids or not isinstance(ids, list):
            return Response({"error": "Please select at least one record to validate."}, status=status.HTTP_400_BAD_REQUEST)

        residents = Resident.objects.filter(id__in=ids, request_status='PENDING_VALIDATION')
        if not residents.exists():
            return Response({"error": "No valid records awaiting Admin validation were found."}, status=status.HTTP_400_BAD_REQUEST)

        from rest_framework import serializers as drf_serializers
        validated_count = 0
        try:
            for resident in residents:
                validate_queue_resident(resident, request.user, notify_captains=False)
                validated_count += 1
        except drf_serializers.ValidationError as exc:
            return Response(exc.detail, status=status.HTTP_400_BAD_REQUEST)

        if validated_count:
            notify_captains_bulk_validation(validated_count, actor_user=request.user)

        return Response(
            {"message": f"{validated_count} resident submission(s) validated and forwarded to the Captain's Approval Queue."},
            status=status.HTTP_200_OK,
        )

    @action(detail=False, methods=['post'], url_path='bulk-reject-validation')
    def bulk_reject_validation(self, request):
        if get_user_role(request.user) != 'ADMIN':
            return Response(
                {"error": "Only the Barangay Admin can deny submissions in the Validation Queue."},
                status=status.HTTP_403_FORBIDDEN,
            )
        ids = request.data.get('ids', [])
        reason = request.data.get('reason', '')
        if not ids or not isinstance(ids, list):
            return Response({"error": "Please select at least one record to deny."}, status=status.HTTP_400_BAD_REQUEST)

        residents = list(Resident.objects.filter(id__in=ids, request_status='PENDING_VALIDATION'))
        if not residents:
            return Response({"error": "No matching records awaiting Admin validation were found."}, status=status.HTTP_400_BAD_REQUEST)

        returned_count = 0
        deleted_count = 0
        for resident in residents:
            outcome = deny_queue_resident(resident, reason, request.user, "Admin validation")
            if outcome == 'returned':
                returned_count += 1
            else:
                deleted_count += 1

        return Response(
            {
                "message": (
                    f"Processed {returned_count + deleted_count} record(s): "
                    f"{returned_count} returned to resident account(s) for revision, "
                    f"{deleted_count} unlinked import record(s) removed."
                )
            },
            status=status.HTTP_200_OK,
        )

    @action(detail=False, methods=['patch'], url_path='bulk-approve')
    def bulk_approve(self, request):
        if get_user_role(request.user) != 'CAPTAIN':
            return Response({"error": "Only the Captain can approve validated residents."}, status=status.HTTP_403_FORBIDDEN)
        ids = request.data.get('ids', [])
        if not ids or not isinstance(ids, list):
            return Response({"error": "Please select at least one record to approve."}, status=status.HTTP_400_BAD_REQUEST)

        # Ensure every selected ID has already been validated by Admin
        unvalidated = Resident.objects.filter(id__in=ids, request_status='PENDING_VALIDATION')
        if unvalidated.exists():
            return Response(
                {"error": "Selected records must be validated by the Admin first before Captain approval."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        residents = Resident.objects.filter(id__in=ids, request_status='PENDING_APPROVAL', is_validated=True)
        if not residents.exists():
            return Response({"error": "No Admin-validated records found awaiting approval."}, status=status.HTTP_400_BAD_REQUEST)

        from rest_framework import serializers as drf_serializers
        approved_count = 0
        try:
            for resident in residents:
                approve_queue_resident(resident, request.user)
                approved_count += 1
        except drf_serializers.ValidationError as exc:
            return Response(exc.detail, status=status.HTTP_400_BAD_REQUEST)

        return Response({"message": f"{approved_count} resident(s) approved successfully."}, status=status.HTTP_200_OK)

    @action(detail=False, methods=['post', 'delete'], url_path='bulk-deny')
    def bulk_deny(self, request):
        if get_user_role(request.user) != 'CAPTAIN':
            return Response({"error": "Only the Captain can deny residents."}, status=status.HTTP_403_FORBIDDEN)
        ids = request.data.get('ids', [])
        reason = request.data.get('reason', '')
        if not ids or not isinstance(ids, list):
            return Response({"error": "Please select at least one record to deny."}, status=status.HTTP_400_BAD_REQUEST)

        residents = list(Resident.objects.filter(id__in=ids, request_status='PENDING_APPROVAL'))
        if not residents:
            return Response({"error": "No matching records awaiting Captain approval were found."}, status=status.HTTP_400_BAD_REQUEST)

        returned_count = 0
        deleted_count = 0
        for resident in residents:
            outcome = deny_queue_resident(resident, reason, request.user, "Captain approval")
            if outcome == 'returned':
                returned_count += 1
            else:
                deleted_count += 1

        return Response(
            {
                "message": (
                    f"Processed {returned_count + deleted_count} record(s): "
                    f"{returned_count} returned to resident account(s) for revision, "
                    f"{deleted_count} unlinked import record(s) removed."
                )
            },
            status=status.HTTP_200_OK,
        )

    @action(detail=False, methods=['post'], url_path='import-excel')
    def import_excel(self, request):
        if get_user_role(request.user) != 'ADMIN':
            return Response(
                {"error": "Only the Admin can import Excel resident spreadsheets."},
                status=status.HTTP_403_FORBIDDEN,
            )

        excel_file = request.FILES.get('file')
        if not excel_file:
            return Response({"error": "No file uploaded."}, status=status.HTTP_400_BAD_REQUEST)

        if not excel_file.name.endswith(('.xlsx', '.xls')):
            return Response({"error": "Invalid format. Please upload a .xlsx or .xls file."}, status=status.HTTP_400_BAD_REQUEST)

        try:
            wb = openpyxl.load_workbook(excel_file, data_only=True)

            if 'DATA' not in wb.sheetnames:
                return Response({"error": "Missing 'DATA' sheet in the uploaded template."}, status=status.HTTP_400_BAD_REQUEST)

            sheet = wb['DATA']
            rows = list(sheet.iter_rows(values_only=True))

            if not rows or len(rows) < 2:
                return Response({"error": "The 'DATA' sheet is empty or missing headers."}, status=status.HTTP_400_BAD_REQUEST)

            headers = [str(h).strip().upper() if h else "" for h in rows[0]]

            created_count = 0
            updated_count = 0
            errors = []
            listed_alleys = set(Alley.objects.values_list('pk', flat=True))

            for i, row in enumerate(rows[1:], start=2):
                row_data = dict(zip(headers, row))

                raw_first = row_data.get('FIRST NAME')
                raw_last = row_data.get('LAST NAME')

                if not raw_first and not raw_last:
                    continue

                if not raw_first or not raw_last:
                    errors.append(f"Row {i}: Missing required First Name or Last Name.")
                    continue

                clean_first = normalize_whitespace(raw_first)
                clean_middle = normalize_whitespace(row_data.get('MIDDLE NAME') or '')
                clean_last = normalize_whitespace(raw_last)
                clean_suffix = normalize_whitespace(row_data.get('SUFFIX') or '')
                purok_val = normalize_whitespace(row_data.get('ALLEY') or row_data.get('PUROK') or '')[:50]

                is_auto_senior = False
                raw_birth_date = row_data.get('BIRTHDATE (YYYY-MM-DD)')
                birth_date = None

                if isinstance(raw_birth_date, datetime):
                    birth_date = raw_birth_date.strftime('%Y-%m-%d')
                elif raw_birth_date:
                    try:
                        parsed_date = datetime.strptime(str(raw_birth_date).strip()[:10], '%Y-%m-%d')
                        birth_date = parsed_date.strftime('%Y-%m-%d')
                    except ValueError:
                        birth_date = None

                if birth_date:
                    b_date = datetime.strptime(birth_date, '%Y-%m-%d').date()
                    today = timezone.localdate()
                    if b_date > today:
                        errors.append(f"Row {i} Failed: Birth date cannot be in the future.")
                        continue
                    age = today.year - b_date.year - ((today.month, today.day) < (b_date.month, b_date.day))
                    if age >= 60:
                        is_auto_senior = True

                try:
                    from rest_framework import serializers as drf_serializers
                    raw_residing_since = row_data.get('RESIDING SINCE (YYYY-MM-DD)') or row_data.get('RESIDING SINCE')
                    residency_start_obj = None
                    if isinstance(raw_residing_since, datetime):
                        residency_start_obj = parse_residency_start_date(raw_residing_since.date())
                    elif raw_residing_since not in (None, ''):
                        residency_start_obj = parse_residency_start_date(raw_residing_since)

                    raw_emp = row_data.get('EMPLOYMENT STATUS')
                    raw_nilf_reason = row_data.get('NOT IN LABOR FORCE REASON') or row_data.get('LABOR FORCE REASON')
                    raw_voter_cell = row_data.get('REGISTERED VOTER')
                    parsed_voter = None
                    if raw_voter_cell is not None and str(raw_voter_cell).strip() != '':
                        parsed_voter = str(raw_voter_cell).strip().lower() in ('yes', 'true', '1', 'y')

                    raw_contact = normalize_whitespace(row_data.get('CONTACT NUMBER') or '')
                    validated_contact = (
                        validate_contact_number(raw_contact, required=False, field_name='contact_number')
                        if raw_contact
                        else ''
                    )

                    existing_resident = find_duplicate_resident(
                        first_name=clean_first,
                        middle_name=clean_middle,
                        last_name=clean_last,
                        suffix=clean_suffix,
                        birth_date=birth_date,
                    )

                    if existing_resident:
                        field_map = {
                            'inhabitant_type': row_data.get('INHABITANT TYPE'),
                            'middle_name': clean_middle,
                            'suffix': clean_suffix,
                            'birth_place': row_data.get('BIRTH PLACE'),
                            'sex': row_data.get('SEX'),
                            'civil_status': row_data.get('CIVIL STATUS'),
                            'citizenship': row_data.get('CITIZENSHIP'),
                            'occupation': row_data.get('PROFESSION/ OCCUPATION'),
                            'employment_status': raw_emp,
                            'not_in_labor_force_reason': raw_nilf_reason,
                            'contact_number': validated_contact if raw_contact else None,
                            'email_address': row_data.get('EMAIL ADDRESS'),
                            'highest_education': row_data.get('HIGHEST EDUCATIONAL ATTAINMENT'),
                            'mothers_first_name': row_data.get("MOTHER'S FIRST NAME"),
                            'mothers_middle_name': row_data.get("MOTHER'S MIDDLE NAME"),
                            'mothers_last_name': row_data.get("MOTHER'S LAST NAME"),
                        }
                        for field, raw_val in field_map.items():
                            if raw_val is not None:
                                val_str = normalize_whitespace(raw_val)
                                if val_str:
                                    if field in ('sex', 'civil_status'):
                                        val_str = val_str.capitalize()
                                    setattr(existing_resident, field, val_str)

                        if parsed_voter is not None:
                            existing_resident.is_registered_voter = parsed_voter

                        if residency_start_obj is not None:
                            existing_resident.residency_start_date = residency_start_obj

                        norm_emp, norm_reason, norm_occ = normalize_employment_and_reason(
                            existing_resident.employment_status,
                            existing_resident.not_in_labor_force_reason,
                            existing_resident.occupation,
                        )
                        existing_resident.employment_status = norm_emp
                        existing_resident.not_in_labor_force_reason = norm_reason
                        existing_resident.occupation = norm_occ

                        validate_age_constrained_resident_fields(
                            birth_date=existing_resident.birth_date or birth_date,
                            is_registered_voter=existing_resident.is_registered_voter,
                            employment_status=norm_emp,
                            occupation=norm_occ,
                            civil_status=existing_resident.civil_status,
                            contact_number=None,
                            enforce_phone_if_present=False,
                        )

                        if existing_resident.is_approved:
                            apply_residency_promotion_if_eligible(existing_resident)
                        else:
                            existing_resident.inhabitant_type = maybe_promote_migrant_type(
                                existing_resident.inhabitant_type, None
                            )[0]

                        if is_auto_senior:
                            existing_resident.is_senior_citizen = True
                        existing_resident._change_reason = "Updated via RBI Excel import deduplication"
                        household_alley = existing_resident.household and existing_resident.household.alley
                        with transaction.atomic():  # a failed row must not leave a new alley behind
                            if purok_val and not household_alley:
                                existing_resident.alley = Alley.resolve(purok_val, create=True)
                            existing_resident.save()
                        if household_alley and purok_val and household_alley.name.lower() != purok_val.lower():
                            errors.append(
                                f"Row {i}: kept {household_alley.name} because that is the alley of the household."
                            )
                        updated_count += 1
                    else:
                        inh_type_val = maybe_promote_migrant_type(
                            row_data.get('INHABITANT TYPE') or 'NON-MIGRANT', None
                        )[0]
                        emp_default = normalize_whitespace(raw_emp) if raw_emp is not None else 'Not in Labor Force'
                        norm_emp, norm_reason, norm_occ = normalize_employment_and_reason(
                            emp_default or 'Not in Labor Force',
                            raw_nilf_reason,
                            row_data.get('PROFESSION/ OCCUPATION') or '',
                        )
                        civil_val = normalize_whitespace(row_data.get('CIVIL STATUS') or 'Single').capitalize()
                        voter_val = bool(parsed_voter) if parsed_voter is not None else False
                        validate_age_constrained_resident_fields(
                            birth_date=birth_date,
                            is_registered_voter=voter_val,
                            employment_status=norm_emp,
                            occupation=norm_occ,
                            civil_status=civil_val,
                            contact_number=None,
                            enforce_phone_if_present=False,
                        )
                        new_data = {
                            'first_name': clean_first,
                            'last_name': clean_last,
                            'birth_date': birth_date,
                            'inhabitant_type': inh_type_val,
                            'residency_start_date': residency_start_obj,
                            'middle_name': clean_middle,
                            'suffix': clean_suffix,
                            'birth_place': normalize_whitespace(row_data.get('BIRTH PLACE') or ''),
                            'sex': normalize_whitespace(row_data.get('SEX') or 'Male').capitalize(),
                            'civil_status': civil_val,
                            'citizenship': normalize_whitespace(row_data.get('CITIZENSHIP') or 'Filipino'),
                            'employment_status': norm_emp,
                            'not_in_labor_force_reason': norm_reason,
                            'occupation': norm_occ,
                            'contact_number': validated_contact,
                            'email_address': normalize_whitespace(row_data.get('EMAIL ADDRESS') or ''),
                            'highest_education': normalize_whitespace(row_data.get('HIGHEST EDUCATIONAL ATTAINMENT') or ''),
                            'mothers_first_name': normalize_whitespace(row_data.get("MOTHER'S FIRST NAME") or ''),
                            'mothers_middle_name': normalize_whitespace(row_data.get("MOTHER'S MIDDLE NAME") or ''),
                            'mothers_last_name': normalize_whitespace(row_data.get("MOTHER'S LAST NAME") or ''),
                            'is_registered_voter': voter_val,
                            'is_senior_citizen': is_auto_senior,
                            'is_approved': False,
                            'is_validated': False,
                            'request_status': 'PENDING_VALIDATION',
                            'approval_type': 'IMPORT',
                            'submitted_by': request.user if request.user.is_authenticated else None,
                            'is_4ps_beneficiary': False,
                            'is_pwd': False,
                            'is_solo_parent': False,
                        }
                        with transaction.atomic():
                            Resident.objects.create(alley=Alley.resolve(purok_val, create=True), **new_data)
                        created_count += 1

                except drf_serializers.ValidationError as exc:
                    errors.append(f"Row {i} Failed: {extract_validation_error_message(exc)}")
                except Exception as e:
                    errors.append(f"Row {i} Failed: {str(e)}")

            new_alleys = Alley.objects.exclude(pk__in=listed_alleys).values_list('name', flat=True)
            if new_alleys:
                errors.append(
                    f"Alleys not on the list were added as inactive, please check them: {', '.join(new_alleys)}."
                )

            if created_count or updated_count:
                SessionLog.objects.create(
                    user=request.user if request.user.is_authenticated else None,
                    action=f"Imported RBI Excel (+{created_count}/~{updated_count})"[:50],
                )

            return Response({
                "message": f"Successfully queued {created_count} new resident(s) for Admin Validation and updated {updated_count} existing record(s).",
                "errors": errors
            }, status=status.HTTP_200_OK)

        except Exception as e:
            return Response({"error": f"Failed to process file: {str(e)}"}, status=status.HTTP_400_BAD_REQUEST)

    EXPORT_FIELD_CATALOG = (
        ('inhabitant_type', 'INHABITANT TYPE', False),
        ('last_name', 'LAST NAME', False),
        ('first_name', 'FIRST NAME', False),
        ('middle_name', 'MIDDLE NAME', False),
        ('suffix', 'SUFFIX', False),
        ('birth_place', 'BIRTH PLACE', True),
        ('birth_date', 'BIRTHDATE (YYYY-MM-DD)', True),
        ('sex', 'SEX', False),
        ('civil_status', 'CIVIL STATUS', False),
        ('citizenship', 'CITIZENSHIP', False),
        ('occupation', 'PROFESSION/ OCCUPATION', False),
        ('contact_number', 'CONTACT NUMBER', True),
        ('email_address', 'EMAIL ADDRESS', True),
        ('highest_education', 'HIGHEST EDUCATIONAL ATTAINMENT', False),
        ('mothers_first_name', "MOTHER'S FIRST NAME", True),
        ('mothers_middle_name', "MOTHER'S MIDDLE NAME", True),
        ('mothers_last_name', "MOTHER'S LAST NAME", True),
        ('formatted_id', 'RESIDENT ID', False),
        ('purok', 'ALLEY', False),
        ('employment_status', 'EMPLOYMENT STATUS', False),
        ('not_in_labor_force_reason', 'NOT IN LABOR FORCE REASON', False),
        ('residency_start_date', 'RESIDING SINCE (YYYY-MM-DD)', False),
        ('years_of_residency', 'YEARS OF RESIDENCY', False),
        ('is_registered_voter', 'REGISTERED VOTER', False),
        ('household', 'HOUSEHOLD ID', False),
        ('relationship_to_head', 'RELATIONSHIP TO HEAD', False),
        ('is_4ps_beneficiary', '4PS BENEFICIARY', False),
        ('is_senior_citizen', 'SENIOR CITIZEN', False),
        ('is_pwd', 'PWD', False),
        ('is_solo_parent', 'SOLO PARENT', False),
        ('is_indigenous', 'INDIGENOUS PERSON', False),
        ('is_ofw', 'OFW', False),
        ('is_out_of_school', 'OUT OF SCHOOL', False),
        ('validated_by', 'VALIDATED BY', False),
        ('approved_by', 'APPROVED BY', False),
    )

    RBI_TEMPLATE_FIELD_KEYS = [item[0] for item in EXPORT_FIELD_CATALOG[:17]]
    NON_PII_DEFAULT_EXPORT_KEYS = [
        'formatted_id', 'inhabitant_type', 'last_name', 'first_name', 'middle_name', 'suffix',
        'sex', 'civil_status', 'citizenship', 'employment_status', 'not_in_labor_force_reason',
        'occupation', 'highest_education', 'purok', 'residency_start_date', 'years_of_residency',
        'is_registered_voter', 'is_4ps_beneficiary', 'is_senior_citizen', 'is_pwd',
        'is_solo_parent', 'is_indigenous', 'is_ofw', 'is_out_of_school',
    ]

    def _format_export_cell(self, res, key):
        if key == 'formatted_id':
            return res.formatted_id or f"RES-{res.id:05d}"
        if key == 'inhabitant_type':
            return getattr(res, 'inhabitant_type', 'NON-MIGRANT') or 'NON-MIGRANT'
        if key == 'citizenship':
            return getattr(res, 'citizenship', 'Filipino') or 'Filipino'
        if key in ('birth_date', 'residency_start_date'):
            val = getattr(res, key, None)
            return val.strftime('%Y-%m-%d') if val else ''
        if key == 'years_of_residency':
            yrs = compute_years_of_residency(res.residency_start_date)
            return yrs if yrs is not None else ''
        if key == 'household':
            return format_household_id(res.household_id) or ''
        if key in ('validated_by', 'approved_by'):
            user_obj = getattr(res, key, None)
            return format_user_attribution(user_obj) or ''
        if key in (
            'is_registered_voter', 'is_4ps_beneficiary', 'is_senior_citizen', 'is_pwd',
            'is_solo_parent', 'is_indigenous', 'is_ofw', 'is_out_of_school',
        ):
            return 'Yes' if getattr(res, key, False) else 'No'
        val = getattr(res, key, '')
        return '' if val is None else val

    @action(detail=False, methods=['get', 'post'], permission_classes=[IsInternalUser])
    def export_excel(self, request):
        promote_elapsed_migrants()

        catalog_map = {key: (header, is_pii) for key, header, is_pii in self.EXPORT_FIELD_CATALOG}
        is_admin_caller = request.user.is_superuser or get_user_role(request.user) == 'ADMIN'

        raw_fields = None
        if request.method == 'POST' and isinstance(request.data, dict):
            raw_fields = request.data.get('fields')
        if raw_fields is None:
            fields_param = request.query_params.get('fields', '').strip()
            if fields_param:
                raw_fields = [f.strip() for f in fields_param.split(',') if f.strip()]

        if raw_fields is None:
            selected_fields = list(
                self.RBI_TEMPLATE_FIELD_KEYS if is_admin_caller else self.NON_PII_DEFAULT_EXPORT_KEYS
            )
        else:
            if not isinstance(raw_fields, (list, tuple)) or len(raw_fields) == 0:
                return Response(
                    {"error": "Please select at least one export field."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            selected_fields = []
            seen = set()
            for f_key in raw_fields:
                key_str = str(f_key).strip()
                if key_str not in catalog_map:
                    return Response(
                        {"error": f"Invalid export field: '{key_str}'."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                if key_str not in seen:
                    seen.add(key_str)
                    selected_fields.append(key_str)

        has_pii_fields = any(catalog_map[k][1] for k in selected_fields)
        if has_pii_fields and not is_admin_caller:
            return Response(
                {"error": "Only the Barangay Admin can export sensitive PII fields (Contact, Email, Birth Details, Mother's Maiden Name)."},
                status=status.HTTP_403_FORBIDDEN,
            )

        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = "DATA"

        headers = [catalog_map[k][0] for k in selected_fields]
        ws.append(headers)
        for cell in ws[1]:
            cell.font = openpyxl.styles.Font(bold=True)

        residents = (
            Resident.objects.annotate(alley_name=RESIDENT_ALLEY_NAME).select_related(
                'alley', 'household__alley',
                'validated_by', 'validated_by__otp_profile', 'validated_by__resident_profile',
                'approved_by', 'approved_by__otp_profile', 'approved_by__resident_profile',
                'submitted_by', 'submitted_by__otp_profile', 'submitted_by__resident_profile',
                'user', 'user__otp_profile', 'user__resident_profile',
                'pending_user', 'pending_user__otp_profile', 'pending_user__resident_profile',
            )
            .filter(is_approved=True)
        )

        body_data = request.data if (request.method == 'POST' and isinstance(request.data, dict)) else {}
        raw_ids = body_data.get('ids')
        if not raw_ids:
            ids_param = request.query_params.get('ids', '')
            if ids_param:
                raw_ids = [x.strip() for x in ids_param.split(',') if x.strip()]

        selected_ids = []
        if raw_ids and isinstance(raw_ids, (list, tuple)):
            for item in raw_ids:
                try:
                    selected_ids.append(int(item))
                except (ValueError, TypeError):
                    pass

        if selected_ids:
            residents = residents.filter(id__in=selected_ids)
        else:
            def _param(name):
                val = body_data.get(name) if name in body_data else request.query_params.get(name)
                return val

            search_val = normalize_whitespace(_param('search') or '')
            if search_val:
                # Re-use ResidentSearchFilter rules (enforcing non-Admin DOB search lock)
                saved_get = request.GET
                try:
                    if 'search' not in request.GET:
                        qd = request.GET.copy()
                        qd['search'] = search_val
                        request._request.GET = qd
                    residents = ResidentSearchFilter().filter_queryset(request, residents, self)
                finally:
                    request._request.GET = saved_get

            for param, field in (
                ('purok', 'alley_name'),
                ('sex', 'sex'),
                ('civil_status', 'civil_status'),
                ('inhabitant_type', 'inhabitant_type'),
            ):
                val = normalize_whitespace(_param(param) or '')
                if val:
                    residents = residents.filter(**{field: val})

            today = timezone.localdate()
            if _param('is_vulnerable') in (True, 'True', 'true', '1', 1):
                residents = residents.filter(build_vulnerable_resident_q(today))

            welfare_q = Q()
            has_welfare = False
            if _param('is_minor') in (True, 'True', 'true', '1', 1):
                welfare_q |= Q(birth_date__gt=sub_years(today, 18))
                has_welfare = True
            for flag_param in (
                'is_pwd', 'is_senior_citizen', 'is_solo_parent', 'is_4ps_beneficiary',
                'is_indigenous', 'is_ofw', 'is_out_of_school',
            ):
                flag_val = _param(flag_param)
                if flag_val in (True, 'True', 'true', '1', 1):
                    if flag_param == 'is_senior_citizen':
                        welfare_q |= (Q(is_senior_citizen=True) | Q(birth_date__lte=sub_years(today, 60)))
                    else:
                        welfare_q |= Q(**{flag_param: True})
                    has_welfare = True
            if has_welfare:
                residents = residents.filter(welfare_q)

            voter_val = _param('is_registered_voter')
            if voter_val in (True, 'True', 'true', '1', 1):
                residents = residents.filter(is_registered_voter=True)

            if _param('is_youth') in (True, 'True', 'true', '1', 1) and is_admin_caller:
                residents = residents.filter(birth_date__lte=sub_years(today, 15), birth_date__gt=sub_years(today, 31))

        ordering_param = normalize_whitespace(
            (body_data.get('ordering') if 'ordering' in body_data else request.query_params.get('ordering')) or ''
        )
        allowed_order_fields = {'first_name', 'last_name', 'purok', 'birth_date', 'id'}
        if ordering_param and ordering_param.lstrip('-') in allowed_order_fields:
            if ordering_param.lstrip('-') == 'birth_date' and not is_admin_caller:
                residents = residents.order_by('last_name', 'first_name')
            else:
                residents = residents.order_by(ordering_param.replace('purok', 'alley_name'))
        else:
            residents = residents.order_by('last_name', 'first_name')

        for res in residents:
            row = [self._format_export_cell(res, key) for key in selected_fields]
            ws.append(row)

        from io import BytesIO
        from django.core.files.base import ContentFile
        from .models import OfficialDocument

        buffer = BytesIO()
        wb.save(buffer)
        excel_bytes = buffer.getvalue()

        try:
            local_now = timezone.localtime()
            timestamp_str = local_now.strftime("%Y%m%d_%H%M%S")
            filename = f"Resident_Registry_Export_{timestamp_str}.xlsx"
            display_time = local_now.strftime("%b %d, %Y %I:%M %p")
            if selected_ids:
                doc_title = f"Resident Registry Export ({len(selected_ids)} Selected) - Generated {display_time}"
            else:
                doc_title = f"Resident Registry Demographic Export - Generated {display_time}"
            uploader = request.user if request.user.is_authenticated else None

            OfficialDocument.objects.create(
                title=doc_title,
                file=ContentFile(excel_bytes, name=filename),
                document_type='Report',
                uploaded_by=uploader,
                admin_only=has_pii_fields,
            )
        except Exception as e:
            import logging
            logging.getLogger(__name__).error(f"Error auto-archiving registry export: {e}")

        SessionLog.objects.create(
            user=request.user if request.user.is_authenticated else None,
            action=f"Exported Registry Excel ({residents.count()} rows)"[:50],
        )

        response = HttpResponse(
            excel_bytes,
            content_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        )
        response['Content-Disposition'] = 'attachment; filename="Resident_Registry_Export.xlsx"'
        return response
    
    @action(detail=False, methods=['post'], url_path='bulk_delete')
    def bulk_delete(self, request):
        if get_user_role(request.user) != 'ADMIN':
            return Response({"error": "Only the Admin can bulk delete residents."}, status=status.HTTP_403_FORBIDDEN)
        try:
            ids_to_delete = request.data.get('ids', [])
            if not ids_to_delete or not isinstance(ids_to_delete, list):
                return Response({"error": "Please provide a valid list of resident IDs to delete."}, status=status.HTTP_400_BAD_REQUEST)
                
            # Perform deletion
            deleted_count, _ = Resident.objects.filter(id__in=ids_to_delete).delete()
            return Response({"message": f"Successfully deleted {deleted_count} residents."}, status=status.HTTP_204_NO_CONTENT)
            
        except Exception as e:
            return Response({"error": f"An error occurred during bulk deletion: {str(e)}"}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)

    @action(detail=False, methods=['post'], url_path='bulk_update_welfare')
    def bulk_update_welfare(self, request):
        if get_user_role(request.user) != 'ADMIN':
            return Response({"error": "Only the Admin can bulk update resident welfare statuses."}, status=status.HTTP_403_FORBIDDEN)
        try:
            ids_to_update = request.data.get('ids', [])
            flags = request.data.get('flags', {})
            
            if not ids_to_update or not isinstance(ids_to_update, list):
                return Response(
                    {"error": "Please provide a valid list of resident IDs to update."}, 
                    status=status.HTTP_400_BAD_REQUEST
                )

            # Securely filter the incoming flags to ensure only welfare booleans are updated
            allowed_fields = [
                'is_4ps_beneficiary', 'is_senior_citizen', 'is_pwd', 'is_solo_parent',
                'is_registered_voter', 'is_indigenous', 'is_ofw', 'is_out_of_school',
            ]
            update_data = {}
            for key, value in flags.items():
                if key in allowed_fields and value is not None:
                    update_data[key] = bool(value)

            if not update_data:
                return Response(
                    {"error": "No valid welfare flags provided to update."}, 
                    status=status.HTTP_400_BAD_REQUEST
                )

            if update_data.get('is_registered_voter') is True:
                cutoff_18 = sub_years(timezone.localdate(), 18)
                has_minor = Resident.objects.filter(
                    id__in=ids_to_update,
                    birth_date__gt=cutoff_18,
                ).exists()
                if has_minor:
                    return Response(
                        {"error": "Residents under 18 years old cannot be marked as registered voters."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )

            updated_count = 0
            with transaction.atomic():
                targets = list(Resident.objects.select_for_update().filter(id__in=ids_to_update))
                reason = f"Bulk welfare update by {request.user.username}"[:100]
                for res_obj in targets:
                    for field_key, field_val in update_data.items():
                        setattr(res_obj, field_key, field_val)
                    res_obj._change_reason = reason
                    res_obj.save()
                    updated_count += 1

            invalidate_demographics_ai_cache()

            return Response(
                {"message": f"Successfully updated welfare statuses for {updated_count} residents."}, 
                status=status.HTTP_200_OK
            )
            
        except Exception as e:
            return Response(
                {"error": f"An error occurred during bulk update: {str(e)}"}, 
                status=status.HTTP_500_INTERNAL_SERVER_ERROR
            )


# ==========================================
# 7. CALENDAR & EVENTS
# ==========================================
class EventViewSet(viewsets.ModelViewSet):
    queryset = Event.objects.all().order_by('-start_time')
    serializer_class = EventSerializer
    permission_classes = [IsAuthenticated]

    def get_permissions(self):
        if self.action in ['create', 'update', 'partial_update', 'destroy']:
            return [IsInternalUser()] 
        return super().get_permissions()



    def perform_create(self, serializer):
        event = serializer.save(organizer=self.request.user)
        notify_calendar_event_created(event, actor_user=self.request.user)

    def perform_update(self, serializer):
        serializer.save()
        archive_due_announcements()

from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
# Make sure your Event model is imported here too!

@api_view(['GET'])
@permission_classes([AllowAny])  # <--- NEW: This explicitly opens the endpoint to the public
def calendar_feed(request):
    events = Event.objects.all()
    
    # Filter out AGENDA for residents (only STAFF and above can see)
    if not request.user.is_authenticated:
        events = events.exclude(event_type='AGENDA')
    else:
        try:
            role = request.user.otp_profile.role.upper()
            if role not in ['ADMIN', 'STAFF', 'SECRETARY', 'CAPTAIN']:
                events = events.exclude(event_type='AGENDA')
        except Exception:
            events = events.exclude(event_type='AGENDA')
            
    calendar_data = []
    
    for event in events:
        calendar_data.append({
            'id': f"event_{event.id}",
            'raw_id': event.id,
            'title': event.title,
            'description': event.description,
            'start': event.start_time,
            'end': event.end_time,
            'type': event.event_type 
        })
        
    return Response(calendar_data)


# ==========================================
# 8. ANNOUNCEMENTS, DASHBOARDS & DOCUMENTS
# ==========================================
def _is_internal_archive_reader(user) -> bool:
    return bool(
        user
        and user.is_authenticated
        and (user.is_superuser or get_user_role(user) in {'ADMIN', 'STAFF', 'CAPTAIN'})
    )


class AnnouncementViewSet(viewsets.ModelViewSet):
    queryset = Announcement.objects.all()
    serializer_class = AnnouncementSerializer

    def get_permissions(self):
        # Public/unauthenticated users may view active announcements; archive & mutations require internal staff
        if self.action in ['list', 'retrieve']:
            return [AllowAny()]
        return [IsInternalUser()]

    def get_queryset(self):
        qs = Announcement.objects.select_related(
            'author',
            'author__otp_profile',
            'author__resident_profile',
            'cancelled_by',
            'cancelled_by__otp_profile',
            'cancelled_by__resident_profile',
            'linked_event',
        ).prefetch_related('categories', 'tags')

        # Detail operations & mutations target both active and archived records
        if getattr(self, 'detail', False) or self.action in [
            'retrieve', 'update', 'partial_update', 'destroy', 'archive', 'unarchive', 'cancel'
        ]:
            return qs.order_by('-created_at', '-id')

        wants_archived = str(self.request.query_params.get('archived', '')).lower() in ('true', '1')
        if wants_archived:
            if not _is_internal_archive_reader(self.request.user):
                raise PermissionDenied("Only internal barangay officials may access archived announcements.")
            qs = qs.filter(archived_at__isnull=False)
        else:
            qs = qs.filter(archived_at__isnull=True)

        raw_year = self.request.query_params.get('year')
        if raw_year not in (None, ''):
            try:
                year_val = int(raw_year)
                if 1900 <= year_val <= 2100:
                    qs = qs.filter(created_at__year=year_val)
            except (TypeError, ValueError):
                pass

        raw_month = self.request.query_params.get('month')
        if raw_month not in (None, ''):
            try:
                month_val = int(raw_month)
                if 1 <= month_val <= 12:
                    qs = qs.filter(created_at__month=month_val)
            except (TypeError, ValueError):
                pass

        raw_category = normalize_whitespace(self.request.query_params.get('category'))
        if raw_category:
            qs = qs.filter(categories__name=raw_category)

        sort_param = str(self.request.query_params.get('sort', '')).strip().lower()
        if sort_param == 'oldest':
            return qs.order_by('created_at', 'id')
        return qs.order_by('-created_at', '-id')

    def list(self, request, *args, **kwargs):
        archive_due_announcements()
        return super().list(request, *args, **kwargs)

    def retrieve(self, request, *args, **kwargs):
        archive_due_announcements()
        instance = self.get_object()
        if instance.is_archived and not _is_internal_archive_reader(request.user):
            raise PermissionDenied("Only internal barangay officials may view archived announcements.")
        serializer = self.get_serializer(instance)
        return Response(serializer.data)

    def update(self, request, *args, **kwargs):
        self.get_object()
        return Response(
            {'error': 'Announcements cannot be edited once posted. Cancel an active announcement instead if needed.'},
            status=status.HTTP_400_BAD_REQUEST,
        )

    @action(detail=False, methods=['get'], permission_classes=[IsInternalUser], url_path='archive-facets')
    def archive_facets(self, request):
        archive_due_announcements()
        archived_dates = Announcement.objects.filter(archived_at__isnull=False).values_list('created_at', flat=True)
        years_set = set()
        months_by_year_sets = {}

        for created_at in archived_dates:
            local_dt = timezone.localtime(created_at)
            years_set.add(local_dt.year)
            months_by_year_sets.setdefault(str(local_dt.year), set()).add(local_dt.month)

        months_by_year = {
            yr_key: sorted(months)
            for yr_key, months in months_by_year_sets.items()
        }
        return Response({
            'years': sorted(years_set, reverse=True),
            'months_by_year': months_by_year,
            'categories': sorted(AnnouncementCategory.objects.values_list('name', flat=True)),
        })

    @action(detail=True, methods=['post'], permission_classes=[IsInternalUser])
    def archive(self, request, pk=None):
        self.get_object()
        return Response(
            {'error': 'Manual archiving is disabled. Announcements archive automatically after their event or cancellation notice ends.'},
            status=status.HTTP_400_BAD_REQUEST,
        )

    @action(detail=True, methods=['post'], permission_classes=[IsInternalUser])
    def unarchive(self, request, pk=None):
        self.get_object()
        return Response(
            {'error': 'Archived announcements cannot be restored to the live feed.'},
            status=status.HTTP_400_BAD_REQUEST,
        )

    @action(detail=True, methods=['post'], permission_classes=[IsInternalUser])
    def cancel(self, request, pk=None):
        obj = self.get_object()
        archive_due_announcements()

        reason_raw = request.data.get('cancellation_reason', '') if hasattr(request.data, 'get') else ''
        clean_reason = normalize_whitespace(reason_raw)[:500]

        with transaction.atomic():
            ann = (
                Announcement.objects.select_related('linked_event')
                .select_for_update(of=('self',))
                .get(pk=obj.pk)
            )
            now = timezone.now()

            if ann.is_archived:
                return Response(
                    {'error': 'Archived announcements cannot be cancelled.'},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if ann.is_cancelled:
                return Response(
                    {'error': 'This announcement has already been cancelled.'},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            if ann.linked_event_id and ann.linked_event and ann.linked_event.end_time <= now:
                archive_announcement_as_system(
                    ann,
                    ann.linked_event.end_time,
                    "Auto-archived after linked event schedule ended",
                )
                return Response(
                    {'error': 'Cannot cancel an announcement whose linked event has already ended.'},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            deadline_24h = now + timedelta(hours=24)
            event_to_delete = None
            update_fields = [
                'cancelled_at',
                'cancelled_by',
                'cancellation_reason',
                'auto_archive_at',
            ]
            if ann.linked_event_id and ann.linked_event:
                event_to_delete = ann.linked_event
                ann.cancelled_event_start = event_to_delete.start_time
                ann.cancelled_event_end = event_to_delete.end_time
                ann.auto_archive_at = min(event_to_delete.end_time, deadline_24h)
                ann.linked_event = None
                update_fields.extend(['cancelled_event_start', 'cancelled_event_end', 'linked_event'])
            else:
                ann.auto_archive_at = deadline_24h

            ann.cancelled_at = now
            ann.cancelled_by = request.user
            ann.cancellation_reason = clean_reason
            ann._change_reason = "Cancelled announcement"
            ann.save(update_fields=update_fields)

            if event_to_delete is not None and not Announcement.objects.filter(linked_event=event_to_delete).exists():
                event_to_delete.delete()

            notify_announcement_cancelled(ann, actor_user=request.user)

        refreshed = self.get_queryset().get(pk=ann.pk)
        serializer = self.get_serializer(refreshed)
        return Response(serializer.data, status=status.HTTP_200_OK)

    def perform_create(self, serializer):
        user = self.request.user
        if not _is_internal_archive_reader(user):
            raise PermissionDenied("You do not have permission to post announcements.")

        announcement = serializer.save(author=user)
        notify_announcement_created(announcement, actor_user=user)

class DashboardStatsView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        from django.core.cache import cache

        cached_stats = cache.get(DASHBOARD_STATS_CACHE_KEY)
        if cached_stats is not None:
            return Response(cached_stats)

        today = timezone.localdate()
        age_15_date = sub_years(today, 15)
        age_18_date = sub_years(today, 18)
        age_31_date = sub_years(today, 31)
        age_60_date = sub_years(today, 60)
        age_80_date = sub_years(today, 80)

        residents = Resident.objects.filter(is_approved=True)
        households = Household.objects.all()

        agg = residents.aggregate(
            total_residents=Count('id'),
            welfare_count=Count('id', filter=build_vulnerable_resident_q(today)),
            registered_voters=Count(
                'id',
                filter=Q(is_registered_voter=True) & (Q(birth_date__lte=age_18_date) | Q(birth_date__isnull=True)),
            ),
            youth_residents=Count('id', filter=Q(birth_date__lte=age_15_date, birth_date__gt=age_31_date)),
            minors_count=Count('id', filter=Q(birth_date__gt=age_18_date)),
            fourps_count=Count('id', filter=Q(is_4ps_beneficiary=True)),
            pwd_count=Count('id', filter=Q(is_pwd=True)),
            solo_count=Count('id', filter=Q(is_solo_parent=True)),
            senior_count=Count('id', filter=Q(birth_date__lte=age_60_date) | Q(is_senior_citizen=True)),
            indigenous_count=Count('id', filter=Q(is_indigenous=True)),
            ofw_count=Count('id', filter=Q(is_ofw=True)),
            oos_count=Count('id', filter=Q(is_out_of_school=True)),
        )

        total_residents = agg.get('total_residents') or 0
        welfare_count = agg.get('welfare_count') or 0
        registered_voters = agg.get('registered_voters') or 0
        youth_residents = agg.get('youth_residents') or 0

        welfare_data = [
            {"name": "Minors (<18)", "value": agg.get('minors_count') or 0},
            {"name": "4Ps", "value": agg.get('fourps_count') or 0},
            {"name": "PWD", "value": agg.get('pwd_count') or 0},
            {"name": "Solo Parent", "value": agg.get('solo_count') or 0},
            {"name": "Senior", "value": agg.get('senior_count') or 0},
            {"name": "Indigenous", "value": agg.get('indigenous_count') or 0},
            {"name": "OFW", "value": agg.get('ofw_count') or 0},
            {"name": "Out of School", "value": agg.get('oos_count') or 0},
        ]

        voter_data = [
            {"name": "Registered", "value": registered_voters},
            {"name": "Not Registered", "value": max(0, total_residents - registered_voters)},
        ]

        age_brackets = [
            ("Under 5 years old", 0, 4),
            ("5-9 years old", 5, 9),
            ("10-14 years old", 10, 14),
            ("15-19 years old", 15, 19),
            ("20-24 years old", 20, 24),
            ("25-29 years old", 25, 29),
            ("30-34 years old", 30, 34),
            ("35-39 years old", 35, 39),
            ("40-44 years old", 40, 44),
            ("45-49 years old", 45, 49),
            ("50-54 years old", 50, 54),
            ("55-59 years old", 55, 59),
            ("60-64 years old", 60, 64),
            ("65-69 years old", 65, 69),
            ("70-74 years old", 70, 74),
            ("75-79 years old", 75, 79),
        ]

        bracket_annotations = {'total': Count('id')}
        for idx, (_, min_age, max_age) in enumerate(age_brackets):
            min_date = sub_years(today, min_age)
            max_date = sub_years(today, max_age + 1)
            bracket_annotations[f'b_{idx}'] = Count('id', filter=Q(birth_date__lte=min_date, birth_date__gt=max_date))
        bracket_annotations['b_80'] = Count('id', filter=Q(birth_date__lte=age_80_date))

        sex_rows = list(residents.values('sex').annotate(**bracket_annotations))
        gender_data = [{"name": row['sex'], "value": row['total']} for row in sex_rows]
        by_sex = {row['sex']: row for row in sex_rows}

        age_data = [
            {
                "name": name,
                "Male": by_sex.get('Male', {}).get(f'b_{idx}', 0),
                "Female": by_sex.get('Female', {}).get(f'b_{idx}', 0),
            }
            for idx, (name, _, _) in enumerate(age_brackets)
        ]
        age_data.append({
            "name": "80 years old and over",
            "Male": by_sex.get('Male', {}).get('b_80', 0),
            "Female": by_sex.get('Female', {}).get('b_80', 0),
        })

        purok_data = list(residents.values(name=RESIDENT_ALLEY_NAME).annotate(value=Count('id')))

        civil_data = list(residents.values('civil_status').annotate(value=Count('id')))
        for c in civil_data:
            c['name'] = c.pop('civil_status') or 'Unknown'

        housing_data = list(households.values('housing_status').annotate(value=Count('id')))
        for h in housing_data:
            h['name'] = h.pop('housing_status') or 'Unknown'

        stats = {
            "total_residents": total_residents,
            "welfare_beneficiaries": welfare_count,
            "registered_voters": registered_voters,
            "youth_residents": youth_residents,
            "chatbot_queries": AiQueryStatistic.objects.count(),
            "charts": {
                "monthly_ai": list(
                    AiQueryStatistic.objects.filter(created_at__year=today.year)
                    .values('created_at__month')
                    .annotate(ai=Count('id'))
                    .order_by('created_at__month')
                ),
                "gender": gender_data,
                "welfare": welfare_data,
                "voter": voter_data,
                "age": age_data,
                "purok": purok_data,
                "civil_status": civil_data,
                "housing_status": housing_data,
            },
        }
        cache.set(DASHBOARD_STATS_CACHE_KEY, stats, timeout=600)
        return Response(stats)

def _is_staff_analytics_user(user) -> bool:
    return bool(
        user
        and user.is_authenticated
        and (user.is_superuser or get_user_role(user) in {'ADMIN', 'STAFF', 'SECRETARY', 'CAPTAIN'})
    )


def _normalize_ai_history(raw_history):
    """Sanitizes up to the last 12 multi-turn messages for Gemini contents format."""
    if not isinstance(raw_history, list):
        return []
    contents = []
    for entry in raw_history[-12:]:
        if not isinstance(entry, dict):
            continue
        raw_role = str(entry.get('role', '')).strip().lower()
        text = normalize_whitespace(entry.get('text', ''))[:1200]
        if not text:
            continue
        if raw_role in ('user', 'human'):
            gemini_role = 'user'
        elif raw_role in ('assistant', 'model', 'bot'):
            gemini_role = 'model'
        else:
            continue
        contents.append({'role': gemini_role, 'parts': [text]})
    return contents


def _extract_gemini_reply(chat_response) -> str:
    """Safely extracts response text without raising ValueError on blocked/empty candidates."""
    candidates = getattr(chat_response, 'candidates', None) or []
    for candidate in candidates:
        content = getattr(candidate, 'content', None)
        parts = getattr(content, 'parts', None) or []
        chunks = [str(getattr(part, 'text', '')) for part in parts if getattr(part, 'text', '')]
        joined = '\n'.join(chunks).strip()
        if joined:
            return joined
    try:
        return str(chat_response.text or '').strip()
    except (ValueError, AttributeError):
        return ''


def _validate_ai_prompt_and_key(request, *, unconfigured_error):
    user_prompt = normalize_whitespace(request.data.get('prompt', ''))
    if not user_prompt:
        return None, Response({"error": "Prompt is required."}, status=status.HTTP_400_BAD_REQUEST)
    if len(user_prompt) > 1000:
        return None, Response(
            {"error": "Prompt must be 1000 characters or fewer."},
            status=status.HTTP_400_BAD_REQUEST,
        )
    if not getattr(settings, 'GOOGLE_API_KEY', None):
        return None, Response(
            {"error": unconfigured_error},
            status=status.HTTP_503_SERVICE_UNAVAILABLE,
        )
    return user_prompt, None


def _run_gemini_chat(request, *, user_prompt, system_instruction, log_label, generic_error):
    """Executes a validated single- or multi-turn Gemini request with uniform timeout and error mapping."""
    try:
        history_contents = _normalize_ai_history(request.data.get('history'))
        contents = [*history_contents, {'role': 'user', 'parts': [user_prompt]}]
        model = genai.GenerativeModel(
            model_name="gemini-3.5-flash-lite",
            system_instruction=system_instruction,
        )
        chat_response = model.generate_content(
            contents,
            request_options={'timeout': 25},
        )
        reply_text = _extract_gemini_reply(chat_response)
        if not reply_text:
            return None, Response(
                {"error": "Unable to generate a response for that query. Please rephrase and try again."},
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )
        return reply_text, None
    except Exception as exc:
        err_lower = str(exc).lower()
        if 'resourceexhausted' in exc.__class__.__name__.lower() or '429' in err_lower or 'quota' in err_lower:
            logger.warning("%s rate-limited upstream: %s", log_label, exc)
            return None, Response(
                {"error": "AI service quota is temporarily busy. Please wait a moment and try again."},
                status=status.HTTP_429_TOO_MANY_REQUESTS,
            )
        logger.exception("%s Error", log_label)
        return None, Response(
            {"error": generic_error},
            status=status.HTTP_503_SERVICE_UNAVAILABLE,
        )


class StaffDemographicsAiView(APIView):
    permission_classes = [IsAuthenticated]

    def get_throttles(self):
        if getattr(self.request, 'method', 'GET') == 'POST':
            return [StaffAiThrottle()]
        return []

    def _require_staff(self, request):
        if not _is_staff_analytics_user(request.user):
            raise PermissionDenied(
                "Access denied. Demographics intelligence is restricted to administrative staff."
            )

    def get(self, request):
        self._require_staff(request)
        analytics = get_cached_demographics_analytics()
        return Response(analytics['briefing'])

    def post(self, request):
        self._require_staff(request)

        user_prompt, err_resp = _validate_ai_prompt_and_key(
            request,
            unconfigured_error="Demographic Intelligence AI is not configured on this server.",
        )
        if err_resp:
            return err_resp

        try:
            analytics = get_cached_demographics_analytics()
            context_block = analytics['prompt_context']

            system_instruction = f"""
You are the Barangay Executive Data Analyst assisting Barangay Officials (Punong Barangay, Secretary, Staff, and Administrators).
Answer analytical, demographic, labor-force, housing, and planning questions based strictly on the verified aggregate census data below.

{context_block}

CRITICAL GUIDELINES:
- Quote ONLY figures present in the sections above; NEVER invent, extrapolate, or guess numbers not provided.
- Notice [RBI FORM C PARITY METRICS] matches the official RBI Form C table directly. Cite exact percentages, rates, and pre-ranked Alley hotspots when relevant.
- Yearly vs. monthly snapshot rule: For completed past years, use the December snapshot of that year; for the current in-progress year, cite [LIVE CENSUS] and/or the latest available monthly snapshot with exact dates—NEVER sum monthly snapshots together.
- Structure detailed responses cleanly using Markdown headings (###), bulleted lists (- **Metric:** value), and numbered Recommended Barangay Actions. Do NOT use Markdown pipe tables (`| ... |`).
- Strict Privacy Policy: If asked about specific individuals or household addresses, state that individual PII is protected under the Data Privacy Act (RA 10173) and only aggregate figures are accessible.
"""
        except Exception:
            logger.exception("Staff AI Context Build Error")
            return Response(
                {"error": "Failed to analyze demographic data. Please try again later."},
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )

        reply_text, chat_err = _run_gemini_chat(
            request,
            user_prompt=user_prompt,
            system_instruction=system_instruction,
            log_label="Staff AI Analytics",
            generic_error="Failed to analyze demographic data. Please try again later.",
        )
        if chat_err:
            return chat_err

        return Response({
            "reply": reply_text,
            "as_of_date": analytics['briefing']['as_of_date'],
        })

class AiAssistantView(APIView):
    permission_classes = [AllowAny]
    throttle_classes = [AiChatThrottle]

    def post(self, request):
        user_prompt, err_resp = _validate_ai_prompt_and_key(
            request,
            unconfigured_error="The AI assistant is not configured on this server.",
        )
        if err_resp:
            return err_resp

        try:
            from .models import BarangaySettings, EmergencyContact, BarangayOfficial, BarangayFAQ

            settings_obj = BarangaySettings.objects.first()
            if settings_obj and not getattr(settings_obj, 'ai_chatbot_enabled', True):
                return Response(
                    {"error": "AI Assistant is temporarily disabled by the barangay administration."},
                    status=status.HTTP_503_SERVICE_UNAVAILABLE,
                )

            # 1. Fetch live context from the database
            contacts = EmergencyContact.objects.all().order_by('category', 'order')
            officials = BarangayOfficial.objects.filter(is_active=True).prefetch_related('committee_tabs').order_by('order')
            faqs = BarangayFAQ.objects.filter(is_active=True).order_by('category', 'order', 'id')
            announcements_context = build_announcements_ai_context()

            # 2. Build Context Strings
            b_name = settings_obj.barangay_name if settings_obj else "the Barangay"

            settings_context = ""
            if settings_obj:
                operating_hrs = getattr(settings_obj, 'operating_hours', 'Monday – Friday: 8:00 AM – 5:00 PM')
                advisory_msg = settings_obj.advisory_banner_text if getattr(settings_obj, 'show_advisory_banner', False) and getattr(settings_obj, 'advisory_banner_text', '') else 'No active emergency advisory.'
                active_alleys = sorted(
                    Alley.objects.filter(is_active=True).values_list('name', flat=True),
                    key=natural_sort_key,
                )
                purok_summary = ", ".join(active_alleys) or "None recorded"
                settings_context = f"""
                Barangay Name: {settings_obj.barangay_name}
                Address: {settings_obj.barangay_hall_address}
                Contact Number: {settings_obj.official_contact_number}
                Contact Email: {settings_obj.official_contact_email}
                Operating Hours / Schedule: {operating_hrs}
                Active Advisory: {advisory_msg}
                Classification: {settings_obj.barangay_classification}, {settings_obj.barangay_city}, {settings_obj.barangay_province}, {settings_obj.barangay_region}
                Alleys / Puroks: {purok_summary}
                Registered Residents: {settings_obj.registered_residents_override if settings_obj.registered_residents_override and settings_obj.registered_residents_override > 0 else Resident.objects.filter(is_approved=True).count()}
                
                History: {settings_obj.history_text}
                Location & Geography: {settings_obj.location_geography_text}
                Community & Culture: {settings_obj.community_culture_text}
                Services & Facilities: {settings_obj.services_facilities_text}
                """

            contacts_context = "\n".join([f"- {c.name} ({c.category}): {c.phone} - {c.description}" for c in contacts])
            officials_context = "\n".join([f"- {o.name} (Position: {o.position}, Committee: {o.committee})" for o in officials])
            faqs_context = "\n".join([f"- [{f.get_category_display()}] Q: {f.question}\n  A: {f.answer}" for f in faqs])
            if not faqs_context:
                faqs_context = "No custom FAQs recorded yet."

            # 3. Construct System Instruction
            system_instruction = f"""
            You are the official AI Assistant for {b_name}. 
            Your job is to help residents with local government services, inquiries, and posted barangay announcements.
            
            Here is the official, live data for your barangay. You MUST use this data to answer questions accurately. Do not invent information.
            
            [BARANGAY DETAILS & OPERATING HOURS]
            {settings_context}
            
            [EMERGENCY CONTACTS]
            {contacts_context}
            
            [BARANGAY OFFICIALS & COUNCIL]
            {officials_context}

            [OFFICIAL KNOWLEDGE BASE & FAQS (FEES, CLEARANCES, REQUIREMENTS & PROCEDURES)]
            {faqs_context}

            [ACTIVE BARANGAY ANNOUNCEMENTS & UPCOMING EVENTS]
            {announcements_context}
            
            Guidelines:
            - STRICT ANNOUNCEMENT & EVENT GROUNDING RULE: When answering ANY question about barangay announcements, upcoming or ongoing events, event schedules, event details, urgent advisories, or cancellations, you MUST base your answer EXCLUSIVELY on the records listed inside [ACTIVE BARANGAY ANNOUNCEMENTS & UPCOMING EVENTS] above.
            - NEVER invent, guess, or assume venues, dates, times, eligibility rules, fees, contacts, or requirements not explicitly written in an active announcement above.
            - If a matching announcement omits a requested detail (for example, venue or exact registration requirements), explicitly state that the posted announcement does not specify that detail (and mention that an attachment is available on the Announcements page if noted above).
            - If no active announcement covers an event or topic a resident asks about, clearly state that there is currently no active announcement regarding it.
            - NEVER tell a resident that a [CANCELLED] announcement's event is proceeding; clearly state it is CANCELLED and share the recorded cancellation reason and original schedule if present.
            - Do NOT apply [OFFICIAL KNOWLEDGE BASE & FAQS] answers to questions specifically asking about posted announcements or upcoming events unless an active announcement explicitly states it.
            - If residents ask about clearances, certificate fees, or requirements, refer strictly to the Knowledge Base & FAQs section above. Give the specific fee (e.g. ₱50.00 for employment, free for first-time jobseekers, ₱0 for indigency) and requirements.
            - If residents ask about operating hours or office schedule, provide the official hours from the details above.
            - If there is an active emergency advisory, remind residents if relevant to their inquiry.
            - If asked about contact numbers, provide the specific hotlines from the Emergency Contacts list.
            - If asked about who is in charge of something, check the Barangay Officials list and their committees.
            - Keep your answers concise, friendly, and professional. Use formatting (bullet points, bold text) to make it easy to read.
            - You may reply in English or Tagalog/Filipino depending on the language used by the resident.
            - If someone asks a question completely unrelated to the barangay or local government, politely decline to answer and redirect them to barangay services.
            """
        except Exception:
            logger.exception("AI Assistant Context Build Error")
            return Response(
                {"error": "The AI is currently unavailable. Please try again later."},
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )

        reply_text, chat_err = _run_gemini_chat(
            request,
            user_prompt=user_prompt,
            system_instruction=system_instruction,
            log_label="Resident AI Assistant",
            generic_error="The AI is currently unavailable. Please try again later.",
        )
        if chat_err:
            return chat_err

        # --- Only attach the user if they are actually logged in ---
        user_instance = request.user if request.user.is_authenticated else None

        AiQueryStatistic.objects.create(
            user=user_instance, # This will safely be NULL for public residents
            prompt=user_prompt,
            response=reply_text
        )
        return Response({"reply": reply_text})



class DocumentPagination(PageNumberPagination):
    page_size = 10
    page_size_query_param = 'page_size'

class OfficialDocumentViewSet(viewsets.ModelViewSet):
    queryset = OfficialDocument.objects.all()
    serializer_class = OfficialDocumentSerializer
    permission_classes = [IsInternalUser]
    pagination_class = DocumentPagination
    
    filter_backends = [DjangoFilterBackend, filters.SearchFilter, OrderingFilter]
    filterset_fields = ['document_type', 'is_archived'] 
    search_fields = ['title']
    ordering_fields = ['title', 'document_type', 'uploaded_at']
    ordering = ['-uploaded_at'] 




    
    def get_queryset(self):
        qs = OfficialDocument.objects.select_related(
            'uploaded_by', 'uploaded_by__otp_profile', 'uploaded_by__resident_profile'
        ).all().order_by('-uploaded_at')
        if not (self.request.user.is_superuser or get_user_role(self.request.user) == 'ADMIN'):
            qs = qs.filter(admin_only=False)
        return qs

    def perform_destroy(self, instance):
        from django.core.files.storage import default_storage
        file_name = instance.file.name if instance.file else ''
        instance.delete()
        if file_name:
            transaction.on_commit(lambda name=file_name: default_storage.delete(name))

    @action(detail=True, methods=['post'], permission_classes=[IsInternalUser])
    def archive(self, request, pk=None):
        document = self.get_object()
        document.is_archived = True
        document.save()
        return Response({'status': 'archived'})

    def perform_create(self, serializer):
        serializer.save(uploaded_by=self.request.user)

    @action(detail=False, methods=['post'], permission_classes=[IsInternalUser])
    def bulk_delete(self, request):
        from django.core.files.storage import default_storage
        ids = request.data.get('ids', [])
        documents = list(self.get_queryset().filter(id__in=ids))
        for doc in documents:
            file_name = doc.file.name if doc.file else ''
            doc._change_reason = "Bulk Deleted from Archives"
            doc.delete()
            if file_name:
                transaction.on_commit(lambda name=file_name: default_storage.delete(name))
        return Response(status=204)

    @action(detail=False, methods=['post'], permission_classes=[IsInternalUser])
    def bulk_archive(self, request):
        ids = request.data.get('ids', [])
        documents = self.get_queryset().filter(id__in=ids)
        for doc in documents:
            doc.is_archived = True
            doc._change_reason = "Bulk Archived"
            doc.save()
        return Response(status=204)

# ==========================================
# 9. ADMIN HUB & AUDIT LOGS
# ==========================================
class AdminAuditLogAPIView(APIView):
    permission_classes = [IsAdminUser]

    def get(self, request):

        # Query Parameters
        page = int(request.GET.get('page', 1))
        page_size = int(request.GET.get('page_size', 50))
        export = request.GET.get('export', 'false').lower() == 'true'
        
        # Filters
        action_filter = request.GET.get('action', '')
        user_filter = request.GET.get('user', '')
        model_filter = request.GET.get('model', '')
        start_date = request.GET.get('start_date', '')
        end_date = request.GET.get('end_date', '')

        # Action mapping to simple-history types
        action_map_reverse = {'Created': '+', 'Updated': '~', 'Deleted': '-'}

        def apply_filters(queryset, is_session_log=False, is_ai_query=False):
            if start_date:
                queryset = queryset.filter(history_date__gte=start_date)
            if end_date:
                # Add 1 day to include the entire end_date
                try:
                    end_date_obj = datetime.strptime(end_date, '%Y-%m-%d') + timedelta(days=1)
                    queryset = queryset.filter(history_date__lt=end_date_obj)
                except ValueError:
                    pass
            if action_filter:
                if action_filter == 'Session Event':
                    if not is_session_log:
                        return queryset.none()
                elif action_filter in action_map_reverse:
                    if is_session_log:
                        return queryset.none()
                    if is_ai_query:
                        if action_filter != 'Created':
                            return queryset.none()
                    else:
                        queryset = queryset.filter(history_type=action_map_reverse[action_filter])
            if user_filter:
                if is_session_log or is_ai_query:
                    queryset = queryset.filter(
                        Q(user__username__icontains=user_filter)
                        | Q(user__otp_profile__display_name__icontains=user_filter)
                        | Q(user__resident_profile__first_name__icontains=user_filter)
                        | Q(user__resident_profile__last_name__icontains=user_filter)
                    )
                else:
                    queryset = queryset.filter(
                        Q(history_user__username__icontains=user_filter)
                        | Q(history_user__otp_profile__display_name__icontains=user_filter)
                        | Q(history_user__resident_profile__first_name__icontains=user_filter)
                        | Q(history_user__resident_profile__last_name__icontains=user_filter)
                    )
            return queryset

        # 1. Fetch the logs from all tracked models based on model_filter
        querysets = []
        if not model_filter or model_filter == 'Resident':
            querysets.append(apply_filters(Resident.history.all()))
        if not model_filter or model_filter == 'UserProfile':
            querysets.append(apply_filters(UserProfile.history.all()))
        if not model_filter or model_filter == 'BarangayOfficial':
            querysets.append(apply_filters(BarangayOfficial.history.all()))
        if not model_filter or model_filter == 'OfficialCommitteeMembership':
            querysets.append(apply_filters(OfficialCommitteeMembership.history.all()))
        if not model_filter or model_filter == 'OfficialTab':
            querysets.append(apply_filters(OfficialTab.history.all()))
        if not model_filter or model_filter == 'BarangayFAQ':
            querysets.append(apply_filters(BarangayFAQ.history.all()))
        if not model_filter or model_filter == 'BarangaySettings':
            querysets.append(apply_filters(BarangaySettings.history.all()))
        if not model_filter or model_filter == 'EmergencyContact':
            querysets.append(apply_filters(EmergencyContact.history.all()))
        if not model_filter or model_filter == 'Announcement':
            querysets.append(apply_filters(Announcement.history.all()))
        if not model_filter or model_filter == 'Event':
            querysets.append(apply_filters(Event.history.all()))
        if not model_filter or model_filter == 'OfficialDocument':
            querysets.append(apply_filters(OfficialDocument.history.all()))
        if not model_filter or model_filter == 'ResidentAttachment':
            querysets.append(apply_filters(ResidentAttachment.history.all()))
        if not model_filter or model_filter == 'Household':
            querysets.append(apply_filters(Household.history.all()))
        if not model_filter or model_filter == 'Alley':
            querysets.append(apply_filters(Alley.history.all()))
        if not model_filter or model_filter == 'DemographicSnapshot':
            querysets.append(apply_filters(DemographicSnapshot.history.all()))
        if not model_filter or model_filter == 'AiQueryStatistic':
            querysets.append(
                apply_filters(
                    AiQueryStatistic.objects.annotate(history_date=F('created_at')).all(),
                    is_ai_query=True,
                )
            )
        if not model_filter or model_filter == 'SessionLog':
            querysets.append(apply_filters(SessionLog.objects.all(), is_session_log=True))

        # 2. Combine and sort
        combined_logs = sorted(
            chain(*querysets),
            key=attrgetter('history_date'),
            reverse=True
        )

        total_logs = len(combined_logs)

        # Apply Pagination if not exporting
        if not export:
            start_index = (page - 1) * page_size
            end_index = start_index + page_size
            paginated_logs = combined_logs[start_index:end_index]
            total_pages = math.ceil(total_logs / page_size) if total_logs > 0 else 1
        else:
            paginated_logs = combined_logs
            total_pages = 1

        # Batch-load Users (with otp_profile and resident_profile) referenced on this page to avoid N+1 queries
        needed_user_ids = set()
        for record in paginated_logs:
            model_name = record.__class__.__name__.replace('Historical', '')
            if model_name in ('SessionLog', 'AiQueryStatistic') and getattr(record, 'user_id', None):
                needed_user_ids.add(record.user_id)
            else:
                if getattr(record, 'history_user_id', None):
                    needed_user_ids.add(record.history_user_id)
                if model_name == 'UserProfile' and getattr(record, 'user_id', None):
                    needed_user_ids.add(record.user_id)

        user_map = {
            u.id: u
            for u in User.objects.select_related('otp_profile', 'resident_profile').filter(id__in=needed_user_ids)
        } if needed_user_ids else {}

        model_display_map = {
            'OfficialTab': 'Council Tab',
            'BarangayFAQ': 'Barangay FAQ',
            'OfficialCommitteeMembership': 'Committee Membership',
            'ResidentAttachment': 'Resident Attachment',
            'DemographicSnapshot': 'Demographic Snapshot',
        }

        alley_names = dict(Alley.objects.values_list('id', 'name'))
        log_data = []
        for record in paginated_logs:
            action_map = {'+': 'Created', '~': 'Updated', '-': 'Deleted', '*': 'Session Event'}
            model_name = record.__class__.__name__.replace('Historical', '')

            if model_name == 'SessionLog':
                session_user_id = getattr(record, 'user_id', None)
                session_user = user_map.get(session_user_id) if session_user_id else None
                if session_user:
                    action_user = format_user_attribution(session_user)
                elif session_user_id:
                    action_user = "Deleted User"
                else:
                    action_user = "Anonymous / Unknown"
                log_data.append({
                    "id": record.history_id,
                    "model": "Session",
                    "action": "Session Event",
                    "user": action_user,
                    "user_username": session_user.username if session_user else None,
                    "user_display_name": resolve_user_display_name(session_user) if session_user else None,
                    "target": "Authentication",
                    "date": record.history_date.isoformat(),
                    "details": record.action,
                })
                continue

            if model_name == 'AiQueryStatistic':
                ai_user_id = getattr(record, 'user_id', None)
                ai_user = user_map.get(ai_user_id) if ai_user_id else None
                if ai_user:
                    action_user = format_user_attribution(ai_user)
                elif ai_user_id:
                    action_user = "Deleted User"
                else:
                    action_user = "Guest / Public"
                log_data.append({
                    "id": f"ai_{record.id}",
                    "model": "AI Query",
                    "action": "Created",
                    "user": action_user,
                    "user_username": ai_user.username if ai_user else None,
                    "user_display_name": resolve_user_display_name(ai_user) if ai_user else None,
                    "target": "AI Assistant Query",
                    "date": record.created_at.isoformat(),
                    "details": (record.prompt or '')[:160],
                })
                continue

            # Detail Calculation
            details = ""
            if record.history_type == '~':
                prev_record = record.prev_record
                if prev_record:
                    delta = record.diff_against(prev_record)
                    changes = []
                    for change in delta.changes:
                        if change.field == 'alley':
                            changes.append(f"alley: {alley_names.get(change.old)} -> {alley_names.get(change.new)}")
                            continue
                        changes.append(f"{change.field}: {change.old} -> {change.new}")
                    details = " | ".join(changes)
                else:
                    details = "Updated (No previous record found)"
            elif record.history_type == '+':
                details = "Initial creation"
            elif record.history_type == '-':
                details = "Record deleted permanently"

            change_reason = (getattr(record, 'history_change_reason', None) or '').strip()
            if change_reason:
                details = f"[Reason: {change_reason}] {details}".strip() if details else f"[Reason: {change_reason}]"

            # Dynamic Target Extraction
            target_info = f"ID: {getattr(record, 'id', record.history_id)}"

            try:
                if model_name == "UserProfile":
                    u = user_map.get(getattr(record, 'user_id', None))
                    target_info = format_user_attribution(u) if u else f"User #{getattr(record, 'user_id', getattr(record, 'id', '?'))}"
                elif model_name == "Resident":
                    target_info = f"{getattr(record, 'first_name', '')} {getattr(record, 'last_name', '')}".strip()
                elif model_name == "Household":
                    target_info = f"Household at {getattr(record, 'address', '')[:30]}..."
                elif model_name in ["Announcement", "Event", "OfficialDocument"]:
                    target_info = getattr(record, 'title', target_info)
                elif model_name in ["BarangayOfficial", "EmergencyContact", "OfficialTab", "Alley"]:
                    target_info = getattr(record, 'name', target_info)
                elif model_name == "OfficialCommitteeMembership":
                    pos = getattr(record, 'position', '') or 'Committee Member'
                    target_info = f"Official #{getattr(record, 'official_id', '?')} ({pos})"
                elif model_name == "ResidentAttachment":
                    target_info = f"Resident #{getattr(record, 'resident_id', '?')} ({getattr(record, 'scope', '')})"
                elif model_name == "DemographicSnapshot":
                    target_info = f"Snapshot {getattr(record, 'snapshot_date', '')}".strip()
                elif model_name == "BarangayFAQ":
                    target_info = getattr(record, 'question', target_info)
                elif model_name == "BarangaySettings":
                    target_info = "Global Configuration"
                elif model_name == "Session":
                    target_info = "Authentication"
            except Exception:
                pass

            if not target_info:
                target_info = f"ID: {record.history_id}"

            history_user_id = getattr(record, 'history_user_id', None)
            history_user_obj = user_map.get(history_user_id) if history_user_id else None
            if history_user_obj:
                action_user = format_user_attribution(history_user_obj)
                user_username = history_user_obj.username
                user_display_name = resolve_user_display_name(history_user_obj)
            elif history_user_id:
                action_user = "Deleted User"
                user_username = None
                user_display_name = None
            else:
                action_user = "System"
                user_username = None
                user_display_name = "System"

            display_model = model_display_map.get(model_name, model_name)

            log_data.append({
                "id": record.history_id,
                "model": display_model,
                "target": target_info,
                "action": action_map.get(record.history_type, 'Unknown'),
                "user": action_user,
                "user_username": user_username,
                "user_display_name": user_display_name,
                "date": record.history_date.isoformat(),
                "details": details,
            })

        if export:
            import csv
            response = HttpResponse(content_type='text/csv')
            response['Content-Disposition'] = 'attachment; filename="audit_logs.csv"'
            writer = csv.writer(response)
            writer.writerow(['ID', 'Timestamp', 'User', 'Action', 'Model', 'Target', 'Details'])
            for log in log_data:
                writer.writerow([log['id'], log['date'], log['user'], log['action'], log['model'], log['target'], log['details']])
            return response

        return Response({
            'count': total_logs,
            'num_pages': total_pages,
            'current_page': page,
            'results': log_data
        }, status=status.HTTP_200_OK)


class StaffManagementAPIView(APIView):
    permission_classes = [IsAdminUser]

    def get(self, request):
        staff_profiles = (
            UserProfile.objects.exclude(role='RESIDENT')
            .select_related('user', 'user__otp_profile', 'user__resident_profile')
            .order_by('-user__date_joined')
        )
        
        staff_data = []
        for profile in staff_profiles:
            staff_data.append({
                "id": profile.user.id,
                "username": profile.user.username,
                "display_name": resolve_user_display_name(profile.user),
                "custom_display_name": get_custom_display_name(profile.user),
                "email": profile.user.email,
                "role": profile.role,
                "is_active": profile.user.is_active,
                "date_joined": profile.user.date_joined,
                "must_change_password": profile.must_change_password,
            })
        return Response(staff_data, status=status.HTTP_200_OK)

    def post(self, request):

        raw_username = request.data.get('username')
        password = request.data.get('password')
        email = str(request.data.get('email') or '').strip().lower()
        staff_role = request.data.get('role')
        raw_display_name = request.data.get('display_name')

        if not all([str(raw_username or '').strip(), password, email, staff_role]):
            return Response({"error": "All fields are required."}, status=status.HTTP_400_BAD_REQUEST)

        # --- SECURITY FIX: Strict Whitelist ---
        staff_role_upper = str(staff_role).upper()
        allowed_roles = ['STAFF', 'CAPTAIN']
        
        if staff_role_upper not in allowed_roles:
            return Response(
                {"error": f"Security restriction: You are not authorized to create '{staff_role_upper}' level admin accounts."}, 
                status=status.HTTP_403_FORBIDDEN
            )
        # --------------------------------------

        from rest_framework import serializers as drf_serializers
        try:
            username = validate_username(raw_username, allow_reserved=True, check_unique=True)
            display_name = validate_display_name(raw_display_name, role=staff_role_upper)
            validate_password_strength(password, username=username)
        except drf_serializers.ValidationError as exc:
            return Response({"error": extract_validation_error_message(exc)}, status=status.HTTP_400_BAD_REQUEST)

        # Enforce single active Punong Barangay (CAPTAIN)
        if staff_role_upper == 'CAPTAIN' and UserProfile.objects.filter(role='CAPTAIN', user__is_active=True).exists():
            return Response(
                {"error": "An active Punong Barangay account already exists. You must deactivate or delete the existing Punong Barangay account before registering a new one."},
                status=status.HTTP_400_BAD_REQUEST
            )

        try:
            new_user = User.objects.create_user(username=username, email=email, password=password)
            if staff_role_upper in ['ADMIN', 'STAFF', 'CAPTAIN', 'SECRETARY']:
                new_user.is_staff = True
                new_user.save()
            UserProfile.objects.create(
                user=new_user,
                role=staff_role_upper,
                display_name=display_name,
                must_change_password=True,
            )
            from .models import SessionLog
            SessionLog.objects.create(
                user=request.user,
                action=f"Created {staff_role_upper} Account: {username}"[:50],
            )
            return Response({"message": f"{staff_role_upper} account created successfully."}, status=status.HTTP_201_CREATED)
        except Exception as e:
            return Response({"error": str(e)}, status=status.HTTP_400_BAD_REQUEST)

    def patch(self, request):
        user_id = request.data.get('user_id')
        action_type = request.data.get('action_type')

        if not user_id or not action_type:
            return Response({"error": "User ID and action type required."}, status=status.HTTP_400_BAD_REQUEST)

        try:
            target_user = User.objects.get(id=user_id)
            
            if target_user == request.user:
                return Response({"error": "You cannot modify your own account here."}, status=status.HTTP_400_BAD_REQUEST)

            # --- SECURITY FIX: Admin Modification Protection ---
            target_profile = UserProfile.objects.filter(user=target_user).first()
            requester_role = request.user.otp_profile.role if hasattr(request.user, 'otp_profile') else 'RESIDENT'
            
            if target_profile and target_profile.role == 'ADMIN' and action_type in ['delete_account', 'change_role', 'reset_password']:
                return Response(
                    {"error": "Admin accounts cannot be deleted, have their role changed, or have their passwords reset via the dashboard. Use the Forgot Password page to reset passwords."},
                    status=status.HTTP_403_FORBIDDEN
                )

            if target_profile and target_profile.role in ['CAPTAIN', 'SECRETARY'] and requester_role not in ['CAPTAIN', 'ADMIN']:
                return Response(
                    {"error": f"You do not have clearance to modify a {target_profile.role} account."}, 
                    status=status.HTTP_403_FORBIDDEN
                )

            from .models import SessionLog

            if action_type == 'toggle_status':
                # Double-check protection: Never allow deactivating a Captain or Secretary from the frontend unless you're an ADMIN
                if target_profile.role in ['CAPTAIN', 'SECRETARY'] and requester_role != 'ADMIN':
                    return Response({"error": "Critical system accounts cannot be revoked via the dashboard."}, status=status.HTTP_403_FORBIDDEN)
                
                # If activating an account that has role CAPTAIN, ensure no other active CAPTAIN exists
                if not target_user.is_active and target_profile.role == 'CAPTAIN':
                    if UserProfile.objects.filter(role='CAPTAIN', user__is_active=True).exclude(user=target_user).exists():
                        return Response(
                            {"error": "Cannot activate this Punong Barangay account because another active Punong Barangay account already exists. Deactivate or delete the active one first."},
                            status=status.HTTP_400_BAD_REQUEST
                        )

                target_user.is_active = not target_user.is_active
                target_user.save()
                status_text = "Activated" if target_user.is_active else "Deactivated"
                SessionLog.objects.create(user=request.user, action=f"Account {status_text}: {target_user.username}"[:50])
                return Response({"message": f"Account {status_text} successfully."}, status=status.HTTP_200_OK)
            
            elif action_type == 'reset_password':
                new_password = request.data.get('new_password')
                if not new_password:
                    return Response({"error": "New password is required."}, status=status.HTTP_400_BAD_REQUEST)
                from rest_framework import serializers as drf_serializers
                try:
                    validate_password_strength(new_password, username=target_user.username)
                except drf_serializers.ValidationError as exc:
                    return Response({"error": extract_validation_error_message(exc)}, status=status.HTTP_400_BAD_REQUEST)
                target_user.set_password(new_password)
                target_user.save()
                if target_profile:
                    target_profile.must_change_password = True
                    target_profile.save()
                SessionLog.objects.create(user=request.user, action=f"Reset Password for {target_user.username}"[:50])
                return Response({"message": "Password reset successfully."}, status=status.HTTP_200_OK)

            elif action_type == 'delete_account':
                if target_profile and target_profile.role in ['CAPTAIN', 'SECRETARY'] and requester_role != 'ADMIN':
                    return Response({"error": "Critical system accounts cannot be deleted."}, status=status.HTTP_403_FORBIDDEN)
                deleted_name = target_user.username
                target_user.delete()
                SessionLog.objects.create(user=request.user, action=f"Deleted Account: {deleted_name}"[:50])
                return Response({"message": "Account permanently deleted."}, status=status.HTTP_200_OK)

            elif action_type == 'change_role':
                new_role = request.data.get('new_role')
                if not new_role:
                    return Response({"error": "New role is required."}, status=status.HTTP_400_BAD_REQUEST)
                
                new_role = new_role.upper()
                allowed_roles = ['ADMIN', 'STAFF', 'CAPTAIN', 'SECRETARY', 'TREASURER', 'COUNCIL', 'SK', 'TANOD']
                
                if new_role not in allowed_roles:
                    return Response({"error": "Invalid or unauthorized role assignment."}, status=status.HTTP_403_FORBIDDEN)
                
                if target_profile.role in ['CAPTAIN', 'SECRETARY'] and requester_role != 'ADMIN':
                    return Response({"error": "Cannot downgrade critical system accounts."}, status=status.HTTP_403_FORBIDDEN)

                if new_role == 'CAPTAIN' and target_user.is_active:
                    if UserProfile.objects.filter(role='CAPTAIN', user__is_active=True).exclude(user=target_user).exists():
                        return Response(
                            {"error": "An active Punong Barangay account already exists. Deactivate or delete the existing Punong Barangay account first."},
                            status=status.HTTP_400_BAD_REQUEST
                        )

                target_profile.role = new_role
                target_profile.save()
                return Response({"message": f"Role updated to {new_role} successfully."}, status=status.HTTP_200_OK)

            elif action_type == 'update_display_name':
                from rest_framework import serializers as drf_serializers
                target_role = target_profile.role if target_profile else 'RESIDENT'
                try:
                    clean_dn = validate_display_name(request.data.get('display_name'), role=target_role)
                except drf_serializers.ValidationError as exc:
                    return Response({"error": extract_validation_error_message(exc)}, status=status.HTTP_400_BAD_REQUEST)
                profile_obj, _ = UserProfile.objects.get_or_create(user=target_user)
                profile_obj.display_name = clean_dn
                profile_obj._change_reason = f"Admin updated display name for {target_user.username}"[:100]
                profile_obj.save()
                target_user.otp_profile = profile_obj
                SessionLog.objects.create(
                    user=request.user,
                    action=f"Renamed {target_user.username}: {clean_dn or '(Cleared)'}"[:50],
                )
                return Response({
                    "message": "Display name updated successfully.",
                    "display_name": resolve_user_display_name(target_user),
                    "custom_display_name": clean_dn,
                }, status=status.HTTP_200_OK)

            return Response({"error": "Invalid action type."}, status=status.HTTP_400_BAD_REQUEST)

        except User.DoesNotExist:
            return Response({"error": "User not found."}, status=status.HTTP_404_NOT_FOUND)

class SystemSettingsView(APIView):
    
    # 1. ADD THIS METHOD to handle permissions dynamically
    def get_permissions(self):
        if self.request.method == 'GET':
            return [AllowAny()]  # Allows the React frontend to fetch settings without a token
        return [IsAuthenticated()] # Secures POST requests

    def get(self, request):
        settings, created = BarangaySettings.objects.get_or_create(pk=1)

        serializer = BarangaySettingsSerializer(settings)
        return Response(serializer.data, status=status.HTTP_200_OK)

    def post(self, request):
        try:
            role = request.user.otp_profile.role.upper()
        except Exception:
            raise PermissionDenied("User profile not found.")
            
        if role not in ['CAPTAIN', 'SECRETARY', 'ADMIN']:
            raise PermissionDenied("Only Captains and Secretaries can modify system settings.")

        settings, created = BarangaySettings.objects.get_or_create(pk=1)
        save_data = request.data.copy() if hasattr(request.data, 'copy') else dict(request.data)

        if 'migrant_to_nonmigrant_years' in save_data:
            if role != 'ADMIN' and not request.user.is_superuser:
                raise PermissionDenied("Only the Barangay Admin can modify the residency auto-promotion threshold.")

        # Handle removing barangay_seal or captain_image if sent as empty string or 'null'
        if 'barangay_seal' in save_data and not request.FILES.get('barangay_seal'):
            val = str(save_data.get('barangay_seal') or '').strip().lower()
            if val in ['null', 'none', 'undefined', '']:
                settings.barangay_seal = None
                settings.save()
                save_data.pop('barangay_seal', None)

        if 'captain_image' in save_data and not request.FILES.get('captain_image'):
            val = str(save_data.get('captain_image') or '').strip().lower()
            if val in ['null', 'none', 'undefined', '']:
                settings.captain_image = None
                settings.save()
                save_data.pop('captain_image', None)

        if 'registered_residents_override' in save_data:
            val = str(save_data.get('registered_residents_override') or '').strip().lower()
            if val in ['', 'null', 'none', 'undefined', '0']:
                save_data['registered_residents_override'] = None
            else:
                try:
                    save_data['registered_residents_override'] = int(val)
                except ValueError:
                    save_data['registered_residents_override'] = None

        serializer = BarangaySettingsSerializer(settings, data=save_data, partial=True)
        
        if serializer.is_valid():
            serializer.save()
            if 'migrant_to_nonmigrant_years' in save_data:
                promote_elapsed_migrants()
            return Response({"message": "System settings updated successfully."}, status=status.HTTP_200_OK)
        
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

class AiQueryStatisticViewSet(viewsets.ReadOnlyModelViewSet):
    """
    API endpoint that allows AI Query statistics to be viewed by admins/staff.
    """
    queryset = AiQueryStatistic.objects.all().order_by('-created_at')
    serializer_class = AiQueryStatisticSerializer
    permission_classes = [IsAdminUser]
class EmergencyContactViewSet(viewsets.ModelViewSet):
    queryset = EmergencyContact.objects.all().order_by('category', 'order', 'id')
    serializer_class = EmergencyContactSerializer
    
    def get_permissions(self):
        if self.action in ['list', 'retrieve']:
            return [permissions.AllowAny()]
        return [IsInternalUser()]


class AtomicWriteMixin:
    """Wraps create and update operations in a database transaction."""

    def create(self, request, *args, **kwargs):
        with transaction.atomic():
            return super().create(request, *args, **kwargs)

    def update(self, request, *args, **kwargs):
        with transaction.atomic():
            return super().update(request, *args, **kwargs)


class OfficialTabViewSet(AtomicWriteMixin, viewsets.ModelViewSet):
    queryset = OfficialTab.objects.all().order_by('order', 'id')
    serializer_class = OfficialTabSerializer

    def get_permissions(self):
        if self.action in ['list', 'retrieve']:
            return [permissions.AllowAny()]
        return [IsAdminUser()]


class BarangayOfficialViewSet(AtomicWriteMixin, viewsets.ModelViewSet):
    queryset = (
        BarangayOfficial.objects.select_related('tab', 'reports_to')
        .prefetch_related('committee_tabs', 'committee_memberships__tab', 'committee_memberships__reports_to')
        .all()
        .order_by('order', 'id')
    )
    serializer_class = BarangayOfficialSerializer
    
    def get_permissions(self):
        if self.action in ['list', 'retrieve']:
            return [permissions.AllowAny()]
        return [IsAdminUser()]

    def get_queryset(self):
        qs = super().get_queryset()
        tab_id = self.request.query_params.get('tab')
        if tab_id:
            qs = qs.filter(
                Q(tab_id=tab_id) | Q(committee_memberships__tab_id=tab_id)
            ).distinct()
        return qs



class ForceDemographicSnapshotView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request):
        user = request.user
        try:
            role = user.otp_profile.role.upper()
        except Exception:
            return Response({"error": "Unauthorized"}, status=403)
            
        if role not in ['ADMIN', 'SECRETARY', 'CAPTAIN']:
            return Response({"error": "Access denied."}, status=403)
            
        from .scheduler import generate_monthly_snapshot
        
        success = generate_monthly_snapshot()
        if success:
            return Response({"message": "Successfully generated the demographic snapshot for today."})
        else:
            return Response({"error": "Failed to generate snapshot."}, status=500)


class ProtectedMediaView(APIView):
    """
    Secure media serving view.
    Public media (announcements, officials, settings) are publicly accessible.
    Sensitive media (resident IDs, official documents, profile updates) require authenticated internal staff.
    """
    permission_classes = [AllowAny]

    def get(self, request, file_path):
        import os
        import mimetypes
        from django.http import FileResponse, Http404

        safe_path = os.path.normpath(file_path).lstrip('/\\')
        if safe_path.startswith('..') or '..' in safe_path.split(os.path.sep):
            raise Http404("Invalid file path.")

        lower_path = safe_path.replace('\\', '/').lower()
        is_sensitive = any(lower_path.startswith(prefix) for prefix in [
            'residents/', 'official_documents/', 'documents/', 'updates/', 'cert_requirements/'
        ])

        if is_sensitive:
            if not request.user or not request.user.is_authenticated:
                return Response(
                    {"detail": "Authentication required to access this file."}, 
                    status=status.HTTP_401_UNAUTHORIZED
                )
            try:
                role = str(request.user.otp_profile.role).upper()
            except Exception:
                role = ''

            normalized_target = safe_path.replace('\\', '/')
            doc_record = OfficialDocument.objects.filter(file__iexact=normalized_target).first()
            is_admin_only_doc = (
                (doc_record is not None and doc_record.admin_only)
                or (doc_record is None and lower_path.startswith('official_documents/resident_registry_export_'))
            )
            if is_admin_only_doc:
                if not (request.user.is_superuser or role == 'ADMIN'):
                    return Response(
                        {"detail": "Only Barangay Admins may access sensitive PII exports."},
                        status=status.HTTP_403_FORBIDDEN,
                    )

            # Both conditions sit in one filter() so they match the same attachment row.
            is_owner = Resident.objects.filter(
                Q(user=request.user)
                | Q(pending_user=request.user, attachments__scope='PENDING')
                | Q(submitted_by=request.user, user__isnull=True, approval_type='NEW')
                | Q(update_requested_by=request.user, approval_type='UPDATE', attachments__scope='PENDING'),
                attachments__file=normalized_target,
            ).exists()

            if lower_path.startswith('residents/'):
                is_captain_approval_review = (
                    role == 'CAPTAIN'
                    and Resident.objects.filter(
                        request_status='PENDING_APPROVAL',
                        attachments__file=normalized_target,
                    ).exists()
                )
                if not (is_owner or request.user.is_superuser or role == 'ADMIN' or is_captain_approval_review):
                    return Response(
                        {"detail": "Access denied to protected resident identity document."},
                        status=status.HTTP_403_FORBIDDEN,
                    )
            elif not (is_owner or request.user.is_superuser or request.user.is_staff or role in ['ADMIN', 'STAFF', 'CAPTAIN', 'SECRETARY']):
                return Response(
                    {"detail": "Access denied to protected document."}, 
                    status=status.HTTP_403_FORBIDDEN
                )

        full_path = os.path.join(settings.MEDIA_ROOT, safe_path)
        if not os.path.exists(full_path) or not os.path.isfile(full_path):
            raise Http404("File not found.")

        content_type, _ = mimetypes.guess_type(full_path)
        filename = os.path.basename(full_path)
        as_attachment = request.GET.get('download') in ['1', 'true', 'yes']
        if as_attachment:
            SessionLog.objects.create(
                user=request.user if request.user and request.user.is_authenticated else None,
                action=f"Downloaded file: {filename}"[:50],
            )
        return FileResponse(
            open(full_path, 'rb'), 
            content_type=content_type or 'application/octet-stream',
            as_attachment=as_attachment,
            filename=filename
        )

class BarangayFAQViewSet(viewsets.ModelViewSet):
    queryset = BarangayFAQ.objects.all().order_by('order', 'id')
    serializer_class = BarangayFAQSerializer

    def get_permissions(self):
        if self.action in ['list', 'retrieve']:
            return [permissions.AllowAny()]
        return [IsAdminUser()]


class AlleyViewSet(viewsets.ModelViewSet):
    queryset = Alley.objects.all()
    serializer_class = AlleySerializer

    def get_permissions(self):
        if self.action in ['list', 'retrieve']:
            return [permissions.AllowAny()]
        if self.action == 'create':
            return [IsInternalUser()]
        return [IsAdminUser()]

    def list(self, request, *args, **kwargs):
        include_inactive = str(request.query_params.get('include_inactive', '')).lower() in ('1', 'true', 'yes')
        qs = self.get_queryset()
        if not include_inactive:
            qs = qs.filter(is_active=True)
        items = sorted(qs, key=lambda a: (natural_sort_key(a.name), a.id))
        serializer = self.get_serializer(items, many=True)
        return Response(serializer.data)

    def perform_update(self, serializer):
        old_name = serializer.instance.name
        with transaction.atomic():
            new_name = serializer.save().name
            if new_name != old_name:
                # Residents and households hold the key, not the name. Only requests still
                # waiting for approval quote the name the requester picked.
                waiting = Resident.objects.select_for_update().filter(pending_updates__purok__iexact=old_name)
                for resident in waiting:
                    resident.pending_updates['purok'] = new_name
                    resident._change_reason = f"Alley renamed from {old_name} to {new_name}"[:100]
                    resident.save(update_fields=['pending_updates'])

    def destroy(self, request, *args, **kwargs):
        instance = self.get_object()
        resident_refs = Resident.objects.filter(
            Q(household__alley=instance) | Q(household__alley__isnull=True, alley=instance)
        ).count()
        household_refs = instance.households.count()
        snapshot_refs = instance.snapshot_counts.count()
        request_refs = Resident.objects.filter(pending_updates__purok__iexact=instance.name).count()
        if resident_refs or household_refs or snapshot_refs or request_refs:
            return Response(
                {
                    'error': (
                        f'Cannot delete "{instance.name}" because it is assigned to '
                        f'{resident_refs} resident(s) and {household_refs} household(s), '
                        f'and appears in {snapshot_refs} demographic snapshot(s) '
                        f'and {request_refs} waiting request(s). '
                        f'Deactivate it instead.'
                    )
                },
                status=status.HTTP_400_BAD_REQUEST,
            )
        return super().destroy(request, *args, **kwargs)


# ==========================================
# LIVE NOTIFICATIONS & SSE STREAM
# ==========================================
class NotificationListView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        if str(request.query_params.get('catchup', '')).lower() in ('1', 'true', 'yes'):
            check_and_notify_unlinked_adult_members(target_head_user=request.user)

        base_qs = Notification.objects.filter(recipient=request.user)
        unread_count = base_qs.filter(read_at__isnull=True).count()
        items = list(base_qs.order_by('-created_at', '-id')[:30])
        return Response({
            'unread_count': unread_count,
            'results': NotificationSerializer(items, many=True).data,
        })


class NotificationMarkReadView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request, notif_id):
        notif = Notification.objects.filter(pk=notif_id, recipient=request.user).first()
        if not notif:
            return Response({'error': 'Notification not found.'}, status=status.HTTP_404_NOT_FOUND)
        if not notif.is_read:
            notif.read_at = timezone.now()
            notif.save(update_fields=['read_at'])
        unread_count = Notification.objects.filter(recipient=request.user, read_at__isnull=True).count()
        return Response({'status': 'ok', 'unread_count': unread_count})


class NotificationMarkAllReadView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request):
        Notification.objects.filter(recipient=request.user, read_at__isnull=True).update(
            read_at=timezone.now(),
        )
        return Response({'status': 'ok', 'unread_count': 0})


@never_cache
def notification_stream_view(request):
    """
    Bounded Server-Sent Events (SSE) endpoint backed by in-process Condition wakeups +
    indexed PostgreSQL cursor checks. Bypasses DRF content negotiation (avoiding HTTP 406
    for Accept: text/event-stream) while sharing CookieJWTAuthentication.
    """
    from django.db import connections
    from .authentication import CookieJWTAuthentication

    if request.method != 'GET':
        return HttpResponse(status=405)

    user = None
    try:
        auth_result = CookieJWTAuthentication().authenticate(request)
        if auth_result is not None:
            user = auth_result[0]
    except Exception:
        user = None

    if not user or not getattr(user, 'is_authenticated', False) or not getattr(user, 'is_active', False):
        return HttpResponse(
            json.dumps({'detail': 'Authentication required.'}),
            status=401,
            content_type='application/json',
        )

    try:
        after_id = max(int(request.GET.get('after_id') or 0), 0)
    except (TypeError, ValueError):
        after_id = 0

    once_only = str(request.GET.get('once', '')).lower() in ('1', 'true', 'yes')
    user_id = user.pk

    def _format_sse(event_name: str, payload: dict) -> str:
        return f"event: {event_name}\ndata: {json.dumps(payload)}\n\n"

    def event_stream():
        waiter = register_user_waiter(user_id)
        last_id = after_id
        try:
            missed_qs = Notification.objects.filter(recipient_id=user_id, id__gt=last_id).order_by('id')[:20]
            missed = list(missed_qs)
            if missed:
                last_id = max(last_id, missed[-1].id)
            unread_count = Notification.objects.filter(recipient_id=user_id, read_at__isnull=True).count()
            yield _format_sse('snapshot', {
                'unread_count': unread_count,
                'notifications': NotificationSerializer(missed, many=True).data,
            })

            if once_only:
                return

            deadline = time.monotonic() + 45.0
            last_heartbeat = time.monotonic()

            while time.monotonic() < deadline:
                if all(not conn.in_atomic_block for conn in connections.all()):
                    close_old_connections()
                triggered = waiter.wait(timeout=2.5)
                waiter.clear()

                new_items = list(Notification.objects.filter(recipient_id=user_id, id__gt=last_id).order_by('id')[:20])
                if new_items:
                    last_id = max(last_id, new_items[-1].id)
                    unread_count = Notification.objects.filter(recipient_id=user_id, read_at__isnull=True).count()
                    yield _format_sse('notifications', {
                        'unread_count': unread_count,
                        'notifications': NotificationSerializer(new_items, many=True).data,
                    })
                    last_heartbeat = time.monotonic()
                elif triggered or (time.monotonic() - last_heartbeat >= 15.0):
                    unread_count = Notification.objects.filter(recipient_id=user_id, read_at__isnull=True).count()
                    yield _format_sse('heartbeat', {'unread_count': unread_count})
                    last_heartbeat = time.monotonic()
        finally:
            unregister_user_waiter(user_id, waiter)
            if not once_only and all(not conn.in_atomic_block for conn in connections.all()):
                close_old_connections()

    response = StreamingHttpResponse(event_stream(), content_type='text/event-stream')
    response['Cache-Control'] = 'no-cache, no-transform'
    response['X-Accel-Buffering'] = 'no'
    return response


# ==========================================
# CUSTOM PRODUCTION ERROR HANDLERS (F-004)
# ==========================================
def custom_bad_request(request, exception=None):
    from django.http import JsonResponse
    return JsonResponse({'error': 'Bad Request', 'detail': 'The request could not be processed.'}, status=400)

def custom_permission_denied(request, exception=None):
    from django.http import JsonResponse
    return JsonResponse({'error': 'Forbidden', 'detail': 'You do not have permission to perform this action.'}, status=403)

def custom_not_found(request, exception=None):
    from django.http import JsonResponse
    return JsonResponse({'error': 'Not Found', 'detail': 'The requested resource was not found.'}, status=404)

def custom_server_error(request):
    from django.http import JsonResponse
    return JsonResponse({'error': 'Internal Server Error', 'detail': 'An unexpected server error occurred.'}, status=500)
