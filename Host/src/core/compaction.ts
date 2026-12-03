import type { AgentDriver } from '../contracts/agents.ts';
import type { Conversation } from '../contracts/records.ts';

/// How long the conversation may sit idle before the Host compacts it, for an agent that says
/// (`capabilities.idleCompaction`); null for a subagent, which is not picked up again later.
export function idleCompactAfter(conversation: Conversation, driver: AgentDriver | undefined): number | null {
  const idle = driver?.capabilities.idleCompaction;
  if (!idle || conversation.parentId) return null;
  return idle.afterMs;
}

/// The agent's configured compaction points (regular conversations, and a project's coordinator);
/// null where the agent's own settings put it.
export interface AgentCompactionPoints {
  regular(agent: string): number | null;
  coordinator(agent: string): number | null;
}

/// Where the conversation's agent compacts, in tokens: the conversation's own setting, else the
/// agent's option for a coordinator or for regular conversations; null where the agent's own
/// settings put it, as for an agent that cannot be told (docs/compaction.md).
export function compactionPoint(conversation: Conversation, driver: AgentDriver | undefined, coordinates: boolean, configured: AgentCompactionPoints): number | null {
  if (!driver?.capabilities.compactAt) return null;
  if (conversation.compactAt !== undefined) return conversation.compactAt > 0 ? conversation.compactAt : null;
  return coordinates && !conversation.parentId ? configured.coordinator(conversation.agent) : configured.regular(conversation.agent);
}
