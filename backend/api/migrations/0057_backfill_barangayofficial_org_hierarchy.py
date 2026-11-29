import re
from django.db import migrations


STAFF_TITLE_RE = re.compile(r'\b(secretary|treasurer|clerk|bookkeeper)\b', re.IGNORECASE)
DEPUTY_TITLE_RE = re.compile(r'\b(deputy|assistant|vice)\b', re.IGNORECASE)


def _title_tiebreaker(position: str) -> int:
    text = (position or '').strip()
    if text and DEPUTY_TITLE_RE.search(text):
        return 1
    return 0


def forward_backfill_org_hierarchy(apps, schema_editor):
    BarangayOfficial = apps.get_model('api', 'BarangayOfficial')
    OfficialTab = apps.get_model('api', 'OfficialTab')
    OfficialCommitteeMembership = apps.get_model('api', 'OfficialCommitteeMembership')

    # 1. Mark Secretariat / Admin Staff positions cleanly for side-branch rendering
    for off in BarangayOfficial.objects.all():
        if STAFF_TITLE_RE.search(off.position or '') and off.org_chart_role != 'STAFF':
            off.org_chart_role = 'STAFF'
            off.save(update_fields=['org_chart_role'])

    tabs = list(OfficialTab.objects.all().order_by('order', 'id'))
    if not tabs:
        return

    primary_tab = tabs[0]
    primary_officials = list(
        BarangayOfficial.objects.filter(tab_id=primary_tab.id).order_by('order', 'id')
    )
    council_head = next((o for o in primary_officials if o.order <= 1), primary_officials[0] if primary_officials else None)
    if council_head:
        for off in primary_officials:
            if off.id != council_head.id and off.reports_to_id is None:
                off.reports_to_id = council_head.id
                off.save(update_fields=['reports_to'])

    # 2. Populate sensible initial hierarchy chains inside standing committee tabs
    for sec_tab in tabs[1:]:
        entries = []
        seen_ids = set()

        for mem in (
            OfficialCommitteeMembership.objects.filter(tab_id=sec_tab.id)
            .select_related('official')
            .order_by('order', 'official_id')
        ):
            eff_pos = (mem.position or '').strip() or (mem.official.position or '')
            entries.append({
                'official': mem.official,
                'membership': mem,
                'is_primary': False,
                'rank': (mem.order, _title_tiebreaker(eff_pos), mem.official_id),
            })
            seen_ids.add(mem.official_id)

        for off in BarangayOfficial.objects.filter(tab_id=sec_tab.id).order_by('order', 'id'):
            if off.id in seen_ids:
                continue
            entries.append({
                'official': off,
                'membership': None,
                'is_primary': True,
                'rank': (off.order, _title_tiebreaker(off.position or ''), off.id),
            })
            seen_ids.add(off.id)

        if len(entries) <= 1:
            continue

        entries.sort(key=lambda e: e['rank'])
        subtiers = []
        for entry in entries:
            tier_key = (entry['rank'][0], entry['rank'][1])
            if not subtiers or subtiers[-1][0] != tier_key:
                subtiers.append((tier_key, [entry]))
            else:
                subtiers[-1][1].append(entry)

        if len(subtiers) <= 1:
            continue

        for idx in range(1, len(subtiers)):
            prev_group = subtiers[idx - 1][1]
            parent_entry = prev_group[0] if len(prev_group) == 1 else subtiers[0][1][0]
            parent_off = parent_entry['official']
            for child_entry in subtiers[idx][1]:
                child_off = child_entry['official']
                if child_off.id == parent_off.id:
                    continue
                if child_entry['is_primary']:
                    if child_off.reports_to_id is None:
                        child_off.reports_to_id = parent_off.id
                        child_off.save(update_fields=['reports_to'])
                else:
                    mem = child_entry['membership']
                    if mem and mem.reports_to_id is None:
                        mem.reports_to_id = parent_off.id
                        mem.save(update_fields=['reports_to'])


def reverse_backfill_org_hierarchy(apps, schema_editor):
    BarangayOfficial = apps.get_model('api', 'BarangayOfficial')
    OfficialCommitteeMembership = apps.get_model('api', 'OfficialCommitteeMembership')
    BarangayOfficial.objects.update(reports_to=None, org_chart_role='LINE')
    OfficialCommitteeMembership.objects.update(reports_to=None)


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0056_barangayofficial_org_hierarchy'),
    ]

    operations = [
        migrations.RunPython(forward_backfill_org_hierarchy, reverse_backfill_org_hierarchy),
    ]
