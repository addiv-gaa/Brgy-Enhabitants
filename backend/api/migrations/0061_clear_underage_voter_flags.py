from datetime import date
from django.db import migrations


def clear_underage_registered_voters(apps, schema_editor):
    Resident = apps.get_model('api', 'Resident')
    today = date.today()
    try:
        cutoff_18 = today.replace(year=today.year - 18)
    except ValueError:
        cutoff_18 = today.replace(year=today.year - 18, day=28)

    # Clear impossible registered-voter flags on underage (<18) records while leaving all other fields untouched.
    Resident.objects.filter(
        is_registered_voter=True,
        birth_date__isnull=False,
        birth_date__gt=cutoff_18,
    ).update(is_registered_voter=False)


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0060_otp_challenges_and_history_models'),
    ]

    operations = [
        migrations.RunPython(clear_underage_registered_voters, migrations.RunPython.noop),
    ]
