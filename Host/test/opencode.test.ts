import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openCodeFlavor } from '../src/agents/acp/opencode.ts';

test('lent, OpenCode denies every tool but the question, the web, Code Mode and the given MCP servers, also with the conversation\'s instructions', async () => {
  const { env = {} } = await openCodeFlavor.remote!.launch({ servers: ['machine', 'orzen'], folder: '/lent', command: 'opencode', args: ['acp'], environment: {} });
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, '1', '不读出借主机上那个文件夹的配置和规则');
  const launched = openCodeFlavor.launchInstructions!.launch('/data/instructions.md', env);
  const config = JSON.parse(launched.env!.OPENCODE_CONFIG_CONTENT!) as { permission: Record<string, string>; agent: Record<'build' | 'plan', { permission: Record<string, string> }>; instructions: string[] };
  assert.deepEqual(config.instructions, ['/data/instructions.md']);
  const lent = { '*': 'deny', question: 'allow', webfetch: 'allow', websearch: 'allow', execute: 'allow', search: 'allow', 'machine_*': 'allow', 'orzen_*': 'allow' };
  assert.deepEqual(config.permission, lent);
  // Its user's own rules for a mode come after the top-level ones, and the last that fits decides (2.6.4).
  assert.deepEqual(config.agent.build.permission, lent);
  assert.deepEqual(config.agent.plan.permission, { ...lent, machine_Write: 'deny', machine_Edit: 'deny', machine_Bash: 'ask' });
});

test('lent with no MCP server, as for a title, OpenCode has no Code Mode either, which could call nothing else', async () => {
  const { env = {} } = await openCodeFlavor.remote!.launch({ servers: [], folder: '/lent', command: 'opencode', args: ['acp'], environment: {} });
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!) as { permission: Record<string, string> };
  assert.deepEqual(config.permission, { '*': 'deny', question: 'allow', webfetch: 'allow', websearch: 'allow' });
});
