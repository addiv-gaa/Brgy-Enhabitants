import datetime
import logging
from django.core.mail import send_mail
from django.db import transaction
from django.utils import timezone

from .models import BarangaySettings, Resident
from .notification_service import create_notification
from .validators import format_resident_id, normalize_whitespace

logger = logging.getLogger(__name__)


def sub_years(ref_date: datetime.date, years: int) -> datetime.date:
    try:
        return ref_date.replace(year=ref_date.year - years)
    except ValueError:
        return ref_date.replace(year=ref_date.year - years, day=28)


def compute_age_years(birth_date: datetime.date | None, ref_date: datetime.date | None = None) -> int | None:
    if not birth_date:
        return None
    today = ref_date or timezone.localdate()
    return today.year - birth_date.year - ((today.month, today.day) < (birth_date.month, birth_date.day))


def _send_adult_member_email(to_email: str, head_name: str, member_label: str, barangay_name: str):
    if not to_email:
        return
    try:
        subject = f"[{barangay_name}] Action Recommended: Portal Account Registration for {member_label}"
        body = (
            f"Hello {head_name},\n\n"
            f"Our barangay registry records indicate that household member {member_label} "
            f"has reached adulthood (18 years old or above) and does not yet have their own linked portal account.\n\n"
            f"Please urge them to create and register their own Barangay Portal account (/register) "
            f"and submit their RBI details so their account can automatically claim and link to their official census record {member_label}.\n\n"
            f"You can also review household member registration statuses under My Profile & Household -> My Household.\n\n"
            f"— {barangay_name} Portal"
        )
        send_mail(
            subject,
            body,
            None,
            [to_email],
            fail_silently=True,
        )
    except Exception as exc:
        logger.warning("Failed sending adult household member email to %s: %s", to_email, exc)


def check_and_notify_unlinked_adult_members(target_head_user=None) -> int:
    """
    Detects approved, unlinked household non-head members who have reached 18+ years of age
    and notifies their verified active Household Head once via Notification + optional Email.
    """
    if target_head_user is not None:
        if not getattr(target_head_user, 'is_authenticated', False) or not getattr(target_head_user, 'is_active', False):
            return 0

    today = timezone.localdate()
    cutoff_date = sub_years(today, 18)

    candidates_qs = (
        Resident.objects.filter(
            is_approved=True,
            user__isnull=True,
            pending_user__isnull=True,
            household__isnull=False,
            birth_date__isnull=False,
            birth_date__lte=cutoff_date,
            adult_account_notified_at__isnull=True,
        )
        .exclude(relationship_to_head='Head')
    )

    if target_head_user is not None:
        candidates_qs = candidates_qs.filter(
            household__residents__user=target_head_user,
            household__residents__relationship_to_head='Head',
            household__residents__is_approved=True,
        )

    candidate_ids = list(candidates_qs.values_list('id', flat=True).distinct())
    if not candidate_ids:
        return 0

    barangay_name = 'Barangay San Gabriel'
    try:
        settings_obj = BarangaySettings.objects.first()
        if settings_obj and normalize_whitespace(settings_obj.barangay_name):
            barangay_name = normalize_whitespace(settings_obj.barangay_name)
    except Exception:
        pass

    notified_count = 0

    for member_id in candidate_ids:
        with transaction.atomic():
            member = (
                Resident.objects.select_for_update()
                .filter(
                    pk=member_id,
                    is_approved=True,
                    user__isnull=True,
                    pending_user__isnull=True,
                    household__isnull=False,
                    birth_date__isnull=False,
                    adult_account_notified_at__isnull=True,
                )
                .exclude(relationship_to_head='Head')
                .first()
            )
            if not member:
                continue

            age = compute_age_years(member.birth_date, today)
            if age is None or age < 18:
                continue

            head_res = (
                Resident.objects.select_related('user')
                .filter(
                    household_id=member.household_id,
                    is_approved=True,
                    relationship_to_head='Head',
                    user__isnull=False,
                    user__is_active=True,
                )
                .first()
            )
            if not head_res or not head_res.user:
                continue

            head_user = head_res.user
            member_code = format_resident_id(member.id)
            member_name = normalize_whitespace(f"{member.first_name} {member.last_name}") or member_code
            member_label = f"{member_name} ({member_code})"

            member.adult_account_notified_at = timezone.now()
            member.save(update_fields=['adult_account_notified_at'])

            create_notification(
                head_user,
                category='ADULT_MEMBER_ELIGIBILITY',
                severity='warning',
                dedup_key=f"adult_member_{member.id}",
                title=f"Adult Household Member Ready to Register ({member_code})",
                message=(
                    f"{member_label} in your household is now an adult (18+). "
                    f"Please urge them to create and register their own Barangay Portal account so they can link and manage their official census record."
                ),
                link_url='/profile?tab=household',
                metadata={
                    'resident_id': member.id,
                    'formatted_id': member_code,
                    'member_name': member_name,
                },
            )

            target_email = normalize_whitespace(head_user.email or head_res.email_address)
            head_display = normalize_whitespace(f"{head_res.first_name} {head_res.last_name}") or head_user.username
            if target_email:
                transaction.on_commit(
                    lambda e=target_email, h=head_display, m=member_label, b=barangay_name: _send_adult_member_email(e, h, m, b)
                )

            notified_count += 1

    return notified_count
