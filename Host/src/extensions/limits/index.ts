import type { UsageLimits } from '../../contracts/agents.ts';
import type { Extension } from '../../contracts/extensions.ts';
import { optional } from '../../contracts/extensions.ts';
import { HostError } from '../../contracts/errors.ts';
import { handleRules, limitRuleTool, onTurnEnded, ruleOf } from './on-limit.ts';
import { LimitReads } from './reads.ts';

/// Each agent's account limits (usage windows, how full they are, when they reset, extra usage,
/// credits, balances and the resets it was given), for the agents whose adapters can read them:
/// `limits.get({agent?, refresh?})`; `limits.queryResets({agent})` asks for the resets of an agent
/// that gives them as last asked; `limits.reset({agent, reset})` uses one of the resets and
/// answers with what it did and the limits read again. Agents read them with `usage_limits`, and
/// set a conversation's rule for when it runs out with `usage_limit_rule` (`on-limit.ts`).
export function limits({ now = Date.now }: { now?: () => number } = {}): Extension {
  return {
    name: 'limits',
    setup(host) {
      const reads = new LimitReads(host, now);
      /// One reset at a time for each agent: two at once would spend two.
      const resetting = new Set<string>();
      const available = async () => (await host.agents()).filter(agent => agent.available).map(agent => agent.id);
      const readAll = async (agents: string[], fresh: boolean) =>
        (await Promise.all(agents.map(async agent => ({ agent, limits: await reads.read(agent, { fresh }) })))).filter(result => result.limits);

      host.method('get', async params => {
        const agents = typeof params.agent === 'string' ? [params.agent] : await available();
        return { agents: await readAll(agents, params.refresh === true) };
      });
      /// Asks for an agent's resets now (Claude's, asked only then), and answers with its limits.
      host.method('queryResets', async params => {
        const agent = typeof params.agent === 'string' ? params.agent : '';
        if (!agent) throw new HostError('invalid', '缺少 Agent');
        await host.queryResets(agent);
        return { limits: await reads.read(agent, { force: true }) };
      });
      host.method('reset', async params => {
        const agent = typeof params.agent === 'string' ? params.agent : '';
        const reset = typeof params.reset === 'string' ? params.reset : '';
        if (!agent || !reset) throw new HostError('invalid', '缺少 Agent 或重置');
        if (resetting.has(agent)) throw new HostError('busy', '正在使用重置');
        resetting.add(agent);
        try {
          const outcome = await host.resetLimits(agent, reset);
          host.log('reset', { agent, reset, outcome });
          return { outcome, limits: await reads.read(agent, { force: true }) };
        } finally {
          resetting.delete(agent);
        }
      });

      host.tool({
        name: 'usage_limits',
        description: 'Live account limits of the agents here: each window\'s use and reset time, credits, balances, extra usage, resets; and this conversation\'s rule for running out.',
        inputSchema: { type: 'object', properties: { agent: { type: 'string', description: 'One agent id; all when omitted.' } } },
        async call(args, context) {
          const agent = optional(args.agent);
          const found = await readAll(agent ? [agent] : await available(), true);
          const conversation = host.read.conversation(context.conversationId);
          const rule = conversation ? ruleOf(conversation) : null;
          return JSON.stringify({
            limits: found.map(entry => brief(entry.agent, entry.limits!)),
            whenUsedUp: rule ? { steps: rule.steps, until: rule.until ?? 'changed or cancelled' } : 'stop, go on once it resets'
          });
        }
      });
      host.tool(limitRuleTool(host));
      handleRules(host, reads);
      host.on('turnEnded', (conversation, turn) => {
        onTurnEnded(host, reads, conversation, turn).catch(error => host.log('rule.failed', { conversationId: conversation.id, error: String(error) }));
      });
    }
  };
}

/// What an agent needs of the limits, without what only the apps use.
function brief(agent: string, limits: UsageLimits) {
  return {
    agent, plan: limits.plan, checkedAt: limits.checkedAt,
    windows: limits.windows.map(window => ({ id: window.id, label: window.label, usedPercent: window.usedPercent, resetsAt: window.resetsAt, ...(window.checkedAt ? { checkedAt: window.checkedAt } : {}) })),
    ...(limits.credits ? { credits: limits.credits } : {}),
    ...(limits.extraUsage ? { extraUsage: limits.extraUsage } : {}),
    ...(limits.balances?.length ? { balances: limits.balances.map(({ label, used, remaining, unit }) => ({ label, used, remaining, unit })) } : {}),
    ...(limits.resets?.length ? { resets: limits.resets.map(({ id, label, count, expiresAt }) => ({ id, label, count, expiresAt })) } : {})
  };
}

export default limits;
