/// A count a client or an agent asked for, from 1 to `maximum`; `fallback` when it gave none.
export function integer(value: unknown, fallback: number, maximum: number) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? Math.min(parsed, maximum) : fallback;
}
