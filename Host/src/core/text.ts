/// Cuts every string longer than `limit` inside `value`, and lists where it did as dotted paths.
export function truncateStrings<T>(value: T, limit: number): { value: T; truncated: string[] } {
  const truncated: string[] = [];
  const visit = (current: unknown, path: string): unknown => {
    if (typeof current === 'string') {
      if (current.length <= limit) return current;
      truncated.push(path);
      return `${current.slice(0, limit)}…`;
    }
    if (Array.isArray(current)) return current.map((entry, index) => visit(entry, `${path}.${index}`));
    if (current && typeof current === 'object') {
      return Object.fromEntries(Object.entries(current).map(([key, entry]) => [key, visit(entry, path ? `${path}.${key}` : key)]));
    }
    return current;
  };
  const result = visit(value, '') as T;
  return { value: truncated.length ? result : value, truncated };
}
