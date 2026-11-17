import React, { useEffect, useState } from 'react';
import { CheckCircle2, XCircle, AlertTriangle, HelpCircle } from 'lucide-react';

export interface DialogModalProps {
    isOpen: boolean;
    variant: 'success' | 'error' | 'warning' | 'confirm' | 'prompt';
    title: string;
    message: React.ReactNode;
    confirmText?: string;
    cancelText?: string;
    promptLabel?: string;
    promptPlaceholder?: string;
    promptRequired?: boolean;
    initialPromptValue?: string;
    loading?: boolean;
    onClose: () => void;
    onConfirm?: (promptValue?: string) => void | Promise<void>;
}

function DialogModalContent({
    variant,
    title,
    message,
    confirmText,
    cancelText = 'Cancel',
    promptLabel = 'Reason / Remarks',
    promptPlaceholder = 'Enter details...',
    promptRequired = false,
    initialPromptValue = '',
    loading = false,
    onClose,
    onConfirm,
}: Omit<DialogModalProps, 'isOpen'>) {
    const [promptValue, setPromptValue] = useState(initialPromptValue);
    const [promptError, setPromptError] = useState('');

    useEffect(() => {
        const handleEsc = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !loading) {
                onClose();
            }
        };
        window.addEventListener('keydown', handleEsc);
        return () => window.removeEventListener('keydown', handleEsc);
    }, [loading, onClose]);

    const isActionable = variant === 'confirm' || variant === 'prompt' || Boolean(onConfirm);

    const handleConfirmClick = async () => {
        if (variant === 'prompt' && promptRequired && !promptValue.trim()) {
            setPromptError('Please provide a reason before continuing.');
            return;
        }
        if (onConfirm) {
            await onConfirm(variant === 'prompt' ? promptValue.trim() : undefined);
        } else {
            onClose();
        }
    };

    const iconConfig = {
        success: { bg: 'bg-green-100 text-green-600', btn: 'bg-green-600 hover:bg-green-700', border: 'border-green-100', Icon: CheckCircle2 },
        error: { bg: 'bg-red-100 text-red-600', btn: 'bg-red-600 hover:bg-red-700', border: 'border-red-100', Icon: XCircle },
        warning: { bg: 'bg-amber-100 text-amber-600', btn: 'bg-amber-600 hover:bg-amber-700', border: 'border-amber-100', Icon: AlertTriangle },
        confirm: { bg: 'bg-blue-100 text-blue-600', btn: 'bg-green-600 hover:bg-green-700', border: 'border-blue-100', Icon: HelpCircle },
        prompt: { bg: 'bg-red-100 text-red-600', btn: 'bg-red-600 hover:bg-red-700', border: 'border-red-100', Icon: AlertTriangle },
    }[variant];

    const { Icon } = iconConfig;

    return (
        <div
            className="fixed inset-0 z-[100000] flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4 font-sans"
            role="dialog"
            aria-modal="true"
            aria-labelledby="dialog-modal-title"
            onClick={(e) => {
                if (e.target === e.currentTarget && !loading) onClose();
            }}
        >
            <div className={`bg-white w-full max-w-md rounded-2xl shadow-2xl border ${iconConfig.border} overflow-hidden transform transition-all`}>
                <div className="p-6 text-center">
                    <div className={`w-12 h-12 rounded-full flex items-center justify-center mx-auto mb-4 ${iconConfig.bg}`}>
                        <Icon className="w-6 h-6" />
                    </div>
                    <h3 id="dialog-modal-title" className="text-lg font-bold text-gray-900 mb-2">
                        {title}
                    </h3>
                    <div className="text-sm text-gray-600 leading-relaxed mb-5">
                        {message}
                    </div>

                    {variant === 'prompt' && (
                        <div className="text-left mb-5">
                            <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1.5">
                                {promptLabel} {promptRequired && <span className="text-red-500">*</span>}
                            </label>
                            <textarea
                                rows={3}
                                value={promptValue}
                                onChange={(e) => {
                                    setPromptValue(e.target.value);
                                    if (promptError) setPromptError('');
                                }}
                                placeholder={promptPlaceholder}
                                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-red-500"
                            />
                            {promptError && <p className="text-xs text-red-600 font-medium mt-1">{promptError}</p>}
                        </div>
                    )}

                    <div className={`flex gap-3 ${isActionable ? '' : 'justify-center'}`}>
                        {isActionable && (variant === 'confirm' || variant === 'prompt') && (
                            <button
                                type="button"
                                disabled={loading}
                                onClick={onClose}
                                className="flex-1 px-4 py-2.5 bg-gray-100 text-gray-700 text-sm font-semibold rounded-xl hover:bg-gray-200 transition-colors disabled:opacity-50"
                            >
                                {cancelText}
                            </button>
                        )}
                        <button
                            type="button"
                            disabled={loading}
                            onClick={handleConfirmClick}
                            className={`flex-1 px-4 py-2.5 text-white text-sm font-bold rounded-xl transition-colors shadow-sm disabled:opacity-50 ${iconConfig.btn}`}
                        >
                            {loading ? 'Processing...' : confirmText || (variant === 'confirm' || variant === 'prompt' ? 'Confirm' : 'OK')}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}

export default function DialogModal(props: DialogModalProps) {
    if (!props.isOpen) return null;
    const { isOpen: _open, ...rest } = props;
    void _open;
    return <DialogModalContent key={`${props.variant}-${props.title}`} {...rest} />;
}
