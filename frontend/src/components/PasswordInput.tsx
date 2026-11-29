import React, { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';

interface PasswordInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
    wrapperClassName?: string;
    buttonClassName?: string;
}

/** Shared password field with an accessible show/hide visibility toggle button. */
export default function PasswordInput({
    className = '',
    wrapperClassName = '',
    buttonClassName = '',
    disabled,
    ...inputProps
}: PasswordInputProps) {
    const [isVisible, setIsVisible] = useState(false);

    return (
        <div className={`relative ${wrapperClassName}`.trim()}>
            <input
                {...inputProps}
                disabled={disabled}
                type={isVisible ? 'text' : 'password'}
                className={`${className} pr-10`.trim()}
            />
            <button
                type="button"
                disabled={disabled}
                onClick={() => setIsVisible((prev) => !prev)}
                aria-label={isVisible ? 'Hide password' : 'Show password'}
                aria-pressed={isVisible}
                title={isVisible ? 'Hide password' : 'Show password'}
                className={`absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded text-gray-400 hover:text-gray-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-green-600 disabled:opacity-50 ${buttonClassName}`.trim()}
            >
                {isVisible ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
        </div>
    );
}
