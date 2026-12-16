import type { Extension, HostApi, NewConversation, TaskOutcome } from '../../contracts/extensions.ts';
import type { Item, Sender, Task, Turn } from '../../contracts/records.ts';
import { HostError } from '../../contracts/errors.ts';
import { calendarOf, registerAgentSchedules } from './agent-schedules.ts';
import { localTime, nextTime, zoneName } from './calendar.ts';

/// The settings, as `host.settings()` gives them with the defaults filled in.
type AutomationSettings = {
  /// Continue a turn that hit a usage limit once the limit resets.
  resumeOnLimit: boolean;
  /// Continue a turn a Host restart interrupted.
  resumeOnRestart: boolean;
};

const CONTINUE_TEXT = '继续刚才被中断的工作。';
const MAX_FOLLOW_UP_MINUTES = 24 * 60;
const LATE_FOLLOW_UPS = '你约的提醒到时间时你还在工作，现在一并送达：';
/// What the agent is told in a turn a schedule started; in one it set itself, which ends quietly,
/// how what it finds reaches the user.
const SCHEDULED_NOTE = 'A schedule sent this. If it finds nothing new to tell or do, call nothing_new and end the turn without writing anything about it.';
const QUIET_NOTE = 'The user is not notified when this turn ends: call notify_user when what it finds is for them, then end the turn without writing more, as the message is all they need to read of it.';
/// A turn that keeps being cut by restarts, as one that makes the Host crash would, is continued
/// this many times in a row and then left for the user.
const MAX_RESTART_CONTINUATIONS = 3;

export interface AutomationOptions {
  /// Usage windows reopen on the minute; a little later is safer than a request that fails again.
  afterResetMs?: number;
  /// Agents and the network need a moment after the Host starts.
  afterRestartMs?: number;
  /// How often a follow-up due while its conversation works looks again.
  followUpRecheckMs?: number;
}

/// `background`: a restart cut work the agent went on with after its turn ended.
type Reason = 'usage_limit' | 'host_restart' | 'background';

interface ResumeInput {
  turnId: string;
  reason: Reason;
  /// Which continuation in a row after restarts this is.
  chain?: number;
  /// What a restart cut that will not report back.
  cut?: string[];
}

/// What automation keeps on a turn it sent.
interface ContinuationMeta {
  reason?: Reason | 'scheduled';
  chain?: number;
  /// The schedule that sent it.
  schedule?: string;
  /// The agent found nothing new in it (`nothing_new`): the turn ends quietly, folded in the apps.
  nothingNew?: boolean;
}

/// A message to send at a time, once, every few minutes or at times of day (`daily`, this
/// machine's local "HH:MM"), on some weekdays (`days`, ISO). A schedule that creates its
/// conversation keeps sending into the one it created. `quiet`: an agent's own, whose turns end
/// without telling the user.
export interface Schedule {
  conversationId: string | null;
  create: NewConversation | null;
  text: string;
  everyMinutes: number | null;
  /// Sends left, when limited.
  times: number | null;
  until: number | null;
  daily?: string[] | null;
  days?: number[] | null;
  quiet?: boolean;
}

interface ScheduleProgress {
  conversationId: string | null;
  sent: number;
  /// When a follow-up came due, while it waits for its conversation to be free.
  dueSince?: number;
}

/// Follow-ups the agent set for itself come when it is free, all that are due in one message: one
/// due while it works would otherwise queue behind its turn and come after it, stale, one turn
/// for each, ahead of what the user sends next.
interface FollowUps {
  open(): Task[];
  /// Taken into a message another follow-up sent; each ends without sending when it runs.
  merged: Set<string>;
  /// Conversations a follow-up is being sent to.
  sending: Set<string>;
  recheckMs: number;
}

/// Work nobody is watching: a turn that stopped at a usage limit continues after the limit
/// resets, a turn a restart interrupted continues once the Host is back, and messages go out on
/// a schedule, once or in a loop. Agents can schedule a follow-up for themselves.
export function automation({ afterResetMs = 30_000, afterRestartMs = 10_000, followUpRecheckMs = 15_000 }: AutomationOptions = {}): Extension {
  const delays = { afterResetMs, afterRestartMs, followUpRecheckMs };
  return {
    name: 'automation',
    description: '额度恢复后、Host 重启后自动继续；定时与循环发送消息',
    settings: [
      { key: 'resumeOnLimit', label: '额度恢复后自动继续', type: 'boolean', default: true },
      { key: 'resumeOnRestart', label: 'Host 重启后自动继续', type: 'boolean', default: true }
    ],
    setup(host) {
      const settings = () => host.settings() as AutomationSettings;

      host.on('turnEnded', (conversation, turn) => {
        // A stopped turn stops what the agent set to come back to as well.
        if (turn.status === 'interrupted') {
          for (const task of followUps.open().filter(entry => entry.followUp && entry.conversationId === conversation.id)) {
            followUps.merged.add(task.id);
            host.tasks.cancel(task.id);
          }
        }
        const plan = resumePlan(host, turn, settings(), delays);
        if (plan) host.tasks.schedule({ kind: 'resume', conversationId: conversation.id, ...(plan.input.reason === 'host_restart' ? { continuesTurn: turn.id } : {}), ...plan });
        // Messages queued behind a cut turn wait for its continuation, then go on.
        const meta = turn.ext.automation as ContinuationMeta | undefined;
        if ((meta?.reason === 'host_restart' || meta?.reason === 'usage_limit') && turn.status === 'completed' && conversation.queueHeld) {
          host.resumeQueue(conversation.id).catch(error => host.log('queue.resume.failed', { conversationId: conversation.id, error: String(error) }));
        }
      });

      host.on('backgroundInterrupted', (conversation, turn, items) => {
        if (!settings().resumeOnRestart) return;
        host.tasks.schedule({
          kind: 'resume', conversationId: conversation.id, continuesTurn: turn.id, key: `background:${turn.id}:${items[0]!.id}`,
          dueAt: Date.now() + delays.afterRestartMs, label: '重启后继续',
          input: { turnId: turn.id, reason: 'background', cut: items.map(describe) } satisfies ResumeInput
        });
      });

      /// The schedules still to send; each new one and each cancel writes back only these.
      const open = () => (host.state.get<string[]>('schedules') ?? []).flatMap(id => {
        const task = host.read.task(id);
        return task && ['scheduled', 'running'].includes(task.status) ? [task] : [];
      });
      const followUps: FollowUps = { open, merged: new Set(), sending: new Set(), recheckMs: delays.followUpRecheckMs };

      host.tasks.handle('resume', task => resume(host, task, settings, delays.followUpRecheckMs));
      host.tasks.handle('scheduled', task => sendScheduled(host, task, followUps));
      const plan = (schedule: Schedule, at: number, label: string, followUp = false) => {
        const task = host.tasks.schedule({ kind: 'scheduled', conversationId: schedule.conversationId, followUp, dueAt: at, label, input: schedule });
        host.state.set('schedules', [...open().map(entry => entry.id), task.id]);
        return task;
      };

      /// `{conversationId | create, text, at?, everyMinutes?, times?, until?, label?}`: sends the
      /// text at `at` (now when omitted), then every `everyMinutes` while `times` and `until` allow.
      host.method('schedule', params => {
        const conversationId = typeof params.conversationId === 'string' ? params.conversationId : null;
        if (conversationId) host.read.requireConversation(conversationId);
        const create = (params.create ?? null) as NewConversation | null;
        if (!conversationId && !create) throw new HostError('invalid', '需要 conversationId 或 create');
        const text = String(params.text ?? '').trim();
        if (!text) throw new HostError('invalid', '消息为空');
        const at = typeof params.at === 'string' ? Date.parse(params.at) : Date.now();
        if (!Number.isFinite(at)) throw new HostError('invalid', '时间无效');
        const every = Number(params.everyMinutes);
        const schedule: Schedule = {
          conversationId, create, text,
          everyMinutes: Number.isFinite(every) && every > 0 ? every : null,
          times: Number.isInteger(params.times) && Number(params.times) > 0 ? Number(params.times) : null,
          until: typeof params.until === 'string' && Number.isFinite(Date.parse(params.until)) ? Date.parse(params.until) : null
        };
        const label = typeof params.label === 'string' && params.label.trim() ? params.label.trim() : schedule.everyMinutes ? '循环消息' : '定时消息';
        return describeTask(plan(schedule, at, label));
      });

      host.method('schedules', params => open()
        .filter(task => typeof params.conversationId !== 'string' || task.conversationId === params.conversationId)
        .map(describeTask));

      host.method('unschedule', params => {
        host.tasks.cancel(String(params.id ?? ''));
        host.state.set('schedules', open().map(entry => entry.id));
        return null;
      });

      registerAgentSchedules(host, (schedule, at, label) => plan(schedule, at, label), open);

      host.tool({
        name: 'schedule_followup',
        description: 'Sends you a message in this conversation after some minutes, to check on something later, such as a build or a deploy. The turn it starts ends without notifying the user; call notify_user then when what you find is for them, and end the turn there without writing more. When what it was for is done sooner, schedule_cancel with the id it gives stops it.',
        inputSchema: {
          type: 'object',
          properties: { minutes: { type: 'number' }, text: { type: 'string', description: 'What you will be told then.' } },
          required: ['minutes', 'text']
        },
        async call(args, context) {
          const minutes = Number(args.minutes);
          if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_FOLLOW_UP_MINUTES) {
            return { text: `minutes must be between 1 and ${MAX_FOLLOW_UP_MINUTES}.`, isError: true };
          }
          const task = plan({ conversationId: context.conversationId, create: null, text: String(args.text ?? ''), everyMinutes: null, times: 1, until: null, quiet: true },
            Date.now() + minutes * 60_000, '稍后继续', true);
          return `Scheduled ${task.id} for ${localTime(task.dueAt)} (${zoneName()}). schedule_cancel with this id stops it.`;
        }
      });

      host.hooks.turnStart(({ turn }) => (turn.ext.automation as ContinuationMeta | undefined)?.reason !== 'scheduled' ? null
        : turn.quiet ? `${SCHEDULED_NOTE} ${QUIET_NOTE}` : SCHEDULED_NOTE);

      host.tool({
        name: 'nothing_new',
        alwaysLoad: true,
        description: 'Says that this turn has nothing to tell whoever started it: call it, then end the turn without writing more. For a message of another conversation that needs no answer, as one you only take note of or will do as it says, or work you have only begun: your answer is not sent, so it is not woken for it. Never when it asked something, gave a task that is done or failed, or waits for a result. For a turn a schedule or follow-up started that finds nothing new: it folds into its line and the user is not notified.',
        inputSchema: { type: 'object', properties: {} },
        async call(_args, context) {
          const running = host.read.runningTurn(context.conversationId);
          const meta = running?.ext.automation as ContinuationMeta | undefined;
          if (!running) return { text: 'No turn of this conversation is running.', isError: true };
          const senders = host.read.turnItems(running.id, 'user').map(item => item.data.from as Sender | undefined);
          const byUser = senders.some(from => from?.kind === 'user');
          if (meta?.reason !== 'scheduled' || byUser) {
            // A task's parent takes its answer by other means, and waits for it.
            const others = !host.read.requireConversation(context.conversationId).parentId && [running.from, ...senders].some(from => from?.kind === 'agent');
            if (!others) return { text: byUser ? 'The user wrote to you during this turn: answer them.' : 'Only for a turn a schedule, a follow-up or another conversation started; this one is not.', isError: true };
            host.noAnswer(context.conversationId);
            const more = byUser ? ' The user, who wrote too, still reads yours.' : senders.length > 1 ? ' What you were asked before it is still answered: go on with that if it is not done, and end with its answer.' : ' End the turn now, without a word about it.';
            return `No answer goes to the message from another conversation you read last.${more} ` +
              'What you find or finish later that one of them needs, send it then with conversation_send; work you left running in the background answers them by itself once it is done.';
          }
          host.noAnswer(context.conversationId);
          host.quietTurn(context.conversationId, { ...meta, nothingNew: true } satisfies ContinuationMeta);
          return 'This turn folds into its line and the user is not notified. End it now, without a word about it.';
        }
      });
    }
  };
}

/// When and why to continue a turn that just ended, or nothing.
function resumePlan(host: HostApi, turn: Turn, settings: AutomationSettings, delays: Required<AutomationOptions>) {
  const failure = turn.failure;
  if (failure?.class === 'usage_limit' && settings.resumeOnLimit && failure.resetAt) {
    const reset = Date.parse(failure.resetAt);
    // A window that had already reopened when the turn failed would start a retry loop.
    if (!Number.isFinite(reset) || reset <= Date.parse(turn.completedAt ?? new Date().toISOString())) return null;
    return {
      key: `limit:${turn.id}:${failure.resetAt}`, dueAt: reset + delays.afterResetMs, label: '额度重置后继续',
      input: { turnId: turn.id, reason: 'usage_limit' } satisfies ResumeInput
    };
  }
  if (failure?.class !== 'host_restart' || !settings.resumeOnRestart) return null;
  const meta = turn.ext.automation as ContinuationMeta | undefined;
  const chain = meta?.reason === 'host_restart' ? meta.chain ?? 1 : 0;
  // Only a turn that ran in a native session has something to go on with, and one that stood
  // waiting for the user, whose request the restart expired, stays for them.
  if (chain >= MAX_RESTART_CONTINUATIONS || !turn.threadId) return null;
  if (host.read.turnItems(turn.id, 'request').some(request => request.status === 'expired')) return null;
  return {
    key: `restart:${turn.id}`, dueAt: Date.now() + delays.afterRestartMs, label: '重启后继续',
    input: { turnId: turn.id, reason: 'host_restart', chain: chain + 1 } satisfies ResumeInput
  };
}

/// How often work a restart cut in the background looks again at a conversation left to the user.
const LEFT_RECHECK_MS = 5 * 60_000;

/// Sends the continuation if nothing changed since the turn stopped: the conversation is still
/// there and idle, nothing started after it (messages queued behind it wait for it), and
/// continuing is still on. It goes for whoever asked for the cut turn when that was an agent, such
/// as a subagent's parent, so the answer reaches that agent as the cut one would have.
/// Work cut in the background is told of whatever came after the turn that left it, once the
/// conversation is free: after the turn the restart cut with it, when that goes on or is left for
/// the user; not after one they stopped.
async function resume(host: HostApi, task: Task, settings: () => AutomationSettings, recheckMs: number): Promise<TaskOutcome> {
  const { turnId, reason, chain, cut } = task.input as ResumeInput;
  const skip = (why: string): TaskOutcome => ({ status: 'done', result: { skipped: why } });
  const turn = host.read.turn(turnId);
  const conversation = turn ? host.read.conversation(turn.conversationId) : null;
  if (!turn || !conversation || conversation.archivedAt) return skip('对话已不存在或在归档里');
  const current = settings();
  if (reason === 'usage_limit' ? !current.resumeOnLimit : !current.resumeOnRestart) return skip('已关闭');
  const later = host.read.conversationTurns(conversation.id)
    .filter(entry => entry.position > turn.position && entry.status !== 'queued' && entry.status !== 'cancelled');
  if (reason === 'background') {
    if (later.some(entry => entry.status === 'interrupted')) return skip('之后用户停止了对话');
    const busy = conversation.status !== 'idle' || host.read.openTasks(conversation.id).some(entry => entry.id !== task.id && (entry.input as ResumeInput).reason === 'host_restart');
    if (busy) return { status: 'sleep', until: Date.now() + recheckMs };
    if (later.at(-1)?.failure?.class === 'host_restart') return { status: 'sleep', until: Date.now() + LEFT_RECHECK_MS };
  } else {
    if (conversation.status !== 'idle') return skip('对话正在运行或等待回答');
    if (later.length) return skip('之后已有新的消息');
  }
  // Who asked goes on asking: a conversation here, or one on another machine.
  const from = turn.from;
  const asker = from.kind !== 'agent' ? null
    : from.machine ? { machine: from.machine, conversationId: from.conversationId }
    : host.read.conversation(from.conversationId) ? from.conversationId : null;
  const sent = await host.send({
    requestId: `automation:${task.key ?? task.id}`, conversationId: conversation.id,
    text: reason === 'background' ? backgroundText(cut ?? []) : CONTINUE_TEXT,
    meta: { reason, ...(chain ? { chain } : {}) } satisfies ContinuationMeta, continuesTurn: turnId,
    ...(asker ? { asAgent: asker } : {}), ...(turn.quiet ? { quiet: true } : {}), ...(turn.answersSender ? { answersSender: true } : {})
  });
  return { status: 'done', result: sent };
}

function backgroundText(cut: string[]): string {
  return ['Host 重启时，你在后台运行的这些工作被中断了，不会再送回结果：', ...cut.map(entry => `- ${entry}`), '需要的话重新开始它们。'].join('\n');
}

/// A line naming a piece of background work.
function describe(item: Item): string {
  const name = [item.data.description, item.data.title, item.data.tool].find(value => typeof value === 'string' && value.trim());
  return String(name ?? item.kind).trim().slice(0, 200);
}

/// Sends one scheduled message, then sleeps until the next one. Times missed while the Host was
/// down or the Mac slept are skipped, not sent in a burst; so is a time whose message from before
/// still waits in the queue.
async function sendScheduled(host: HostApi, task: Task, followUps: FollowUps): Promise<TaskOutcome> {
  const schedule = task.input as Schedule;
  const progress = (task.checkpoint as ScheduleProgress | null) ?? { conversationId: schedule.conversationId, sent: 0 };
  const conversation = progress.conversationId ? host.read.conversation(progress.conversationId) : null;
  if (progress.conversationId && (!conversation || conversation.archivedAt)) return { status: 'done', result: { skipped: '对话已不存在或在归档里' } };
  const calendar = calendarOf(schedule);
  const waiting = conversation && host.read.conversationTurns(conversation.id)
    .some(turn => turn.status === 'queued' && (turn.ext.automation as ContinuationMeta | undefined)?.schedule === task.id);
  if (waiting && calendar) {
    const due = nextTime(calendar, Date.now(), task.dueAt);
    return due === null ? { status: 'done', result: progress } : { status: 'sleep', until: due, checkpoint: progress };
  }
  let text = schedule.text;
  if (task.followUp && conversation) {
    if (followUps.merged.delete(task.id)) return { status: 'done', result: { skipped: '已和别的提醒一起送达或已停止' } };
    if (conversation.status !== 'idle' || followUps.sending.has(conversation.id)) {
      return { status: 'sleep', until: Date.now() + followUps.recheckMs, checkpoint: { ...progress, dueSince: progress.dueSince ?? task.dueAt } };
    }
    const now = Date.now();
    const dueAt = (entry: Task) => (entry.checkpoint as ScheduleProgress | null)?.dueSince ?? entry.dueAt;
    const others = followUps.open().filter(entry => entry.id !== task.id && entry.followUp && entry.conversationId === conversation.id && dueAt(entry) <= now);
    // One the task runner already picked up, from before this, ends when it runs.
    for (const other of others) {
      followUps.merged.add(other.id);
      host.tasks.cancel(other.id);
    }
    if (others.length || progress.dueSince) {
      const texts = [task, ...others].sort((a, b) => dueAt(a) - dueAt(b)).map(entry => (entry.input as Schedule).text);
      text = [LATE_FOLLOW_UPS, ...texts.map(entry => `- ${entry}`)].join('\n');
    }
    followUps.sending.add(conversation.id);
  }
  // Only a follow-up marks its conversation as being sent to, and clears the mark.
  const marked = Boolean(task.followUp && conversation);
  const sent = await host.send({
    requestId: `automation:scheduled:${task.id}:${progress.sent}`, text, delivery: 'queue',
    meta: { reason: 'scheduled', schedule: task.id } satisfies ContinuationMeta, ...(schedule.quiet ? { quiet: true } : {}),
    ...(progress.conversationId ? { conversationId: progress.conversationId } : { create: schedule.create })
  }).finally(() => { if (marked) followUps.sending.delete(conversation!.id); });
  const next: ScheduleProgress = { conversationId: sent.conversationId, sent: progress.sent + 1 };
  if (!calendar || (schedule.times !== null && next.sent >= schedule.times)) return { status: 'done', result: next };
  const due = nextTime(calendar, Date.now(), task.dueAt);
  return due === null ? { status: 'done', result: next } : { status: 'sleep', until: due, checkpoint: next };
}

function describeTask(task: Task) {
  const schedule = task.input as Schedule;
  return {
    id: task.id, label: task.label, conversationId: task.conversationId ?? (task.checkpoint as ScheduleProgress | null)?.conversationId ?? null,
    text: schedule.text, everyMinutes: schedule.everyMinutes, nextAt: new Date(task.dueAt).toISOString(), status: task.status
  };
}

export default automation;
