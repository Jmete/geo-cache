// Keep the public normalizedKey stable when retiring old resolver results.
export const storageKey = (key: string) => `geo:v2:${key}`;
