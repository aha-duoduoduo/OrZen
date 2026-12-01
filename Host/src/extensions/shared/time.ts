/// The time zone a client asked in, or this machine's when it names none this machine knows.
export function zoneOf(value: unknown): string {
  if (typeof value === 'string') {
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: value });
      return value;
    } catch {
      // Not a zone this machine knows.
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/// The calendar date of a moment in the time zone, `YYYY-MM-DD`.
export function dayFormat(timeZone: string): (date: Date) => string {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return date => format.format(date);
}
