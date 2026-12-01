import type { Extension, HostApi } from '../../contracts/extensions.ts';
import type { Conversation, Turn } from '../../contracts/records.ts';
import { isCompactCommand } from '../../contracts/agents.ts';
import { errorText } from '../../contracts/errors.ts';

/// Below this much context, writing it into the cache again costs less than a compaction (Claude
/// Code's own rule, 2.1.318).
const MIN_TOKENS = 200_000;
/// Fired this much later than planned, the Mac slept and the cache has likely gone with it.
const LATE_MS = 60_000;
/// A usage window this full is not spent on a compaction that may not pay off.
const NEAR_LIMIT_PERCENT = 90;
/// The wait is nine tenths of the cache's life (`CLAUDE_IDLE_COMPACTION`): a compaction that failed
/// is tried once more while the rest of it lasts.
const CACHE_LIFE = 10 / 9;

/// Compacts a conversation that has sat idle until shortly before its agent's prompt cache lapses
/// (`HostApi.idleCompactAfter`), so the message that comes after a break does not write the whole
/// context into the cache again (docs/compaction.md). Each turn's end starts the wait; a turn after
/// it, a smaller context or a nearly full usage window lets it pass. A compaction that fails, as
/// when the API cannot be reached, is tried once more before the cache lapses.
export function idleCompaction(): Extension {
  const timers = new Map<string, NodeJS.Timeout>();
  /// The compaction each conversation was given, and when its cache was last used.
  const attempts = new Map<string, Attempt>();
  const clear = (conversationId: string) => {
    clearTimeout(timers.get(conversationId));
    timers.delete(conversationId);
  };
  return {
    name: 'idle-compaction',
    description: '对话空闲到 Agent 的缓存快要失效时，先压缩上下文',
    setup(host) {
      const arm = (conversation: Conversation, turn: Turn) => {
        clear(conversation.id);
        const after = host.idleCompactAfter(conversation.id);
        if (after === null || !turn.completedAt) return;
        // A compaction's own end starts nothing, what it left being small, unless it failed.
        if (isCompactCommand(turn.input.text)) {
          const attempt = attempts.get(conversation.id);
          if (attempt?.turnId !== turn.id) return;
          attempts.delete(conversation.id);
          const lapses = attempt.since + after * CACHE_LIFE;
          if (turn.status === 'failed' && !attempt.retried && Date.now() < lapses) {
            void fire(host, attempts, conversation.id, turn.id, { due: Date.now(), after, since: attempt.since, retried: true });
          }
          return;
        }
        const due = Date.parse(turn.completedAt) + after;
        if (Date.now() - due > LATE_MS) return;
        const timer = setTimeout(() => {
          timers.delete(conversation.id);
          void fire(host, attempts, conversation.id, turn.id, { due, after, since: due - after, retried: false });
        }, Math.max(0, due - Date.now()));
        timer.unref();
        timers.set(conversation.id, timer);
      };
      host.on('turnEnded', arm);
      host.on('conversationDeleted', conversation => clear(conversation.id));
      // A restart loses the waits: each conversation's last turn starts its own again.
      host.on('recovered', () => {
        for (const conversation of host.read.conversations()) {
          const turn = host.read.latestTurn(conversation.id);
          if (turn && turn.status !== 'running' && turn.status !== 'queued') arm(conversation, turn);
        }
      });
    },
    // Turned off, or replaced by an update: no wait it set goes off any more.
    async stop() {
      for (const conversationId of [...timers.keys()]) clear(conversationId);
      attempts.clear();
    }
  };
}

interface Attempt { turnId: string; since: number; retried: boolean }

/// `due`: when it was to be compacted; `since`: when its cache was last used; `retried`: the
/// compaction at `due` failed and this is the second try.
async function fire(host: HostApi, attempts: Map<string, Attempt>, conversationId: string, turnId: string,
  { due, after, since, retried }: { due: number; after: number; since: number; retried: boolean }): Promise<void> {
  const conversation = host.read.conversation(conversationId);
  const latest = host.read.latestTurn(conversationId);
  const tokens = conversation?.context?.usedTokens ?? 0;
  if (!conversation || conversation.archivedAt || latest?.id !== turnId) return;
  // Work it left going in the background still uses the context.
  if (conversation.status !== 'idle' || conversation.continues) return;
  if (Date.now() - due > LATE_MS || host.idleCompactAfter(conversationId) !== after || tokens < MIN_TOKENS) return;
  if (host.read.awaitingItems(conversationId).length > 0) return;
  try {
    const limits = await host.limits(conversation.agent).catch(() => null);
    const full = limits?.windows.find(window => window.usedPercent >= NEAR_LIMIT_PERCENT);
    if (full) {
      host.log('skipped.nearLimit', { conversationId, window: full.id, usedPercent: full.usedPercent });
      return;
    }
    // Asked while the limits were read, a turn goes first.
    if (host.read.latestTurn(conversationId)?.id !== turnId) return;
    const idleMinutes = Math.round((Date.now() - since) / 60_000);
    const sent = await host.compact(conversationId, { meta: { idleMinutes, contextTokens: tokens, ...(retried ? { retried } : {}) } });
    attempts.set(conversationId, { turnId: sent.turnId, since, retried });
    host.log('compacted', { conversationId, idleMinutes, contextTokens: tokens, ...(retried ? { retried } : {}) });
  } catch (error) {
    host.log('failed', { conversationId, error: errorText(error) });
  }
}

export default idleCompaction;
