from collections import defaultdict
from django.core.cache import cache
from django.db.models import Count, F, Q
from django.db.models.signals import post_delete, post_save
from django.utils import timezone

from .reports import (
    compute_age_months_years,
    get_rbi_form_c_data,
    is_effective_ofw,
    resolve_effective_employment_status,
)
from .validators import natural_sort_key, normalize_compare, normalize_whitespace

DEMOGRAPHICS_AI_CACHE_KEY = 'demographics_ai_analytics_v1'
DASHBOARD_STATS_CACHE_KEY = 'dashboard_stats_v1'
DEMOGRAPHICS_AI_CACHE_TTL_SECONDS = 180

_signals_registered = False


def _pct(part, whole) -> float:
    return round((part / whole) * 100, 1) if whole > 0 else 0.0


def invalidate_demographics_ai_cache(*args, **kwargs):
    """Clears cached Demographic Intelligence analytics and dashboard stats when source data changes."""
    cache.delete(DEMOGRAPHICS_AI_CACHE_KEY)
    cache.delete(DASHBOARD_STATS_CACHE_KEY)


def invalidate_dashboard_stats_cache(*args, **kwargs):
    """Clears cached dashboard stats when AI query statistics change."""
    cache.delete(DASHBOARD_STATS_CACHE_KEY)


def register_demographics_cache_signals():
    """Registers lightweight cache invalidation receivers once (safe for tests and workers)."""
    global _signals_registered
    if _signals_registered:
        return
    from .models import AiQueryStatistic, Alley, DemographicSnapshot, Household, Resident

    for model_cls in (Resident, Household, Alley, DemographicSnapshot):
        uid_base = f"demographics_ai_cache_{model_cls.__name__.lower()}"
        post_save.connect(
            invalidate_demographics_ai_cache,
            sender=model_cls,
            dispatch_uid=f"{uid_base}_save",
        )
        post_delete.connect(
            invalidate_demographics_ai_cache,
            sender=model_cls,
            dispatch_uid=f"{uid_base}_delete",
        )
    post_save.connect(
        invalidate_dashboard_stats_cache,
        sender=AiQueryStatistic,
        dispatch_uid="dashboard_stats_cache_ai_save",
    )
    post_delete.connect(
        invalidate_dashboard_stats_cache,
        sender=AiQueryStatistic,
        dispatch_uid="dashboard_stats_cache_ai_delete",
    )
    _signals_registered = True


def _build_purok_resolver():
    from .models import Alley

    active_alleys = sorted(
        Alley.objects.filter(is_active=True).values_list('name', flat=True),
        key=natural_sort_key,
    )
    canonical_map = {normalize_compare(name): name for name in active_alleys if normalize_compare(name)}

    def resolve(raw_purok):
        cleaned = normalize_whitespace(raw_purok)
        if not cleaned:
            return 'Unspecified'
        return canonical_map.get(cleaned.lower(), cleaned)

    return resolve


def _aggregate_households(resolve_purok):
    from .models import Household

    hh_rows = list(
        Household.objects.annotate(
            approved_members=Count('residents', filter=Q(residents__is_approved=True)),
            linked_heads=Count(
                'residents',
                filter=Q(
                    residents__is_approved=True,
                    residents__relationship_to_head='Head',
                    residents__user__isnull=False,
                ),
            ),
        ).values('housing_status', 'dwelling_type', 'approved_members', 'linked_heads', purok=F('alley__name'))
    )

    housing_counts = defaultdict(int)
    dwelling_counts = defaultdict(int)
    per_alley_hh = defaultdict(lambda: {'households': 0, 'informal_or_light': 0, 'overcrowded': 0})

    total_households = len(hh_rows)
    overcrowded = 0
    single_member = 0
    without_head_account = 0

    for hh in hh_rows:
        alley = resolve_purok(hh.get('purok'))
        housing = normalize_whitespace(hh.get('housing_status')) or 'Unspecified'
        dwelling = normalize_whitespace(hh.get('dwelling_type')) or 'Unspecified'
        members = int(hh.get('approved_members') or 0)
        linked_heads = int(hh.get('linked_heads') or 0)

        housing_counts[housing] += 1
        dwelling_counts[dwelling] += 1
        per_alley_hh[alley]['households'] += 1

        if housing == 'Informal Settler' or dwelling.startswith('Light Materials'):
            per_alley_hh[alley]['informal_or_light'] += 1
        if members >= 6:
            overcrowded += 1
            per_alley_hh[alley]['overcrowded'] += 1
        if members == 1:
            single_member += 1
        if linked_heads == 0:
            without_head_account += 1

    return {
        'total_households': total_households,
        'overcrowded_households': overcrowded,
        'single_member_households': single_member,
        'without_head_account': without_head_account,
        'housing_status': dict(sorted(housing_counts.items())),
        'dwelling_type': dict(sorted(dwelling_counts.items())),
        'per_alley': per_alley_hh,
    }


def _new_alley_bucket():
    return {
        'residents': 0,
        'male': 0,
        'female': 0,
        'children': 0,
        'youth': 0,
        'adults': 0,
        'seniors': 0,
        'age_18_plus': 0,
        'labor_force': 0,
        'employed': 0,
        'unemployed': 0,
        'not_in_labor_force': 0,
        'pwd': 0,
        'four_ps': 0,
        'solo_parents': 0,
        'osc': 0,
        'osy': 0,
        'ofw': 0,
        'indigenous': 0,
        'voters': 0,
        'migrant_or_transient': 0,
    }


_EXCLUDED_HOTSPOT_ALLEYS = {'unspecified', 'unassigned'}


def _top_alleys(alley_stats, metric_key, *, limit=3):
    ranked = [
        (alley, stats[metric_key])
        for alley, stats in alley_stats.items()
        if normalize_compare(alley) not in _EXCLUDED_HOTSPOT_ALLEYS and stats.get(metric_key, 0) > 0
    ]
    ranked.sort(key=lambda item: (-item[1], natural_sort_key(item[0])))
    return ranked[:limit]


def _format_top_list(entries, unit=''):
    if not entries:
        return 'None recorded'
    suffix = f" {unit}" if unit else ''
    return ', '.join(f"{name} ({val}{suffix})" for name, val in entries)


def _compute_snapshot_context():
    from .models import DemographicSnapshot

    all_snaps = list(DemographicSnapshot.objects.order_by('snapshot_date'))
    if not all_snaps:
        return {
            'lines': ['No historical monthly snapshots recorded yet.'],
            'mom_summary': None,
        }

    # Include last 12 monthly snapshots plus any earlier December year-end baselines
    recent_ids = {s.pk for s in all_snaps[-12:]}
    selected = [s for s in all_snaps if s.pk in recent_ids or s.snapshot_date.month == 12]

    lines = []
    for s in selected:
        label = s.snapshot_date.strftime('%B %Y')
        lines.append(
            f"- [{label} | {s.snapshot_date}] Total={s.total_residents} "
            f"(M={s.male}, F={s.female}) | Age[Child={s.children}, Youth={s.youth}, "
            f"Adult={s.adults}, Senior={s.seniors}] | Sectors[4Ps={s.four_ps}, PWD={s.pwd}, "
            f"SoloParent={s.solo_parents}, OFW={s.ofw}, OSY={s.out_of_school}, IP={s.indigenous}] | "
            f"Voters={s.registered_voters}"
        )

    mom_summary = None
    if len(all_snaps) >= 2:
        prev_s, latest_s = all_snaps[-2], all_snaps[-1]
        pop_diff = latest_s.total_residents - prev_s.total_residents
        pop_pct = _pct(pop_diff, prev_s.total_residents)
        mom_summary = {
            'from_date': prev_s.snapshot_date.isoformat(),
            'to_date': latest_s.snapshot_date.isoformat(),
            'total_diff': pop_diff,
            'total_pct': pop_pct,
            'seniors_diff': latest_s.seniors - prev_s.seniors,
            'pwd_diff': latest_s.pwd - prev_s.pwd,
            'voters_diff': latest_s.registered_voters - prev_s.registered_voters,
            'osy_diff': latest_s.out_of_school - prev_s.out_of_school,
        }
        lines.append(
            f"PRE-COMPUTED MoM DELTA ({prev_s.snapshot_date} -> {latest_s.snapshot_date}): "
            f"Total={pop_diff:+d} ({pop_pct:+.1f}%), Seniors={mom_summary['seniors_diff']:+d}, "
            f"PWD={mom_summary['pwd_diff']:+d}, OSY={mom_summary['osy_diff']:+d}, "
            f"Voters={mom_summary['voters_diff']:+d}"
        )

    latest = all_snaps[-1]
    prior_dec = next(
        (s for s in reversed(all_snaps[:-1]) if s.snapshot_date.month == 12 and s.snapshot_date.year < latest.snapshot_date.year),
        None,
    )
    if prior_dec is not None:
        ytd_diff = latest.total_residents - prior_dec.total_residents
        ytd_pct = _pct(ytd_diff, prior_dec.total_residents)
        lines.append(
            f"PRE-COMPUTED PRIOR-DEC BASELINE DELTA ({prior_dec.snapshot_date} -> {latest.snapshot_date}): "
            f"Total={ytd_diff:+d} ({ytd_pct:+.1f}%)"
        )

    return {'lines': lines, 'mom_summary': mom_summary}


def build_demographics_ai_analytics():
    """Computes strictly non-PII live census, Form C, Alley cross-tabs, hotspots & snapshot trends."""
    from .models import RESIDENT_ALLEY_NAME, Resident

    today = timezone.localdate()
    resolve_purok = _build_purok_resolver()
    hh_stats = _aggregate_households(resolve_purok)

    res_rows = list(
        Resident.objects.filter(is_approved=True).values(
            'birth_date',
            'sex',
            'inhabitant_type',
            'highest_education',
            'civil_status',
            'citizenship',
            'occupation',
            'employment_status',
            'not_in_labor_force_reason',
            'is_4ps_beneficiary',
            'is_senior_citizen',
            'is_pwd',
            'is_solo_parent',
            'is_indigenous',
            'is_ofw',
            'is_out_of_school',
            'is_registered_voter',
            purok=RESIDENT_ALLEY_NAME,
        )
    )
    form_c = get_rbi_form_c_data(res_data=res_rows)

    total_residents = len(res_rows)
    sex_counts = {'Male': 0, 'Female': 0}
    age_groups = {'children_0_14': 0, 'youth_15_30': 0, 'adults_31_59': 0, 'seniors_60_plus': 0}
    age_15_59 = 0
    age_18_plus = 0
    registered_voters = 0
    voters_18_plus = 0
    four_ps_total = 0
    seniors_tagged = 0

    inhabitant_counts = defaultdict(int)
    education_counts = defaultdict(int)
    raw_civil_counts = defaultdict(int)
    alley_stats = defaultdict(_new_alley_bucket)

    for r in res_rows:
        sex_label = 'Male' if r['sex'] == 'Male' else 'Female'
        sex_counts[sex_label] += 1

        alley = resolve_purok(r.get('purok'))
        bucket = alley_stats[alley]
        bucket['residents'] += 1
        bucket['male' if sex_label == 'Male' else 'female'] += 1

        _, years = compute_age_months_years(r['birth_date'], today)
        if years <= 14:
            age_groups['children_0_14'] += 1
            bucket['children'] += 1
        elif years <= 30:
            age_groups['youth_15_30'] += 1
            bucket['youth'] += 1
        elif years <= 59:
            age_groups['adults_31_59'] += 1
            bucket['adults'] += 1
        else:
            age_groups['seniors_60_plus'] += 1

        if 15 <= years <= 59:
            age_15_59 += 1
        if years >= 18:
            age_18_plus += 1
            bucket['age_18_plus'] += 1
            if r['is_registered_voter']:
                voters_18_plus += 1

        if years >= 60 or r['is_senior_citizen']:
            bucket['seniors'] += 1
        if r['is_senior_citizen']:
            seniors_tagged += 1

        if r['is_registered_voter']:
            registered_voters += 1
            bucket['voters'] += 1
        if r['is_4ps_beneficiary']:
            four_ps_total += 1
            bucket['four_ps'] += 1
        if r['is_pwd']:
            bucket['pwd'] += 1
        if r['is_solo_parent']:
            bucket['solo_parents'] += 1
        if r['is_indigenous']:
            bucket['indigenous'] += 1
        if is_effective_ofw(r['is_ofw'], r['occupation']):
            bucket['ofw'] += 1
        if 6 <= years <= 14 and r['is_out_of_school']:
            bucket['osc'] += 1
        if 15 <= years <= 24 and r['is_out_of_school']:
            bucket['osy'] += 1

        emp_status = resolve_effective_employment_status(r['employment_status'], r['occupation'])
        if years >= 15:
            if emp_status in ('Employed', 'Unemployed'):
                bucket['labor_force'] += 1
                if emp_status == 'Employed':
                    bucket['employed'] += 1
                else:
                    bucket['unemployed'] += 1
            elif emp_status == 'Not in Labor Force':
                bucket['not_in_labor_force'] += 1

        inh_type = normalize_whitespace(r.get('inhabitant_type')).upper() or 'UNSPECIFIED'
        inhabitant_counts[inh_type] += 1
        if inh_type in ('MIGRANT', 'TRANSIENT'):
            bucket['migrant_or_transient'] += 1

        edu_val = normalize_whitespace(r.get('highest_education')) or 'Unspecified'
        education_counts[edu_val] += 1

        civ_val = normalize_whitespace(r.get('civil_status')) or 'Unspecified'
        raw_civil_counts[civ_val] += 1

    # Merge household counts & compute priority scores per Alley
    for alley, h_info in hh_stats['per_alley'].items():
        _ = alley_stats[alley]  # ensure alley exists even if empty of approved residents
        alley_stats[alley]['households'] = h_info['households']
        alley_stats[alley]['informal_or_light'] = h_info['informal_or_light']
        alley_stats[alley]['overcrowded'] = h_info['overcrowded']

    for stats in alley_stats.values():
        stats.setdefault('households', 0)
        stats.setdefault('informal_or_light', 0)
        stats.setdefault('overcrowded', 0)
        stats['unemployment_rate_pct'] = _pct(stats['unemployed'], stats['labor_force'])
        stats['osc_osy_total'] = stats['osc'] + stats['osy']
        stats['priority_index'] = (
            stats['seniors']
            + stats['pwd'] * 2
            + stats['four_ps']
            + stats['unemployed']
            + stats['osc_osy_total']
            + stats['informal_or_light'] * 2
        )

    sectors = form_c['sectors']
    labor_force_total = sectors['labor_force']['total']
    unemployed_total = sectors['unemployed']['total']
    employed_total = max(labor_force_total - unemployed_total, 0)
    not_in_lf_total = sum(form_c['not_in_labor_force_breakdown'].values())
    vulnerable_total = sectors['vulnerable']['total']

    unemployment_rate_pct = _pct(unemployed_total, labor_force_total)
    employment_rate_pct = _pct(employed_total, labor_force_total)
    adult_voter_readiness_pct = _pct(voters_18_plus, age_18_plus)
    vulnerable_share_pct = _pct(vulnerable_total, total_residents)
    avg_hh_size = round(total_residents / hh_stats['total_households'], 2) if hh_stats['total_households'] > 0 else 0.0

    child_dep_ratio = _pct(age_groups['children_0_14'], age_15_59)
    aged_dep_ratio = _pct(age_groups['seniors_60_plus'], age_15_59)
    total_dep_ratio = round(child_dep_ratio + aged_dep_ratio, 1)

    top_priority = _top_alleys(alley_stats, 'priority_index', limit=3)
    top_seniors = _top_alleys(alley_stats, 'seniors', limit=3)
    top_pwd = _top_alleys(alley_stats, 'pwd', limit=3)
    top_unemployed = _top_alleys(alley_stats, 'unemployed', limit=3)
    top_osc_osy = _top_alleys(alley_stats, 'osc_osy_total', limit=3)
    top_informal_hh = _top_alleys(alley_stats, 'informal_or_light', limit=3)

    snap_ctx = _compute_snapshot_context()

    # Format Alley cross-tab lines deterministically
    sorted_alleys = sorted(alley_stats.keys(), key=natural_sort_key)
    alley_lines = []
    for alley in sorted_alleys:
        st = alley_stats[alley]
        alley_lines.append(
            f"- {alley}: Pop={st['residents']} (M={st['male']}, F={st['female']}), "
            f"HH={st['households']} (Informal/Light={st['informal_or_light']}, 6+={st['overcrowded']}), "
            f"Child={st['children']}, Youth={st['youth']}, Seniors(60+/Flag)={st['seniors']}, "
            f"LF={st['labor_force']} (Unemployed={st['unemployed']} [{st['unemployment_rate_pct']}%], NILF={st['not_in_labor_force']}), "
            f"PWD={st['pwd']}, 4Ps={st['four_ps']}, SoloParent={st['solo_parents']}, "
            f"OSC={st['osc']}, OSY={st['osy']}, Voters={st['voters']}/{st['age_18_plus']} (18+), "
            f"Migrant/Transient={st['migrant_or_transient']}"
        )

    education_summary = ', '.join(
        f"{k}: {v} ({_pct(v, total_residents)}%)"
        for k, v in sorted(education_counts.items(), key=lambda x: (-x[1], x[0]))[:10]
    ) or 'None recorded'

    nilf_summary = ', '.join(
        f"{k}: {v}"
        for k, v in form_c['not_in_labor_force_breakdown'].items()
        if v > 0
    ) or 'None recorded'

    age_bracket_summary = ', '.join(
        f"{k}={v['total']} (M:{v['male']}, F:{v['female']})"
        for k, v in form_c['age_brackets'].items()
        if v['total'] > 0
    ) or 'None recorded'

    prompt_context = "\n".join([
        f"[LIVE CENSUS AS OF {today.isoformat()}]",
        f"- Total Approved Residents: {total_residents} (Male={sex_counts['Male']}, Female={sex_counts['Female']})",
        f"- Executive Age Groups: Children (0-14)={age_groups['children_0_14']} ({_pct(age_groups['children_0_14'], total_residents)}%), "
        f"Youth (15-30)={age_groups['youth_15_30']} ({_pct(age_groups['youth_15_30'], total_residents)}%), "
        f"Adults (31-59)={age_groups['adults_31_59']} ({_pct(age_groups['adults_31_59'], total_residents)}%), "
        f"Seniors (60+)={age_groups['seniors_60_plus']} ({_pct(age_groups['seniors_60_plus'], total_residents)}%) | Tagged Senior Citizens={seniors_tagged}",
        f"- Dependency Ratios (vs working-age 15-59 count={age_15_59}): Child={child_dep_ratio}%, Aged={aged_dep_ratio}%, Total={total_dep_ratio}%",
        f"- Eligible Adult Voters (18+): {voters_18_plus}/{age_18_plus} ({adult_voter_readiness_pct}% readiness); Total Registered Voters={registered_voters}",
        f"- Residency Classification (Inhabitant Type): "
        + (', '.join(f"{k}={v} ({_pct(v, total_residents)}%)" for k, v in sorted(inhabitant_counts.items())) or 'None'),
        f"- Educational Attainment (Top Tiers): {education_summary}",
        f"- Civil Status (Raw Registry): "
        + (', '.join(f"{k}={v}" for k, v in sorted(raw_civil_counts.items(), key=lambda x: (-x[1], x[0]))) or 'None'),
        "",
        "[HOUSEHOLDS & HOUSING]",
        f"- Total Households: {hh_stats['total_households']} | Avg Approved Residents/Household: {avg_hh_size}",
        f"- Overcrowded (6+ approved members): {hh_stats['overcrowded_households']} | Single-Member Households: {hh_stats['single_member_households']} | Without Linked Head Account: {hh_stats['without_head_account']}",
        f"- Housing Tenure: {hh_stats['housing_status']}",
        f"- Dwelling Structure: {hh_stats['dwelling_type']}",
        "",
        "[RBI FORM C PARITY METRICS (MATCHES /reports TABLE)]",
        f"- Form C Labor Force (15+): Total={labor_force_total} (M:{sectors['labor_force']['male']}, F:{sectors['labor_force']['female']}) | "
        f"Employed={employed_total} ({employment_rate_pct}%) | Unemployed={unemployed_total} (M:{sectors['unemployed']['male']}, F:{sectors['unemployed']['female']} | Unemployment Rate={unemployment_rate_pct}%)",
        f"- Not in Labor Force (15+): Total={not_in_lf_total} | Reasons: {nilf_summary}",
        f"- Sectors (Form C): PWDs={sectors['pwd']['total']} (M:{sectors['pwd']['male']}, F:{sectors['pwd']['female']}), "
        f"4Ps={four_ps_total}, Solo Parents={sectors['solo_parent']['total']}, OFWs={sectors['ofw']['total']}, "
        f"IPs={sectors['indigenous']['total']}, OSC (6-14)={sectors['osc']['total']}, OSY (15-24)={sectors['osy']['total']}, "
        f"Vulnerable (<18/60+/Senior/PWD/4Ps/Solo/IP/OFW/OSY-OSC)={vulnerable_total} ({vulnerable_share_pct}%)",
        f"- Form C Civil Status (Single/Other vs Married): Single/Other={form_c['civil_status']['single']['total']}, Married={form_c['civil_status']['married']['total']}",
        f"- Form C Citizenship: Filipino={form_c['citizenship']['filipino']['total']}, Foreigner={form_c['citizenship']['foreigner']['total']}",
        f"- Form C Detailed Age Brackets (non-zero): {age_bracket_summary}",
        "",
        "[ALLEY / PUROK HOTSPOTS (PRE-RANKED)]",
        f"- Overall Priority Index (Combined Seniors/PWD/4Ps/Unemployed/OSY/Housing): {_format_top_list(top_priority)}",
        f"- Highest Unemployed Count: {_format_top_list(top_unemployed)}",
        f"- Highest Seniors Count: {_format_top_list(top_seniors)}",
        f"- Highest PWD Count: {_format_top_list(top_pwd)}",
        f"- Highest Out-of-School (OSC+OSY): {_format_top_list(top_osc_osy)}",
        f"- Highest Informal/Light-Materials Households: {_format_top_list(top_informal_hh, 'HH')}",
        "",
        "[PER-ALLEY / PUROK BREAKDOWN]",
        *(alley_lines or ['- No alley breakdown available.']),
        "",
        "[HISTORICAL MONTHLY SNAPSHOTS & PRE-COMPUTED DELTAS]",
        *snap_ctx['lines'],
    ])

    top_alley_name = top_priority[0][0] if top_priority else 'Balanced'
    top_unemp_name = f"{top_unemployed[0][0]} ({top_unemployed[0][1]})" if top_unemployed else 'None'

    briefing = {
        'as_of_date': today.isoformat(),
        'kpis': [
            {
                'id': 'households',
                'label': 'Households & Avg Size',
                'value': f"{hh_stats['total_households']:,}",
                'subtext': f"Avg {avg_hh_size} / HH · {hh_stats['overcrowded_households']} large (6+)",
                'prompt': 'Analyze household sizes, housing tenure, dwelling types, and overcrowding risks by alley.',
            },
            {
                'id': 'unemployment',
                'label': 'Unemployment Rate',
                'value': f"{unemployment_rate_pct}%",
                'subtext': f"{unemployed_total} of {labor_force_total} in Labor Force",
                'prompt': 'Summarize our Labor Force, unemployment rate by alley, and Not in Labor Force reasons.',
            },
            {
                'id': 'voter_readiness',
                'label': '18+ Voter Readiness',
                'value': f"{adult_voter_readiness_pct}%",
                'subtext': f"{voters_18_plus:,} of {age_18_plus:,} ages 18+",
                'prompt': 'Evaluate registered voter coverage among residents aged 18+ across each alley.',
            },
            {
                'id': 'priority_alley',
                'label': 'Top Priority Alley',
                'value': top_alley_name,
                'subtext': f"Highest unemployment: {top_unemp_name}",
                'prompt': f"Give an executive sector breakdown and intervention priorities for {top_alley_name} compared to other alleys.",
            },
        ],
        'highlights': [
            f"Labor Force (15+): {labor_force_total:,} residents ({unemployed_total:,} unemployed / {unemployment_rate_pct}%); Not in Labor Force: {not_in_lf_total:,}.",
            f"Out-of-School Youth & Children: {sectors['osy']['total']:,} OSY (15–24) and {sectors['osc']['total']:,} OSC (6–14).",
            f"Senior & PWD Concentration: Top Seniors in {_format_top_list(top_seniors, 'seniors')}; Top PWD in {_format_top_list(top_pwd, 'PWD')}.",
            *(
                [f"Informal / Light-Materials Housing: {_format_top_list(top_informal_hh, 'HH')}."]
                if top_informal_hh
                else []
            ),
        ],
        'suggested_prompts': [
            'Summarize Labor Force vulnerabilities, unemployment rate, and Not in Labor Force reasons.',
            'Which alleys have the highest Seniors, PWDs, and 4Ps concentration for aid allocation?',
            'Compare recent monthly snapshot trends and highlight notable sector shifts.',
            'Analyze Out-of-School Children/Youth (OSC/OSY) and 18+ voter registration gaps.',
            'Identify household overcrowding, Informal Settler, and Light Materials housing risks.',
        ],
        'summary_meta': {
            'total_residents': total_residents,
            'total_households': hh_stats['total_households'],
            'labor_force': labor_force_total,
            'unemployed': unemployed_total,
            'unemployment_rate_pct': unemployment_rate_pct,
            'adult_voter_readiness_pct': adult_voter_readiness_pct,
            'vulnerable_total': vulnerable_total,
        },
    }

    return {
        'briefing': briefing,
        'prompt_context': prompt_context,
    }


def get_cached_demographics_analytics():
    """Returns cached non-PII analytics briefing + LLM context, recomputing on cache miss."""
    cached = cache.get(DEMOGRAPHICS_AI_CACHE_KEY)
    if cached is not None:
        return cached
    payload = build_demographics_ai_analytics()
    cache.set(DEMOGRAPHICS_AI_CACHE_KEY, payload, timeout=DEMOGRAPHICS_AI_CACHE_TTL_SECONDS)
    return payload
