import type { UsageLimits } from '../../contracts/agents.ts';
import type { Extension } from '../../contracts/extensions.ts';
import { errorText, HostError } from '../../contracts/errors.ts';

/// Asking an agent for its limits starts a process or a request; a minute-old answer is fresh
/// enough for a glance.
const FRESH_MS = 60_000;

/// Each agent's account limits (usage windows, how full they are, when they reset, extra usage,
/// credits and the resets it was given), for the agents whose adapters can read them:
/// `limits.get({agent?, refresh?})`; `limits.queryResets({agent})` asks for the resets of an agent
/// that gives them as last asked; `limits.reset({agent, reset})` uses one of the resets and
/// answers with what it did and the limits read again.
export function limits(): Extension {
  return {
    name: 'limits',
    setup(host) {
      const cache = new Map<string, { at: number; value: UsageLimits | null }>();
      /// One reset at a time for each agent: two at once would spend two.
      const resetting = new Set<string>();
      const read = async (agent: string, refresh: boolean) => {
        const cached = cache.get(agent);
        if (cached && !refresh && Date.now() - cached.at < FRESH_MS) return cached.value;
        try {
          const value = await host.limits(agent);
          cache.set(agent, { at: Date.now(), value });
          return value;
        } catch (error) {
          // A read that fails (a busy machine, a slow start) keeps the last answer, which says
          // when it was checked, and the next request tries again.
          host.log('read.failed', { agent, error: errorText(error) });
          return cached?.value ?? null;
        }
      };
      host.method('get', async params => {
        const refresh = params.refresh === true;
        const agents = typeof params.agent === 'string' ? [params.agent] : (await host.agents()).filter(agent => agent.available).map(agent => agent.id);
        const results = await Promise.all(agents.map(async agent => ({ agent, limits: await read(agent, refresh) })));
        return { agents: results.filter(result => result.limits) };
      });
      /// Asks for an agent's resets now (Claude's, asked only then), and answers with its limits.
      host.method('queryResets', async params => {
        const agent = typeof params.agent === 'string' ? params.agent : '';
        if (!agent) throw new HostError('invalid', '缺少 Agent');
        await host.queryResets(agent);
        return { limits: await read(agent, true) };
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
          return { outcome, limits: await read(agent, true) };
        } finally {
          resetting.delete(agent);
        }
      });
    }
  };
}

export default limits;
