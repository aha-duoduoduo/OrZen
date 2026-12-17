export function zoneOf(value: unknown): string {
  if (typeof value === 'string') {
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: value });
      return value;
    } catch {
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function dayFormat(timeZone: string): (date: Date) => string {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return date => format.format(date);
}
