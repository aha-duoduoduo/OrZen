import type { AgentDriver, AgentStatus } from '../contracts/agents.ts';
import { HostError } from '../contracts/errors.ts';

/// How long a missing program is taken as missing: the apps ask every 30 seconds while one of a
/// machine's agents is not available.
const LOOK_AGAIN_MS = 30_000;

/// An agent listed whether its program is installed or not. Until it is, the agent says it is not
/// installed; from the first time `find` finds the program it is the driver `find` made, so a
/// program the user installs while the Host runs shows up without a restart.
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
  // Whatever is asked of it goes to the driver once there is one, so what it has (its history,
  // limits, program) is there as soon as it is found, and not before.
  return new Proxy(missing, {
    get(target, key) {
      const source = found ?? target;
      const value = Reflect.get(source, key, source);
      return typeof value === 'function' ? value.bind(source) : value;
    }
  });
}
