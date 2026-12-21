import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { deepSeekFlavor, lentOff } from '../src/agents/acp/deepseek.ts';
import { temporaryDirectory } from './helpers.ts';

// Entries of `dsh --profile acp --dump-config`, 0.3.0-rc.4 (2026-12-18); the MCP server's command made up.
const TREE = `- id: tool-bash
  name: '@deepseek-ai/dsh-tool-bash'
  disabled: !!js process.platform === 'win32'
- id: tool-pwsh
  name: '@deepseek-ai/dsh-tool-pwsh'
  disabled: !!js process.platform !== 'win32'
- id: tool-fs
  name: '@deepseek-ai/dsh-tool-fs'
- id: agent-instructions
  name: '@deepseek-ai/dsh-agent-instructions'
  config:
    maxBytes: 65536
- id: tool-registry-native
  name: '@deepseek-ai/dsh-tool-registry-native'
- id: tool-web
  name: '@deepseek-ai/dsh-tool-web'
  config:
    fetch: true
    searchTimeoutMs: 60000
- id: mcp-mine
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: mine
    transport: stdio
    command: /usr/local/bin/mine
    args:
      - mcp
`;

test('lent, DeepSeek Harness turns off its own tools, rules and MCP servers by their ids in its profile, and asks before the machine tools that change something', async () => {
  const directory = temporaryDirectory();
  try {
    const dsh = join(directory.path, 'dsh');
    writeFileSync(join(directory.path, 'tree.yml'), TREE);
    writeFileSync(dsh, `#!/bin/sh\n[ "$3" = "--dump-config" ] && exec cat "${join(directory.path, 'tree.yml')}"\nexit 1\n`);
    chmodSync(dsh, 0o755);
    const launched = await deepSeekFlavor.remote!.launch({ servers: ['machine'], folder: directory.path, command: dsh, args: ['--profile', 'acp'], environment: {} });
    assert.deepEqual(launched.args, ['--patch', join(directory.path, '.orzen-remote.yml')]);
    const patch = launched.files!['.orzen-remote.yml']!;
    const off = [...patch.matchAll(/^- id: (\S+)\n {2}disabled: true$/gm)].map(match => match[1]);
    assert.deepEqual(off, ['tool-bash', 'tool-pwsh', 'tool-fs', 'agent-instructions', 'mcp-mine'], '工具注册和网页留着');
    assert.match(patch, /- insert:\n {4}- id: orzen-remote-approval\n {6}name: \.\/\.orzen-remote-approval\.mjs/);
    assert.match(launched.files!['.orzen-remote-approval.mjs']!, /mcp__machine__Bash.*mcp__machine__Write.*mcp__machine__Edit/);
  } finally {
    directory.remove();
  }
});

test('lent, DeepSeek Harness also turns off plugins added on this machine, reads its profile in any quoting, and is not lent when its tools cannot be found to turn off', () => {
  const quoted = TREE.replaceAll(/name: '([^']+)'/g, 'name: "$1"') + `- id: their-tools\n  name: 'dsh-plugin-local-tools'\n`;
  assert.deepEqual(lentOff(quoted), ['tool-bash', 'tool-pwsh', 'tool-fs', 'agent-instructions', 'mcp-mine', 'their-tools']);
  assert.throws(() => lentOff(TREE.replace("name: '@deepseek-ai/dsh-tool-bash'", "name: '@deepseek-ai/dsh-shell'")), /dsh-tool-bash/);
});
