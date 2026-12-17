import type { AgentDriver, AgentStatus } from '../contracts/agents.ts';
import { HostError } from '../contracts/errors.ts';

const LOOK_AGAIN_MS = 30_000;

export function lateAgent(id: string, name: string, find: () => Promise<AgentDriver | null>, now: () => number = Date.now): AgentDriver {
  let found: AgentDriver | null = null;
  let looked = -Infinity;
  let looking: Promise<AgentDriver | null> | null = null;
  const look = (): Promise<AgentDriver | null> => {
    if (found || now() - looked < LOOK_AGAIN_MS) return Promise.resolve(found);
    looking ??= find().catch(() => null).then(driver => {
      found = driver;
      looked = now();
      return driver;
    }).finally(() => { looking = null; });
    return looking;
  };
  const missing: AgentDriver = {
    id,
    name,
    capabilities: {},
    status: async (): Promise<AgentStatus> => (await look())?.status() ?? {
      id, name, available: false, reason: `这台主机没有安装 ${name}`, version: null,
      models: [], permissionModes: [], capabilities: {}, commands: []
    },
    open: async (options, listener) => {
      const driver = await look();
      if (!driver) throw new HostError('unsupported', `这台主机没有安装 ${name}`);
      return driver.open(options, listener);
    }
  };
  return new Proxy(missing, {
    get(target, key) {
      const source = found ?? target;
      const value = Reflect.get(source, key, source);
      return typeof value === 'function' ? value.bind(source) : value;
    }
  });
}
