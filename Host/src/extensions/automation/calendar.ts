// When a schedule's messages go out, in this machine's local time: times of day, every so many
// minutes, on some days of the week, until a day.

/// `daily`: "HH:MM" each day; `days`: ISO weekdays it runs on (1 Monday … 7 Sunday), all when null.
export interface Calendar {
  daily: string[] | null;
  everyMinutes: number | null;
  days: number[] | null;
  until: number | null;
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/// "HH:MM" as minutes into the day, or null.
export function minuteOfDay(text: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

/// A day ("YYYY-MM-DD", up to its end) or a moment (ISO), in local time; null when it is neither.
export function untilOf(text: string): number | null {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (day) return new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]), 23, 59, 59, 999).getTime();
  const at = Date.parse(text);
  return Number.isFinite(at) ? at : null;
}

/// A start "HH:MM" (its next coming) or a moment (ISO); null when it is neither.
export function startOf(text: string, now: number): number | null {
  const minute = minuteOfDay(text);
  if (minute === null) {
    const at = Date.parse(text);
    return Number.isFinite(at) ? at : null;
  }
  const at = new Date(now);
  at.setHours(Math.floor(minute / 60), minute % 60, 0, 0);
  return at.getTime() > now ? at.getTime() : at.getTime() + DAY_MS;
}

/// The first time the calendar sends after `after`, or null when it has none left. `from` is the
/// first time an interval sends, which the next ones count from.
export function nextTime(calendar: Calendar, after: number, from: number): number | null {
  const allowed = (at: number) => !calendar.days || calendar.days.includes(new Date(at).getDay() || 7);
  let next: number | null = null;
  if (calendar.daily) {
    const minutes = calendar.daily.map(minuteOfDay).filter((entry): entry is number => entry !== null).sort((a, b) => a - b);
    for (let offset = 0; offset <= 8 && next === null; offset += 1) {
      const day = new Date(after);
      day.setDate(day.getDate() + offset);
      for (const minute of minutes) {
        // Set by the clock, so a change to or from summer time keeps the hour.
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(minute / 60), minute % 60).getTime();
        if (at > after && allowed(at)) {
          next = at;
          break;
        }
      }
    }
  } else if (calendar.everyMinutes) {
    const every = calendar.everyMinutes * MINUTE_MS;
    let at = from;
    if (at <= after) at += Math.ceil((after - at + 1) / every) * every;
    // An interval kept to some days skips to the first of its times that falls on one.
    // A week's worth of tries at the least: an interval of days comes round to each weekday in seven.
    for (let tries = 0; !allowed(at) && tries < Math.max((8 * DAY_MS) / every, 14); tries += 1) at += every;
    next = allowed(at) ? at : null;
  }
  return next !== null && (calendar.until === null || next <= calendar.until) ? next : null;
}

/// The calendar in words, for the agent.
export function describeCalendar(calendar: Calendar): string {
  const names = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const when = calendar.daily ? `daily at ${calendar.daily.join(', ')}` : `every ${calendar.everyMinutes} minutes`;
  const days = calendar.days ? ` on ${calendar.days.map(day => names[day]).join(', ')}` : '';
  const until = calendar.until !== null ? ` until ${localTime(calendar.until)}` : '';
  return `${when}${days}${until}`;
}

/// A moment in this machine's local time, as the agent reads it.
export function localTime(at: number): string {
  const date = new Date(at);
  const two = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/// This machine's time zone, by name.
export function zoneName(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
