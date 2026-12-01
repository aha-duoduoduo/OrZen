import type { Extension } from '../../contracts/extensions.ts';
import { HostError } from '../../contracts/errors.ts';
import { AgentUpdater } from './updaters.ts';

/// Which version of each agent this machine has and the newest there is, and bringing one up to date.
/// Each adapter says how for its program; one run by another machine, as a remote Claude Code is, has
/// none here. Each Host only knows its own; an app shows them together.
export function agentUpdates(): Extension {
  return {
    name: 'agent-updates',
    description: '检查这台主机上各 Agent 的版本并更新',
    setup(host) {
      const updaters = host.agentPrograms().map(agent => new AgentUpdater(agent, { log: host.log, updated: () => host.agentUpdated(agent.id) }));

      host.method('status', async () => ({ agents: await Promise.all(updaters.map(updater => updater.status())) }));

      /// Starts it and returns; `status` says how it goes.
      host.method('install', params => {
        const updater = updaters.find(entry => entry.id === params.agent);
        if (!updater) throw new HostError('not_found', '这台主机管不了这个 Agent');
        updater.start(typeof params.version === 'string' && /^\d+\.\d+\.\d+/.test(params.version) ? params.version : undefined);
        return null;
      });
    }
  };
}

export default agentUpdates;
