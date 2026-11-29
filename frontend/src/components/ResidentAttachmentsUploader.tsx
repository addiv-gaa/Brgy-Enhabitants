import React, { useEffect, useMemo } from 'react';
import { FileText, RotateCcw, Trash2, Upload } from 'lucide-react';
import ProtectedImage from './ProtectedImage';
import {
    ID_FILE_ACCEPT,
    MAX_ID_ATTACHMENTS,
    validateUploadedIdFiles,
    type ResidentAttachmentItem,
} from '../utils/residentOptions';

interface ResidentAttachmentsUploaderProps {
    existingAttachments: ResidentAttachmentItem[];
    removedAttachmentIds: number[];
    legacyRemoved?: boolean;
    onToggleRemoveExisting: (att: ResidentAttachmentItem) => void;
    newFiles: File[];
    onAddFiles: (files: File[]) => void;
    onRemoveNewFile: (index: number) => void;
    onValidationError: (message: string) => void;
    required?: boolean;
    disabled?: boolean;
}

function formatFileSize(bytes: number): string {
    if (!bytes) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function ResidentAttachmentsUploader({
    existingAttachments,
    removedAttachmentIds,
    legacyRemoved = false,
    onToggleRemoveExisting,
    newFiles,
    onAddFiles,
    onRemoveNewFile,
    onValidationError,
    required = false,
    disabled = false,
}: ResidentAttachmentsUploaderProps) {
    const retainedExistingCount = existingAttachments.filter((att) =>
        att.id !== null ? !removedAttachmentIds.includes(att.id) : !legacyRemoved
    ).length;

    const totalCount = retainedExistingCount + newFiles.length;
    const remainingSlots = Math.max(MAX_ID_ATTACHMENTS - totalCount, 0);

    const filePreviews = useMemo(
        () =>
            newFiles.map((file) => {
                const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
                return {
                    file,
                    isPdf,
                    previewUrl: isPdf ? '' : URL.createObjectURL(file),
                };
            }),
        [newFiles]
    );

    useEffect(() => {
        return () => {
            filePreviews.forEach((p) => {
                if (p.previewUrl) {
                    URL.revokeObjectURL(p.previewUrl);
                }
            });
        };
    }, [filePreviews]);

    const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const picked = Array.from(e.target.files || []);
        e.target.value = '';
        if (picked.length === 0) return;

        const err = validateUploadedIdFiles(picked, totalCount);
        if (err) {
            onValidationError(err);
            return;
        }
        onAddFiles(picked);
    };

    return (
        <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-green-50 text-green-700 border border-green-200 hover:bg-green-100 text-xs font-bold cursor-pointer transition-colors">
                    <Upload className="w-4 h-4" />
                    <span>{totalCount > 0 ? 'Add More Documents' : 'Choose ID / Supporting Documents'}</span>
                    <input
                        type="file"
                        multiple
                        accept={ID_FILE_ACCEPT}
                        onChange={handleInputChange}
                        disabled={disabled || remainingSlots === 0}
                        className="hidden"
                    />
                </label>

                <span
                    className={`inline-flex items-center justify-center text-center whitespace-nowrap px-2.5 py-1 rounded-full text-[11px] font-bold border ${
                        totalCount >= MAX_ID_ATTACHMENTS
                            ? 'bg-amber-50 text-amber-800 border-amber-200'
                            : 'bg-gray-100 text-gray-700 border-gray-200'
                    }`}
                >
                    {totalCount} / {MAX_ID_ATTACHMENTS} files {required ? '(min 1)' : '(optional)'}
                </span>
            </div>

            <p className="text-xs text-gray-500">
                Upload up to {MAX_ID_ATTACHMENTS} files (JPG, JPEG, PNG, WEBP, or PDF, max 10 MB each) showing your name, valid ID, or proof of Barangay San Gabriel residency.
            </p>

            {existingAttachments.length > 0 && (
                <div className="space-y-2">
                    <p className="text-[11px] font-bold uppercase tracking-wider text-gray-500">
                        Previously Uploaded Documents
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {existingAttachments.map((att, idx) => {
                            const isRemoved =
                                att.id !== null ? removedAttachmentIds.includes(att.id) : legacyRemoved;
                            return (
                                <div
                                    key={att.id ?? `existing-legacy-${idx}`}
                                    className={`rounded-lg border p-2.5 space-y-2 transition-opacity ${
                                        isRemoved
                                            ? 'border-red-200 bg-red-50/60 opacity-65'
                                            : 'border-gray-200 bg-white'
                                    }`}
                                >
                                    <div className="flex items-center justify-between gap-2">
                                        <div className="flex items-center gap-1.5 min-w-0">
                                            <span className="text-xs font-semibold text-gray-800 truncate" title={att.original_name}>
                                                {att.original_name || `Document ${idx + 1}`}
                                            </span>
                                            <span
                                                className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold uppercase shrink-0 ${
                                                    att.scope === 'PENDING'
                                                        ? 'bg-amber-100 text-amber-800 border border-amber-200'
                                                        : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                                }`}
                                            >
                                                {att.scope === 'PENDING' ? 'Staged' : 'On File'}
                                            </span>
                                        </div>
                                        <button
                                            type="button"
                                            disabled={disabled}
                                            onClick={() => onToggleRemoveExisting(att)}
                                            className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-bold border shrink-0 transition-colors ${
                                                isRemoved
                                                    ? 'bg-white border-gray-300 text-gray-700 hover:bg-gray-100'
                                                    : 'bg-white border-red-200 text-red-600 hover:bg-red-50'
                                            }`}
                                        >
                                            {isRemoved ? (
                                                <>
                                                    <RotateCcw className="w-3 h-3" />
                                                    Keep
                                                </>
                                            ) : (
                                                <>
                                                    <Trash2 className="w-3 h-3" />
                                                    Remove
                                                </>
                                            )}
                                        </button>
                                    </div>
                                    {!isRemoved && (
                                        <ProtectedImage
                                            src={att.url}
                                            alt={att.original_name || `Existing attachment ${idx + 1}`}
                                            isPdf={att.is_pdf}
                                            fileName={att.original_name}
                                            className="w-full max-h-40 object-contain rounded-md border border-gray-200 bg-gray-50"
                                        />
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {filePreviews.length > 0 && (
                <div className="space-y-2">
                    <p className="text-[11px] font-bold uppercase tracking-wider text-green-700">
                        Ready to Upload ({filePreviews.length})
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {filePreviews.map((item, idx) => (
                            <div
                                key={`${item.file.name}-${item.file.size}-${idx}`}
                                className="rounded-lg border border-green-200 bg-green-50/40 p-2.5 space-y-2"
                            >
                                <div className="flex items-center justify-between gap-2">
                                    <div className="min-w-0">
                                        <p className="text-xs font-semibold text-gray-900 truncate" title={item.file.name}>
                                            {item.file.name}
                                        </p>
                                        <p className="text-[11px] text-gray-500">
                                            {item.isPdf ? 'PDF' : 'Image'} &middot; {formatFileSize(item.file.size)}
                                        </p>
                                    </div>
                                    <button
                                        type="button"
                                        disabled={disabled}
                                        onClick={() => onRemoveNewFile(idx)}
                                        className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-bold bg-white border border-red-200 text-red-600 hover:bg-red-50 shrink-0"
                                    >
                                        <Trash2 className="w-3 h-3" />
                                        Remove
                                    </button>
                                </div>
                                {item.isPdf ? (
                                    <div className="p-3 rounded-md bg-white border border-gray-200 flex items-center gap-2 text-xs text-gray-700">
                                        <FileText className="w-5 h-5 text-red-600 shrink-0" />
                                        <span className="truncate font-medium">PDF attached for upload</span>
                                    </div>
                                ) : (
                                    <img
                                        src={item.previewUrl}
                                        alt={item.file.name}
                                        className="w-full max-h-40 object-contain rounded-md border border-gray-200 bg-white"
                                    />
                                )}
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}
