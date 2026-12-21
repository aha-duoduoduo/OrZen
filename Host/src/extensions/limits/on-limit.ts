import { randomUUID } from 'node:crypto';
import { allModels, windowCoversModel, type AgentStatus, type UsageLimits } from '../../contracts/agents.ts';
import type { HostApi, ToolDefinition } from '../../contracts/extensions.ts';
import { optional } from '../../contracts/extensions.ts';
import type { Conversation, Turn } from '../../contracts/records.ts';
import type { LimitReads } from './reads.ts';

export interface LimitStep {
  do: 'switch' | 'reset' | 'credits';
  agent?: string;
  model?: string | null;
  effort?: string | null;
}

export interface LimitRule {
  steps: LimitStep[];
  primary: { agent: string; model: string | null; effort: string | null; permissionMode?: string | null; fast?: boolean };
  until: 'turn' | string | null;
  sincePosition: number;
  setAt: string;
  out?: { at: string; until: string | null };
}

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
        if (tried.includes(key) || !hasRoom(await limitsFor(host, conversation.id, step.agent!), step.model ?? null)) continue;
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
      if (tried.includes(key) || !ranOn(host, turn, conversation.agent)) continue;
      // The account of the session the turn ran into its limit on, whatever session came since.
      const session = { threadId: turn.threadId! };
      if (step.do === 'reset') {
        const limits = await host.limits(conversation.agent, { fresh: true, ...session }).catch(() => null);
        const reset = limits?.resets?.[0];
        if (!reset || await host.resetLimits(conversation.agent, reset.id, session).catch(() => 'noCredit') !== 'reset') continue;
        void reads.read(conversation.agent, { force: true });
        line(host, conversation.id, turn.id, `${now} 额度用完`, `用了一张${reset.label}接着做`);
      } else {
        const credits = (await host.limits(conversation.agent, session).catch(() => null))?.credits;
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

export async function onTurnEnded(host: HostApi, conversation: Conversation, turn: Turn): Promise<void> {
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
  if (!await recovered(host, conversation.id, rule)) return;
  const { out: _out, ...back } = rule;
  host.setConversationData(conversation.id, { rule: back });
  await host.setAgentSettings(conversation.id, primary);
  const agents = await host.agents();
  line(host, conversation.id, turn.id, `${runName(agents, primary.agent, primary.model)} 额度恢复`, '下一轮换回它');
}

export function ruleOf(conversation: Conversation): LimitRule | null {
  return (conversation.ext.limits as { rule?: LimitRule } | undefined)?.rule ?? null;
}

/// An agent's limits for a conversation: those of the account its session of that agent runs on, as
/// the conversation goes on with that session; this machine's choice where it has none.
function limitsFor(host: HostApi, conversationId: string, agent: string): Promise<UsageLimits | null> {
  return host.limits(agent, { fresh: true, conversationId }).catch(() => null);
}

async function recovered(host: HostApi, conversationId: string, rule: LimitRule): Promise<boolean> {
  const out = rule.out;
  if (out?.until && Date.parse(out.until) > Date.now()) return false;
  const read = await limitsFor(host, conversationId, rule.primary.agent);
  const limits = read && (!out || Date.parse(read.checkedAt) > Date.parse(out.at)) ? read : null;
  if (limits?.windows.length) return hasRoom(limits, rule.primary.model);
  if (limits?.balances?.length) return limits.balances.some(balance => balance.remaining === null || balance.remaining > 0);
  return Boolean(out?.until);
}

/// Whether the turn ran into its limit on the agent the conversation has now, in a session of it:
/// a reset or credits are spent on that session's account, and cannot be had back.
function ranOn(host: HostApi, turn: Turn, agent: string): boolean {
  const thread = turn.threadId ? host.read.thread(turn.threadId) : null;
  return turn.agent === agent && thread?.agent === agent;
}

function hasRoom(limits: UsageLimits | null, model: string | null): boolean {
  return !(limits?.windows ?? []).some(window => window.usedPercent >= 100 && windowCoversModel(window, model));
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

function line(host: HostApi, conversationId: string, turnId: string | null, title: string, text: string): void {
  const turn = turnId ?? (host.read.runningTurn(conversationId) ?? host.read.latestTurn(conversationId))?.id ?? null;
  host.putItem({ conversationId, key: `rule:${randomUUID()}`, kind: 'x.limits.rule', status: 'completed', turnId: turn, data: { display: { title, text } } });
}
