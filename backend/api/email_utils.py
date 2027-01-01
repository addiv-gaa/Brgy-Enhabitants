from django.conf import settings
from django.core.mail import EmailMultiAlternatives
from django.utils.html import escape

from .models import BarangaySettings


OTP_PURPOSE_META = {
    'registration': {
        'subject_prefix': 'Account Verification Code',
        'heading': 'Verify Your Resident Account',
        'intro': (
            'Thank you for registering with the Barangay Portal. '
            'Enter the 6-digit verification code below to activate your account:'
        ),
    },
    'resend': {
        'subject_prefix': 'New Verification Code',
        'heading': 'Your New Verification Code',
        'intro': (
            'Here is your new 6-digit verification code to complete your account verification:'
        ),
    },
    'password_reset': {
        'subject_prefix': 'Password Reset Code',
        'heading': 'Password Reset Verification Code',
        'intro': (
            'We received a request to reset your account password. '
            'Use the 6-digit verification code below to proceed:'
        ),
    },
    'email_change': {
        'subject_prefix': 'Login Email Change Code',
        'heading': 'Confirm Your New Login Email',
        'intro': (
            'We received a request to update the login email address on your account. '
            'Enter the 6-digit verification code below to confirm this new email address:'
        ),
    },
}


def _resolve_sender(barangay_name):
    raw_from = (getattr(settings, 'DEFAULT_FROM_EMAIL', '') or '').strip()
    if not raw_from:
        raw_from = (getattr(settings, 'EMAIL_HOST_USER', '') or 'no-reply@barangay.local').strip()
    if '<' in raw_from and '>' in raw_from:
        return raw_from
    return f"{barangay_name} Portal <{raw_from}>"


def send_otp_email(recipient_email, raw_otp, purpose='registration'):
    """
    Sends a plain-text + HTML OTP verification email via Django's active EMAIL_BACKEND.
    Raises exceptions if delivery fails so callers can handle rollback/errors cleanly.
    """
    meta = OTP_PURPOSE_META.get(purpose, OTP_PURPOSE_META['registration'])
    b_settings = BarangaySettings.objects.first()
    barangay_name = (b_settings.barangay_name.strip() if b_settings and b_settings.barangay_name else 'Barangay E-nhabitants')

    subject = f"[{barangay_name}] {meta['subject_prefix']}"
    from_email = _resolve_sender(barangay_name)

    text_body = (
        f"{barangay_name} Portal\n\n"
        f"{meta['intro']}\n\n"
        f"Verification Code: {raw_otp}\n\n"
        f"This code expires in 10 minutes. If you did not request this, please ignore this email.\n"
    )

    safe_bname = escape(barangay_name)
    safe_heading = escape(meta['heading'])
    safe_intro = escape(meta['intro'])
    safe_otp = escape(str(raw_otp))

    html_body = (
        "<div style=\"font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; "
        "border: 1px solid #e5e7eb; border-radius: 10px; overflow: hidden;\">"
        "<div style=\"background-color: #1e7b2b; color: #ffffff; padding: 18px 24px;\">"
        f"<h2 style=\"margin: 0; font-size: 18px;\">{safe_bname} Portal</h2>"
        "</div>"
        "<div style=\"padding: 24px; color: #1f2937;\">"
        f"<h3 style=\"margin-top: 0; font-size: 16px; color: #111827;\">{safe_heading}</h3>"
        f"<p style=\"font-size: 14px; line-height: 1.5; color: #4b5563;\">{safe_intro}</p>"
        "<div style=\"margin: 22px 0; padding: 14px; background-color: #f3f4f6; border-radius: 8px; "
        "text-align: center; font-family: monospace; font-size: 28px; font-weight: bold; "
        "letter-spacing: 6px; color: #111827;\">"
        f"{safe_otp}"
        "</div>"
        "<p style=\"font-size: 12px; color: #6b7280; margin-bottom: 0;\">"
        "This code expires in 10 minutes. Do not share this code with anyone. "
        "If you did not initiate this request, you can safely ignore this message."
        "</p>"
        "</div>"
        "</div>"
    )

    msg = EmailMultiAlternatives(
        subject=subject,
        body=text_body,
        from_email=from_email,
        to=[recipient_email],
    )
    msg.attach_alternative(html_body, "text/html")
    msg.send(fail_silently=False)
