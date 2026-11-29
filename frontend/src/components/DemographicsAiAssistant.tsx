import React, { useState, useEffect, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import {
    Bot,
    Check,
    Copy,
    Download,
    RefreshCw,
    RotateCcw,
    Send,
    Sparkles,
    TrendingUp,
} from 'lucide-react';
import api from '../api';
import { extractApiError } from '../utils/errorHelpers';

interface DemographicsAiAssistantProps {
    className?: string;
}

interface PulseKpi {
    id: string;
    label: string;
    value: string;
    subtext: string;
    prompt: string;
}

interface BriefingPayload {
    as_of_date: string;
    kpis: PulseKpi[];
    highlights: string[];
    suggested_prompts: string[];
}

interface ChatMessage {
    id: string;
    role: 'user' | 'assistant';
    text: string;
}

const FALLBACK_PROMPTS = [
    'Summarize Labor Force vulnerabilities, unemployment rate, and Not in Labor Force reasons.',
    'Which alleys have the highest Seniors, PWDs, and 4Ps concentration for aid allocation?',
    'Compare recent monthly snapshot trends and highlight notable sector shifts.',
    'Analyze Out-of-School Children/Youth (OSC/OSY) and 18+ voter registration gaps.',
];

let msgSequence = 0;
function nextMessageId(prefix: string): string {
    msgSequence += 1;
    return `${prefix}-${msgSequence}`;
}

/** Strategic multi-turn AI workspace backed by live RBI Form C, Alley cross-tabs & snapshots. */
export default function DemographicsAiAssistant({
    className = 'mb-6 sm:mb-8',
}: DemographicsAiAssistantProps) {
    const [briefing, setBriefing] = useState<BriefingPayload | null>(null);
    const [showHighlights, setShowHighlights] = useState(false);
    const [query, setQuery] = useState('');
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [isAnalyzing, setIsAnalyzing] = useState(false);
    const [copied, setCopied] = useState(false);

    const messagesEndRef = useRef<HTMLDivElement>(null);
    const copyTimerRef = useRef<number | null>(null);

    useEffect(() => {
        let cancelled = false;
        api.get('/api/reports/demographics-ai/')
            .then((res) => {
                if (!cancelled && res.data && Array.isArray(res.data.kpis)) {
                    setBriefing(res.data as BriefingPayload);
                }
            })
            .catch(() => {
                // Non-blocking: starter prompts still function even if briefing preload fails
            });
        return () => {
            cancelled = true;
            if (copyTimerRef.current !== null) {
                window.clearTimeout(copyTimerRef.current);
            }
        };
    }, []);

    useEffect(() => {
        if (messages.length > 0) {
            messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }, [messages, isAnalyzing]);

    const submitPrompt = async (rawPrompt: string) => {
        const cleanPrompt = rawPrompt.trim();
        if (!cleanPrompt || isAnalyzing) return;

        const priorHistory = messages.slice(-12).map((m) => ({ role: m.role, text: m.text }));
        const userMsg: ChatMessage = {
            id: nextMessageId('u'),
            role: 'user',
            text: cleanPrompt,
        };

        setMessages((prev) => [...prev, userMsg]);
        setQuery('');
        setIsAnalyzing(true);
        setErrorMessage(null);

        try {
            const res = await api.post('/api/reports/demographics-ai/', {
                prompt: cleanPrompt,
                history: priorHistory,
            });
            if (res.data?.reply) {
                const botMsg: ChatMessage = {
                    id: nextMessageId('a'),
                    role: 'assistant',
                    text: res.data.reply,
                };
                setMessages((prev) => [...prev, botMsg]);
            } else {
                setMessages((prev) => prev.filter((m) => m.id !== userMsg.id));
                setQuery(cleanPrompt);
                setErrorMessage('No response generated. Please try again.');
            }
        } catch (error: unknown) {
            console.error('Demographics AI error:', error);
            setMessages((prev) => prev.filter((m) => m.id !== userMsg.id));
            setQuery(cleanPrompt);
            setErrorMessage(extractApiError(error, 'Network error connecting to staff AI.'));
        } finally {
            setIsAnalyzing(false);
        }
    };

    const handleFormSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        submitPrompt(query);
    };

    const latestAssistantReply = [...messages].reverse().find((m) => m.role === 'assistant')?.text || '';

    const handleCopyLatest = async () => {
        if (!latestAssistantReply || !navigator.clipboard) return;
        try {
            await navigator.clipboard.writeText(latestAssistantReply);
            setCopied(true);
            if (copyTimerRef.current !== null) {
                window.clearTimeout(copyTimerRef.current);
            }
            copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
        } catch {
            // Clipboard may be restricted in non-HTTPS contexts
        }
    };

    const handleExportBrief = () => {
        if (messages.length === 0) return;
        const asOf = briefing?.as_of_date || new Date().toISOString().slice(0, 10);
        const sections = [
            `# Barangay Demographic Intelligence Brief (As of ${asOf})`,
            '',
            ...messages.map((m) =>
                m.role === 'user' ? `## Official Inquiry\n${m.text}\n` : `## Executive Analysis\n${m.text}\n`
            ),
        ];
        const blob = new Blob([sections.join('\n')], { type: 'text/markdown;charset=utf-8' });
        const url = window.URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `demographic_intelligence_brief_${asOf}.md`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.URL.revokeObjectURL(url);
    };

    const handleClearThread = () => {
        setMessages([]);
        setErrorMessage(null);
        setCopied(false);
    };

    const starterPrompts = briefing?.suggested_prompts?.length
        ? briefing.suggested_prompts
        : FALLBACK_PROMPTS;

    return (
        <div className={`bg-white rounded-xl border border-indigo-100 shadow-sm p-4 sm:p-6 ${className}`.trim()}>
            {/* Header */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
                <div className="flex items-center gap-2.5">
                    <div className="w-9 h-9 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
                        <Bot className="w-5 h-5" />
                    </div>
                    <div>
                        <div className="flex items-center gap-2">
                            <h3 className="text-base font-bold text-gray-900">Demographic Intelligence</h3>
                            {briefing?.as_of_date && (
                                <span className="text-[10px] font-semibold uppercase tracking-wider px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-100">
                                    Live + Form C · {briefing.as_of_date}
                                </span>
                            )}
                        </div>
                        <p className="text-xs text-gray-500">
                            Aggregate-only AI analyst aligned with RBI Form C, Alley cross-tabs, and monthly snapshots.
                        </p>
                    </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                    {briefing && briefing.highlights.length > 0 && (
                        <button
                            type="button"
                            onClick={() => setShowHighlights((prev) => !prev)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-indigo-200 text-indigo-700 bg-indigo-50/60 hover:bg-indigo-100 transition-colors"
                        >
                            <TrendingUp className="w-3.5 h-3.5" />
                            <span>{showHighlights ? 'Hide Pulse Notes' : 'Pulse Notes'}</span>
                        </button>
                    )}
                    {latestAssistantReply && (
                        <>
                            <button
                                type="button"
                                onClick={handleCopyLatest}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-700 bg-white hover:bg-gray-50 transition-colors"
                                title="Copy latest analysis to clipboard"
                            >
                                {copied ? <Check className="w-3.5 h-3.5 text-green-600" /> : <Copy className="w-3.5 h-3.5" />}
                                <span>{copied ? 'Copied' : 'Copy'}</span>
                            </button>
                            <button
                                type="button"
                                onClick={handleExportBrief}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-700 bg-white hover:bg-gray-50 transition-colors"
                                title="Export thread as Markdown brief"
                            >
                                <Download className="w-3.5 h-3.5" />
                                <span>Export</span>
                            </button>
                        </>
                    )}
                    {messages.length > 0 && (
                        <button
                            type="button"
                            onClick={handleClearThread}
                            disabled={isAnalyzing}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-600 bg-white hover:bg-gray-50 transition-colors disabled:opacity-50"
                            title="Clear conversation thread"
                        >
                            <RotateCcw className="w-3.5 h-3.5" />
                            <span>Clear</span>
                        </button>
                    )}
                </div>
            </div>

            {/* Net-New Live Pulse Strip (Click to analyze) */}
            {briefing && briefing.kpis.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 mb-4">
                    {briefing.kpis.map((kpi) => (
                        <button
                            key={kpi.id}
                            type="button"
                            disabled={isAnalyzing}
                            onClick={() => submitPrompt(kpi.prompt)}
                            title={`Ask AI: ${kpi.prompt}`}
                            className="text-left p-3 rounded-lg border border-indigo-100/90 bg-indigo-50/30 hover:bg-indigo-50 hover:border-indigo-300 transition-colors disabled:opacity-60 group"
                        >
                            <p className="text-[11px] font-bold uppercase tracking-wider text-indigo-700/80 group-hover:text-indigo-800">
                                {kpi.label}
                            </p>
                            <p className="text-lg font-bold text-gray-900 mt-0.5 truncate">{kpi.value}</p>
                            <p className="text-[11px] text-gray-500 mt-0.5 truncate">{kpi.subtext}</p>
                        </button>
                    ))}
                </div>
            )}

            {/* Collapsible Pulse Notes */}
            {showHighlights && briefing && briefing.highlights.length > 0 && (
                <div className="mb-4 rounded-lg border border-indigo-100 bg-slate-50 px-4 py-3 text-xs text-gray-700 space-y-1">
                    <p className="font-bold text-indigo-950 uppercase tracking-wider text-[10px] mb-1">
                        Deterministic Barangay Snapshot Notes
                    </p>
                    {briefing.highlights.map((item, idx) => (
                        <p key={idx} className="leading-relaxed">
                            • {item}
                        </p>
                    ))}
                </div>
            )}

            {/* Guided Executive Starter Chips */}
            <div className="flex items-center gap-2 overflow-x-auto pb-2 mb-3">
                <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-indigo-600 shrink-0">
                    <Sparkles className="w-3 h-3" />
                    Prompts:
                </span>
                {starterPrompts.map((chip, idx) => (
                    <button
                        key={idx}
                        type="button"
                        disabled={isAnalyzing}
                        onClick={() => submitPrompt(chip)}
                        className="text-xs bg-white hover:bg-indigo-50 text-gray-700 hover:text-indigo-800 font-medium px-3 py-1.5 rounded-full border border-gray-200 hover:border-indigo-300 transition-colors shrink-0 disabled:opacity-50"
                    >
                        {chip}
                    </button>
                ))}
            </div>

            {/* Multi-turn Chat History */}
            {messages.length > 0 && (
                <div className="mb-4 max-h-[440px] overflow-y-auto space-y-3 rounded-lg border border-indigo-100/80 bg-indigo-50/20 p-3 sm:p-4">
                    {messages.map((msg) => (
                        <div
                            key={msg.id}
                            className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
                        >
                            <div
                                className={`max-w-[92%] sm:max-w-[85%] rounded-lg px-4 py-3 text-sm leading-relaxed break-words ${
                                    msg.role === 'user'
                                        ? 'bg-indigo-600 text-white rounded-br-none shadow-xs'
                                        : 'bg-white border border-indigo-100 text-gray-800 rounded-bl-none shadow-xs'
                                }`}
                            >
                                {msg.role === 'assistant' ? (
                                    <ReactMarkdown
                                        components={{
                                            p: ({ node, ...props }) => {
                                                void node;
                                                return <p className="mb-2.5 last:mb-0" {...props} />;
                                            },
                                            ul: ({ node, ...props }) => {
                                                void node;
                                                return <ul className="list-disc pl-5 mb-2.5 space-y-1" {...props} />;
                                            },
                                            ol: ({ node, ...props }) => {
                                                void node;
                                                return <ol className="list-decimal pl-5 mb-2.5 space-y-1" {...props} />;
                                            },
                                            li: ({ node, ...props }) => {
                                                void node;
                                                return <li className="leading-relaxed" {...props} />;
                                            },
                                            strong: ({ node, ...props }) => {
                                                void node;
                                                return <strong className="font-bold text-indigo-950" {...props} />;
                                            },
                                            h1: ({ node, ...props }) => {
                                                void node;
                                                return <h3 className="text-base font-bold text-indigo-950 mt-3 mb-1.5 first:mt-0" {...props} />;
                                            },
                                            h2: ({ node, ...props }) => {
                                                void node;
                                                return <h3 className="text-sm font-bold text-indigo-950 mt-3 mb-1.5 first:mt-0" {...props} />;
                                            },
                                            h3: ({ node, ...props }) => {
                                                void node;
                                                return <h4 className="text-sm font-bold text-indigo-950 mt-2.5 mb-1 first:mt-0" {...props} />;
                                            },
                                        }}
                                    >
                                        {msg.text}
                                    </ReactMarkdown>
                                ) : (
                                    msg.text
                                )}
                            </div>
                        </div>
                    ))}

                    {isAnalyzing && (
                        <div className="flex justify-start">
                            <div className="inline-flex items-center gap-2 rounded-lg rounded-bl-none border border-indigo-100 bg-white px-4 py-2.5 text-xs font-medium text-indigo-700 shadow-xs">
                                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                <span>Analyzing barangay demographic data...</span>
                            </div>
                        </div>
                    )}
                    <div ref={messagesEndRef} />
                </div>
            )}

            {errorMessage && (
                <p className="mb-3 text-xs font-medium text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                    {errorMessage}
                </p>
            )}

            {/* Input Form */}
            <form onSubmit={handleFormSubmit} className="flex flex-col sm:flex-row gap-2">
                <input
                    type="text"
                    maxLength={1000}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={
                        messages.length > 0
                            ? 'Ask a follow-up question (e.g., Focus on Alley 4 only)...'
                            : 'e.g., Summarize Labor Force & unemployment hotspots across alleys.'
                    }
                    className="flex-1 px-4 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                    disabled={isAnalyzing}
                />
                <button
                    type="submit"
                    disabled={isAnalyzing || !query.trim()}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm font-semibold transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5 shrink-0"
                >
                    {isAnalyzing ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                    {isAnalyzing ? 'Analyzing...' : messages.length > 0 ? 'Send Follow-Up' : 'Ask AI'}
                </button>
            </form>
        </div>
    );
}
