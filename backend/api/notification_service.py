import threading
from django.contrib.auth.models import User
from django.db import IntegrityError, transaction
from django.db.models import Q
from django.utils import timezone

from .models import Notification
from .validators import format_resident_id, normalize_whitespace

_waiters_lock = threading.Lock()
_user_waiters: dict[int, set[threading.Event]] = {}


def register_user_waiter(user_id: int) -> threading.Event:
    """Registers an in-process wakeup Event for active SSE streams of user_id."""
    event = threading.Event()
    with _waiters_lock:
        _user_waiters.setdefault(user_id, set()).add(event)
    return event


def unregister_user_waiter(user_id: int, event: threading.Event) -> None:
    """Unregisters a stream wakeup Event cleanly on disconnect."""
    with _waiters_lock:
        listeners = _user_waiters.get(user_id)
        if not listeners:
            return
        listeners.discard(event)
        if not listeners:
            _user_waiters.pop(user_id, None)


def notify_user_ids(user_ids) -> None:
    """Wakes any open in-process SSE streams listening for the given user IDs."""
    if not user_ids:
        return
    with _waiters_lock:
        for uid in user_ids:
            for event in _user_waiters.get(uid, ()):
                event.set()


def _schedule_wakeup(user_ids) -> None:
    ids = [int(uid) for uid in set(user_ids) if uid]
    if ids:
        transaction.on_commit(lambda target_ids=ids: notify_user_ids(target_ids))


def get_active_users_qs(*, roles=None, exclude_user_id=None):
    qs = User.objects.filter(is_active=True)
    if roles:
        normalized = [str(r).upper() for r in roles]
        role_q = Q(otp_profile__role__in=normalized)
        if 'ADMIN' in normalized:
            role_q |= Q(is_superuser=True)
        qs = qs.filter(role_q)
    if exclude_user_id:
        qs = qs.exclude(pk=exclude_user_id)
    return qs.distinct()


def create_notification(
    recipient,
    *,
    category: str,
    title: str,
    message: str,
    link_url: str = '',
    severity: str = 'info',
    dedup_key: str | None = None,
    metadata: dict | None = None,
):
    """Creates a single persistent Notification (idempotent when dedup_key is given)."""
    if not recipient or not getattr(recipient, 'is_active', False):
        return None
    if dedup_key:
        existing = Notification.objects.filter(recipient=recipient, dedup_key=dedup_key).first()
        if existing:
            return existing
    try:
        with transaction.atomic():
            notif = Notification.objects.create(
                recipient=recipient,
                category=category,
                severity=severity,
                title=title[:180],
                message=message,
                link_url=link_url[:255],
                dedup_key=dedup_key[:120] if dedup_key else None,
                metadata=metadata or {},
            )
    except IntegrityError:
        if dedup_key:
            return Notification.objects.filter(recipient=recipient, dedup_key=dedup_key).first()
        raise

    _schedule_wakeup([recipient.pk])
    return notif


def notify_users(
    users_qs,
    *,
    category: str,
    title: str,
    message: str,
    link_url: str = '',
    severity: str = 'info',
    dedup_key: str | None = None,
    metadata: dict | None = None,
    exclude_user_id: int | None = None,
):
    """Creates notifications cleanly for all matching active users and wakes active listeners."""
    qs = users_qs.filter(is_active=True)
    if exclude_user_id:
        qs = qs.exclude(pk=exclude_user_id)
    recipient_ids = list(qs.values_list('id', flat=True).distinct())
    if not recipient_ids:
        return 0

    clean_dedup = dedup_key[:120] if dedup_key else None
    objs = [
        Notification(
            recipient_id=uid,
            category=category,
            severity=severity,
            title=title[:180],
            message=message,
            link_url=link_url[:255],
            dedup_key=clean_dedup,
            metadata=metadata or {},
        )
        for uid in recipient_ids
    ]
    Notification.objects.bulk_create(objs, ignore_conflicts=bool(clean_dedup))
    _schedule_wakeup(recipient_ids)
    return len(recipient_ids)


def resolve_resident_notification_recipient(resident):
    """Returns `(user, recipient_kind)` for resident/applicant/Head member alerts."""
    if resident.pending_user_id and resident.pending_user and resident.pending_user.is_active:
        return resident.pending_user, 'CLAIM'
    if (
        resident.approval_type == 'UPDATE'
        and resident.update_requested_by_id
        and resident.update_requested_by
        and resident.update_requested_by.is_active
        and resident.update_requested_by_id != resident.user_id
    ):
        return resident.update_requested_by, 'HEAD_MEMBER_UPDATE'
    if resident.user_id is None and resident.submitted_by_id and resident.submitted_by and resident.submitted_by.is_active:
        return resident.submitted_by, 'HEAD_MEMBER_DRAFT'
    if resident.user_id and resident.user and resident.user.is_active:
        return resident.user, 'RESIDENT'
    return None, None


def _resident_label(resident) -> str:
    full_name = normalize_whitespace(f"{resident.first_name} {resident.last_name}") or "Resident"
    return f"{full_name} ({format_resident_id(resident.id)})"


def notify_announcement_created(announcement, actor_user=None):
    actor_id = actor_user.pk if actor_user else None
    urgent_prefix = "[Urgent] " if announcement.is_urgent else ""
    snippet = normalize_whitespace(announcement.content)[:140]
    if len(normalize_whitespace(announcement.content)) > 140:
        snippet = f"{snippet}..."
    notify_users(
        get_active_users_qs(exclude_user_id=actor_id),
        category='ANNOUNCEMENT',
        severity='urgent' if announcement.is_urgent else 'info',
        title=f"{urgent_prefix}New Announcement: {announcement.title}",
        message=snippet or announcement.title,
        link_url='/announcements',
        metadata={'announcement_id': announcement.id},
    )


def notify_announcement_cancelled(announcement, actor_user=None):
    actor_id = actor_user.pk if actor_user else None
    clean_reason = normalize_whitespace(getattr(announcement, 'cancellation_reason', ''))
    body = clean_reason if clean_reason else "This announcement has been cancelled."
    notify_users(
        get_active_users_qs(exclude_user_id=actor_id),
        category='ANNOUNCEMENT',
        severity='warning',
        title=f"Announcement Cancelled: {announcement.title}",
        message=body[:240],
        link_url='/announcements',
        dedup_key=f"ann-cancelled-{announcement.id}",
        metadata={'announcement_id': announcement.id, 'is_cancelled': True},
    )


def notify_calendar_event_created(event, actor_user=None):
    actor_id = actor_user.pk if actor_user else None
    is_agenda = str(event.event_type or '').upper() == 'AGENDA'
    target_qs = get_active_users_qs(
        roles=['ADMIN', 'STAFF', 'CAPTAIN'] if is_agenda else None,
        exclude_user_id=actor_id,
    )
    prefix = "Internal Schedule" if is_agenda else "Barangay Calendar Event"
    notify_users(
        target_qs,
        category='CALENDAR_EVENT',
        severity='info',
        title=f"{prefix}: {event.title}",
        message=normalize_whitespace(event.description)[:160] or f"Scheduled: {event.title}",
        link_url='/barangaycalendarstaff' if is_agenda else '/resident/schedule',
        metadata={'event_id': event.id, 'event_type': event.event_type},
    )


def notify_admins_submission_received(resident, req_type: str, actor_user=None):
    actor_id = actor_user.pk if actor_user else None
    is_head_member_update = (
        req_type == 'UPDATE'
        and resident.update_requested_by_id is not None
        and resident.update_requested_by_id != resident.user_id
    )
    kind_labels = {
        'CLAIM': 'Account Claim Request',
        'UPDATE': 'Household Member Update Request' if is_head_member_update else 'Profile Update Request',
        'NEW': 'Household Member Draft' if (resident.user_id is None and resident.submitted_by_id) else 'New Resident Registration',
    }
    kind_label = kind_labels.get(req_type, 'Resident Submission')
    notify_users(
        get_active_users_qs(roles=['ADMIN'], exclude_user_id=actor_id),
        category='STAFF_QUEUE',
        severity='info',
        title=f"{kind_label} Awaiting Validation",
        message=f"{_resident_label(resident)} was submitted to the Admin Validation Queue.",
        link_url='/residents?tab=validation',
        metadata={'resident_id': resident.id, 'approval_type': req_type},
    )


def notify_validation_result(resident, actor_user=None, *, notify_captains: bool = True):
    actor_id = actor_user.pk if actor_user else None
    if notify_captains:
        notify_users(
            get_active_users_qs(roles=['CAPTAIN'], exclude_user_id=actor_id),
            category='STAFF_QUEUE',
            severity='info',
            title="Submission Validated for Captain Approval",
            message=f"{_resident_label(resident)} passed Admin validation and awaits your approval.",
            link_url='/residents?tab=approval',
            metadata={'resident_id': resident.id},
        )

    recipient, kind = resolve_resident_notification_recipient(resident)
    if recipient and recipient.pk != actor_id:
        is_head_draft = (kind == 'HEAD_MEMBER_DRAFT')
        is_head_member_update = (kind == 'HEAD_MEMBER_UPDATE')
        if is_head_draft:
            msg = (
                f"Household member submission {_resident_label(resident)} has been validated "
                f"and forwarded to the Punong Barangay for final approval."
            )
            link_url = '/profile?tab=household'
        elif is_head_member_update:
            msg = (
                f"Profile update request for household member {_resident_label(resident)} has been validated "
                f"and forwarded to the Punong Barangay for final approval."
            )
            link_url = '/profile?tab=household'
        else:
            msg = f"Your record submission ({format_resident_id(resident.id)}) has been validated by Admin and is awaiting Punong Barangay approval."
            link_url = '/profile'
        create_notification(
            recipient,
            category='RESIDENT_WORKFLOW',
            severity='info',
            title="Submission Validated by Barangay Admin",
            message=msg,
            link_url=link_url,
            metadata={'resident_id': resident.id, 'stage': 'PENDING_APPROVAL'},
        )


def notify_captains_bulk_validation(count: int, actor_user=None):
    if count <= 0:
        return
    actor_id = actor_user.pk if actor_user else None
    plural = "submission" if count == 1 else "submissions"
    notify_users(
        get_active_users_qs(roles=['CAPTAIN'], exclude_user_id=actor_id),
        category='STAFF_QUEUE',
        severity='info',
        title="Validated Submissions Ready for Approval",
        message=f"{count} resident {plural} validated by Admin and forwarded to the Captain Approval Queue.",
        link_url='/residents?tab=approval',
        metadata={'count': count},
    )


def notify_approval_result(
    resident,
    req_type: str,
    actor_user=None,
    *,
    recipient_override=None,
    is_head_draft=False,
    notify_kind=None,
):
    actor_id = actor_user.pk if actor_user else None
    recipient = recipient_override
    if recipient is None:
        recipient, resolved_kind = resolve_resident_notification_recipient(resident)
        if notify_kind is None:
            notify_kind = resolved_kind
        is_head_draft = is_head_draft or (resolved_kind == 'HEAD_MEMBER_DRAFT')
    is_head_member_update = (notify_kind == 'HEAD_MEMBER_UPDATE')

    if req_type == 'CLAIM' and resident.user_id:
        Notification.objects.filter(
            recipient__isnull=False,
            dedup_key=f"adult_member_{resident.id}",
            is_read=False,
        ).update(is_read=True, read_at=timezone.now())

    if recipient and recipient.pk != actor_id:
        res_code = format_resident_id(resident.id)
        if is_head_draft:
            title = "Household Member Approved"
            msg = f"{_resident_label(resident)} has been approved by the Punong Barangay and added to your official household roster."
            link_url = '/profile?tab=household'
        elif is_head_member_update:
            title = "Household Member Update Approved"
            msg = f"Profile updates for household member {_resident_label(resident)} have been approved by the Punong Barangay."
            link_url = '/profile?tab=household'
        elif req_type == 'CLAIM':
            title = "Account Claim Approved"
            msg = f"Your account claim for {res_code} has been approved. Your verified portal profile is now active."
            link_url = '/profile'
        elif req_type == 'UPDATE':
            title = "Profile Update Approved"
            msg = f"Your profile update request for {res_code} has been approved by the Punong Barangay."
            link_url = '/profile'
        else:
            title = "Resident Profile Approved"
            msg = f"Your resident profile ({res_code}) has been approved by the Punong Barangay."
            link_url = '/profile'

        create_notification(
            recipient,
            category='RESIDENT_WORKFLOW',
            severity='success',
            title=title,
            message=msg,
            link_url=link_url,
            metadata={'resident_id': resident.id, 'approval_type': req_type},
        )

    if (
        is_head_member_update
        and resident.user_id
        and resident.user
        and resident.user.is_active
        and resident.user_id != actor_id
        and (not recipient or resident.user_id != recipient.pk)
    ):
        res_code = format_resident_id(resident.id)
        create_notification(
            resident.user,
            category='RESIDENT_WORKFLOW',
            severity='info',
            title="Profile Updated by Household Head",
            message=f"Your official resident profile ({res_code}) was updated via a request from your Household Head and approved by the Punong Barangay.",
            link_url='/profile',
            metadata={'resident_id': resident.id, 'approval_type': req_type},
        )


def notify_denial_result(
    resident,
    req_type: str,
    reason: str,
    actor_user=None,
    *,
    recipient_override=None,
    is_head_draft=False,
    notify_kind=None,
):
    actor_id = actor_user.pk if actor_user else None
    recipient = recipient_override
    if recipient is None:
        recipient, resolved_kind = resolve_resident_notification_recipient(resident)
        if notify_kind is None:
            notify_kind = resolved_kind
        is_head_draft = is_head_draft or (resolved_kind == 'HEAD_MEMBER_DRAFT')
    is_head_member_update = (notify_kind == 'HEAD_MEMBER_UPDATE')

    if not recipient or recipient.pk == actor_id:
        return

    res_code = format_resident_id(resident.id)
    clean_reason = normalize_whitespace(reason)
    reason_suffix = f" Reason: {clean_reason}" if clean_reason else ""

    if is_head_draft:
        title = "Household Member Submission Returned"
        msg = f"Submission for {_resident_label(resident)} was returned for revision.{reason_suffix}"
        link_url = '/profile?tab=household'
    elif is_head_member_update:
        title = "Household Member Update Returned"
        msg = f"Profile update request for household member {_resident_label(resident)} was returned for revision.{reason_suffix}"
        link_url = '/profile?tab=household'
    else:
        title = "Submission Returned for Revision"
        msg = f"Your {req_type.lower()} request ({res_code}) was returned for revision.{reason_suffix}"
        link_url = '/profile'

    create_notification(
        recipient,
        category='RESIDENT_WORKFLOW',
        severity='warning',
        title=title,
        message=msg,
        link_url=link_url,
        metadata={'resident_id': resident.id, 'approval_type': req_type},
    )
