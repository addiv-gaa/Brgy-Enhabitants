import React, { useState, useEffect } from 'react';
import api from '../api';
import { AlertCircle, RefreshCw, Download } from 'lucide-react';
import DemographicsAiAssistant from '../components/DemographicsAiAssistant';

export default function Reports() {
    const [data, setData] = useState<any>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [isExporting, setIsExporting] = useState(false);

    const fetchReportData = async () => {
        setIsLoading(true);
        setError(null);
        try {
            const res = await api.get('/api/reports/rbi-form-c/');
            if (res.data && res.data.age_brackets) {
                setData(res.data);
            } else {
                throw new Error("Invalid or incomplete demographic data received from server.");
            }
        } catch (err: any) {
            console.error("Error fetching RBI Form C data:", err);
            const msg = err.response?.data?.detail || err.message || "Failed to load RBI Form C data.";
            setError(msg);
        } finally {
            setIsLoading(false);
        }
    };

    useEffect(() => {
        fetchReportData();
    }, []);

    const exportToExcel = async () => {
        setIsExporting(true);
        try {
            const res = await api.get('/api/reports/rbi-form-c/download/', { responseType: 'blob' });
            const blob = new Blob([res.data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = "RBI_Form_C.xlsx";
            document.body.appendChild(a);
            a.click();
            window.URL.revokeObjectURL(url);
            alert("RBI Form C report exported successfully and automatically archived to Documents & Records!");
        } catch (error) {
            console.error("Excel export error:", error);
            alert("Error downloading styled Excel report.");
        } finally {
            setIsExporting(false);
        }
    };

    if (isLoading) {
        return (
            <div className="h-full w-full min-h-0 flex items-center justify-center bg-gray-50 p-4">
                <div className="flex flex-col items-center gap-3">
                    <RefreshCw className="w-8 h-8 text-indigo-600 animate-spin" />
                    <p className="text-gray-600 font-medium text-sm">Loading Form C Data...</p>
                </div>
            </div>
        );
    }

    if (error || !data) {
        return (
            <div className="h-full w-full min-h-0 flex items-center justify-center bg-gray-50 p-4">
                <div className="bg-white border border-red-200 rounded-xl p-6 sm:p-8 max-w-md w-full text-center shadow-sm">
                    <div className="w-12 h-12 bg-red-100 text-red-600 rounded-full flex items-center justify-center mx-auto mb-4">
                        <AlertCircle className="w-6 h-6" />
                    </div>
                    <h3 className="text-lg font-bold text-gray-900 mb-2">Unable to Load Reports</h3>
                    <p className="text-sm text-gray-600 mb-6">{error || "Could not retrieve demographic records."}</p>
                    <button
                        onClick={fetchReportData}
                        className="inline-flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm font-semibold transition-colors shadow-sm"
                    >
                        <RefreshCw className="w-4 h-4" />
                        Try Again
                    </button>
                </div>
            </div>
        );
    }

    return (
        <div className="h-full w-full min-h-0 flex flex-col bg-gray-50 overflow-hidden text-gray-800">
            <main className="flex-1 min-h-0 overflow-y-auto p-3.5 sm:p-6 md:p-8">
                <div className="max-w-5xl mx-auto">
                    <DemographicsAiAssistant />

                    <div className="bg-white p-4 sm:p-6 md:p-8 rounded-xl shadow-sm border border-gray-200 mb-8">
                        <div className="flex flex-col sm:flex-row justify-between sm:items-end gap-4 mb-6 border-b border-gray-100 pb-4">
                            <div>
                                <h2 className="text-xl font-bold text-gray-900">RBI FORM C (Revised 2024)</h2>
                                <p className="text-gray-500 text-sm">Semestral Monitoring Report</p>
                            </div>
                            <button
                                onClick={exportToExcel}
                                disabled={isExporting}
                                className="bg-green-600 text-white px-5 py-2 rounded-lg text-sm font-semibold hover:bg-green-700 flex items-center gap-2 transition-colors self-start sm:self-auto disabled:opacity-60"
                            >
                                {isExporting ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                                {isExporting ? "Exporting..." : "Download Excel"}
                            </button>
                        </div>
                        
                        <div className="overflow-x-auto">
                            <table className="w-full text-sm text-left border-collapse min-w-[540px]">
                                <thead>
                                    <tr className="bg-gray-100">
                                        <th className="border p-2 font-bold w-1/2">INDICATORS</th>
                                        <th className="border p-2 font-bold text-center">MALE</th>
                                        <th className="border p-2 font-bold text-center">FEMALE</th>
                                        <th className="border p-2 font-bold text-center text-indigo-700 bg-indigo-50">TOTAL</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr className="bg-gray-50 font-bold"><td colSpan={4} className="border p-2">Population by Age Bracket:</td></tr>
                                    {Object.entries(data.age_brackets || {}).map(([k, v]: [string, any]) => (
                                        <tr key={k}>
                                            <td className="border p-2 pl-6">{k}</td>
                                            <td className="border p-2 text-center">{v?.male ?? 0}</td>
                                            <td className="border p-2 text-center">{v?.female ?? 0}</td>
                                            <td className="border p-2 text-center font-bold bg-indigo-50/30">{v?.total ?? 0}</td>
                                        </tr>
                                    ))}

                                    <tr className="bg-gray-50 font-bold"><td colSpan={4} className="border p-2">Population by Sector:</td></tr>
                                    {[
                                        {label: 'Labor Force', key: 'labor_force'},
                                        {label: 'Unemployed', key: 'unemployed'},
                                        {label: 'Out of School Children (OSC) (6-14)', key: 'osc'},
                                        {label: 'Out of School Youth (OSY) (15-24)', key: 'osy'},
                                        {label: 'Person with Disabilities (PWDs)', key: 'pwd'},
                                        {label: 'Overseas Filipino Workers (OFWs)', key: 'ofw'},
                                        {label: 'Solo Parents', key: 'solo_parent'},
                                        {label: 'Vulnerable Groups', key: 'vulnerable'},
                                        {label: 'Indigenous Peoples (IPs)', key: 'indigenous'},
                                    ].map(s => {
                                        const v = data.sectors?.[s.key] || { male: 0, female: 0, total: 0 };
                                        return (
                                            <tr key={s.key}>
                                                <td className="border p-2 pl-6">{s.label}</td>
                                                <td className="border p-2 text-center">{v.male}</td>
                                                <td className="border p-2 text-center">{v.female}</td>
                                                <td className="border p-2 text-center font-bold bg-indigo-50/30">{v.total}</td>
                                            </tr>
                                        )
                                    })}

                                    {/* Civil Status */}
                                    {data.civil_status && (
                                        <>
                                            <tr className="bg-gray-50 font-bold"><td colSpan={4} className="border p-2">Civil Status:</td></tr>
                                            <tr>
                                                <td className="border p-2 pl-6">Single</td>
                                                <td className="border p-2 text-center">{data.civil_status.single?.male || 0}</td>
                                                <td className="border p-2 text-center">{data.civil_status.single?.female || 0}</td>
                                                <td className="border p-2 text-center font-bold bg-indigo-50/30">{data.civil_status.single?.total || 0}</td>
                                            </tr>
                                            <tr>
                                                <td className="border p-2 pl-6">Married</td>
                                                <td className="border p-2 text-center">{data.civil_status.married?.male || 0}</td>
                                                <td className="border p-2 text-center">{data.civil_status.married?.female || 0}</td>
                                                <td className="border p-2 text-center font-bold bg-indigo-50/30">{data.civil_status.married?.total || 0}</td>
                                            </tr>
                                        </>
                                    )}

                                    {/* Citizenship */}
                                    {data.citizenship && (
                                        <>
                                            <tr className="bg-gray-50 font-bold"><td colSpan={4} className="border p-2">Citizenship:</td></tr>
                                            <tr>
                                                <td className="border p-2 pl-6">Filipino</td>
                                                <td className="border p-2 text-center">{data.citizenship.filipino?.male || 0}</td>
                                                <td className="border p-2 text-center">{data.citizenship.filipino?.female || 0}</td>
                                                <td className="border p-2 text-center font-bold bg-indigo-50/30">{data.citizenship.filipino?.total || 0}</td>
                                            </tr>
                                            <tr>
                                                <td className="border p-2 pl-6">Foreigner</td>
                                                <td className="border p-2 text-center">{data.citizenship.foreigner?.male || 0}</td>
                                                <td className="border p-2 text-center">{data.citizenship.foreigner?.female || 0}</td>
                                                <td className="border p-2 text-center font-bold bg-indigo-50/30">{data.citizenship.foreigner?.total || 0}</td>
                                            </tr>
                                        </>
                                    )}
                                </tbody>
                            </table>
                        </div>

                        {/* Signatories Footer */}
                        {data.metadata?.signatories && (
                            <div className="mt-8 pt-6 border-t border-gray-200 grid grid-cols-1 md:grid-cols-2 gap-8 text-center">
                                <div className="flex flex-col items-center">
                                    <p className="text-xs text-gray-500 uppercase tracking-wider mb-8">Prepared by:</p>
                                    <p className="font-bold text-gray-900 border-b border-gray-400 pb-1 px-8 text-sm">{data.metadata.signatories.prepared_by || "BARANGAY SECRETARY"}</p>
                                    <p className="text-xs text-gray-600 mt-1">{data.metadata.signatories.prepared_by_title || "Barangay Secretary"}</p>
                                </div>
                                <div className="flex flex-col items-center">
                                    <p className="text-xs text-gray-500 uppercase tracking-wider mb-8">Submitted by:</p>
                                    <p className="font-bold text-gray-900 border-b border-gray-400 pb-1 px-8 text-sm">{data.metadata.signatories.submitted_by || "PUNONG BARANGAY"}</p>
                                    <p className="text-xs text-gray-600 mt-1">{data.metadata.signatories.submitted_by_title || "Punong Barangay"}</p>
                                </div>
                                {data.metadata.signatories.date_accomplished && (
                                    <div className="col-span-1 md:col-span-2 text-center pt-2">
                                        <p className="text-xs text-gray-500">Date Accomplished: <span className="font-semibold text-gray-700">{data.metadata.signatories.date_accomplished}</span></p>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                </div>
            </main>
        </div>
    );
}
