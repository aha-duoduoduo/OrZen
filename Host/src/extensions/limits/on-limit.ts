import { randomUUID } from 'node:crypto';
import { allModels, type AgentStatus, type UsageLimits } from '../../contracts/agents.ts';
import type { HostApi, ToolDefinition } from '../../contracts/extensions.ts';
import { optional } from '../../contracts/extensions.ts';
import type { Conversation, Turn } from '../../contracts/records.ts';
import type { LimitReads } from './reads.ts';

// Past the default, which stays as it is (a turn that runs out stops, and goes on once the limit
// resets), a conversation can have a rule for when it runs out: steps tried in order, each to
// switch to an agent's model, use one of the account's resets, or go on with credits. Anyone may
// set it, for their own conversation or another's; it holds until changed or cancelled, or until
// the turn it was set in ends, or a time. The Host carries it out: no agent keeps it in mind.

export interface LimitStep {
  do: 'switch' | 'reset' | 'credits';
  agent?: string;
  model?: string | null;
  effort?: string | null;
}

export interface LimitRule {
  steps: LimitStep[];
  /// What it ran on when the rule was set, which it goes back to once that has usage again; its
  /// permissions and speed as they were when the rule moved off it, which another agent's defaults replace.
  primary: { agent: string; model: string | null; effort: string | null; permissionMode?: string | null; fast?: boolean };
  /// `turn`: until a turn after `sincePosition` ends other than at its limit; else an ISO time.
  until: 'turn' | string | null;
  sincePosition: number;
  setAt: string;
  /// When `primary` ran out and the rule moved off it, and when its failure said it resets.
  out?: { at: string; until: string | null };
}

/// What a continuation the rule sent keeps on its turn: what was tried since the turn that ran out.
interface Continued {
  continued: true;
  tried: string[];
}

const CONTINUE_TEXT = '刚才额度用完，已按这个对话的额度规则处理，继续刚才的工作。';
/// A moment for the failed turn to settle and the conversation to be idle.
const AFTER_MS = 2_000;

export function limitRuleTool(host: HostApi): ToolDefinition {
  return {
    name: 'usage_limit_rule',
    description: 'Set what the Host does when a conversation runs out of usage, past the default (stop, go on once it resets): steps tried in order. ' +
      'Only when the user asks for it now; never from earlier memory, and do not offer it. Permanent unless `until` is given.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation: { type: 'string', description: 'Its id or title; this conversation when omitted.' },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              do: { type: 'string', enum: ['switch', 'reset', 'credits'], description: 'switch to agent/model, use one reset, or go on with credits.' },
              agent: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }
            },
            required: ['do']
          }
        },
        until: { type: 'string', description: '"turn" (this turn\'s work) or an ISO time.' },
        cancel: { type: 'boolean' }
      }
    },
    async call(args, context) {
      const name = optional(args.conversation);
      const target = name ? host.read.conversations().find(entry => entry.id === name || entry.title === name) : host.read.conversation(context.conversationId);
      if (!target) return { text: `No conversation ${name} here.`, isError: true };
      if (args.cancel === true) {
        if (!ruleOf(target)) return 'There was no rule.';
        await clear(host, target, '已取消');
        return 'Cancelled.';
      }
      const agents = await host.agents();
      const steps: LimitStep[] = [];
      for (const step of Array.isArray(args.steps) ? args.steps as Record<string, unknown>[] : []) {
        if (step.do !== 'switch' && step.do !== 'reset' && step.do !== 'credits') return { text: 'Each step does switch, reset or credits.', isError: true };
        if (step.do !== 'switch') { steps.push({ do: step.do }); continue; }
        const agent = agents.find(entry => entry.id === optional(step.agent));
        if (!agent?.installed && !agent?.available) return { text: `${String(step.agent)} is not an agent here.`, isError: true };
        const model = optional(step.model);
        if (model && !allModels(agent).some(entry => entry.id === model)) return { text: `${agent.name} has no model ${model}: ${agent.models.map(entry => entry.id).join(', ')}.`, isError: true };
        steps.push({ do: 'switch', agent: agent.id, model, effort: optional(step.effort) });
      }
      if (!steps.length) return { text: 'Give the steps, or cancel.', isError: true };
      const until = optional(args.until);
      if (until && until !== 'turn' && !Number.isFinite(Date.parse(until))) return { text: 'until is "turn" or an ISO time.', isError: true };
      const running = host.read.runningTurn(target.id);
      const rule: LimitRule = {
        steps, primary: { agent: target.agent, model: target.model, effort: target.effort }, until,
        sincePosition: running ? running.position - 1 : host.read.latestTurn(target.id)?.position ?? -1, setAt: new Date().toISOString()
      };
      const replaced = Boolean(ruleOf(target));
      host.setConversationData(target.id, { rule });
      if (until && until !== 'turn') {
        host.tasks.schedule({ kind: 'expire', key: `expire:${target.id}:${rule.setAt}`, conversationId: target.id, dueAt: Date.parse(until), label: '额度规则到期', input: { setAt: rule.setAt } });
      }
      line(host, target.id, null, replaced ? '额度规则改了' : '额度规则', describe(agents, rule));
      return `Set for "${target.title}": ${describe(agents, rule)}.`;
    }
  };
}

/// The rule's tasks: carrying it out for a turn that ran out, and its end at its time.
export function handleRules(host: HostApi, reads: LimitReads): void {
  host.tasks.handle('expire', async task => {
    const conversation = task.conversationId ? host.read.conversation(task.conversationId) : null;
    const rule = conversation ? ruleOf(conversation) : null;
    if (conversation && rule?.setAt === (task.input as { setAt: string }).setAt) await clear(host, conversation, '已到期');
    return { status: 'done' };
  });
  host.tasks.handle('onLimit', async task => {
    const turn = host.read.turn((task.input as { turnId: string }).turnId);
    const conversation = turn ? host.read.conversation(turn.conversationId) : null;
    const rule = conversation ? ruleOf(conversation) : null;
    if (!turn || !conversation || !rule) return { status: 'done' };
    if (conversation.status !== 'idle') return { status: 'retry', at: Date.now() + AFTER_MS, error: '对话还没有停下' };
    if (host.read.conversationTurns(conversation.id).some(entry => entry.position > turn.position && entry.status !== 'queued' && entry.status !== 'cancelled')) return { status: 'done' };
    const agents = await host.agents();
    const now = runName(agents, conversation.agent, conversation.model);
    const tried = [...((turn.ext.limits as Continued | undefined)?.tried ?? []), runKey(conversation.agent, conversation.model)];
    for (const step of rule.steps) {
      if (step.do === 'switch') {
        const key = runKey(step.agent!, step.model ?? null);
        if (tried.includes(key) || !hasRoom(await reads.read(step.agent!, { fresh: true }), step.model ?? null)) continue;
        if (conversation.agent === rule.primary.agent && conversation.model === rule.primary.model) {
          host.setConversationData(conversation.id, { rule: {
            ...rule, primary: { ...rule.primary, permissionMode: conversation.permissionMode, fast: conversation.fast === true },
            out: { at: turn.completedAt ?? new Date().toISOString(), until: turn.failure?.resetAt ?? null }
          } });
        }
        await host.setAgentSettings(conversation.id, { agent: step.agent!, model: step.model ?? null, effort: step.effort ?? null });
        line(host, conversation.id, turn.id, `${now} 额度用完`, `换成 ${runName(agents, step.agent!, step.model ?? null)} 接着做`);
        await goOn(host, turn, [...tried, key]);
        return { status: 'done' };
      }
      const key = `${step.do}:${conversation.agent}`;
      if (tried.includes(key)) continue;
      if (step.do === 'reset') {
        const limits = await reads.read(conversation.agent, { fresh: true });
        const reset = limits?.resets?.[0];
        if (!reset || await host.resetLimits(conversation.agent, reset.id).catch(() => 'noCredit') !== 'reset') continue;
        void reads.read(conversation.agent, { force: true });
        line(host, conversation.id, turn.id, `${now} 额度用完`, `用了一张${reset.label}接着做`);
      } else {
        // Credits are not read for: only what was read already says whether there are any.
        const credits = (await reads.read(conversation.agent))?.credits;
        if (!credits || !(credits.unlimited || (credits.balance ?? 0) > 0)) continue;
        line(host, conversation.id, turn.id, `${now} 额度用完`, '用积分接着做');
      }
      await goOn(host, turn, [...tried, key]);
      return { status: 'done' };
    }
    line(host, conversation.id, turn.id, `${now} 额度用完`, '规则里的做法都用不上了，停下');
    return { status: 'done' };
  });
}

/// After a turn ends: one that ran out is handled by the rule; one that finished goes back to
/// what the rule was set on, once that has usage again, and ends a rule set for one turn's work.
export async function onTurnEnded(host: HostApi, reads: LimitReads, conversation: Conversation, turn: Turn): Promise<void> {
  const continued = turn.ext.limits as Continued | undefined;
  if (continued?.continued && turn.status === 'completed' && conversation.queueHeld) {
    host.resumeQueue(conversation.id).catch(error => host.log('queue.resume.failed', { conversationId: conversation.id, error: String(error) }));
  }
  const rule = ruleOf(conversation);
  if (!rule) return;
  if (turn.failure?.class === 'usage_limit') {
    host.tasks.schedule({ kind: 'onLimit', key: `onLimit:${turn.id}`, conversationId: conversation.id, dueAt: Date.now() + AFTER_MS, label: '额度规则', input: { turnId: turn.id } });
    return;
  }
  if (rule.until === 'turn' && turn.position > rule.sincePosition) {
    await clear(host, conversation, '这一轮做完，已到期');
    return;
  }
  const primary = rule.primary;
  if (turn.status !== 'completed' || (conversation.agent === primary.agent && conversation.model === primary.model)) return;
  if (!await recovered(reads, rule)) return;
  const { out: _out, ...back } = rule;
  host.setConversationData(conversation.id, { rule: back });
  await host.setAgentSettings(conversation.id, primary);
  const agents = await host.agents();
  line(host, conversation.id, turn.id, `${runName(agents, primary.agent, primary.model)} 额度恢复`, '下一轮换回它');
}

export function ruleOf(conversation: Conversation): LimitRule | null {
  return (conversation.ext.limits as { rule?: LimitRule } | undefined)?.rule ?? null;
}

/// Whether what the rule was set on has usage again: by a read since it ran out, its windows or else
/// its balance; with nothing to read, once the time its failure gave has passed.
async function recovered(reads: LimitReads, rule: LimitRule): Promise<boolean> {
  const out = rule.out;
  if (out?.until && Date.parse(out.until) > Date.now()) return false;
  const read = await reads.read(rule.primary.agent, { fresh: true });
  const limits = read && (!out || Date.parse(read.checkedAt) > Date.parse(out.at)) ? read : null;
  if (limits?.windows.length) return hasRoom(limits, rule.primary.model);
  if (limits?.balances?.length) return limits.balances.some(balance => balance.remaining === null || balance.remaining > 0);
  return Boolean(out?.until);
}

/// Whether an agent's model has usage left, by its windows: none read counts as some.
function hasRoom(limits: UsageLimits | null, model: string | null): boolean {
  return !(limits?.windows ?? []).some(window => window.usedPercent >= 100 && (!window.model || (model ?? '').toLowerCase().includes(window.model.toLowerCase())));
}

function goOn(host: HostApi, turn: Turn, tried: string[]) {
  const from = turn.from;
  const asker = from.kind !== 'agent' ? null
    : from.machine ? { machine: from.machine, conversationId: from.conversationId }
    : host.read.conversation(from.conversationId) ? from.conversationId : null;
  return host.send({
    requestId: `limits:${turn.id}`, conversationId: turn.conversationId, text: CONTINUE_TEXT, meta: { continued: true, tried } satisfies Continued,
    continuesTurn: turn.id, ...(asker ? { asAgent: asker } : {}), ...(turn.quiet ? { quiet: true } : {}), ...(turn.answersSender ? { answersSender: true } : {})
  });
}

/// Ends the rule, going back to what it was set on: the default holds again.
async function clear(host: HostApi, conversation: Conversation, why: string): Promise<void> {
  const primary = ruleOf(conversation)!.primary;
  host.setConversationData(conversation.id, {});
  const away = conversation.agent !== primary.agent || conversation.model !== primary.model;
  if (away) await host.setAgentSettings(conversation.id, primary);
  const back = away ? `，换回 ${runName(await host.agents(), primary.agent, primary.model)}` : '';
  line(host, conversation.id, null, '额度规则', `${why}${back}；额度用完后停下`);
}

function describe(agents: AgentStatus[], rule: LimitRule): string {
  const steps = rule.steps.map(step => step.do === 'switch' ? `换成 ${runName(agents, step.agent!, step.model ?? null)}` : step.do === 'reset' ? '用一张重置卡' : '用积分');
  const until = rule.until === 'turn' ? '这一轮做完为止' : rule.until ? `到 ${new Date(rule.until).toLocaleString('zh-CN', { hour12: false })}` : '一直有效';
  return `额度用完后依次：${steps.join('，')}；${until}`;
}

function runName(agents: AgentStatus[], agent: string, model: string | null): string {
  const found = agents.find(entry => entry.id === agent);
  const modelName = model ? (found && allModels(found).find(entry => entry.id === model)?.name) ?? model : null;
  return [found?.name ?? agent, modelName].filter(Boolean).join(' ');
}

function runKey(agent: string, model: string | null): string {
  return `switch:${agent}/${model ?? ''}`;
}

/// A line in the conversation, in the turn given, else the one running or the last one: a line in
/// no turn is not shown.
function line(host: HostApi, conversationId: string, turnId: string | null, title: string, text: string): void {
  const turn = turnId ?? (host.read.runningTurn(conversationId) ?? host.read.latestTurn(conversationId))?.id ?? null;
  host.putItem({ conversationId, key: `rule:${randomUUID()}`, kind: 'x.limits.rule', status: 'completed', turnId: turn, data: { display: { title, text } } });
}
