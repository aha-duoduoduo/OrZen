import type { HostApi } from '../../contracts/extensions.ts';
import type { Task } from '../../contracts/records.ts';
import { type Calendar, describeCalendar, localTime, minuteOfDay, nextTime, startOf, untilOf, zoneName } from './calendar.ts';
import type { Schedule } from './index.ts';

const MAX_EVERY_MINUTES = 7 * 24 * 60;

/// Schedules an agent keeps for its own conversation, such as an audit every morning and evening.
/// Each sends its text as a scheduled message (the transcript shows it as such) whose turn ends
/// quietly, unless the agent calls notify_user; between runs the conversation is simply idle, as
/// nothing waits on it. The user does not set these: they ask the agent to.
export function registerAgentSchedules(host: HostApi, plan: (schedule: Schedule, at: number, label: string) => Task, open: () => Task[]): void {
  const own = (conversationId: string) => open().filter(task => task.conversationId === conversationId);
  const line = (task: Task) => {
    const schedule = task.input as Schedule;
    const when = calendarOf(schedule) ? describeCalendar(calendarOf(schedule)!) : task.followUp ? 'follow-up' : 'once';
    return `- ${task.id}: ${when}, next ${localTime(task.dueAt)}: "${schedule.text}"`;
  };

  host.tool({
    name: 'schedule_add',
    alwaysLoad: true,
    description: `Has this conversation run something by itself at set times, such as "run the audit every morning at 8": each time it gets \`text\` as a message. For checking once on something soon use schedule_followup. Times are this machine's (${zoneName()}): \`times\` of day as "HH:MM", or \`everyMinutes\` with \`start\` for the first ("HH:MM" or ISO; else one interval from now). \`days\`: ISO weekdays, 1 Monday to 7 Sunday (all when omitted). \`until\`: last day "YYYY-MM-DD" or ISO. A run does not notify the user; call notify_user when its result is for them, then end the run without writing more. A time missed while off runs once on return. schedule_list, schedule_cancel.`,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The message this conversation gets at each time: what to do.' },
        times: { type: 'array', items: { type: 'string' }, description: 'Times of day, "HH:MM".' },
        everyMinutes: { type: 'number' },
        start: { type: 'string' },
        days: { type: 'array', items: { type: 'number' } },
        until: { type: 'string' }
      },
      required: ['text']
    },
    async call(args, context) {
      const text = String(args.text ?? '').trim();
      if (!text) return { text: 'Say in `text` what to do at each time.', isError: true };
      const daily = Array.isArray(args.times) && args.times.length ? args.times.map(String) : null;
      const every = args.everyMinutes === undefined ? null : Number(args.everyMinutes);
      if (!daily === (every === null)) return { text: 'Give either `times` or `everyMinutes`.', isError: true };
      if (daily?.some(entry => minuteOfDay(entry) === null)) return { text: '`times` are times of day as "HH:MM", such as "08:00".', isError: true };
      if (every !== null && (!Number.isFinite(every) || every < 1 || every > MAX_EVERY_MINUTES)) {
        return { text: `\`everyMinutes\` must be between 1 and ${MAX_EVERY_MINUTES}.`, isError: true };
      }
      const days = Array.isArray(args.days) && args.days.length ? [...new Set(args.days.map(Number))] : null;
      if (days?.some(day => !Number.isInteger(day) || day < 1 || day > 7)) return { text: '`days` are ISO weekdays, 1 Monday to 7 Sunday.', isError: true };
      const until = typeof args.until === 'string' && args.until.trim() ? untilOf(args.until) : null;
      if (typeof args.until === 'string' && args.until.trim() && until === null) return { text: '`until` is a day "YYYY-MM-DD" or an ISO time.', isError: true };
      const now = Date.now();
      const start = typeof args.start === 'string' && args.start.trim() ? startOf(args.start, now) : null;
      if (typeof args.start === 'string' && args.start.trim() && start === null) return { text: '`start` is "HH:MM" or an ISO time.', isError: true };
      const calendar: Calendar = { daily: daily ? [...new Set(daily.map(entry => entry.trim().padStart(5, '0')))].sort() : null, everyMinutes: every, days, until };
      const first = every !== null ? nextTime(calendar, now - 1, start ?? now + every * 60_000) : nextTime(calendar, now, now);
      if (first === null) return { text: 'Nothing would run: the times end before they come.', isError: true };
      const task = plan({
        conversationId: context.conversationId, create: null, text, everyMinutes: every, times: null, until,
        daily: calendar.daily, days, quiet: true
      }, first, '定时任务');
      return `Scheduled ${task.id}: ${describeCalendar(calendar)} (${zoneName()}); first at ${localTime(first)}. schedule_cancel with this id stops it.`;
    }
  });

  host.tool({
    name: 'schedule_list',
    alwaysLoad: true,
    description: 'Lists this conversation\'s schedules (schedule_add) and follow-ups (schedule_followup): id, when, next time, message.',
    inputSchema: { type: 'object', properties: {} },
    async call(_args, context) {
      const tasks = own(context.conversationId);
      return tasks.length ? [`Times are ${zoneName()}.`, ...tasks.map(line)].join('\n') : 'This conversation has no schedules.';
    }
  });

  host.tool({
    name: 'schedule_cancel',
    alwaysLoad: true,
    description: 'Stops one of this conversation\'s schedules or follow-ups, by the id schedule_add, schedule_followup or schedule_list gave: a follow-up no longer needed, as when what it was to check on is done.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    async call(args, context) {
      const task = own(context.conversationId).find(entry => entry.id === String(args.id ?? '').trim());
      if (!task) return { text: 'This conversation has no schedule with that id; schedule_list shows them.', isError: true };
      host.tasks.cancel(task.id);
      return `Stopped ${task.id}.`;
    }
  });
}

/// A schedule's calendar, when it repeats.
export function calendarOf(schedule: Schedule): Calendar | null {
  if (!schedule.daily && !schedule.everyMinutes) return null;
  return { daily: schedule.daily ?? null, everyMinutes: schedule.everyMinutes, days: schedule.days ?? null, until: schedule.until };
}
