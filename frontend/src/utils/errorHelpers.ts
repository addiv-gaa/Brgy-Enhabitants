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

/**
 * Extracts a human-readable error message from Axios errors whose responseType was 'blob'
 * (e.g., 400/403 JSON validation errors from Excel export endpoints).
 */
export async function extractBlobApiError(error: unknown, fallback = 'An unexpected error occurred.'): Promise<string> {
    if (error && typeof error === 'object') {
        const maybeAxios = error as { response?: { data?: unknown } };
        const data = maybeAxios.response?.data;
        if (typeof Blob !== 'undefined' && data instanceof Blob) {
            try {
                const rawText = await data.text();
                const parsed = JSON.parse(rawText);
                return extractApiError({ response: { data: parsed } }, fallback);
            } catch {
                return fallback;
            }
        }
    }
    return extractApiError(error, fallback);
}
