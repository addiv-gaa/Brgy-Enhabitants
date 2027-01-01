"""Normalization, step 1 of 3: add the new tables and keys next to the old columns."""

import django.db.models.deletion
import simple_history.models
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0061_clear_underage_voter_flags'),
    ]

    operations = [
        migrations.RenameField(
            model_name='announcement',
            old_name='categories',
            new_name='categories_old',
        ),
        migrations.RenameField(
            model_name='announcement',
            old_name='tags',
            new_name='tags_old',
        ),
        migrations.RenameField(
            model_name='historicalannouncement',
            old_name='categories',
            new_name='categories_old',
        ),
        migrations.RenameField(
            model_name='historicalannouncement',
            old_name='tags',
            new_name='tags_old',
        ),
        migrations.CreateModel(
            name='AnnouncementCategory',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('name', models.CharField(max_length=100, unique=True)),
            ],
            options={
                'verbose_name_plural': 'Announcement categories',
                'ordering': ['id'],
            },
        ),
        migrations.CreateModel(
            name='AnnouncementTag',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('name', models.CharField(max_length=255, unique=True)),
            ],
            options={
                'ordering': ['id'],
            },
        ),
        migrations.CreateModel(
            name='DemographicSnapshotAlley',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('residents', models.PositiveIntegerField(default=0)),
            ],
        ),
        migrations.CreateModel(
            name='HistoricalAnnouncement_categories',
            fields=[
                ('id', models.BigIntegerField(auto_created=True, blank=True, db_index=True, verbose_name='ID')),
                ('m2m_history_id', models.AutoField(primary_key=True, serialize=False)),
            ],
            options={
                'verbose_name': 'HistoricalAnnouncement_categories',
            },
            bases=(simple_history.models.HistoricalChanges, models.Model),
        ),
        migrations.CreateModel(
            name='HistoricalAnnouncement_tags',
            fields=[
                ('id', models.BigIntegerField(auto_created=True, blank=True, db_index=True, verbose_name='ID')),
                ('m2m_history_id', models.AutoField(primary_key=True, serialize=False)),
            ],
            options={
                'verbose_name': 'HistoricalAnnouncement_tags',
            },
            bases=(simple_history.models.HistoricalChanges, models.Model),
        ),
        migrations.AddField(
            model_name='historicalhousehold',
            name='alley',
            field=models.ForeignKey(blank=True, db_constraint=False, null=True, on_delete=django.db.models.deletion.DO_NOTHING, related_name='+', to='api.alley'),
        ),
        migrations.AddField(
            model_name='historicalresident',
            name='alley',
            field=models.ForeignKey(blank=True, db_constraint=False, help_text="Only used when the resident's household has no alley (or there is no household).", null=True, on_delete=django.db.models.deletion.DO_NOTHING, related_name='+', to='api.alley'),
        ),
        migrations.AddField(
            model_name='household',
            name='alley',
            field=models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='households', to='api.alley'),
        ),
        migrations.AddField(
            model_name='resident',
            name='alley',
            field=models.ForeignKey(blank=True, help_text="Only used when the resident's household has no alley (or there is no household).", null=True, on_delete=django.db.models.deletion.PROTECT, related_name='residents', to='api.alley'),
        ),
        migrations.AddField(
            model_name='demographicsnapshotalley',
            name='alley',
            field=models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='snapshot_counts', to='api.alley'),
        ),
        migrations.AddField(
            model_name='demographicsnapshotalley',
            name='snapshot',
            field=models.ForeignKey(on_delete=django.db.models.deletion.CASCADE, related_name='alley_counts', to='api.demographicsnapshot'),
        ),
        migrations.AddField(
            model_name='historicalannouncement_categories',
            name='announcement',
            field=models.ForeignKey(blank=True, db_constraint=False, db_tablespace='', null=True, on_delete=django.db.models.deletion.DO_NOTHING, related_name='+', to='api.announcement'),
        ),
        migrations.AddField(
            model_name='historicalannouncement_categories',
            name='announcementcategory',
            field=models.ForeignKey(blank=True, db_constraint=False, db_tablespace='', null=True, on_delete=django.db.models.deletion.DO_NOTHING, related_name='+', to='api.announcementcategory'),
        ),
        migrations.AddField(
            model_name='historicalannouncement_categories',
            name='history',
            field=models.ForeignKey(db_constraint=False, on_delete=django.db.models.deletion.DO_NOTHING, to='api.historicalannouncement'),
        ),
        migrations.AddField(
            model_name='historicalannouncement_tags',
            name='announcement',
            field=models.ForeignKey(blank=True, db_constraint=False, db_tablespace='', null=True, on_delete=django.db.models.deletion.DO_NOTHING, related_name='+', to='api.announcement'),
        ),
        migrations.AddField(
            model_name='historicalannouncement_tags',
            name='announcementtag',
            field=models.ForeignKey(blank=True, db_constraint=False, db_tablespace='', null=True, on_delete=django.db.models.deletion.DO_NOTHING, related_name='+', to='api.announcementtag'),
        ),
        migrations.AddField(
            model_name='historicalannouncement_tags',
            name='history',
            field=models.ForeignKey(db_constraint=False, on_delete=django.db.models.deletion.DO_NOTHING, to='api.historicalannouncement'),
        ),
        migrations.AddField(
            model_name='announcement',
            name='categories',
            field=models.ManyToManyField(blank=True, related_name='announcements', to='api.announcementcategory'),
        ),
        migrations.AddField(
            model_name='announcement',
            name='tags',
            field=models.ManyToManyField(blank=True, related_name='announcements', to='api.announcementtag'),
        ),
        migrations.AddConstraint(
            model_name='demographicsnapshotalley',
            constraint=models.UniqueConstraint(fields=('snapshot', 'alley'), name='uniq_snapshot_alley'),
        ),
        migrations.AddConstraint(
            model_name='demographicsnapshotalley',
            constraint=models.UniqueConstraint(condition=models.Q(('alley__isnull', True)), fields=('snapshot',), name='uniq_snapshot_unassigned'),
        ),
    ]
