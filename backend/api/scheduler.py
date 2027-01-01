from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger
from django.conf import settings
from django.utils import timezone
import logging

logger = logging.getLogger(__name__)

def generate_monthly_snapshot():
    try:
        from api.models import DemographicSnapshot, DemographicSnapshotAlley, Resident
        from django.db import transaction
        from django.db.models import Count, Q
        from django.db.models.functions import Coalesce
        
        today = timezone.localdate()
        
        total_residents = Resident.objects.filter(is_approved=True).count()
        if total_residents == 0:
            logger.info("No approved residents found. Skipping snapshot.")
            return False

        children = Resident.objects.filter(is_approved=True, birth_date__gt=today.replace(year=today.year - 15)).count()
        youth = Resident.objects.filter(
            is_approved=True,
            birth_date__lte=today.replace(year=today.year - 15),
            birth_date__gt=today.replace(year=today.year - 31)
        ).count()
        seniors = Resident.objects.filter(is_approved=True, birth_date__lte=today.replace(year=today.year - 60)).count()
        adults = max(total_residents - (children + youth + seniors), 0)

        status_stats = Resident.objects.filter(is_approved=True).aggregate(
            four_ps=Count('id', filter=Q(is_4ps_beneficiary=True)),
            pwd=Count('id', filter=Q(is_pwd=True)),
            solo_parents=Count('id', filter=Q(is_solo_parent=True)),
            indigenous=Count('id', filter=Q(is_indigenous=True)),
            ofw=Count('id', filter=Q(is_ofw=True)),
            out_of_school=Count('id', filter=Q(is_out_of_school=True)),
            registered_voters=Count('id', filter=Q(is_registered_voter=True)),
        )

        male_count = Resident.objects.filter(is_approved=True, sex='Male').count()
        female_count = Resident.objects.filter(is_approved=True, sex='Female').count()

        alley_counts = (
            Resident.objects.filter(is_approved=True)
            .values(at=Coalesce('household__alley', 'alley'))
            .annotate(count=Count('id'))
        )

        with transaction.atomic():
            # One snapshot per month: a later run replaces the earlier numbers.
            snapshot = DemographicSnapshot.objects.filter(
                snapshot_date__year=today.year,
                snapshot_date__month=today.month
            ).first() or DemographicSnapshot()
            values = {
                'snapshot_date': today,
                'children': children,
                'youth': youth,
                'adults': adults,
                'seniors': seniors,
                'male': male_count,
                'female': female_count,
                **status_stats,
            }
            for field, value in values.items():
                setattr(snapshot, field, value)
            snapshot.save()
            snapshot.alley_counts.all().delete()
            DemographicSnapshotAlley.objects.bulk_create(
                DemographicSnapshotAlley(snapshot=snapshot, alley_id=row['at'], residents=row['count'])
                for row in alley_counts
            )
        logger.info(f"Successfully generated Demographic Snapshot for {today}")
        return True
    except Exception as e:
        logger.error(f"Error generating demographic snapshot: {e}")
        return False

def run_migrant_residency_promotion():
    try:
        from api.validators import promote_elapsed_migrants
        promoted = promote_elapsed_migrants()
        if promoted:
            logger.info("Auto-promoted %s MIGRANT resident(s) to NON-MIGRANT.", promoted)
        return promoted
    except Exception as e:
        logger.error(f"Error during scheduled migrant residency promotion: {e}")
        return 0


def run_adult_member_account_check():
    try:
        from api.minor_adult_notifications import check_and_notify_unlinked_adult_members
        notified = check_and_notify_unlinked_adult_members()
        if notified:
            logger.info("Sent %s household head notification(s) for newly adult unlinked members.", notified)
        return notified
    except Exception as e:
        logger.error(f"Error during scheduled adult household member check: {e}")
        return 0


def run_due_announcement_archive():
    try:
        from api.validators import archive_due_announcements
        archived = archive_due_announcements(skip_locked=True)
        if archived:
            logger.info("Auto-archived %s due announcement(s).", archived)
        return archived
    except Exception as e:
        logger.error(f"Error during scheduled announcement auto-archive: {e}")
        return 0


def start():
    tz = getattr(settings, 'TIME_ZONE', 'Asia/Manila')
    scheduler = BackgroundScheduler(timezone=tz)
    # Trigger on the last day of every month at 23:59
    scheduler.add_job(generate_monthly_snapshot, CronTrigger(day='last', hour=23, minute=59, timezone=tz))
    # Daily check at 00:05 to promote MIGRANT -> NON-MIGRANT when anniversary threshold is reached
    scheduler.add_job(run_migrant_residency_promotion, CronTrigger(hour=0, minute=5, timezone=tz))
    # Daily check at 00:10 to notify Household Heads when unlinked household members reach age 18+
    scheduler.add_job(run_adult_member_account_check, CronTrigger(hour=0, minute=10, timezone=tz))
    # Periodic 1-minute sweep to auto-archive announcements whose event ended or cancellation notice elapsed
    scheduler.add_job(
        run_due_announcement_archive,
        IntervalTrigger(minutes=1, timezone=tz),
        max_instances=1,
        coalesce=True,
    )
    scheduler.start()
    logger.info("Demographic Snapshot, Residency & Announcement Lifecycle Scheduler started.")
