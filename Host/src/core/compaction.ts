import type { AgentDriver } from '../contracts/agents.ts';
import type { Conversation } from '../contracts/records.ts';

/// How long the conversation may sit idle before the Host compacts it, for an agent that says
/// (`capabilities.idleCompaction`); null for a subagent, which is not picked up again later.
export function idleCompactAfter(conversation: Conversation, driver: AgentDriver | undefined): number | null {
  const idle = driver?.capabilities.idleCompaction;
  if (!idle || conversation.parentId) return null;
  return idle.afterMs;
}

/// Where the conversation's agent compacts, in tokens: the conversation's own setting, else a
/// coordinator's from the agent's option; null where the agent's own settings put it, as for an
/// agent that cannot be told. A project's coordinator (`coordinates`, as an extension says) is a
/// long conversation that moves from question to question and does no code of its own, so
/// compacting early costs it almost nothing; its members work on and are compacted by it between
/// tasks (2026-11-27 user's rule, docs/compaction.md).
export function compactionPoint(conversation: Conversation, driver: AgentDriver | undefined, coordinates: boolean, coordinatorCompactAt: (agent: string) => number | null): number | null {
  if (!driver?.capabilities.compactAt) return null;
  if (conversation.compactAt !== undefined) return conversation.compactAt > 0 ? conversation.compactAt : null;
  return coordinates && !conversation.parentId ? coordinatorCompactAt(conversation.agent) : null;
}
