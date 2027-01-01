import React, { useEffect, useRef, useState } from 'react';
import {
    LOCAL_MOBILE_LENGTH,
    MAX_COUNTRY_CODE_LENGTH,
    MAX_SUBSCRIBER_LENGTH,
    combinePhoneParts,
    sanitizeCountryCodeInput,
    sanitizeLocalMobileInput,
    sanitizeSubscriberInput,
    splitPhoneNumber,
} from '../utils/phoneHelpers';

interface PhoneCountryInputProps {
    value: string;
    onChange: (combinedValue: string) => void;
    disabled?: boolean;
    required?: boolean;
    inputClassName?: string;
    onClearError?: () => void;
    name?: string;
}

export default function PhoneCountryInput({
    value,
    onChange,
    disabled = false,
    required = false,
    inputClassName = 'w-full px-3 py-2 border border-gray-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none text-sm disabled:bg-gray-100',
    onClearError,
    name = 'contact_number',
}: PhoneCountryInputProps) {
    const trimmedInit = (value || '').trim();
    const initialIntl = trimmedInit.startsWith('+');
    const initialParts = splitPhoneNumber(value);

    const [useInternational, setUseInternational] = useState(initialIntl);
    const [countryCode, setCountryCode] = useState(initialIntl ? initialParts.countryCode : '');
    const [localNumber, setLocalNumber] = useState(
        initialIntl ? initialParts.localNumber : sanitizeLocalMobileInput(value || '')
    );
    const lastEmittedRef = useRef<string>(value || '');

    // Sync only when external `value` changes (e.g., record switched or form reset).
    useEffect(() => {
        const normalizedProp = value || '';
        if (normalizedProp === lastEmittedRef.current) {
            return;
        }
        lastEmittedRef.current = normalizedProp;
        const isIntl = normalizedProp.trim().startsWith('+');
        const parsed = splitPhoneNumber(normalizedProp);
        setUseInternational(isIntl);
        setCountryCode(isIntl ? parsed.countryCode : '');
        setLocalNumber(isIntl ? parsed.localNumber : sanitizeLocalMobileInput(normalizedProp));
    }, [value]);

    const emitValue = (nextVal: string) => {
        lastEmittedRef.current = nextVal;
        onClearError?.();
        onChange(nextVal);
    };

    const handleToggleInternational = (checked: boolean) => {
        setUseInternational(checked);
        if (checked) {
            let nextCode = countryCode || '63';
            let nextSub = sanitizeSubscriberInput(localNumber);
            if (!countryCode && /^09\d{9}$/.test(nextSub)) {
                nextCode = '63';
                nextSub = nextSub.slice(1);
            }
            setCountryCode(nextCode);
            setLocalNumber(nextSub);
            emitValue(nextSub ? combinePhoneParts(nextCode, nextSub) : `+${nextCode}`);
        } else {
            const nextDomestic = sanitizeLocalMobileInput(
                countryCode === '63' && localNumber.length === 10 && !localNumber.startsWith('0')
                    ? `0${localNumber}`
                    : localNumber
            );
            setCountryCode('');
            setLocalNumber(nextDomestic);
            emitValue(nextDomestic);
        }
    };

    const handleDomesticChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const raw = e.target.value;
        if (raw.trim().startsWith('+')) {
            const parsed = splitPhoneNumber(raw);
            setUseInternational(true);
            setCountryCode(parsed.countryCode);
            setLocalNumber(parsed.localNumber);
            emitValue(combinePhoneParts(parsed.countryCode, parsed.localNumber));
            return;
        }
        const digitsOnly = sanitizeLocalMobileInput(raw);
        setLocalNumber(digitsOnly);
        emitValue(digitsOnly);
    };

    const handleCodeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const raw = e.target.value;
        if (raw.includes('+')) {
            const parsed = splitPhoneNumber(raw);
            setCountryCode(parsed.countryCode);
            setLocalNumber(parsed.localNumber || localNumber);
            emitValue(combinePhoneParts(parsed.countryCode, parsed.localNumber || localNumber));
            return;
        }
        const nextCode = sanitizeCountryCodeInput(raw);
        setCountryCode(nextCode);
        emitValue(combinePhoneParts(nextCode, localNumber));
    };

    const handleIntlLocalChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const raw = e.target.value;
        if (raw.includes('+')) {
            const parsed = splitPhoneNumber(raw);
            setCountryCode(parsed.countryCode);
            setLocalNumber(parsed.localNumber);
            emitValue(combinePhoneParts(parsed.countryCode, parsed.localNumber));
            return;
        }
        const nextLocal = sanitizeSubscriberInput(raw);
        setLocalNumber(nextLocal);
        emitValue(combinePhoneParts(countryCode, nextLocal));
    };

    const disabledStyles = disabled ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : '';

    return (
        <div>
            {!useInternational ? (
                <input
                    type="tel"
                    aria-label="Mobile Number (11 digits)"
                    name={name}
                    value={localNumber}
                    onChange={handleDomesticChange}
                    disabled={disabled}
                    required={required}
                    inputMode="numeric"
                    pattern="\d{11}"
                    maxLength={LOCAL_MOBILE_LENGTH}
                    placeholder="09171234567 (11 digits)"
                    title="Enter 11 numeric digits"
                    className={`${inputClassName} ${disabledStyles}`}
                />
            ) : (
                <div className="flex items-stretch gap-2">
                    <div className="relative w-24 shrink-0 flex items-center">
                        <span
                            aria-hidden="true"
                            className={`inline-flex items-center justify-center px-2.5 h-full border border-r-0 border-gray-300 rounded-l-md text-sm font-bold select-none ${
                                disabled ? 'bg-gray-100 text-gray-400' : 'bg-gray-50 text-gray-600'
                            }`}
                        >
                            +
                        </span>
                        <input
                            type="tel"
                            aria-label="Country Code"
                            name={`${name}_country_code`}
                            value={countryCode}
                            onChange={handleCodeChange}
                            disabled={disabled}
                            required={required}
                            inputMode="numeric"
                            maxLength={MAX_COUNTRY_CODE_LENGTH}
                            placeholder="63"
                            title="Country calling code (e.g., 63 for Philippines)"
                            className={`${inputClassName} rounded-l-none ${disabledStyles}`}
                        />
                    </div>
                    <div className="flex-1 min-w-0">
                        <input
                            type="tel"
                            aria-label="International Subscriber Number"
                            name={name}
                            value={localNumber}
                            onChange={handleIntlLocalChange}
                            disabled={disabled}
                            required={required}
                            inputMode="numeric"
                            maxLength={MAX_SUBSCRIBER_LENGTH}
                            placeholder="9171234567"
                            title="Subscriber number without country code"
                            className={`${inputClassName} ${disabledStyles}`}
                        />
                    </div>
                </div>
            )}

            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] text-gray-500">
                    {useInternational
                        ? (required ? 'International +code + number required' : 'Optional — international format')
                        : (required ? '11 numeric digits required' : 'Optional — 11 numeric digits')}
                </p>
                {!disabled && (
                    <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-blue-700 hover:text-blue-800 cursor-pointer select-none">
                        <input
                            type="checkbox"
                            checked={useInternational}
                            onChange={(e) => handleToggleInternational(e.target.checked)}
                            className="w-3.5 h-3.5 rounded text-blue-600 focus:ring-blue-500"
                        />
                        <span>Use International Number</span>
                    </label>
                )}
            </div>
        </div>
    );
}
