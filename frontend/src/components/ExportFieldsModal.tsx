import React, { useMemo, useState } from 'react';

export interface ExportFieldOption {
    key: string;
    label: string;
    group: 'Identity & Personal' | 'Residency & Labor Force' | 'Address & Registration' | 'Welfare Status' | 'Sensitive PII (Admin Only)' | 'Verification Trail';
    isPii?: boolean;
}

export const EXPORT_FIELD_CATALOG: readonly ExportFieldOption[] = [
    // Exact 17 RBI Import Template columns first in canonical order
    { key: 'inhabitant_type', label: 'Inhabitant Type', group: 'Identity & Personal' },
    { key: 'last_name', label: 'Last Name', group: 'Identity & Personal' },
    { key: 'first_name', label: 'First Name', group: 'Identity & Personal' },
    { key: 'middle_name', label: 'Middle Name', group: 'Identity & Personal' },
    { key: 'suffix', label: 'Suffix', group: 'Identity & Personal' },
    { key: 'birth_place', label: 'Birth Place', group: 'Sensitive PII (Admin Only)', isPii: true },
    { key: 'birth_date', label: 'Birth Date (YYYY-MM-DD)', group: 'Sensitive PII (Admin Only)', isPii: true },
    { key: 'sex', label: 'Sex', group: 'Identity & Personal' },
    { key: 'civil_status', label: 'Civil Status', group: 'Identity & Personal' },
    { key: 'citizenship', label: 'Citizenship', group: 'Identity & Personal' },
    { key: 'occupation', label: 'Occupation / Profession', group: 'Residency & Labor Force' },
    { key: 'contact_number', label: 'Contact Number', group: 'Sensitive PII (Admin Only)', isPii: true },
    { key: 'email_address', label: 'Email Address', group: 'Sensitive PII (Admin Only)', isPii: true },
    { key: 'highest_education', label: 'Highest Educational Attainment', group: 'Residency & Labor Force' },
    { key: 'mothers_first_name', label: "Mother's First Name", group: 'Sensitive PII (Admin Only)', isPii: true },
    { key: 'mothers_middle_name', label: "Mother's Middle Name", group: 'Sensitive PII (Admin Only)', isPii: true },
    { key: 'mothers_last_name', label: "Mother's Last Name", group: 'Sensitive PII (Admin Only)', isPii: true },

    // Extended Directory & Lifecycle fields
    { key: 'formatted_id', label: 'Resident ID (RES-00000)', group: 'Identity & Personal' },
    { key: 'purok', label: 'Alley', group: 'Address & Registration' },
    { key: 'employment_status', label: 'Employment Status', group: 'Residency & Labor Force' },
    { key: 'not_in_labor_force_reason', label: 'Not in Labor Force Reason', group: 'Residency & Labor Force' },
    { key: 'residency_start_date', label: 'Residing Since (YYYY-MM-DD)', group: 'Residency & Labor Force' },
    { key: 'years_of_residency', label: 'Years of Residency', group: 'Residency & Labor Force' },
    { key: 'is_registered_voter', label: 'Registered Voter', group: 'Address & Registration' },
    { key: 'household', label: 'Household ID (HH-00000)', group: 'Address & Registration' },
    { key: 'relationship_to_head', label: 'Relationship to Head', group: 'Address & Registration' },
    { key: 'is_4ps_beneficiary', label: '4Ps Beneficiary', group: 'Welfare Status' },
    { key: 'is_senior_citizen', label: 'Senior Citizen', group: 'Welfare Status' },
    { key: 'is_pwd', label: 'PWD', group: 'Welfare Status' },
    { key: 'is_solo_parent', label: 'Solo Parent', group: 'Welfare Status' },
    { key: 'is_indigenous', label: 'Indigenous Person (IP)', group: 'Welfare Status' },
    { key: 'is_ofw', label: 'OFW', group: 'Welfare Status' },
    { key: 'is_out_of_school', label: 'Out of School (OSY/OSC)', group: 'Welfare Status' },
    { key: 'validated_by', label: 'Validated By', group: 'Verification Trail' },
    { key: 'approved_by', label: 'Approved By', group: 'Verification Trail' },
];

export const RBI_TEMPLATE_17_KEYS: string[] = EXPORT_FIELD_CATALOG.slice(0, 17).map((f) => f.key);
export const RBI_NON_PII_10_KEYS: string[] = EXPORT_FIELD_CATALOG.slice(0, 17)
    .filter((f) => !f.isPii)
    .map((f) => f.key);
export const NON_PII_DEFAULT_KEYS: string[] = [
    'formatted_id', 'inhabitant_type', 'last_name', 'first_name', 'middle_name', 'suffix',
    'sex', 'civil_status', 'citizenship', 'employment_status', 'not_in_labor_force_reason',
    'occupation', 'highest_education', 'purok', 'residency_start_date', 'years_of_residency',
    'is_registered_voter', 'is_4ps_beneficiary', 'is_senior_citizen', 'is_pwd',
    'is_solo_parent', 'is_indigenous', 'is_ofw', 'is_out_of_school',
];

const GROUP_ORDER: ExportFieldOption['group'][] = [
    'Identity & Personal',
    'Residency & Labor Force',
    'Address & Registration',
    'Welfare Status',
    'Sensitive PII (Admin Only)',
    'Verification Trail',
];

interface ExportFieldsModalProps {
    isOpen: boolean;
    isAdmin: boolean;
    selectedRowCount: number;
    isExporting: boolean;
    onClose: () => void;
    onConfirmExport: (selectedFieldKeys: string[]) => void;
}

export default function ExportFieldsModal({
    isOpen,
    isAdmin,
    selectedRowCount,
    isExporting,
    onClose,
    onConfirmExport,
}: ExportFieldsModalProps) {
    const [selectedKeys, setSelectedKeys] = useState<string[]>(() =>
        isAdmin ? [...RBI_TEMPLATE_17_KEYS] : [...NON_PII_DEFAULT_KEYS]
    );

    const availableKeys = useMemo(
        () => EXPORT_FIELD_CATALOG.filter((f) => isAdmin || !f.isPii).map((f) => f.key),
        [isAdmin]
    );

    if (!isOpen) return null;

    const selectedSet = new Set(selectedKeys.filter((k) => isAdmin || !EXPORT_FIELD_CATALOG.find((f) => f.key === k)?.isPii));

    const toggleField = (key: string, disabled?: boolean) => {
        if (disabled) return;
        setSelectedKeys((prev) =>
            prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
        );
    };

    const applyPreset = (presetKeys: string[]) => {
        setSelectedKeys(presetKeys.filter((k) => availableKeys.includes(k)));
    };

    const orderedSelection = EXPORT_FIELD_CATALOG
        .map((f) => f.key)
        .filter((k) => selectedSet.has(k));

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 backdrop-blur-sm p-3 sm:p-4"
            onClick={(e) => { if (e.target === e.currentTarget && !isExporting) onClose(); }}
        >
            <div className="bg-white rounded-xl shadow-2xl w-full max-w-2xl max-h-[90dvh] flex flex-col overflow-hidden border border-gray-100">
                <div className="px-5 sm:px-6 py-4 border-b border-gray-100 flex justify-between items-center bg-gray-50 shrink-0">
                    <div>
                        <h3 className="text-base sm:text-lg font-bold text-gray-900">Select Export Fields</h3>
                        <p className="text-xs text-gray-500 mt-0.5">
                            {selectedRowCount > 0
                                ? `Exporting ${selectedRowCount} selected resident record(s) to Excel (.xlsx).`
                                : 'Exporting all matching approved directory records to Excel (.xlsx).'}
                        </p>
                    </div>
                    <button
                        type="button"
                        disabled={isExporting}
                        onClick={onClose}
                        className="text-gray-400 hover:text-gray-600 p-1.5 rounded-lg hover:bg-gray-200 transition-colors disabled:opacity-50"
                        aria-label="Close export modal"
                    >
                        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
                        </svg>
                    </button>
                </div>

                <div className="p-4 sm:p-6 overflow-y-auto flex-1 min-h-0 space-y-5">
                    {!isAdmin && (
                        <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 leading-relaxed">
                            <strong>Restricted Fields Notice:</strong> Contact Numbers, Emails, Birth Dates/Places, and Mother&apos;s Maiden Names are restricted to Barangay Admin and cannot be exported by your role. Welfare statuses remain available.
                        </div>
                    )}

                    {/* Quick Presets */}
                    <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-bold text-gray-500 uppercase tracking-wider mr-1">Presets:</span>
                        {isAdmin ? (
                            <button
                                type="button"
                                onClick={() => applyPreset(RBI_TEMPLATE_17_KEYS)}
                                className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 transition-colors"
                            >
                                RBI Import Template (17 fields)
                            </button>
                        ) : (
                            <button
                                type="button"
                                onClick={() => applyPreset(RBI_NON_PII_10_KEYS)}
                                className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 transition-colors"
                            >
                                RBI Non-PII Preset (10 fields)
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={() => applyPreset(availableKeys)}
                            className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 transition-colors"
                        >
                            Select All ({availableKeys.length})
                        </button>
                        <button
                            type="button"
                            onClick={() => setSelectedKeys([])}
                            className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 bg-gray-50 text-gray-600 hover:bg-gray-100 transition-colors"
                        >
                            Clear All
                        </button>
                    </div>

                    {/* Field Groups */}
                    <div className="space-y-4">
                        {GROUP_ORDER.map((groupName) => {
                            const fields = EXPORT_FIELD_CATALOG.filter((f) => f.group === groupName);
                            const isPiiGroup = groupName === 'Sensitive PII (Admin Only)';
                            const lockedForRole = isPiiGroup && !isAdmin;
                            return (
                                <div key={groupName} className={`rounded-xl border p-3.5 ${lockedForRole ? 'bg-gray-50 border-gray-200 opacity-70' : 'bg-white border-gray-200'}`}>
                                    <div className="flex items-center justify-between mb-2.5">
                                        <h4 className="text-xs font-bold uppercase tracking-wider text-gray-700">
                                            {groupName}
                                        </h4>
                                        {lockedForRole && (
                                            <span className="px-2 py-0.5 text-[10px] font-bold uppercase rounded bg-gray-200 text-gray-600">
                                                Admin Only
                                            </span>
                                        )}
                                    </div>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                                        {fields.map((field) => {
                                            const disabled = Boolean(field.isPii && !isAdmin);
                                            const checked = !disabled && selectedSet.has(field.key);
                                            return (
                                                <label
                                                    key={field.key}
                                                    className={`flex items-center gap-2 text-xs p-1.5 rounded border transition-colors ${
                                                        disabled
                                                            ? 'border-transparent text-gray-400 cursor-not-allowed'
                                                            : checked
                                                            ? 'border-teal-200 bg-teal-50/70 text-gray-900 font-medium cursor-pointer'
                                                            : 'border-transparent hover:bg-gray-50 text-gray-700 cursor-pointer'
                                                    }`}
                                                >
                                                    <input
                                                        type="checkbox"
                                                        checked={checked}
                                                        disabled={disabled}
                                                        onChange={() => toggleField(field.key, disabled)}
                                                        className="w-4 h-4 rounded text-teal-600 focus:ring-teal-500 disabled:opacity-50"
                                                    />
                                                    <span className="truncate">{field.label}</span>
                                                </label>
                                            );
                                        })}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>

                <div className="px-5 sm:px-6 py-3.5 bg-gray-50 border-t border-gray-100 flex flex-col-reverse sm:flex-row justify-between items-center gap-3 shrink-0">
                    <span className="text-xs text-gray-600 font-medium">
                        {orderedSelection.length} field{orderedSelection.length === 1 ? '' : 's'} selected
                    </span>
                    <div className="flex gap-2.5 w-full sm:w-auto justify-end">
                        <button
                            type="button"
                            disabled={isExporting}
                            onClick={onClose}
                            className="px-4 py-2 text-xs sm:text-sm font-semibold text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50"
                        >
                            Cancel
                        </button>
                        <button
                            type="button"
                            disabled={isExporting || orderedSelection.length === 0}
                            onClick={() => onConfirmExport(orderedSelection)}
                            className="px-5 py-2 text-xs sm:text-sm font-bold text-white bg-teal-600 hover:bg-teal-700 rounded-lg shadow-sm disabled:opacity-50 transition-colors"
                        >
                            {isExporting ? 'Exporting...' : 'Download Excel'}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}
