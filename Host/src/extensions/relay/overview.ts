import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { HostApi } from '../../contracts/extensions.ts';
import type { Conversation, Turn } from '../../contracts/records.ts';
import { finalAnswer } from '../shared/conversations.ts';
import { optional } from '../../contracts/extensions.ts';
import { find, reachable, standing, type Names } from './directory.ts';

// What an agent reads to organize a project's conversations into a team, and what it does once the
// user agrees.

const REQUESTS = 5;
const REQUEST_CHARS = 300;
const ANSWER_CHARS = 1_200;
const FILES = 12;

export function registerOverview(host: HostApi, names: Names): void {
  host.tool({
    name: 'project_overview',
    description: [
      "What each conversation of a project has been doing: its role, agent and model, when it started and was last active, its latest requests, its last answer and the files its recent turns changed. This conversation's project when `project` is left out.",
      'Use it when the user asks to organize the conversations into a team: read it; write, in the user\'s language, a Markdown document at the path it gives with the role you propose for each conversation and why, conversations doing the same work, and those you would archive or delete and why; link the document in your answer and wait.',
      'Once the user agrees or corrects it: give the roles with team_set_role (this conversation takes the coordinator), archive with conversation_archive, and delete with conversation_delete only the conversations the user named.'
    ].join(' '),
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: "A project's path or name." } } },
    call: async (args, context) => {
      const self = host.read.requireConversation(context.conversationId);
      const cwd = projectPath(host, self, optional(args.project));
      if (!cwd) return { text: `No project is called "${String(args.project)}".`, isError: true };
      const conversations = reachable(host).filter(entry => entry.cwd === cwd && entry.kind === 'project')
        .sort((one, other) => other.activityAt.localeCompare(one.activityAt));
      const folder = join(host.paths.data, 'plans');
      await mkdir(folder, { recursive: true });
      const name = host.read.projectName(cwd);
      const document = join(folder, `${name.replace(/[\\/:]/g, '-')}-${stamp(new Date())}.md`);
      const sections = conversations.map(conversation => section(host, names, conversation, self.id));
      return [`# ${name} (${cwd})`, `Write the document at: ${document}`, `${conversations.length} conversations, newest activity first.`, ...sections].join('\n\n');
    }
  });

  host.tool({
    name: 'conversation_archive',
    description: 'Archives a conversation (its name or id), or brings it back with archived false. Only when the user agreed to it.',
    inputSchema: { type: 'object', properties: { conversation: { type: 'string' }, archived: { type: 'boolean' } }, required: ['conversation'] },
    call: async (args, context) => {
      const self = host.read.requireConversation(context.conversationId);
      const found = find(host, names, self.cwd, String(args.conversation ?? ''));
      if ('error' in found) return { text: found.error, isError: true };
      if (found.conversation.id === self.id) return { text: 'That is this conversation.', isError: true };
      const archived = args.archived !== false;
      await host.archive(found.conversation.id, archived);
      return `"${found.conversation.title}" is ${archived ? 'archived' : 'back from the archive'}.`;
    }
  });

  host.tool({
    name: 'conversation_delete',
    description: 'Deletes a conversation (its name or id) with everything in it. Only one the user named for deleting.',
    inputSchema: { type: 'object', properties: { conversation: { type: 'string' } }, required: ['conversation'] },
    call: async (args, context) => {
      const self = host.read.requireConversation(context.conversationId);
      const found = find(host, names, self.cwd, String(args.conversation ?? ''));
      if ('error' in found) return { text: found.error, isError: true };
      if (found.conversation.id === self.id) return { text: 'That is this conversation.', isError: true };
      await host.delete(found.conversation.id);
      return `"${found.conversation.title}" is deleted.`;
    }
  });
}

function projectPath(host: HostApi, self: Conversation, wanted: string | null): string | null {
  if (!wanted) return self.cwd;
  const folders = [...new Set(reachable(host).filter(entry => entry.kind === 'project').map(entry => entry.cwd))];
  const name = wanted.trim().toLowerCase();
  return folders.find(path => path === wanted.trim()) ?? folders.find(path => host.read.projectName(path).toLowerCase() === name) ?? null;
}

function section(host: HostApi, names: Names, conversation: Conversation, self: string): string {
  const turns = host.read.conversationTurns(conversation.id).filter(turn => !turn.reverted);
  const own = standing(conversation);
  const former = names.former(conversation);
  const lines = [
    `## "${conversation.title}" (${conversation.id})${conversation.id === self ? ' — this conversation' : ''}`,
    [
      `${conversation.agent}${conversation.model ? ` ${conversation.model}` : ''}${conversation.effort ? ` ${conversation.effort}` : ''}`,
      conversation.archivedAt ? 'archived' : conversation.status,
      own ? `role: ${own.role}${own.coordinator ? ' (coordinator)' : ''}` : 'no role',
      `started ${conversation.createdAt.slice(0, 10)}, last active ${conversation.activityAt.slice(0, 16).replace('T', ' ')}`,
      `${turns.length} turns`
    ].join(' · ')
  ];
  if (former.length) lines.push(`Formerly called: ${former.join(', ')}`);
  const requests = turns.slice(-REQUESTS).flatMap(turn => {
    const text = request(host, turn);
    return text ? [`- ${turn.createdAt.slice(0, 16).replace('T', ' ')} ${turn.from.kind === 'user' ? '' : `(from ${turn.from.kind}) `}${text}`] : [];
  });
  if (requests.length) lines.push('Latest requests:', ...requests);
  const answered = [...turns].reverse().find(turn => turn.status === 'completed');
  const answer = answered ? finalAnswer(host, answered.id) : '';
  if (answer) lines.push(`Last answer: ${clip(answer, ANSWER_CHARS)}`);
  const files = [...new Set(turns.slice(-REQUESTS).flatMap(turn => changed(host, turn)))];
  if (files.length) lines.push(`Files its latest turns changed: ${files.slice(0, FILES).join(', ')}${files.length > FILES ? ` and ${files.length - FILES} more` : ''}`);
  return lines.join('\n');
}

function request(host: HostApi, turn: Turn): string {
  const item = turn.userItemId ? host.read.item(turn.userItemId) : null;
  return clip(String(item?.data.text ?? turn.input?.text ?? ''), REQUEST_CHARS);
}

function changed(host: HostApi, turn: Turn): string[] {
  return host.read.turnItems(turn.id, 'x.checkpoints.turn').flatMap(item =>
    Array.isArray(item.data.files) ? (item.data.files as { path?: unknown }[]).map(file => String(file.path ?? '')).filter(Boolean) : []);
}

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

function stamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}
