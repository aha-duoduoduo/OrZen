import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentLogin, LoginFlow } from '../src/contracts/agents.ts';
import { login } from '../src/extensions/login/index.ts';
import { FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

/// An agent whose sign-in ends in two days, made again by the code `good` from another device.
class ExpiringDriver extends FakeDriver {
  expiresAt = new Date(Date.now() + 2 * 24 * 60 * 60_000 + 60_000).toISOString();

  async login(): Promise<AgentLogin> {
    return { signedIn: true, account: 'me@example.com', expiresAt: this.expiresAt };
  }

  async startLogin(): Promise<LoginFlow> {
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    return {
      url: 'https://example.com/login', localUrl: 'http://localhost:1/login', done,
      answer: async code => {
        if (code !== 'good') throw new Error('授权码不对');
        this.expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString();
        finish();
      },
      cancel: () => undefined
    };
  }
}

test('a sign-in about to end is the machine\'s own request, signed in again from it, written into no conversation', async () => {
  const directory = temporaryDirectory();
  const driver = new ExpiringDriver();
  const host = await testHost(directory.path, [driver], [login({ firstCheckMs: 10 })]);
  try {
    const reminder = await waitFor(() => host.service.machineRequests()[0]);
    assert.equal(reminder.data.request === 'permission' && reminder.data.title, 'Fake fake 的登录 2 天后到期');
    assert.deepEqual(reminder.data.request === 'permission' && reminder.data.choices?.map(choice => choice.id), ['login', 'later']);
    host.service.respond(reminder.id, { choice: 'login' }, { kind: 'user' });
    // The code from another device: a wrong one is asked for again, with why.
    const code = await waitFor(() => host.service.machineRequests().find(request => request.data.request === 'question'));
    assert.equal(code.data.request === 'question' && code.data.questions[0]!.placeholder, '贴授权码');
    host.service.respond(code.id, { answers: { code: ['bad'] } }, { kind: 'user' });
    const again = await waitFor(() => host.service.machineRequests().find(request => request.id !== code.id));
    assert.match(again.data.request === 'question' ? again.data.questions[0]!.question : '', /^授权码不对。/);
    host.service.respond(again.id, { answers: { code: ['good'] } }, { kind: 'user' });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(host.service.machineRequests(), []);
    assert.deepEqual(host.store.conversations(), []);
  } finally {
    await host.close();
    directory.remove();
  }
});
