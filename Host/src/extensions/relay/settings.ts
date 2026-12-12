import { randomUUID } from 'node:crypto';
import { allModels, type AgentModel, type AgentStatus } from '../../contracts/agents.ts';
import type { HostApi } from '../../contracts/extensions.ts';
import type { Conversation } from '../../contracts/records.ts';
import { optional } from '../../contracts/extensions.ts';
import { find, standing, type Names } from './directory.ts';

// What a project's conversations run on: the coordinator changes a member's agent, model or effort
// (2026-11-26 user's request), and a role handed to a new conversation may go on with others.

/// The line a conversation shows when the coordinator changed what it runs on.
export const SETTINGS_ITEM = 'x.relay.settings';

/// What a conversation runs on: its agent, model and effort, null for the agent's default.
export interface Run {
  agent: string;
  model: string | null;
  effort: string | null;
}

export function runOf(conversation: Conversation): Run {
  return { agent: conversation.agent, model: conversation.model ?? null, effort: conversation.effort ?? null };
}

/// The run asked for, checked against the agents of this machine as `agents.list` gives them: an
/// agent by its id or name, one of its models, an effort that model takes. What is left out stays,
/// the model and effort only on the same agent; an effort the model does not take goes back to its
/// default. Each refusal names what may be chosen.
export async function chosenRun(host: HostApi, current: Run, asked: { agent?: unknown; model?: unknown; effort?: unknown }): Promise<Run | { error: string }> {
  const agents = (await host.agents()).filter(entry => entry.available);
  const choices = () => agents.map(entry => `${entry.id} (${entry.name})`).join(', ');
  const wantedAgent = optional(asked.agent);
  const agent = wantedAgent ? agents.find(entry => same(entry.id, wantedAgent) || same(entry.name, wantedAgent)) : agents.find(entry => entry.id === current.agent);
  if (!agent) {
    return { error: wantedAgent ? `No agent "${wantedAgent}" runs on this machine. The agents: ${choices()}.` : `Its agent ${current.agent} does not run on this machine now. The agents: ${choices()}.` };
  }
  const switching = agent.id !== current.agent;
  const wantedModel = optional(asked.model);
  const listed = wantedModel ? allModels(agent).find(entry => same(entry.id, wantedModel) || same(entry.name, wantedModel)) : null;
  if (wantedModel && !listed) return { error: `${agent.name} has no model "${wantedModel}". Its models: ${modelChoices(agent)}.` };
  const model = listed?.id ?? (switching ? null : current.model);
  const entry = modelOf(agent, model);
  const wantedEffort = optional(asked.effort);
  if (wantedEffort) {
    if (!entry) return { error: `${model} is not among ${agent.name}'s models now. Its models: ${modelChoices(agent)}.` };
    const effort = entry.efforts.find(level => same(level, wantedEffort));
    if (!effort) return { error: entry.efforts.length ? `${entry.name} takes the efforts ${entry.efforts.join(', ')}, not "${wantedEffort}".` : `${entry.name} takes no effort.` };
    return { agent: agent.id, model, effort };
  }
  const kept = switching ? null : current.effort;
  return { agent: agent.id, model, effort: kept && entry && !entry.efforts.includes(kept) ? null : kept };
}

/// What a conversation another one starts thinks with when no effort is asked for: high, when its
/// model takes it, else the model's default. Not the starter's own (2026-11-28 user's rule: a
/// coordinator on xhigh had its new members on xhigh too, which most work does not need).
export async function startingEffort(host: HostApi, agent: string, model: string | null): Promise<string | null> {
  const entry = modelOf((await host.agents()).find(entry => entry.id === agent), model);
  return entry?.efforts.includes(STARTING_EFFORT) ? STARTING_EFFORT : null;
}
const STARTING_EFFORT = 'high';

export function sameRun(one: Run, other: Run): boolean {
  return one.agent === other.agent && one.model === other.model && one.effort === other.effort;
}

/// A run as people read it: the agent, the model it runs, the effort when the model has one.
export function runName(agents: AgentStatus[], run: Run, words = false): string {
  const agent = agents.find(entry => entry.id === run.agent);
  const effort = effortOf(agent, run);
  return [agent?.name ?? run.agent, modelName(agent, run.model), effort && (words ? effortWord(effort) : effort)].filter(Boolean).join(' · ');
}

/// What changed, as the conversation's line says it after the coordinator's name.
export function changeText(agents: AgentStatus[], before: Run, after: Run): string {
  if (before.agent !== after.agent) return `把 ${runName(agents, before, true)} 换成 ${runName(agents, after, true)}`;
  const agent = agents.find(entry => entry.id === after.agent);
  // The default, none chosen or one standing for another (Claude Code's), is said as such: it may
  // run the very model chosen instead.
  const model = (id: string | null) => (id && !modelOf(agent, id)?.runs ? modelName(agent, id) : `默认（${modelName(agent, id)}）`);
  const parts: string[] = [];
  if (before.model !== after.model) parts.push(`模型从 ${model(before.model)} 改成 ${model(after.model)}`);
  if (before.effort !== after.effort) parts.push(`思考强度从${before.effort ? effortWord(before.effort) : '默认'}改成${after.effort ? effortWord(after.effort) : '默认'}`);
  return `把${parts.join('，')}`;
}

export function registerSettings(host: HostApi, names: Names): void {
  host.tool({
    name: 'team_set_agent',
    description: [
      'For the coordinator: changes the agent (Harness), model or reasoning effort a conversation of this project runs on, any of the three, as project_conversations with agents: true lists them.',
      'Use it when the user asks for a role to run on another one, when a role keeps failing at something a stronger model or more effort would do, and to go down again once the hard part is done and what is left is clear.',
      'It holds from the conversation\'s next turn: a turn it is running goes on as it was. Another agent gets the conversation\'s history. Another model or agent reads the whole context anew; the result says how large it is. That conversation shows a line saying you changed it, from what to what.',
      'Not for your own conversation, which the user changes.'
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        conversation: { type: 'string', description: 'Its name or id.' },
        agent: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' }
      },
      required: ['conversation']
    },
    call: async (args, context) => {
      const self = host.read.requireConversation(context.conversationId);
      if (!standing(self)?.coordinator) return { text: 'Only the project\'s coordinator changes what its conversations run on.', isError: true };
      const found = find(host, names, self.cwd, String(args.conversation ?? ''));
      if ('error' in found) return { text: found.error, isError: true };
      const target = found.conversation;
      if (target.id === self.id) return { text: 'That is this conversation: the user changes what it runs on, in the app.', isError: true };
      if (target.cwd !== self.cwd || target.kind !== 'project' || target.parentId || target.archivedAt || target.deletedAt) {
        return { text: `"${target.title}" is not a conversation of this project.`, isError: true };
      }
      if (!optional(args.agent) && !optional(args.model) && !optional(args.effort)) return { text: 'Give the agent, model or effort it should run on.', isError: true };
      const before = runOf(target);
      const after = await chosenRun(host, before, args);
      if ('error' in after) return { text: after.error, isError: true };
      const agents = await host.agents();
      if (sameRun(before, after)) return `"${target.title}" already runs on ${runName(agents, after)}.`;
      const switching = after.agent !== before.agent;
      await host.setAgentSettings(target.id, switching ? after : { model: after.model, effort: after.effort });
      const text = changeText(agents, before, after);
      host.putItem({
        conversationId: target.id, key: `settings:${randomUUID()}`, kind: SETTINGS_ITEM, status: 'completed', turnId: null,
        data: { by: self.id, byTitle: self.title, before, after, text, display: { title: '协调者改了设置', text, conversation: self.id } }
      });
      const running = host.read.latestTurn(target.id)?.status === 'running';
      return `"${target.title}" runs on ${runName(agents, after)} ${running ? 'once the turn it is running ends' : 'from its next turn'}; it ran on ${runName(agents, before)}.` +
        `${rereads(agents, before, after) ? ` ${rereadText(target, switching)}` : ''} A line in that conversation says you changed it.`;
    }
  });
}

/// Whether the run takes another model, which has none of the context cached. A default chosen by
/// name is the model it ran already.
function rereads(agents: AgentStatus[], before: Run, after: Run): boolean {
  const runs = (run: Run) => {
    const entry = modelOf(agents.find(agent => agent.id === run.agent), run.model);
    return entry?.runs ?? entry?.id ?? run.model;
  };
  return before.agent !== after.agent || runs(before) !== runs(after);
}

function rereadText(target: Conversation, switching: boolean): string {
  const context = target.context;
  const size = context?.usedTokens ? `Its context holds about ${context.usedTokens.toLocaleString('en-US')} tokens now` : 'How large its context is is not known';
  return switching
    ? `The new agent gets the conversation's history, which it reads anew on its first turn. ${size}.`
    : `The new model reads the whole context anew on its first turn, nothing of it cached. ${size}.`;
}

/// The model a conversation runs: the one named, else the agent's default.
export function modelOf(agent: AgentStatus | undefined, model: string | null): AgentModel | null {
  if (!agent) return null;
  return model ? allModels(agent).find(entry => entry.id === model) ?? null : agent.models.find(entry => entry.default) ?? agent.models[0] ?? null;
}

/// A model by the name of the one it runs, as Claude Code's default runs Opus.
function modelName(agent: AgentStatus | undefined, model: string | null): string {
  const entry = modelOf(agent, model);
  if (!entry) return model ?? '默认';
  return (entry.runs ? allModels(agent!).find(other => other.id === entry.runs)?.name : null) ?? entry.name;
}

/// The effort a run has, its model's default when none is chosen; none for a model without efforts.
function effortOf(agent: AgentStatus | undefined, run: Run): string | null {
  const entry = modelOf(agent, run.model);
  if (entry && !entry.efforts.length) return null;
  return run.effort ?? entry?.defaultEffort ?? null;
}

export function modelChoices(agent: AgentStatus): string {
  return agent.models.map(entry => (entry.efforts.length ? `${entry.id} (efforts ${entry.efforts.join(', ')})` : entry.id)).join(', ');
}

/// Efforts as the apps name them.
const EFFORT_WORDS: Record<string, string> = {
  minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: '极高', none: '不思考', off: '不思考'
};

function effortWord(effort: string): string {
  return EFFORT_WORDS[effort] ?? effort;
}

export function same(one: string, other: string): boolean {
  return one.trim().toLowerCase() === other.trim().toLowerCase();
}
