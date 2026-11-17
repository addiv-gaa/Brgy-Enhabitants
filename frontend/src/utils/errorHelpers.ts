export function extractApiError(error: any, fallback = 'An unexpected error occurred.'): string {
    const data = error?.response?.data;
    if (!data) {
        return error?.message || fallback;
    }
    if (typeof data === 'string') {
        return data;
    }
    if (typeof data.error === 'string') {
        return data.error;
    }
    if (typeof data.detail === 'string') {
        return data.detail;
    }
    if (typeof data === 'object') {
        for (const val of Object.values(data)) {
            if (Array.isArray(val) && typeof val[0] === 'string') {
                return val[0];
            }
            if (typeof val === 'string') {
                return val;
            }
        }
    }
    return fallback;
}
