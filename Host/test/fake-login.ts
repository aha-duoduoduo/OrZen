// The login extension as it is, over a stand-in agent whose sign-in ends in two days and is made
// again by the code `good` from another device; for the apps' tests (scripts/ios-test-host.sh,
// ORZEN_TEST_LOGIN). Loaded as a local extension of the test Host's.
import type { AgentLogin, LoginFlow } from '../src/contracts/agents.ts';
import type { Extension, HostApi } from '../src/contracts/extensions.ts';
import { login } from '../src/extensions/login/index.ts';

const AGENT = { id: 'claude-code', name: 'Claude Code' };

export default function fakeLogin(): Extension {
  const real = login({ firstCheckMs: 500 });
  let expiresAt = new Date(Date.now() + 2 * 24 * 60 * 60_000 + 60_000).toISOString();
  const flow = (): LoginFlow => {
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    return {
      url: 'https://example.com/oauth/authorize', localUrl: null, done,
      answer: async code => {
        if (code.trim() !== 'good') throw new Error('授权码不对');
        expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString();
        finish();
      },
      cancel: () => undefined
    };
  };
  return {
    ...real,
    name: 'fake-login',
    setup(host: HostApi) {
      return real.setup(new Proxy(host, {
        get(target, key, receiver) {
          if (key === 'agents') return async () => [{ ...(await target.agents())[0]!, ...AGENT }];
          if (key === 'login') return async (): Promise<AgentLogin> => ({ signedIn: true, account: 'me@example.com', expiresAt });
          if (key === 'startLogin') return async () => flow();
          return Reflect.get(target, key, receiver);
        }
      }));
    }
  };
}
