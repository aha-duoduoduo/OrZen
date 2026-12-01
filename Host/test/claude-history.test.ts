import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { claudeTurns } from '../src/agents/claude/history.ts';
import { recordedCwd, sessionRecord } from '../src/agents/claude/transcript.ts';

test('a session record reads whole across compactions, with what the user sent while Claude worked', async () => {
  const home = await mkdtemp(join(tmpdir(), 'orzen-claude-record-'));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  try {
    const user = (uuid: string, parentUuid: string | null, content: unknown, extra: object = {}) =>
      ({ type: 'user', uuid, parentUuid, sessionId: 's1', cwd: '/work', timestamp: `2026-10-01T00:00:0${uuid.length % 10}Z`, message: { role: 'user', content }, ...extra });
    const answer = (uuid: string, parentUuid: string, text: string) =>
      ({ type: 'assistant', uuid, parentUuid, sessionId: 's1', timestamp: '2026-10-01T00:01:00Z', message: { model: 'claude-x', content: [{ type: 'text', text }] } });
    const lines = [
      { type: 'file-history-snapshot', snapshot: {} },
      user('u1', null, '第一个问题', { origin: { kind: 'human' } }),
      // A subagent that goes to the background, and reports during the next turn.
      { type: 'assistant', uuid: 'g1', parentUuid: 'u1', sessionId: 's1', timestamp: '2026-10-01T00:00:30Z', message: { id: 'm-g1', content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Agent', input: { description: '后台调查', prompt: '查一下' } }] } },
      user('g2', 'g1', [{ type: 'tool_result', tool_use_id: 'toolu_bg', content: [{ type: 'text', text: 'Async agent launched successfully.\nagentId: abc' }] }]),
      answer('a1', 'g2', '第一个回答'),
      // An older compaction names the entry before it.
      { type: 'system', subtype: 'compact_boundary', uuid: 'b1', parentUuid: null, logicalParentUuid: 'a1', compactMetadata: { trigger: 'auto' } },
      user('sum1', 'b1', '前面的摘要', { isCompactSummary: true }),
      user('u2', 'sum1', [{ type: 'text', text: '第二个问题' }]),
      { type: 'attachment', uuid: 'q1', parentUuid: 'u2', attachment: { type: 'queued_command', prompt: '顺便看看测试', commandMode: 'prompt', origin: { kind: 'human' } } },
      { type: 'attachment', uuid: 'q2', parentUuid: 'q1', attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: '<task-notification>\n<task-id>abc</task-id>\n<tool-use-id>toolu_bg</tool-use-id>\n<output-file>/tmp/abc.output</output-file>\n<status>completed</status>\n<summary>Agent "后台调查" completed</summary>\n<result>一切正常</result>\n<usage><subagent_tokens>1200</subagent_tokens><tool_uses>3</tool_uses><duration_ms>4500</duration_ms></usage>\n</task-notification>' } },
      answer('a2', 'q2', '第二个回答'),
      // A rewound branch: left out.
      user('x1', 'a2', '放弃的问题'),
      // A newer compaction names an entry after it, among the messages it keeps.
      { type: 'system', subtype: 'compact_boundary', uuid: 'b2', parentUuid: null, logicalParentUuid: 'k1', compactMetadata: { trigger: 'manual', preservedSegment: {} } },
      user('sum2', 'b2', '又一次摘要', { isCompactSummary: true }),
      { type: 'attachment', uuid: 'k1', parentUuid: 'sum2', attachment: { type: 'skill_listing' } },
      user('n1', 'k1', '<task-notification>后台完成</task-notification>', { origin: { kind: 'task-notification' } }),
      user('u3', 'n1', '第三个问题'),
      answer('a3', 'u3', '第三个回答'),
      user('stop', 'a3', [{ type: 'text', text: '[Request interrupted by user]' }]),
      user('cmd', 'stop', '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>'),
      user('out', 'cmd', '<local-command-stdout>Set model to opus</local-command-stdout>')
    ];
    // The branch's message sits before the second compaction; the conversation went on from a2.
    lines.splice(lines.findIndex(line => (line as { uuid?: string }).uuid === 'b2'), 0, answer('a2b', 'a2', '接着第二个'));
    await mkdir(join(home, 'projects', '-work'), { recursive: true });
    await writeFile(join(home, 'projects', '-work', 's1.jsonl'), lines.map(line => JSON.stringify(line)).join('\n') + '\n');

    assert.equal(await recordedCwd(home, 's1'), '/work');
    const record = await sessionRecord(home, 's1');
    assert.ok(record);
    const { turns, model } = await claudeTurns(record.entries);
    assert.deepEqual(turns.map(turn => turn.text), ['第一个问题', '第二个问题', '第三个问题', '/model opus']);
    assert.deepEqual(turns.map(turn => turn.items.map(item => item.kind)), [
      ['subagent', 'assistant', 'compaction'], ['user', 'assistant', 'assistant', 'compaction'], ['assistant'], ['notice']
    ]);
    assert.deepEqual(turns[0]!.items[0], {
      nativeId: 'toolu_bg', parentNativeId: null, kind: 'subagent', status: 'completed',
      data: { tool: 'Agent', input: { description: '后台调查', prompt: '查一下' }, description: '后台调查', prompt: '查一下', agentType: undefined, model: undefined, effort: undefined,
        background: true, output: '一切正常', subagentTokens: 1200, toolUses: 3, durationMs: 4500 }
    });
    assert.deepEqual(turns.map(turn => turn.status), ['completed', 'completed', 'interrupted', 'completed']);
    assert.equal(turns[3]!.items[0]!.data.text, 'Set model to opus');
    assert.equal(turns[1]!.items[0]!.data.text, '顺便看看测试');
    assert.equal(turns[1]!.items[0]!.data.delivery, 'steered');
    assert.equal(turns[0]!.startedAt, '2026-10-01T00:00:02Z');
    assert.equal(turns[0]!.completedAt, '2026-10-01T00:01:00Z');
    assert.equal(model, 'claude-x');
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    await rm(home, { recursive: true, force: true });
  }
});
