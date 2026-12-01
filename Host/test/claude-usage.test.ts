import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { recordedUsage } from '../src/agents/claude/transcript.ts';
import { temporaryDirectory } from './helpers.ts';

test('a session is counted from the usage Claude Code recorded when it last exited', async () => {
  const folder = temporaryDirectory();
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = folder.path;
  try {
    mkdirSync(join(folder.path, 'projects', 'p'), { recursive: true });
    const usage = (input: number) => ({ 'claude-haiku-5-5': { inputTokens: input, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, costUSD: 0.01 } });
    writeFileSync(join(folder.path, 'projects', 'p', 's1.jsonl'), [
      JSON.stringify({ type: 'user', message: { content: '你好' } }),
      JSON.stringify({ type: 'cost-state', modelUsage: usage(10) }),
      JSON.stringify({ type: 'user', message: { content: '续接后又说了一句' } }),
      JSON.stringify({ type: 'cost-state', modelUsage: usage(25) }),
      ''
    ].join('\n'));
    writeFileSync(join(folder.path, 'projects', 'p', 's2.jsonl'), `${JSON.stringify({ type: 'user', message: { content: '还没退出过' } })}\n`);
    assert.deepEqual(await recordedUsage(folder.path, 's1'), usage(25), '取最后一次退出时的');
    assert.equal(await recordedUsage(folder.path, 's2'), null);
    assert.equal(await recordedUsage(folder.path, 'missing'), null);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
    folder.remove();
  }
});
