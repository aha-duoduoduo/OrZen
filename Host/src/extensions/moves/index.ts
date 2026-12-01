import { randomUUID } from 'node:crypto';
import { mkdir, rmdir } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import type { Extension, HostApi } from '../../contracts/extensions.ts';
import type { Conversation } from '../../contracts/records.ts';
import { errorText, HostError } from '../../contracts/errors.ts';
import { optional } from '../../contracts/extensions.ts';
import { folderPath, holdsFiles, inChats, MOVED_CHATS } from '../shared/files.ts';
import { transfers, type Transfers } from './transfer.ts';

/// A move a conversation's agent asked for, waiting for its turn to end: a conversation does not
/// move while it runs. Here, to `path` (made for it when `made`); or to another machine, by its
/// Host's id, to `folder` as that machine reads it. `next` is sent to its agent there.
type PendingMove = { path: string; next: string; made: boolean } | { machine: string; folder: string; next: string };

const READY_MS = 5_000;

/// Conversations moving to another project, on this machine or another (docs/cross-machine-conversations.md):
/// the agent moves its own conversation when the user asks, and the apps move one to another
/// machine. On this machine the conversation and its native sessions move (`conversation.move`);
/// to another, its records go there with their ids, its agent starts a session of its own there
/// with the history handed over, and it is deleted here.
export function moves(): Extension {
  return {
    name: 'moves',
    description: '对话移到别的项目，或移到另一台主机上的项目',
    setup(host) {
      const mover = transfers(host);

      host.on('turnEnded', (conversation, turn) => {
        const pending = host.state.get<PendingMove>('move', conversation.id);
        if (!pending) return;
        // Stopped by the user: it stays. A turn the Host goes on with moves when that ends.
        if (turn.status === 'interrupted' && turn.failure?.class !== 'host_restart') {
          host.state.set('move', null, conversation.id);
          if ('made' in pending && pending.made) void rmdir(pending.path).catch(() => undefined);
          return;
        }
        if (turn.status === 'completed') void movePending(host, mover, conversation, pending);
      });

      host.tool({
        name: 'move_to_project',
        description: [
          'Moves this conversation into another project folder, making the folder when it does not exist, when the user asks to start or go on with a project from here: a chat into its first project, or a project\'s conversation into another one.',
          'With machine, the folder is on that machine, another of the user\'s: the conversation goes there, and goes on there.',
          'The conversation keeps its history. The files of the folder it is in now stay where they are; copy what the new place needs first.',
          'It moves once this turn ends, so call this before doing the work, end your turn right after, and do the work when next comes to you as a message, in that folder.'
        ].join(' '),
        inputSchema: {
          type: 'object',
          properties: {
            folder: { type: 'string', description: "A name for a folder in ~/Documents, or a folder's full path." },
            next: { type: 'string', description: 'What to do in the folder: all you need to go on, as you will read it there.' },
            machine: { type: 'string', description: 'Another machine of the user\'s, by name; this machine when omitted.' }
          },
          required: ['folder', 'next']
        },
        async call(args, context) {
          const conversation = host.read.requireConversation(context.conversationId);
          if (conversation.parentId) return { text: 'A subagent\'s conversation moves with the one it works under.', isError: true };
          if (host.state.get<PendingMove>('move', conversation.id)) return { text: 'This conversation is already moving. End your turn.', isError: true };
          const next = String(args.next ?? '').trim();
          if (!next) return { text: 'Say in next what to do in the folder.', isError: true };
          const folder = String(args.folder ?? '').trim();
          const wanted = optional(args.machine);
          const machine = wanted && !isHere(host, wanted) ? host.machines.find(wanted) : null;
          if (wanted && !isHere(host, wanted) && !machine) {
            const known = host.machines.list().map(entry => entry.name);
            return { text: `There is no machine named ${wanted}.${known.length ? ` The machines: ${known.join(', ')}.` : ''}`, isError: true };
          }
          if (machine) {
            if (!folderPath(host.paths.home, folder)) return { text: 'Give the folder a name without slashes, or its full path.', isError: true };
            if (!await host.machines.ready(machine.id, READY_MS)) return { text: `${machine.name} cannot be reached now.`, isError: true };
            host.state.set('move', { machine: machine.id, folder, next } satisfies PendingMove, conversation.id);
            return `This conversation moves to ${folder} on ${machine.name} when this turn ends: end your turn now, and go on when your next message comes.`;
          }
          const path = folderPath(host.paths.home, folder);
          if (!path) return { text: 'Give the folder a name without slashes, or its full path.', isError: true };
          if (inChats(host.paths.chatRoot, path)) return { text: "That is in the chats' own folder, not a project.", isError: true };
          if (path === resolve(conversation.cwd)) return { text: 'This conversation already works in that folder.', isError: true };
          const made = await mkdir(path, { recursive: true }).then(first => first !== undefined, (error: NodeJS.ErrnoException) => error);
          if (made instanceof Error) return { text: `Could not make ${path}: ${made.code ?? made.message}.`, isError: true };
          host.state.set('move', { path, next, made } satisfies PendingMove, conversation.id);
          return `This conversation moves to ${path} when this turn ends: end your turn now, and go on when your next message comes.`;
        }
      });

      /// `{conversationId, machine, cwd, agent?}`: moves a conversation that is not running to a
      /// folder on another machine, by its Host's id; `agent` when that machine has not the one it
      /// ran on. Returns where it is now.
      host.method('transfer', async params => {
        const conversation = host.read.requireConversation(params.conversationId);
        const cwd = optional(params.cwd);
        if (!cwd || !isAbsolute(cwd)) throw new HostError('invalid', '需要那台主机上文件夹的完整路径');
        return mover.transfer(conversation, String(params.machine ?? ''), cwd, { agent: optional(params.agent) });
      });
    }
  };
}

/// Moves the conversation now its turn has ended, and sends its agent on there. A message already
/// queued starts first, and the conversation moves when that turn ends.
async function movePending(host: HostApi, mover: Transfers, conversation: Conversation, pending: PendingMove): Promise<void> {
  if ('machine' in pending) {
    const moved = await mover.transfer(conversation, pending.machine, pending.folder, { next: pending.next }).catch((error: unknown) => error);
    if (moved instanceof HostError && moved.code === 'busy') return;
    host.state.set('move', null, conversation.id);
    if (!(moved instanceof Error)) return;
    host.log('transfer.failed', { conversationId: conversation.id, error: errorText(moved) });
    const name = host.machines.find(pending.machine)?.name ?? pending.machine;
    await host.send({ requestId: `moves:${randomUUID()}`, conversationId: conversation.id, delivery: 'queue', text: `没能移到 ${name} 的 ${pending.folder}：${errorText(moved)}。这个对话还在原处。` })
      .catch(error => host.log('moved.send.failed', { conversationId: conversation.id, error: errorText(error) }));
    return;
  }
  const files = conversation.kind === 'chat' && await holdsFiles(conversation.cwd).catch(() => false);
  const moved = await host.move(conversation.id, pending.path).catch((error: unknown) => {
    if (error instanceof HostError && error.code === 'busy') return null;
    return error instanceof Error ? error : new Error(String(error));
  });
  if (!moved) return;
  host.state.set('move', null, conversation.id);
  const from = conversation.kind === 'chat' ? '' : `从项目 ${host.read.projectName(conversation.cwd)} `;
  const said = moved instanceof Error
    ? `没能移到项目 ${pending.path}：${moved.message}。这个对话还在原处。`
    : [`这个对话已${from}移到项目 ${pending.path}。`, files ? `聊天文件夹里原有的文件在其中的 ${MOVED_CHATS} 文件夹里。` : '', `\n\n${pending.next}`].join('');
  host.log('moved.to.project', { conversationId: conversation.id, path: pending.path, ...(moved instanceof Error ? { error: moved.message } : { failed: moved.failed }) });
  await host.send({ requestId: `moves:${randomUUID()}`, conversationId: conversation.id, delivery: 'queue', text: said })
    .catch(error => host.log('moved.send.failed', { conversationId: conversation.id, error: errorText(error) }));
}

function isHere(host: HostApi, machine: string): boolean {
  return machine === host.info.id || machine.toLowerCase() === host.info.name.toLowerCase();
}

export default moves;
