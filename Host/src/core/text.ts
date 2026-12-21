export function truncateStrings<T>(value: T, limit: number): { value: T; truncated: string[] } {
  const truncated: string[] = [];
  const visit = (current: unknown, path: string): unknown => {
    if (typeof current === 'string') {
      if (current.length <= limit) return current;
      truncated.push(path);
      return `${cut(current, limit)}…`;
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

/// The first `length` code units, one fewer when the last would be the first half of a character
/// such as "𝕏": the apps' JSON decoder refuses a half character and drops the whole message.
export function cut(text: string, length: number): string {
  const end = Math.min(length, text.length);
  const code = text.charCodeAt(end - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end);
}
