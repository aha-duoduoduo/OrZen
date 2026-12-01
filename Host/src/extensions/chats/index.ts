import { cp, mkdir, rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Extension, HostApi } from '../../contracts/extensions.ts';
import { errorText } from '../../contracts/errors.ts';
import { freePath, holdsFiles, inside, MOVED_CHATS } from '../shared/files.ts';

const INSTRUCTIONS = [
  'This conversation is a chat without a project; it runs in its own generated folder.',
  'Prefer answering inline unless files make the result more useful.',
  'Put user-facing deliverables in outputs/. Do not write in the home directory unless asked.',
  'When the user wants to take this chat into a project, new or existing, use move_to_project.'
].join(' ');

/// Chats, conversations without a project, each work in a folder of their own under the chat
/// root: the agent is told how to use it, and a chat moved into a project leaves it tidy.
export function chats(): Extension {
  return {
    name: 'chats',
    description: '没有项目的聊天：告诉 Agent 怎样使用聊天文件夹，聊天移到项目后整理原来的文件夹',
    setup(host) {
      host.hooks.sessionOpen(({ conversation }) => (conversation.kind === 'chat' ? { instructions: INSTRUCTIONS } : null));
      host.on('conversationMoved', (moved, before) => {
        if (before.kind !== 'chat' || !inside(host.paths.chatRoot, before.cwd)) return;
        settle(host, before.cwd, moved.cwd)
          .then(result => host.log('folder.settled', { conversationId: moved.id, ...result }))
          .catch(error => host.log('folder.settle.failed', { conversationId: moved.id, error: errorText(error) }));
      });
    }
  };
}

/// A chat's folder once its conversation has moved into `project`: removed when nothing is left
/// in it, else moved into the project under `OrZen Chats`; kept while a conversation still works
/// in it.
async function settle(host: HostApi, folder: string, project: string): Promise<{ folder: 'removed' | 'moved' | 'kept'; path: string }> {
  if (host.read.conversations({ includeArchived: true }).some(conversation => conversation.cwd === folder)) return { folder: 'kept', path: folder };
  if (!(await stat(folder).then(info => info.isDirectory(), () => false))) return { folder: 'removed', path: folder };
  if (!(await holdsFiles(folder))) {
    await rm(folder, { recursive: true, force: true });
    return { folder: 'removed', path: folder };
  }
  const parent = join(project, MOVED_CHATS);
  await mkdir(parent, { recursive: true });
  const target = await freePath(parent, basename(folder));
  await rename(folder, target).catch(async error => {
    // Across volumes, a copy and then the original gone.
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await cp(folder, target, { recursive: true });
    await rm(folder, { recursive: true, force: true });
  });
  return { folder: 'moved', path: target };
}

export default chats;
