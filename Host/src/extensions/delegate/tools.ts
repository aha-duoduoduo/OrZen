import { randomUUID } from 'node:crypto';
import type { HostApi, ToolContext } from '../../contracts/extensions.ts';
import { optional } from '../../contracts/extensions.ts';
import { recentSteps, taskState } from './inspect.ts';
import {
  cleanup, depth, descendants, isTask, lastStatus, ownChild, start, stillWorking, taskData, taskStatus, taskTitle
} from './tasks.ts';

/// What the tools use of the extension's running part.
export interface Delegation {
  maxDepth(): number;
  /// Watches a task its parent's agent sent work to, which may go quiet while it runs.
  watch(id: string): void;
  /// The task's answer to the turn, when it comes within the wait; else where it stands.
  answer(child: string, turnId: string, args: Record<string, unknown>, context: ToolContext): Promise<string>;
  /// Stops a task with what it runs.
  stopTask(id: string): Promise<void>;
}

/// The tools agents delegate with: hand out a task, wait for or send to it, look at it, stop it,
/// and clean up its worktree.
export function delegateTools(host: HostApi, delegation: Delegation): void {
  host.tool({
    name: 'delegate_agents',
    description: 'Lists the agents and models on this machine that delegate_task can hand a task to.',
    inputSchema: { type: 'object', properties: {} },
    async call() {
      const agents = (await host.agents()).filter(agent => agent.available);
      return JSON.stringify(agents.map(agent => ({ agent: agent.id, name: agent.name, models: agent.models.map(model => model.id) })), null, 2);
    }
  });

  host.tool({
    name: 'delegate_task',
    description: [
      'Hands a task to another agent, maybe another harness and model (see delegate_agents), in a new conversation in the same folder,',
      'or with worktree=true in a git worktree on its own branch, so parallel subagents do not change the same files; merge it, then delegate_cleanup.',
      "It waits for the subagent's final answer up to the wait limit; with wait=false it returns at once and the answer comes as a message.",
      'For long work use wait=false or a short timeoutSeconds, then delegate_inspect and delegate_stop.'
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The complete task. The subagent sees nothing else of this conversation.' },
        title: { type: 'string', description: 'A short name for the task.' },
        agent: { type: 'string', description: 'Agent ID from delegate_agents; this agent when omitted.' },
        model: { type: 'string' },
        effort: { type: 'string' },
        worktree: { type: 'boolean', description: 'Work in a separate git worktree on a new branch.' },
        wait: { type: 'boolean' },
        timeoutSeconds: { type: 'number' }
      },
      required: ['prompt']
    },
    async call(args, context) {
      const parent = host.read.requireConversation(context.conversationId);
      if (depth(host, parent) >= delegation.maxDepth()) return { text: `Subagents may only go ${delegation.maxDepth()} levels deep.`, isError: true };
      const prompt = String(args.prompt ?? '').trim();
      if (!prompt) return { text: 'The task needs a prompt.', isError: true };
      const { child, turnId, worktree } = await start(host, parent, {
        prompt, title: optional(args.title), agent: optional(args.agent) ?? parent.agent, model: optional(args.model),
        effort: optional(args.effort), worktree: args.worktree === true, startedBy: 'agent'
      }, { asAgent: parent.id });
      delegation.watch(child.id);
      const result = await delegation.answer(child.id, turnId, args, context);
      return worktree ? `${result}\n\nIt worked on branch ${worktree.branch} in ${worktree.path}.` : result;
    }
  });

  host.tool({
    name: 'delegate_result',
    description: "Waits for and returns the latest answer of a delegated task's conversation.",
    inputSchema: {
      type: 'object',
      properties: { conversationId: { type: 'string' }, timeoutSeconds: { type: 'number' } },
      required: ['conversationId']
    },
    async call(args, context) {
      const child = ownChild(host, context.conversationId, args.conversationId);
      const turn = host.read.latestTurn(child.id);
      if (!turn) return { text: 'The task has not started.', isError: true };
      return delegation.answer(child.id, turn.id, args, context);
    }
  });

  host.tool({
    name: 'delegate_send',
    description: [
      'Sends a follow-up message to a delegated task, as a reply to its subagent, and waits for its answer. While it runs the message',
      'arrives between its steps, so it does not reach a task stuck in one step: stop that with delegate_stop first. A stopped or',
      'finished task goes on from here with all it knew.'
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: { conversationId: { type: 'string' }, text: { type: 'string' }, wait: { type: 'boolean' }, timeoutSeconds: { type: 'number' } },
      required: ['conversationId', 'text']
    },
    async call(args, context) {
      const child = ownChild(host, context.conversationId, args.conversationId);
      const sent = await host.send({
        requestId: `delegate:${randomUUID()}`, conversationId: child.id, asAgent: context.conversationId, text: String(args.text ?? '')
      });
      host.putItem({ conversationId: context.conversationId, key: child.id, kind: 'x.delegate.task', status: 'running', data: {} });
      delegation.watch(child.id);
      return delegation.answer(child.id, sent.turnId, args, context);
    }
  });

  host.tool({
    name: 'delegate_inspect',
    description: [
      'Shows what a delegated task is doing right now without waiting: its status, the steps running and for how long, how long since',
      'anything new was recorded, whether a command of its goes on in the background, and its latest entries. Use it to tell work from a stuck task.'
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: { conversationId: { type: 'string' }, limit: { type: 'number', description: 'How many of its latest entries to show; 10 by default.' } },
      required: ['conversationId']
    },
    async call(args, context) {
      const child = ownChild(host, context.conversationId, args.conversationId);
      const limit = Number.isInteger(args.limit) && Number(args.limit) > 0 ? Math.min(Number(args.limit), 100) : 10;
      return JSON.stringify({
        conversationId: child.id, title: taskTitle(child), agent: child.agent, model: child.model,
        ...taskState(host, child), recent: recentSteps(host, child.id, limit),
        subtasks: descendants(host, child).map(task => ({ conversationId: task.id, title: taskTitle(task), status: taskStatus(task) }))
      }, null, 2);
    }
  });

  host.tool({
    name: 'delegate_stop',
    description: [
      'Stops a task you delegated: its running turn, the commands it left in the background, and the tasks under it. Its conversation',
      'stays, with all it knew, so delegate_send can have it go on another way. Only tasks this conversation delegated can be stopped.'
    ].join(' '),
    inputSchema: { type: 'object', properties: { conversationId: { type: 'string' } }, required: ['conversationId'] },
    async call(args, context) {
      const child = ownChild(host, context.conversationId, args.conversationId);
      const under = descendants(host, child).filter(stillWorking).reverse();
      for (const task of under) await delegation.stopTask(task.id);
      await delegation.stopTask(child.id);
      return `Stopped the task in conversation ${child.id}${under.length ? ` and ${under.length} under it` : ''}. delegate_send has it go on from where it was.`;
    }
  });

  host.tool({
    name: 'delegate_cleanup',
    description: "Removes a finished task's worktree once its branch is merged or no longer needed. The branch stays.",
    inputSchema: { type: 'object', properties: { conversationId: { type: 'string' } }, required: ['conversationId'] },
    async call(args, context) {
      const removed = await cleanup(host, ownChild(host, context.conversationId, args.conversationId));
      return `Removed ${removed.path}; branch ${removed.branch} is kept.`;
    }
  });

  host.tool({
    name: 'delegate_list',
    description: 'Lists the tasks this conversation delegated, with their status.',
    inputSchema: { type: 'object', properties: {} },
    async call(_args, context) {
      const tasks = host.read.children(context.conversationId).filter(isTask).map(child => ({
        conversationId: child.id, title: taskTitle(child), branch: taskData(child).worktree?.branch ?? null,
        agent: child.agent, model: child.model, status: taskStatus(child), lastTurn: lastStatus(child, host.read.latestTurn(child.id))
      }));
      return JSON.stringify(tasks, null, 2);
    }
  });
}
