// End-to-end check of where conversations compact and of a compaction the Host asks for, against
// the real agent on this machine (docs/compaction.md): a conversation set to compact early opens a
// session told so (not Antigravity, which cannot be told), and the Host's /compact with what to
// keep runs as its own turn, and, for Claude Code, a message that joins while it compacts waits for
// the compaction and is answered in the same turn. Made-up
// conversations only; a few cents each.
//
//   COMPACT_AGENT=claude-code|codex|antigravity node --disable-warning=ExperimentalWarning scripts/compaction-e2e.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { antigravityAgent } from '../src/agents/acp/antigravity.ts';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import type { AgentDriver, AgentEvent } from '../src/contracts/agents.ts';
import type { ContextUsage } from '../src/contracts/records.ts';
import type { Extension, HostApi } from '../src/contracts/extensions.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { hostVersion } from '../src/server/version.ts';
import { assistantTexts, e2eConfig, runE2E, step, turnStatus } from './e2e-client.ts';

const AGENT = process.env.COMPACT_AGENT ?? 'claude-code';
const MODEL: Record<string, string | null> = { 'claude-code': 'haiku', codex: null, antigravity: 'gemini-4-hydrogen' };
const COMPACT_AT = 150_000;

async function driver(root: string): Promise<AgentDriver> {
  const environment = loginEnvironment();
  if (AGENT === 'claude-code') return new ClaudeDriver({ executablePath: null, dataDirectory: root, environment, log: () => undefined });
  if (AGENT === 'codex') return new CodexDriver({ executablePath: null, environment, hostVersion: hostVersion(), log: () => undefined });
  const found = await antigravityAgent(environment, { dataDirectory: mkdtempSync(join(tmpdir(), 'orzen-agy-e2e-')), log: () => undefined });
  if (!found) throw new Error('这台主机没有 agy');
  return new AcpDriver(found, { environment, hostVersion: hostVersion(), log: () => undefined });
}

/// What the sessions were opened with and what they reported, before the Host measures it.
const opened: { compactAt?: number | null }[] = [];
const reported: ContextUsage[] = [];
function watched(inner: AgentDriver): AgentDriver {
  const open = inner.open.bind(inner);
  inner.open = (options, listener) => {
    opened.push({ compactAt: options.compactAt ?? null });
    return open(options, (event: AgentEvent) => {
      if (event.type === 'info' && event.context) reported.push(event.context);
      listener(event);
    });
  };
  return inner;
}

let api: HostApi;
const probe: Extension = { name: 'probe', setup(given) { api = given; } };

await runE2E('compaction', {
  start: async ({ root, project, token, log }) => startHost({
    config: e2eConfig(root, project, token), log, agents: [watched(await driver(root))], extensions: [probe, relay()]
  }),
  steps: async ({ client, project, host }) => {
    await client.call('sync', { since: 0 });
    const model = MODEL[AGENT];
    const until = (turnId: string, what: string) => client.until(() => ['completed', 'failed', 'interrupted'].includes(turnStatus(client, turnId) ?? '') && turnStatus(client, turnId), what, 300_000);

    step('第一轮按 Agent 自己的设置');
    const first = await client.call('message.send', {
      requestId: randomUUID(), create: { agent: AGENT, kind: 'project', cwd: project, ...(model ? { model } : {}), permissionMode: 'bypassPermissions' },
      text: 'Reply with the single word OK.'
    });
    const conversationId = first.conversationId as string;
    await client.call('conversation.watch', { id: conversationId });
    // Nothing to compact before a turn has run.
    await assert.rejects(api.compact(conversationId), { code: 'unsupported' });
    assert.equal(await until(first.turnId, '第一轮'), 'completed');
    assert.equal(opened.at(-1)?.compactAt, null);

    if (AGENT !== 'antigravity') {
      step(`普通对话压缩点设成 ${COMPACT_AT}：普通对话下一轮重开并生效，协调对话仍保持 25 万`);
      await client.call('agents.configure', { agent: AGENT, values: { compactAt: String(COMPACT_AT) } });
      const second = await client.call('message.send', {
        requestId: randomUUID(), conversationId,
        text: 'The code word is 青山. Reply with the single word OK.'
      });
      assert.equal(await until(second.turnId, '第二轮'), 'completed');
      assert.equal(opened.length, 2);
      assert.equal(opened.at(-1)?.compactAt, COMPACT_AT);
      // Reported once the turn has ended, for agents that are asked.
      await client.until(() => host.store.conversation(conversationId)!.context, '上下文用量', 60_000);
      const raw = reported.at(-1);
      console.log(`  Agent 报告的上下文：${raw?.usedTokens} / ${raw?.maxTokens}；对话里记的：${JSON.stringify(host.store.conversation(conversationId)!.context)}`);
      // Claude Code measures against its compaction window, 33,000 above where it compacts.
      if (AGENT === 'claude-code') assert.equal(raw?.maxTokens, COMPACT_AT + 33_000);
      assert.ok((host.store.conversation(conversationId)!.context?.maxTokens ?? 0) <= COMPACT_AT, '圆环按压缩点算');

      // Coordinator keeps its own compaction point (250,000 by default).
      const lead = await client.call('message.send', {
        requestId: randomUUID(), create: { agent: AGENT, kind: 'project', cwd: project, ...(model ? { model } : {}), permissionMode: 'bypassPermissions' },
        text: 'Reply with the single word OK.'
      });
      await client.call('conversation.watch', { id: lead.conversationId });
      assert.equal(await until(lead.turnId, '协调对话第一轮'), 'completed');
      assert.equal(opened.at(-1)?.compactAt, COMPACT_AT, '设成协调者前按普通对话');
      host.store.write(tx => {
        const record = host.store.conversation(lead.conversationId)!;
        tx.putConversation({ ...record, ext: { ...record.ext, relay: { role: '测试协调', coordinator: true } } });
      });
      const leadNext = await client.call('message.send', {
        requestId: randomUUID(), conversationId: lead.conversationId,
        text: 'Reply with the single word OK.'
      });
      assert.equal(await until(leadNext.turnId, '协调对话第二轮'), 'completed');
      assert.equal(opened.at(-1)?.compactAt, 250_000, '成为协调者后仍用协调者默认的 25 万');
    }

    step('Host 发起压缩，附上保留什么');
    const compaction = await api.compact(conversationId, { instructions: 'Keep the code word.' });
    const status = await until(compaction.turnId, '压缩');
    const kinds = host.store.recentItems(conversationId, 50).filter(item => item.turnId === compaction.turnId).map(item => `${item.kind}:${item.status}`);
    console.log(`  这一轮：${status}，条目 ${kinds.join('、')}；回答：${assistantTexts(client, compaction.turnId).join(' ').slice(0, 200) || '无'}`);
    assert.equal(status, 'completed');
    if (AGENT !== 'antigravity') assert.ok(kinds.includes('compaction:completed'), '有压缩条目');
    // Idle compaction checks its timing against how much of the cache the compaction read. Codex
    // 0.166 reports nothing for its compaction (all zero), so only Claude Code's is kept.
    const usage = host.store.turn(compaction.turnId)!.usage;
    console.log(`  压缩这一轮的用量：${JSON.stringify(usage)}`);
    if (AGENT === 'claude-code') assert.ok(usage?.some(entry => (entry.cacheReadTokens ?? 0) + (entry.inputTokens ?? 0) > 0), '记下了压缩读了多少缓存');

    // A message that joins while Claude Code compacts waits for the compaction, which would
    // otherwise be aborted and start over, and is answered in the same turn.
    if (AGENT === 'claude-code') {
      const items = (turnId: string) => host.store.recentItems(conversationId, 200).filter(item => item.turnId === turnId);
      const joinsCompaction = async (turnId: string, label: string) => {
        await client.until(() => items(turnId).some(item => item.kind === 'compaction' && item.status === 'running'), `${label}：开始压缩`, 300_000);
        const joined = await client.call('message.send', { requestId: randomUUID(), conversationId, text: 'What is 17 + 25? Reply with the number only.' });
        assert.equal(joined.delivery, 'steered');
        assert.equal(await until(turnId, label), 'completed');
        const kinds = items(turnId).map(item => `${item.kind}:${item.status}`);
        console.log(`  这一轮的条目：${kinds.join('、')}；回答：${assistantTexts(client, turnId).join(' ').slice(0, 120)}`);
        assert.ok(!kinds.includes('compaction:failed'), '压缩没有被中止');
        assert.equal(kinds.filter(kind => kind === 'compaction:completed').length, 1, '只压缩了一次');
        assert.match(assistantTexts(client, turnId).at(-1) ?? '', /42/, '加入的消息在同一轮里得到回答');
      };
      // Made-up filler, enough to go past where the conversation compacts.
      const filler = (lines: number) => Array.from({ length: lines }, (_, i) => `Line ${i}: river stone meadow lantern ${i * 7}.`).join('\n');

      step('自动压缩时加入消息');
      // A message is at most 120,000 characters: half of one at a time, until a whole one goes past.
      const context = () => host.store.conversation(conversationId)!.context?.usedTokens ?? 0;
      const fill = async (lines: number) => {
        const before = context();
        const sent = await client.call('message.send', { requestId: randomUUID(), conversationId, text: `${filler(lines)}\n\nReply with the single word OK.` });
        assert.equal(await until(sent.turnId, '填充上下文'), 'completed');
        await client.until(() => context() !== before && context(), '填充后的上下文');
        return context() - before;
      };
      const half = 1250;
      const step1 = await fill(half);
      while (context() + step1 < COMPACT_AT - 2_000) await fill(half);
      console.log(`  填充后上下文 ${context()}，每次约 ${step1}，再加一倍过压缩点`);
      const over = await client.call('message.send', { requestId: randomUUID(), conversationId, text: `${filler(half * 2)}\n\nReply with the single word OK.` });
      await joinsCompaction(over.turnId, '自动压缩这一轮');

      step('Host 发起的压缩时加入消息');
      const manual = await api.compact(conversationId);
      await joinsCompaction(manual.turnId, 'Host 发起的压缩这一轮');
    }
  }
});
