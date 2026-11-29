import React, { useState, useEffect } from "react";
import api from "../api";
import { formatUserAttributionLabel } from "../utils/residentOptions";
const API_URL = import.meta.env.VITE_API_URL;

// --- Icons ---
const FileIcon = () => <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>;
const DownloadIcon = () => <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>;
const TrashIcon = () => <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>;
const SearchIcon = () => <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>;
const ArchiveIcon = () => <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/></svg>;
const EditIcon = () => <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>;
const EyeIcon = () => <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>;

const DOCUMENT_TYPES = ['Ordinance', 'Resolution', 'EO', 'Memo', 'Minutes', 'Financial', 'Report', 'Template', 'Others'];

// Security Constraints
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const ALLOWED_EXTENSIONS = '.pdf,.doc,.docx,.xls,.xlsx';

export default function Documents() {
    const [documents, setDocuments] = useState<any[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    
    // View States
    const [searchQuery, setSearchQuery] = useState("");
    const [filterType, setFilterType] = useState("");
    const [showArchived, setShowArchived] = useState(false);
    
    // Pagination & Sorting States
    const [page, setPage] = useState(1);
    const [totalPages, setTotalPages] = useState(1);
    const [sortField, setSortField] = useState("uploaded_at");
    const [sortOrder, setSortOrder] = useState("desc");

    // Bulk Selection State
    const [selectedIds, setSelectedIds] = useState<number[]>([]);

    // Form Modal States
    const [isFormModalOpen, setIsFormModalOpen] = useState(false);
    const [isConfirmingSave, setIsConfirmingSave] = useState(false);
    const [docToArchive, setDocToArchive] = useState<{id: number, currentStatus: boolean} | null>(null);
    const [bulkActionConfirm, setBulkActionConfirm] = useState<'archive' | 'delete' | null>(null);
    const [formMode, setFormMode] = useState<'upload' | 'edit'>('upload');
    const [currentDocId, setCurrentDocId] = useState<number | null>(null);
    const [formState, setFormState] = useState<{title: string, type: string, file: File | null}>({ title: "", type: "Memo", file: null });
    const [isSaving, setIsSaving] = useState(false);
    const [downloadingId, setDownloadingId] = useState<number | null>(null);

    // --- Authenticated Document Download ---
    const handleDownload = async (doc: any) => {
        if (!doc.file) {
            alert("No file attachment found for this document.");
            return;
        }

        setDownloadingId(doc.id);
        try {
            // Authenticated download via Axios: sends HttpOnly cookie AND Authorization Bearer token
            const response = await api.get(doc.file, { responseType: 'blob' });
            
            // Clean filename
            const filename = doc.file_name || (doc.file.split('/').pop()?.split('?')[0]) || `${doc.title}.pdf`;
            
            const blobUrl = window.URL.createObjectURL(new Blob([response.data]));
            const link = document.createElement('a');
            link.href = blobUrl;
            link.setAttribute('download', filename);
            document.body.appendChild(link);
            link.click();
            link.parentNode?.removeChild(link);
            window.URL.revokeObjectURL(blobUrl);
        } catch (error: any) {
            console.error("Document download error:", error);
            // Fallback: If blob fetch failed, try opening with query token fallback if available
            const token = sessionStorage.getItem('access_token') || localStorage.getItem('access_token');
            if (token && doc.file) {
                const separator = doc.file.includes('?') ? '&' : '?';
                window.open(`${doc.file}${separator}token=${encodeURIComponent(token)}&download=1`, '_blank');
            } else {
                alert("Failed to download document. Please ensure your session is active.");
            }
        } finally {
            setDownloadingId(null);
        }
    };

    // --- Data Fetching ---
    useEffect(() => {
        const delayDebounceFn = setTimeout(() => { fetchDocuments(); }, 300);
        return () => clearTimeout(delayDebounceFn);
    }, [searchQuery, filterType, showArchived, page, sortField, sortOrder]);

    const fetchDocuments = async () => {
        const ordering = sortOrder === 'desc' ? `-${sortField}` : sortField;
        let url = `/api/official-documents/?page=${page}&ordering=${ordering}&is_archived=${showArchived ? 'True' : 'False'}`;
        
        if (searchQuery) url += `&search=${searchQuery}`;
        if (filterType) url += `&document_type=${filterType}`;

        try {
            const response = await api.get(url);
            const data = response.data;
            // DRF Paginator returns an object with 'results' and 'count'
            setDocuments(data.results);
            setTotalPages(Math.ceil(data.count / 10)); // 10 is the page_size we set in Django
            setSelectedIds([]); // Clear selections on page change
        } catch (error) {
            console.error("Error fetching documents:", error);
        } finally {
            setIsLoading(false);
        }
    };

    // --- Sorting Logic ---
    const handleSort = (field: string) => {
        if (sortField === field) {
            setSortOrder(sortOrder === "asc" ? "desc" : "asc");
        } else {
            setSortField(field);
            setSortOrder("asc");
        }
    };

    // --- Bulk Selection Logic ---
    const handleSelectAll = (e: React.ChangeEvent<HTMLInputElement>) => {
        if (e.target.checked) setSelectedIds(documents.map(d => d.id));
        else setSelectedIds([]);
    };

    const handleSelectOne = (id: number) => {
        if (selectedIds.includes(id)) setSelectedIds(selectedIds.filter(i => i !== id));
        else setSelectedIds([...selectedIds, id]);
    };

    // --- File Validation ---
    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        if (e.target.files && e.target.files.length > 0) {
            const file = e.target.files[0];
            if (file.size > MAX_FILE_SIZE) {
                alert("File size exceeds 10MB limit.");
                e.target.value = ''; 
                return;
            }
            setFormState({ ...formState, file });
        }
    };

    // --- Create / Update Action ---
    const openEditModal = (doc: any) => {
        setFormMode('edit');
        setCurrentDocId(doc.id);
        setFormState({ title: doc.title, type: doc.document_type, file: null }); // Don't enforce file upload on edit
        setIsFormModalOpen(true);
    };

        const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        if (formMode === 'upload' && !formState.file) {
            alert("Please attach a file to upload.");
            return;
        }
        setIsConfirmingSave(true);
    };

    const executeSubmit = async () => {
        setIsSaving(true);
        
        const formData = new FormData();
        formData.append('title', formState.title);
        formData.append('document_type', formState.type);
        if (formState.file) formData.append('file', formState.file);

        try {
            if (formMode === 'edit') {
                await api.patch(`/api/official-documents/${currentDocId}/`, formData);
            } else {
                await api.post(`/api/official-documents/`, formData);
            }
            setIsFormModalOpen(false);
            setIsConfirmingSave(false);
            setFormState({ title: "", type: "Memo", file: null });
            fetchDocuments();
        } catch (error) {
            console.error("Save document error:", error);
            alert("Action failed. Please verify the document details.");
            setIsConfirmingSave(false);
        } finally {
            setIsSaving(false);
        }
    };

    // --- Archive & Delete Actions ---
    const handleToggleArchive = (id: number, currentStatus: boolean) => {
        setDocToArchive({ id, currentStatus });
    };

    const executeToggleArchive = async () => {
        if (!docToArchive) return;
        try {
            await api.patch(`/api/official-documents/${docToArchive.id}/`, {
                is_archived: !docToArchive.currentStatus
            });
            fetchDocuments();
        } catch (error) {
            console.error("Toggle archive error:", error);
            alert("Failed to update document status.");
        } finally {
            setDocToArchive(null);
        }
    };

    const handleBulkAction = (action: 'archive' | 'delete') => {
        if (selectedIds.length === 0) return;
        setBulkActionConfirm(action);
    };

    const executeBulkAction = async () => {
        if (!bulkActionConfirm) return;
        try {
            await api.post(`/api/official-documents/bulk_${bulkActionConfirm}/`, {
                ids: selectedIds
            });
            fetchDocuments();
            setSelectedIds([]);
        } catch (error) {
            console.error("Bulk action error:", error);
            alert("Failed to perform bulk action.");
        } finally {
            setBulkActionConfirm(null);
        }
    };

    const getBadgeColor = (type: string) => {
        switch(type) {
            case 'Ordinance': return 'bg-purple-100 text-purple-700 border-purple-200';
            case 'Resolution': return 'bg-indigo-100 text-indigo-700 border-indigo-200';
            case 'Financial': return 'bg-green-100 text-green-700 border-green-200';
            case 'Report': return 'bg-emerald-100 text-emerald-800 border-emerald-300';
            case 'Memo': return 'bg-green-100 text-green-700 border-green-200';
            case 'EO': return 'bg-red-100 text-red-700 border-red-200';
            default: return 'bg-gray-100 text-gray-700 border-gray-200';
        }
    };

    return (
        <div className="h-full w-full flex flex-col bg-gray-100 overflow-hidden text-gray-800">
            
            
            <div className="flex flex-1 overflow-hidden">
                
                
                <main className="flex-1 h-full overflow-y-auto p-4 sm:p-6 md:p-8 bg-[#f4f7fa]">
                    <div className="w-full">
                        
                        {/* Page Header & Actions */}
                        <div className="flex flex-col md:flex-row justify-between items-start md:items-center mb-6 gap-4">
                            <div>
                                <h1 className="text-2xl font-bold text-gray-900 mb-1">Document Repository</h1>
                                <p className="text-gray-500 text-sm">Manage and access official barangay files and records.</p>
                            </div>
                            <div className="flex flex-wrap items-center gap-3">
                                <button 
                                    onClick={() => { setPage(1); setShowArchived(!showArchived); }}
                                    className={`px-4 py-2 rounded-lg font-semibold border transition-colors ${showArchived ? 'bg-amber-100 text-amber-800 border-amber-300' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}`}
                                >
                                    {showArchived ? "Viewing Archives" : "View Archives"}
                                </button>
                                <button 
                                    onClick={() => { setFormMode('upload'); setFormState({title: "", type: "Memo", file: null}); setIsFormModalOpen(true); }}
                                    className="bg-[#16a34a] hover:bg-green-800 text-white px-4 py-2 rounded-lg font-semibold shadow-sm transition-colors"
                                >
                                    + Upload Document
                                </button>
                            </div>
                        </div>

                        {/* Search and Filters */}
                        <div className="bg-white p-4 rounded-t-lg border border-gray-200 border-b-0 flex flex-col sm:flex-row gap-4 shadow-sm items-center justify-between">
                            <div className="flex flex-col sm:flex-row w-full gap-2 sm:gap-4">
                                <div className="relative flex-1 max-w-md">
                                    <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-gray-400"><SearchIcon /></div>
                                    <input 
                                        type="text" 
                                        placeholder="Search documents by title..."
                                        value={searchQuery}
                                        onChange={(e) => setSearchQuery(e.target.value)}
                                        className="block w-full pl-10 pr-3 py-2 border border-gray-300 rounded-md leading-5 bg-gray-50 placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-green-600 sm:text-sm"
                                    />
                                </div>
                                <div className="w-full sm:w-48 shrink-0">
                                    <select 
                                        value={filterType} 
                                        onChange={(e) => { setFilterType(e.target.value); setPage(1); }}
                                        className="block w-full pl-3 pr-10 py-2 border border-gray-300 bg-gray-50 focus:outline-none focus:ring-2 focus:ring-green-600 sm:text-sm rounded-md"
                                    >
                                        <option value="">All Categories</option>
                                        {DOCUMENT_TYPES.map(type => <option key={type} value={type}>{type}</option>)}
                                    </select>
                                </div>
                            </div>
                            
                            {/* Bulk Actions Menu (Visible when items selected) */}
                            {selectedIds.length > 0 && (
                                <div className="flex items-center gap-2 bg-green-50 px-3 py-1.5 rounded-lg border border-green-200 shrink-0">
                                    <span className="text-sm font-bold text-green-800 mr-2 whitespace-nowrap shrink-0">{selectedIds.length} Selected</span>
                                    <button onClick={() => handleBulkAction('archive')} className="text-xs font-semibold px-2 py-1 bg-white text-gray-700 border border-gray-300 rounded hover:bg-gray-100">{showArchived ? "Restore" : "Archive"}</button>
                                    {showArchived && (
                                        <button onClick={() => handleBulkAction('delete')} className="text-xs font-semibold px-2 py-1 bg-red-600 text-white rounded hover:bg-red-700">Delete</button>
                                    )}
                                </div>
                            )}
                        </div>

                        {/* Data Table */}
                        <div className="bg-white border border-gray-200 rounded-b-lg shadow-sm overflow-hidden flex flex-col min-h-[500px]">
                            <div className="overflow-x-auto flex-1">
                                <table className="min-w-full min-w-[650px] divide-y divide-gray-200">
                                    <thead className="bg-gray-50 select-none">
                                        <tr>
                                            <th className="px-6 py-3 text-left w-10">
                                                <input type="checkbox" onChange={handleSelectAll} checked={documents.length > 0 && selectedIds.length === documents.length} className="rounded text-green-600" />
                                            </th>
                                            <th onClick={() => handleSort('title')} className="px-6 py-3 text-left text-xs font-semibold text-gray-500 uppercase cursor-pointer hover:text-gray-700">
                                                Document Name {sortField === 'title' && (sortOrder === 'asc' ? '↑' : '↓')}
                                            </th>
                                            <th onClick={() => handleSort('document_type')} className="px-6 py-3 text-left text-xs font-semibold text-gray-500 uppercase cursor-pointer hover:text-gray-700">
                                                Type {sortField === 'document_type' && (sortOrder === 'asc' ? '↑' : '↓')}
                                            </th>
                                            <th className="px-6 py-3 text-left text-xs font-semibold text-gray-500 uppercase">Uploaded By</th>
                                            <th onClick={() => handleSort('uploaded_at')} className="px-6 py-3 text-left text-xs font-semibold text-gray-500 uppercase cursor-pointer hover:text-gray-700">
                                                Date {sortField === 'uploaded_at' && (sortOrder === 'asc' ? '↑' : '↓')}
                                            </th>
                                            <th className="px-6 py-3 text-right text-xs font-semibold text-gray-500 uppercase">Actions</th>
                                        </tr>
                                    </thead>
                                    <tbody className="bg-white divide-y divide-gray-200">
                                        {isLoading ? (
                                            <tr><td colSpan={6} className="px-6 py-8 text-center text-gray-500">Loading documents...</td></tr>
                                        ) : documents.length === 0 ? (
                                            <tr><td colSpan={6} className="px-6 py-8 text-center text-gray-500">No documents found matching your criteria.</td></tr>
                                        ) : (
                                            documents.map((doc) => (
                                                <tr key={doc.id} className={`transition-colors ${doc.is_archived ? 'bg-gray-50 opacity-75' : 'hover:bg-green-50/30'}`}>
                                                    <td className="px-6 py-4">
                                                        <input type="checkbox" checked={selectedIds.includes(doc.id)} onChange={() => handleSelectOne(doc.id)} className="rounded text-green-600" />
                                                    </td>
                                                    <td className="px-6 py-4">
                                                        <div className="flex items-center">
                                                            <div className="shrink-0 h-10 w-10 flex items-center justify-center rounded-lg bg-gray-100 text-gray-500">
                                                                <FileIcon />
                                                            </div>
                                                            <div className="ml-4">
                                                                <div className="text-sm font-bold text-gray-900">{doc.title}</div>
                                                                <div className="text-xs text-gray-500 truncate max-w-[200px]" title={doc.file_name}>{doc.file_name}</div>
                                                            </div>
                                                        </div>
                                                    </td>
                                                    <td className="px-6 py-4 whitespace-nowrap">
                                                        <span className={`px-2.5 py-1 inline-flex text-xs leading-5 font-semibold rounded-full border ${getBadgeColor(doc.document_type)}`}>
                                                            {doc.document_type}
                                                        </span>
                                                    </td>
                                                    <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-700">
                                                        {formatUserAttributionLabel(doc.uploaded_by_display_name, doc.uploaded_by_username) || doc.uploaded_by_name}
                                                    </td>
                                                    <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">{new Date(doc.uploaded_at).toLocaleDateString()}</td>
                                                    <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                                                        <div className="flex justify-end gap-2">
                                                            <button 
                                                                onClick={() => handleDownload(doc)} 
                                                                disabled={downloadingId === doc.id}
                                                                className="text-green-600 bg-green-50 p-2 rounded hover:bg-green-100 disabled:opacity-50 transition-colors" 
                                                                title="Download"
                                                            >
                                                                {downloadingId === doc.id ? (
                                                                    <svg className="animate-spin h-4 w-4 text-green-600" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                                                                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                                                                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                                                                    </svg>
                                                                ) : (
                                                                    <DownloadIcon />
                                                                )}
                                                            </button>
                                                            <button onClick={() => openEditModal(doc)} className="text-amber-600 bg-amber-50 p-2 rounded hover:bg-amber-100" title="Edit">
                                                                <EditIcon />
                                                            </button>
                                                            <button onClick={() => handleToggleArchive(doc.id, doc.is_archived)} className="text-gray-600 bg-gray-100 p-2 rounded hover:bg-gray-200" title={doc.is_archived ? "Restore" : "Archive"}>
                                                                <ArchiveIcon />
                                                            </button>
                                                            {showArchived && (
                                                                <button onClick={() => { setSelectedIds([doc.id]); setBulkActionConfirm('delete'); }} className="text-red-600 bg-red-50 p-2 rounded hover:bg-red-100" title="Delete">
                                                                    <TrashIcon />
                                                                </button>
                                                            )}
                                                        </div>
                                                    </td>
                                                </tr>
                                            ))
                                        )}
                                    </tbody>
                                </table>
                            </div>
                            
                            {/* Pagination Controls */}
                            {totalPages > 1 && (
                                <div className="bg-gray-50 px-6 py-3 border-t border-gray-200 flex items-center justify-between">
                                    <span className="text-sm text-gray-700">Page {page} of {totalPages}</span>
                                    <div className="flex gap-2">
                                        <button disabled={page === 1} onClick={() => setPage(page - 1)} className="px-3 py-1 border border-gray-300 rounded bg-white text-sm disabled:opacity-50">Previous</button>
                                        <button disabled={page === totalPages} onClick={() => setPage(page + 1)} className="px-3 py-1 border border-gray-300 rounded bg-white text-sm disabled:opacity-50">Next</button>
                                    </div>
                                </div>
                            )}
                        </div>

                    </div>
                </main>
            </div>

            {/* Form Modal (Upload & Edit) */}
            {isFormModalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-md overflow-hidden">
                        <div className="bg-gray-50 px-6 py-4 border-b border-gray-200 flex justify-between items-center">
                            <h2 className="text-lg font-bold text-gray-900">{formMode === 'upload' ? 'Upload Document' : 'Edit Document Details'}</h2>
                            <button onClick={() => setIsFormModalOpen(false)} className="text-gray-400 hover:text-gray-600">&times;</button>
                        </div>
                        
                        <form onSubmit={handleSubmit} className="p-6 space-y-4">
                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-1">Document Title</label>
                                <input 
                                    type="text" required value={formState.title}
                                    onChange={(e) => setFormState({...formState, title: e.target.value})}
                                    className="w-full border border-gray-300 rounded-md p-2 focus:ring-2 focus:ring-green-600 outline-none"
                                />
                            </div>
                            
                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-1">Category</label>
                                <select 
                                    value={formState.type} onChange={(e) => setFormState({...formState, type: e.target.value})}
                                    className="w-full border border-gray-300 rounded-md p-2 focus:ring-2 focus:ring-green-600 outline-none"
                                >
                                    {DOCUMENT_TYPES.map(type => <option key={type} value={type}>{type}</option>)}
                                </select>
                            </div>

                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-1">
                                    {formMode === 'edit' ? 'Replace File (Optional)' : 'File Attachment'}
                                </label>
                                <input 
                                    type="file" 
                                    accept={ALLOWED_EXTENSIONS}
                                    onChange={handleFileChange}
                                    className="w-full text-sm text-gray-500 file:mr-4 file:py-2 file:px-4 file:rounded-md file:border-0 file:text-sm file:font-semibold file:bg-green-50 file:text-green-700 hover:file:bg-green-100 border border-gray-300 rounded-md p-1"
                                />
                                <p className="text-xs text-gray-500 mt-1">Max size: 10MB. Allowed: PDF, Word, Excel.</p>
                            </div>

                            <div className="pt-4 flex justify-end gap-3 border-t border-gray-100">
                                <button type="button" onClick={() => setIsFormModalOpen(false)} className="px-4 py-2 text-sm font-medium text-gray-700 border border-gray-300 rounded-md">Cancel</button>
                                <button type="submit" disabled={isSaving} className="px-4 py-2 text-sm font-medium text-white bg-[#16a34a] rounded-md disabled:opacity-50">
                                    {isSaving ? "Saving..." : "Save Document"}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
            {isConfirmingSave && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-blue-100">
                        <div className="p-6 text-center">
                            <div className="w-12 h-12 rounded-full bg-blue-100 text-blue-600 flex items-center justify-center mx-auto mb-4">
                                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4" /></svg>
                            </div>
                            <h2 className="text-xl font-bold text-gray-900 mb-2">{formMode === 'edit' ? 'Update Document?' : 'Upload Document?'}</h2>
                            <p className="text-sm text-gray-500 mb-6">
                                Are you sure you want to {formMode === 'edit' ? 'update this official document' : 'upload this new official document'}?
                            </p>
                            <div className="flex gap-3">
                                <button onClick={() => setIsConfirmingSave(false)} className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 font-semibold rounded-lg hover:bg-gray-200 transition-colors">
                                    Cancel
                                </button>
                                <button onClick={executeSubmit} disabled={isSaving} className="flex-1 px-4 py-2 bg-blue-600 text-white font-semibold rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50">
                                    {isSaving ? 'Saving...' : 'Yes, Save'}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {docToArchive && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-amber-100">
                        <div className="p-6 text-center">
                            <div className="w-12 h-12 rounded-full bg-amber-100 text-amber-600 flex items-center justify-center mx-auto mb-4">
                                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4" /></svg>
                            </div>
                            <h2 className="text-xl font-bold text-gray-900 mb-2">{docToArchive.currentStatus ? 'Restore Document?' : 'Archive Document?'}</h2>
                            <p className="text-sm text-gray-500 mb-6">
                                Are you sure you want to {docToArchive.currentStatus ? 'restore this document to the active list' : 'move this document to the archives'}?
                            </p>
                            <div className="flex gap-3">
                                <button onClick={() => setDocToArchive(null)} className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 font-semibold rounded-lg hover:bg-gray-200 transition-colors">
                                    Cancel
                                </button>
                                <button onClick={executeToggleArchive} className="flex-1 px-4 py-2 bg-amber-600 text-white font-semibold rounded-lg hover:bg-amber-700 transition-colors">
                                    {docToArchive.currentStatus ? 'Yes, Restore' : 'Yes, Archive'}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
            {bulkActionConfirm && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm overflow-hidden border border-red-100">
                        <div className="p-6 text-center">
                            <div className={`w-12 h-12 rounded-full flex items-center justify-center mx-auto mb-4 ${bulkActionConfirm === 'delete' ? 'bg-red-100 text-red-600' : 'bg-amber-100 text-amber-600'}`}>
                                {bulkActionConfirm === 'delete' ? (
                                    <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg>
                                ) : (
                                    <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4" /></svg>
                                )}
                            </div>
                            <h2 className="text-xl font-bold text-gray-900 mb-2">{bulkActionConfirm === 'delete' ? 'Delete Selected?' : 'Archive Selected?'}</h2>
                            <p className="text-sm text-gray-500 mb-6">
                                Are you sure you want to {bulkActionConfirm} these {selectedIds.length} official documents?
                            </p>
                            <div className="flex gap-3">
                                <button onClick={() => setBulkActionConfirm(null)} className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 font-semibold rounded-lg hover:bg-gray-200 transition-colors">
                                    Cancel
                                </button>
                                <button onClick={executeBulkAction} className={`flex-1 px-4 py-2 text-white font-semibold rounded-lg transition-colors ${bulkActionConfirm === 'delete' ? 'bg-red-600 hover:bg-red-700' : 'bg-amber-600 hover:bg-amber-700'}`}>
                                    Yes, {bulkActionConfirm === 'delete' ? 'Delete' : 'Archive'}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

                    </div>
    );
}
