import { randomUUID } from 'node:crypto';
import type { Extension, ToolContext } from '../../contracts/extensions.ts';
import type { Conversation, Turn } from '../../contracts/records.ts';
import { HostError } from '../../contracts/errors.ts';
import { toGoOn, withContinued } from '../shared/conversations.ts';
import { optional } from '../../contracts/extensions.ts';
import { stateLine, taskState } from './inspect.ts';
import { cleanup, descendants, isTask, lastStarted, record, report, start, stillWorking, taskData, taskTitle, titleTasks, tree } from './tasks.ts';
import { delegateTools } from './tools.ts';
import { mergeWorktree } from '../shared/worktree.ts';

/// A tool call waiting for a task. It waits for one turn, or with no turn for the task's final
/// answer, once that turn ended leaving a command in the background.
interface Waiter {
  turnId: string | null;
  done(turn: Turn | null): void;
}

/// Longer than the Host gives an agent to stop before it closes it.
const STOP_WAIT_SECONDS = 35;

const SUBAGENT_INSTRUCTIONS = [
  'You are a subagent: another agent delegated this task to you through OrZen.',
  'Work on it directly, then end with a concise, self-contained result; your last message is returned to that agent.',
  'If a command goes on in the background, end your turn: you are told when it ends, and what you answer then is what is returned.'
].join(' ');

/// Lets an agent hand a task to any agent and model on this machine, Claude to Codex or Codex to
/// Pi alike. Each task is a child conversation: anyone can open it, steer it or stop it. The
/// calling agent gets the child's final answer back as the tool result, or checks on it later.
/// A task is done when its turn ended and nothing it ran goes on in the background.
export function delegate(): Extension {
  const waiters = new Map<string, Set<Waiter>>();
  /// Tasks a parent's agent sent work to, which may go quiet while they run.
  const watched = new Set<string>();
  let quietCheck: NodeJS.Timeout | null = null;
  return {
    name: 'delegate',
    description: '把任务交给这台主机上任意的 Agent 与模型（子代理）',
    settings: [
      { key: 'maxDepth', label: '子代理最多几层', type: 'number', default: 3 },
      { key: 'waitMinutes', label: '等待结果最长分钟数', type: 'number', default: 20 },
      { key: 'quietMinutes', label: '子代理无活动时提醒上层对话的分钟数', type: 'number', default: 30 }
    ],
    async stop() {
      if (quietCheck) clearInterval(quietCheck);
      quietCheck = null;
    },
    setup(host) {
      titleTasks(host);
      /// How deep subagents may start subagents of their own.
      const maxDepth = () => Number(host.settings().maxDepth);
      /// How long a tool call waits for a result before answering that the task still runs.
      const waitSeconds = () => Number(host.settings().waitMinutes) * 60;
      /// How long a running task may record nothing new before its parent's agent is told.
      const quietSeconds = () => Number(host.settings().quietMinutes) * 60;
      const dataOf = (id: string) => taskData(host.read.conversation(id));
      const setHeld = (id: string, held: boolean) => {
        const { held: _held, ...rest } = dataOf(id);
        host.setConversationData(id, held ? { ...rest, held } : rest);
      };

      /// Hands the turn to those waiting for it, and for the task's final answer.
      const release = (conversationId: string, turn: Turn): boolean => {
        const turns = new Set(withContinued(host, turn).map(entry => entry.id));
        const waiting = [...(waiters.get(conversationId) ?? [])].filter(waiter => waiter.turnId === null || turns.has(waiter.turnId));
        for (const waiter of waiting) waiter.done(turn);
        return waiting.length > 0;
      };

      /// The task's work is over, and this turn holds its answer.
      const finish = (conversation: Conversation, turn: Turn, note = '') => {
        const heard = release(conversation.id, turn);
        if (!isTask(conversation) || !conversation.parentId) return;
        const data = dataOf(conversation.id);
        if (data.held) setHeld(conversation.id, false);
        watched.delete(conversation.id);
        record(host, conversation, turn);
        // The parent's agent is told of a result no call of its own took: when it asked for the
        // turn and stopped waiting (wait=false, a wait that ran out, a call its client dropped),
        // when the task went on in the background after that turn, or the user started the task
        // to report back.
        const asked = turn.from.kind === 'agent' && turn.from.conversationId === conversation.parentId;
        const unheard = !heard && turn.status !== 'interrupted' && (asked || (data.held && data.startedBy !== 'user'));
        if (unheard || (data.report === 'turn' && turn.status === 'completed')) {
          void host.send({
            requestId: `delegate:${randomUUID()}`, conversationId: conversation.parentId, asAgent: conversation.id, delivery: 'queue',
            text: `[subagent "${taskTitle(conversation)}"] ${note}${report(host, conversation.id, turn)}`
          }).catch(error => host.log('delegate.report.failed', { conversationId: conversation.id, error: String(error) }));
        }
      };

      host.on('turnEnded', (conversation, turn) => {
        // The turn that goes on from it answers, or `turnAbandoned` says that none does.
        if (turn.failure?.class === 'host_restart' || aside(conversation, turn)) return;
        if (turn.status === 'completed' && conversation.continues === 'background') goesOn(conversation, turn);
        else finish(conversation, turn);
      });

      host.on('turnAbandoned', finish);

      /// Whether the parent's agent asked for the turn, or the task's own agent began it.
      const ofTask = (conversation: Conversation, turn: Turn) => turn.from.kind === 'agent' && !turn.from.machine
        && [conversation.parentId, conversation.id].includes(turn.from.conversationId);

      /// Something else the user asked of a task a restart cut, or of one at work in the background:
      /// not what the task came to. The turn its agent begins once that work is done is, or
      /// `backgroundEnded` says that none does.
      const aside = (conversation: Conversation, turn: Turn): boolean => {
        if (!isTask(conversation) || ofTask(conversation, turn) || turn.continuesTurn) return false;
        if (dataOf(conversation.id).held && turn.status === 'completed' && conversation.continues !== 'background') return true;
        const last = host.read.conversationTurns(conversation.id).findLast(entry => ofTask(conversation, entry));
        return last?.failure?.class === 'host_restart' || toGoOn(host, conversation.id);
      };

      /// A command goes on in the background: the task wakes again when it ends, and only then answers.
      const goesOn = (conversation: Conversation, turn: Turn) => {
        if (!isTask(conversation)) return finish(conversation, turn);
        for (const waiter of waiters.get(conversation.id) ?? []) if (waiter.turnId === turn.id) waiter.turnId = null;
        setHeld(conversation.id, true);
        record(host, conversation, turn, 'running');
      };

      const CUT = 'What it left running in the background has ended, with no answer after it: its session closed or the Host restarted. Its last answer: ';
      const cut = (conversation: Conversation) => {
        const turn = host.read.conversationTurns(conversation.id).findLast(entry => entry.startedAt && ofTask(conversation, entry)) ?? lastStarted(host, conversation.id);
        if (turn && isTask(conversation) && dataOf(conversation.id).held && !toGoOn(host, conversation.id)) finish(conversation, turn, CUT);
      };
      host.on('backgroundEnded', cut);
      host.on('recovered', () => {
        for (const conversation of host.read.conversations({ includeArchived: true })) {
          if (conversation.parentId && conversation.continues !== 'background') cut(conversation);
        }
      });

      /// A task that records nothing while its turn runs may be stuck, whichever agent runs it: its
      /// parent's agent hears once. One waiting for an answer, or on its own tasks, is not stuck.
      const checkQuiet = () => {
        for (const id of watched) {
          const conversation = host.read.conversation(id);
          const turn = conversation && host.read.runningTurn(id);
          if (!conversation?.parentId || !turn || dataOf(id).quietTurn === turn.id) continue;
          const state = taskState(host, conversation);
          if (state.waitingForAnswers || (state.quietFor ?? 0) < quietSeconds()) continue;
          if (host.read.children(id).some(child => child.status !== 'idle' || child.continues === 'background')) continue;
          host.setConversationData(id, { ...dataOf(id), quietTurn: turn.id });
          void host.send({
            requestId: `delegate:${randomUUID()}`, conversationId: conversation.parentId, asAgent: id, delivery: 'queue',
            text: `[subagent "${taskTitle(conversation)}"] This task may be stuck: conversation ${id} recorded nothing new for ${state.quietFor}s. ${stateLine(state)} Use delegate_inspect to look at it, delegate_stop to end it, and delegate_send to have it go on another way.`
          }).catch(error => host.log('delegate.quiet.failed', { conversationId: id, error: String(error) }));
        }
      };
      /// Watches a task the parent's agent sent work to; the check starts with the first one.
      const watch = (id: string) => {
        watched.add(id);
        if (quietCheck) return;
        // A second at the least: set to nothing, it would go round without a pause.
        quietCheck = setInterval(checkQuiet, Math.max(1_000, Math.min(60_000, quietSeconds() * 250)));
        quietCheck.unref();
      };

      /// Stops a task with everything it runs. It says nothing to the parent's agent, which asked
      /// for this or sees it from the app; those waiting on the task get its last turn.
      const stopTask = async (id: string) => {
        const conversation = host.read.conversation(id);
        const turn = host.read.runningTurn(id) ?? host.read.latestTurn(id);
        if (!conversation || !turn) return;
        if (dataOf(id).held) setHeld(id, false);
        watched.delete(id);
        const running = turn.status === 'running' || turn.status === 'queued';
        await host.interrupt(id);
        if (running) await wait(id, turn.id, STOP_WAIT_SECONDS, new AbortController().signal);
        else {
          host.setConversationData(id, { ...dataOf(id), stoppedTurn: turn.id });
          release(id, turn);
          record(host, conversation, turn, 'interrupted');
        }
      };

      /// Everything under a conversation: subagents and team members, at every level.
      host.method('tree', params => tree(host, host.read.requireConversation(params.conversationId)));

      /// The user hands a task to an agent from a conversation; the task is a child of it.
      host.method('start', async (params, context) => {
        const parent = host.read.requireConversation(params.parentId);
        const prompt = String(params.prompt ?? '').trim();
        if (!prompt) throw new HostError('invalid', '任务内容为空');
        const started = await start(host, parent, {
          prompt, title: optional(params.title), agent: optional(params.agent) ?? parent.agent, model: optional(params.model),
          effort: optional(params.effort), worktree: params.worktree === true, startedBy: 'user', report: params.report === 'turn' ? 'turn' : 'item'
        }, { asUser: context.user });
        return { conversationId: started.child.id, turnId: started.turnId };
      });

      /// Stops every running conversation under this one.
      host.method('stop', async params => {
        const running = descendants(host, host.read.requireConversation(params.parentId)).filter(stillWorking);
        await Promise.all(running.map(child => stopTask(child.id)));
        return { stopped: running.map(child => child.id) };
      });

      /// Merges a task's branch; see `mergeWorktree`.
      host.method('merge', async params => {
        const child = host.read.requireConversation(params.childId);
        const worktree = taskData(child).worktree;
        if (!worktree) throw new HostError('invalid', '这个任务没有 worktree');
        if (stillWorking(child)) throw new HostError('busy', '任务还在运行');
        return mergeWorktree(worktree);
      });

      host.method('cleanup', async params => cleanup(host, host.read.requireConversation(params.childId)));

      host.hooks.sessionOpen(({ conversation }) => (isTask(conversation) ? { instructions: SUBAGENT_INSTRUCTIONS } : null));

      // A restart cut the agent's wait for its tasks: they go on, and must not be handed out again.
      host.hooks.turnStart(({ conversation, turn }) => {
        const before = host.read.conversationTurns(conversation.id)
          .filter(entry => entry.position < turn.position && entry.status !== 'queued' && entry.status !== 'cancelled').at(-1);
        if (before?.failure?.class !== 'host_restart') return null;
        const cut = host.read.children(conversation.id).filter(child => {
          const last = host.read.latestTurn(child.id);
          return isTask(child) && taskData(child).startedBy !== 'user'
            && (child.status !== 'idle' || last?.status === 'queued' || last?.failure?.class === 'host_restart');
        });
        if (!cut.length) return null;
        return [
          'A Host restart cut off your wait for these delegated tasks. Do not hand them out again: each goes on in its own',
          'conversation and its result comes to you as a message; delegate_result checks on one.',
          ...cut.map(child => `- ${taskTitle(child)} (${child.id})`)
        ].join('\n');
      });

      const wait = (conversationId: string, turnId: string, seconds: number, signal: AbortSignal): Promise<Turn | null> => {
        const turn = host.read.turn(turnId);
        const over = turn && !['queued', 'running'].includes(turn.status);
        const cut = over && toGoOn(host, conversationId, turnId);
        if (over && !cut && !dataOf(conversationId).held) return Promise.resolve(turn);
        // Cancelled already: its abort has come and goes by.
        if (signal.aborted) return Promise.resolve(null);
        return new Promise(resolve => {
          const waiter: Waiter = {
            turnId: over && !cut ? null : turnId,
            done: value => {
              clearTimeout(timer);
              waiters.get(conversationId)?.delete(waiter);
              resolve(value);
            }
          };
          const timer = setTimeout(() => waiter.done(null), seconds * 1000);
          signal.addEventListener('abort', () => waiter.done(null), { once: true });
          waiters.set(conversationId, (waiters.get(conversationId) ?? new Set()).add(waiter));
        });
      };

      const answer = async (child: string, turnId: string, args: Record<string, unknown>, context: ToolContext) => {
        if (args.wait === false) return `The task runs in conversation ${child}. Check on it with delegate_result or delegate_inspect.`;
        const turn = await wait(child, turnId, seconds(args.timeoutSeconds, waitSeconds()), context.signal);
        if (!turn) {
          const state = taskState(host, host.read.requireConversation(child));
          return `The task in conversation ${child} is still running. ${stateLine(state)} Its result comes to you as a message when it ends; delegate_inspect looks at it and delegate_stop ends it.`;
        }
        return report(host, child, turn);
      };

      delegateTools(host, { maxDepth, watch, answer, stopTask });
    }
  };
}

function seconds(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(number, fallback) : fallback;
}

export default delegate;
