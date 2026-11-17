export function extractApiError(error: unknown, fallback = 'An unexpected error occurred.'): string {
    if (error && typeof error === 'object') {
        const maybeAxios = error as { response?: { data?: unknown }; message?: unknown };
        const data = maybeAxios.response?.data;
        if (typeof data === 'string') {
            return data;
        }
        if (data && typeof data === 'object') {
            const record = data as Record<string, unknown>;
            if (typeof record.error === 'string') return record.error;
            if (typeof record.detail === 'string') return record.detail;
            for (const val of Object.values(record)) {
                if (Array.isArray(val) && typeof val[0] === 'string') {
                    return val[0];
                }
                if (typeof val === 'string') {
                    return val;
                }
            }
        }
        if (typeof maybeAxios.message === 'string') {
            return maybeAxios.message;
        }
    }
    return fallback;
}
