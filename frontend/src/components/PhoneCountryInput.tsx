import React, { useEffect, useRef, useState } from 'react';
import {
    MAX_COUNTRY_CODE_LENGTH,
    MAX_SUBSCRIBER_LENGTH,
    combinePhoneParts,
    sanitizeCountryCodeInput,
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
    const initial = splitPhoneNumber(value);
    const [countryCode, setCountryCode] = useState(initial.countryCode);
    const [localNumber, setLocalNumber] = useState(initial.localNumber);
    const lastEmittedRef = useRef<string>(value || '');

    // Sync only when external `value` changes (e.g., record switched or form reset), never firing onChange on mount.
    useEffect(() => {
        const normalizedProp = value || '';
        if (normalizedProp === lastEmittedRef.current) {
            return;
        }
        lastEmittedRef.current = normalizedProp;
        const parsed = splitPhoneNumber(normalizedProp);
        setCountryCode(parsed.countryCode);
        setLocalNumber(parsed.localNumber);
    }, [value]);

    const emitChange = (nextCode: string, nextLocal: string) => {
        const combined = combinePhoneParts(nextCode, nextLocal);
        lastEmittedRef.current = combined;
        onClearError?.();
        onChange(combined);
    };

    const handleCodeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const raw = e.target.value;
        if (raw.includes('+')) {
            const parsed = splitPhoneNumber(raw);
            setCountryCode(parsed.countryCode);
            setLocalNumber(parsed.localNumber || localNumber);
            emitChange(parsed.countryCode, parsed.localNumber || localNumber);
            return;
        }
        const nextCode = sanitizeCountryCodeInput(raw);
        setCountryCode(nextCode);
        emitChange(nextCode, localNumber);
    };

    const handleLocalChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const raw = e.target.value;
        if (raw.includes('+')) {
            const parsed = splitPhoneNumber(raw);
            setCountryCode(parsed.countryCode);
            setLocalNumber(parsed.localNumber);
            emitChange(parsed.countryCode, parsed.localNumber);
            return;
        }
        const nextLocal = sanitizeSubscriberInput(raw);
        setLocalNumber(nextLocal);
        emitChange(countryCode, nextLocal);
    };

    const disabledStyles = disabled ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : '';

    return (
        <div>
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
                        aria-label="Contact Number"
                        name={name}
                        value={localNumber}
                        onChange={handleLocalChange}
                        disabled={disabled}
                        required={required}
                        inputMode="numeric"
                        maxLength={MAX_SUBSCRIBER_LENGTH}
                        placeholder="9171234567"
                        title="Subscriber number without country code (for +63, enter 9XXXXXXXXX without leading 0)"
                        className={`${inputClassName} ${disabledStyles}`}
                    />
                </div>
            </div>
            <p className="text-[11px] text-gray-500 mt-1">
                {required
                    ? 'Country code + number required'
                    : 'Optional \u2014 if entered, include country code + number'}
                {countryCode || localNumber ? ` (${combinePhoneParts(countryCode, localNumber) || '\u2014'})` : ' (e.g. +63 9171234567)'}.
            </p>
        </div>
    );
}
