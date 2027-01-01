from django.utils import timezone
from rest_framework.views import APIView
from rest_framework.response import Response
from rest_framework.permissions import IsAuthenticated
from .models import Resident, Household, SessionLog
from .permissions import IsInternalUser
from .validators import is_resident_vulnerable_dict

class RBIFormCReportView(APIView):
    permission_classes = [IsAuthenticated, IsInternalUser]

import openpyxl
from openpyxl.styles import Font, Alignment, Border, Side
from django.http import HttpResponse

def compute_age_months_years(birth_date, ref_date):
    """Computes exact completed months and years as of ref_date; returns (0, 0) if unset."""
    if not birth_date:
        return 0, 0
    months = (ref_date.year - birth_date.year) * 12 + ref_date.month - birth_date.month
    if ref_date.day < birth_date.day:
        months -= 1
    months = max(months, 0)
    return months, months // 12


def resolve_effective_employment_status(employment_status, occupation):
    """Applies RBI Form C fallback classification for legacy rows lacking explicit employment_status."""
    if employment_status:
        return employment_status
    occ = (occupation or '').strip().lower()
    if not occ:
        return employment_status
    if occ in ('none', 'n/a', 'unemployed', 'wala'):
        return 'Unemployed'
    if occ == 'student':
        return 'Not in Labor Force'
    return 'Employed'


def resolve_not_in_labor_force_reason(raw_reason, occupation, valid_reasons):
    """Normalizes Not in Labor Force reason with legacy Student occupation fallback."""
    reason_val = (raw_reason or '').strip()
    occ = (occupation or '').strip().lower()
    if not reason_val and occ == 'student':
        reason_val = 'Student'
    return reason_val if reason_val in valid_reasons else 'Unspecified'


def is_effective_ofw(is_ofw_flag, occupation):
    """Identifies OFW residents using explicit boolean flag or occupation indicator."""
    occ = (occupation or '').strip().lower()
    return bool(is_ofw_flag or ('ofw' in occ or 'overseas' in occ))


def get_rbi_form_c_data(res_data=None):
    if res_data is None:
        residents = Resident.objects.filter(is_approved=True)
        res_data = list(residents.values(
            'birth_date', 'sex', 'is_indigenous', 'is_out_of_school', 'is_pwd', 'is_ofw',
            'is_4ps_beneficiary', 'is_solo_parent', 'is_senior_citizen', 'employment_status',
            'not_in_labor_force_reason', 'civil_status', 'citizenship', 'occupation'
        ))

    today = timezone.localdate()

    def init_sector():
        return {'male': 0, 'female': 0, 'total': 0}
    
    def init_age_brackets():
        keys = [
            '0-12 months', '13-23 months', '24-59 months', '5-9 years', '10-14 years',
            '15-19 years', '20-24 years', '25-29 years', '30-34 years', '35-39 years',
            '40-44 years', '45-49 years', '50-54 years', '55-59 years', '60-64 years',
            '65-69 years', '70-74 years', '75-79 years', '80 years and over'
        ]
        return {k: init_sector() for k in keys}

    age_brackets = init_age_brackets()
    sectors = {
        'labor_force': init_sector(),
        'unemployed': init_sector(),
        'osc': init_sector(),
        'osy': init_sector(),
        'pwd': init_sector(),
        'ofw': init_sector(),
        'solo_parent': init_sector(),
        'vulnerable': init_sector(),
        'indigenous': init_sector()
    }
    civil_status = {'single': init_sector(), 'married': init_sector()}
    citizenship = {'filipino': init_sector(), 'foreigner': init_sector()}
    valid_nilf_reasons = {choice_val for choice_val, _ in Resident.NOT_IN_LABOR_FORCE_REASON_CHOICES}
    not_in_labor_force_breakdown = {choice_val: 0 for choice_val, _ in Resident.NOT_IN_LABOR_FORCE_REASON_CHOICES}
    not_in_labor_force_breakdown['Unspecified'] = 0

    for r in res_data:
        sex = 'male' if r['sex'] == 'Male' else 'female'
        
        # AGE CALCULATION
        months, years = compute_age_months_years(r['birth_date'], today)
        
        # Age Brackets Mapping
        bracket = None
        if months <= 12: bracket = '0-12 months'
        elif months <= 23: bracket = '13-23 months'
        elif months <= 59: bracket = '24-59 months'
        elif years <= 9: bracket = '5-9 years'
        elif years <= 14: bracket = '10-14 years'
        elif years <= 19: bracket = '15-19 years'
        elif years <= 24: bracket = '20-24 years'
        elif years <= 29: bracket = '25-29 years'
        elif years <= 34: bracket = '30-34 years'
        elif years <= 39: bracket = '35-39 years'
        elif years <= 44: bracket = '40-44 years'
        elif years <= 49: bracket = '45-49 years'
        elif years <= 54: bracket = '50-54 years'
        elif years <= 59: bracket = '55-59 years'
        elif years <= 64: bracket = '60-64 years'
        elif years <= 69: bracket = '65-69 years'
        elif years <= 74: bracket = '70-74 years'
        elif years <= 79: bracket = '75-79 years'
        else: bracket = '80 years and over'

        age_brackets[bracket][sex] += 1
        age_brackets[bracket]['total'] += 1

        # --- FALLBACK LOGIC FOR EXISTING DATA ---
        emp_status = resolve_effective_employment_status(r['employment_status'], r['occupation'])
        is_ofw = is_effective_ofw(r['is_ofw'], r['occupation'])

        # SECTORS
        # Labor Force: 15+, Employed or Unemployed
        if years >= 15 and emp_status in ['Employed', 'Unemployed']:
            sectors['labor_force'][sex] += 1
            sectors['labor_force']['total'] += 1
        
        # Unemployed: 15+, Unemployed
        if years >= 15 and emp_status == 'Unemployed':
            sectors['unemployed'][sex] += 1
            sectors['unemployed']['total'] += 1

        # Expanded Not in Labor Force Breakdown (15+, Not in Labor Force)
        if years >= 15 and emp_status == 'Not in Labor Force':
            reason_val = resolve_not_in_labor_force_reason(
                r.get('not_in_labor_force_reason'), r['occupation'], valid_nilf_reasons
            )
            not_in_labor_force_breakdown[reason_val] += 1
        
        # OSC: 6-14, out of school
        if 6 <= years <= 14 and r['is_out_of_school']:
            sectors['osc'][sex] += 1
            sectors['osc']['total'] += 1
            
        # OSY: 15-24, out of school
        if 15 <= years <= 24 and r['is_out_of_school']:
            sectors['osy'][sex] += 1
            sectors['osy']['total'] += 1
        
        if r['is_pwd']:
            sectors['pwd'][sex] += 1
            sectors['pwd']['total'] += 1
            
        if is_ofw:
            sectors['ofw'][sex] += 1
            sectors['ofw']['total'] += 1
            
        if r['is_solo_parent']:
            sectors['solo_parent'][sex] += 1
            sectors['solo_parent']['total'] += 1
            
        if r['is_indigenous']:
            sectors['indigenous'][sex] += 1
            sectors['indigenous']['total'] += 1
            
        # Vulnerable: unified definition shared with Dashboard & Analytics (<18, 60+/Senior, or any welfare flag)
        if is_resident_vulnerable_dict(r, ref_date=today):
            sectors['vulnerable'][sex] += 1
            sectors['vulnerable']['total'] += 1
            
        # CIVIL STATUS
        cstat = (r['civil_status'] or '').lower().strip()
        if cstat == 'married':
            civil_status['married'][sex] += 1
            civil_status['married']['total'] += 1
        elif cstat == 'single' or not cstat:
            civil_status['single'][sex] += 1
            civil_status['single']['total'] += 1
        else:
            # Map other legal non-married statuses (widowed, separated) cleanly
            civil_status['single'][sex] += 1
            civil_status['single']['total'] += 1
            
        # CITIZENSHIP
        cit = (r['citizenship'] or '').lower().strip()
        if 'filipino' in cit or not cit:
            citizenship['filipino'][sex] += 1
            citizenship['filipino']['total'] += 1
        else:
            citizenship['foreigner'][sex] += 1
            citizenship['foreigner']['total'] += 1

    from .models import BarangaySettings, BarangayOfficial
    settings_obj = BarangaySettings.objects.first()
    sec_official = BarangayOfficial.objects.filter(position__icontains='Secretary', is_active=True).first()
    cap_official = (
        BarangayOfficial.objects.filter(position__icontains='Captain', is_active=True).first() or
        BarangayOfficial.objects.filter(order__in=[0, 1], is_active=True).first()
    )
    secretary_name = (
        (settings_obj.secretary_name.strip() if settings_obj and settings_obj.secretary_name and settings_obj.secretary_name.strip() else None) or
        (sec_official.name if sec_official else 'MAICA ANN M. MENDOZA')
    ).upper()
    captain_name = (
        cap_official.name if cap_official else (settings_obj.captain_name if settings_obj and settings_obj.captain_name else 'ALLAN A. PEDRAZA')
    ).upper()

    semester_text = f"{'1st' if today.month <= 6 else '2nd'} Semester of CY {today.year}"

    return {
        'metadata': {
            'region': 'IV-A',
            'province': 'CAVITE',
            'city': 'GENERAL TRIAS',
            'barangay': 'SAN GABRIEL',
            'semester': semester_text,
            'signatories': {
                'prepared_by': secretary_name,
                'prepared_by_title': 'Barangay Secretary',
                'submitted_by': captain_name,
                'submitted_by_title': 'Punong Barangay',
                'date_accomplished': today.strftime('%B %d, %Y')
            }
        },
        'totals': {
            'inhabitants': len(res_data),
            'households': Household.objects.count(),
            'families': Household.objects.count() # Approximated
        },
        'age_brackets': age_brackets,
        'sectors': sectors,
        'civil_status': civil_status,
        'citizenship': citizenship,
        'not_in_labor_force_breakdown': not_in_labor_force_breakdown,
    }

class RBIFormCReportView(APIView):
    permission_classes = [IsAuthenticated, IsInternalUser]

    def get(self, request):
        return Response(get_rbi_form_c_data())

class RBIFormCDownloadView(APIView):
    permission_classes = [IsAuthenticated, IsInternalUser]

    def get(self, request):
        import os
        from django.conf import settings
        
        data = get_rbi_form_c_data()
        # Load the user's template
        template_path = os.path.join(settings.BASE_DIR, 'RBI_Form_C_Template.xlsx')
        wb = openpyxl.load_workbook(template_path)
        ws = wb.active

        # Inject Header Data
        ws['A3'] = f"for {data['metadata']['semester']}"

        from openpyxl.styles import Alignment, Font
        center_align = Alignment(horizontal='center', vertical='center')
        bold_font = Font(bold=True)

        ws['B10'] = data['totals']['inhabitants']
        ws['B11'] = data['totals']['households']
        ws['B12'] = data['totals']['families']
        
        # Style B10-B12
        for r in [10, 11, 12]:
            ws[f'B{r}'].alignment = center_align
            ws[f'B{r}'].font = bold_font

        # Helper to inject row data and style it
        def inject_row(row_idx, row_data):
            cell_m = ws[f'B{row_idx}']
            cell_f = ws[f'C{row_idx}']
            cell_t = ws[f'D{row_idx}']
            
            cell_m.value = row_data['male']
            cell_f.value = row_data['female']
            cell_t.value = row_data['total']
            
            # Apply centering to all
            cell_m.alignment = center_align
            cell_f.alignment = center_align
            cell_t.alignment = center_align
            
            # Make TOTAL bold
            cell_t.font = bold_font

        # Age Brackets (Rows 16-34)
        age_keys = ['0-12 months', '13-23 months', '24-59 months', '5-9 years', '10-14 years', '15-19 years', '20-24 years', '25-29 years', '30-34 years', '35-39 years', '40-44 years', '45-49 years', '50-54 years', '55-59 years', '60-64 years', '65-69 years', '70-74 years', '75-79 years', '80 years and over']
        for i, key in enumerate(age_keys, start=16):
            inject_row(i, data['age_brackets'][key])

        # Sectors (Rows 36-44)
        sectors_keys = ['labor_force', 'unemployed', 'osc', 'osy', 'pwd', 'ofw', 'solo_parent', 'vulnerable', 'indigenous']
        for i, key in enumerate(sectors_keys, start=36):
            inject_row(i, data['sectors'][key])

        # Civil Status
        inject_row(45, data['civil_status']['single'])
        inject_row(46, data['civil_status']['married'])
        
        # Citizenship
        inject_row(47, data['citizenship']['filipino'])
        inject_row(48, data['citizenship']['foreigner'])

        # F-017: Inject Dynamic Signatories and Accomplishment Date
        signatories = data['metadata'].get('signatories', {})
        if signatories.get('prepared_by'):
            ws['A52'] = signatories['prepared_by']
            ws['A52'].alignment = center_align
            ws['A52'].font = bold_font
        if signatories.get('submitted_by'):
            ws['E52'] = signatories['submitted_by']
            ws['E52'].alignment = center_align
            ws['E52'].font = bold_font
        if signatories.get('date_accomplished'):
            ws['A57'] = f"Date Accomplished: {signatories['date_accomplished']}"

        # Auto-save generated report to Documents & Records
        from io import BytesIO
        from django.core.files.base import ContentFile
        from django.utils import timezone
        from .models import OfficialDocument

        buffer = BytesIO()
        wb.save(buffer)
        excel_bytes = buffer.getvalue()

        try:
            period = data.get('metadata', {}).get('semestral_period') or "Semestral"
            local_now = timezone.localtime()
            timestamp_str = local_now.strftime("%Y%m%d_%H%M%S")
            filename = f"RBI_Form_C_{timestamp_str}.xlsx"
            display_time = local_now.strftime("%b %d, %Y %I:%M %p")
            doc_title = f"RBI Form C Semestral Report ({period}) - Generated {display_time}"
            uploader = request.user if request.user.is_authenticated else None

            OfficialDocument.objects.create(
                title=doc_title,
                file=ContentFile(excel_bytes, name=filename),
                document_type='Report',
                uploaded_by=uploader
            )
        except Exception as e:
            import logging
            logging.getLogger(__name__).error(f"Error auto-archiving Form C report: {e}")

        if request.user and request.user.is_authenticated:
            SessionLog.objects.create(user=request.user, action="Exported RBI Form C Excel")

        # HTTP Response
        response = HttpResponse(excel_bytes, content_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        response['Content-Disposition'] = 'attachment; filename="RBI_Form_C_Styled.xlsx"'
        return response

