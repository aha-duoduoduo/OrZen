import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, readdir, rm, rmdir, stat } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ConversationExport, HostApi } from '../../contracts/extensions.ts';
import type { MachineInfo } from '../../contracts/machines.ts';
import type { Conversation } from '../../contracts/records.ts';
import { errorText, HostError } from '../../contracts/errors.ts';
import { folderPath, freePath, inChats, inside, MOVED_CHATS } from '../shared/files.ts';
import { spacedName } from '../../contracts/language.ts';

const READY_MS = 5_000;
/// How long the sender waits for the other machine again when the answer to `receive` was lost.
const RECONNECT_MS = 30_000;
/// How long the receiver remembers how a move it took ended, for a sender that did not hear.
const REMEMBER_MS = 10 * 60_000;
/// Records go a page at a time, and bytes a piece at a time, so no message is too large.
const PAGE = 500;
const PIECE = 1024 * 1024;

/// A conversation on its way to another machine: what it takes from here.
interface Sending {
  exported: ConversationExport;
  /// The chat's folder, and the files in it, relative to it.
  folder: string | null;
  files: ListedFile[];
}

/// A file of a chat's folder as it was when the move began: one that changed since stays here.
interface ListedFile { path: string; size: number; mtimeMs: number }

/// What the receiving machine is asked to take: the counts of the records it fetches, and what it
/// needs before it has them.
interface Offer {
  token: string;
  folder: string;
  agent: string | null;
  /// The agent the conversation ran on there.
  ranOn: string;
  next: string | null;
  from: { project: string; chat: boolean };
  counts: { conversations: number; turns: number; items: number };
  attachments: ConversationExport['attachments'];
  files: { path: string; size: number }[];
  folderName: string | null;
}

export interface Transfers {
  /// Moves a top conversation, not running, to `folder` on another machine, and deletes it here.
  transfer(conversation: Conversation, machine: string, folder: string, options: { next?: string | null; agent?: string | null }): Promise<{ conversationId: string; machine: string; cwd: string }>;
}

/// Conversations going to and coming from other machines. The sender offers one (`receive`); the
/// receiver fetches its records (`records`) and bytes (`piece`), checks every file came whole,
/// writes it, and answers; only then does the sender delete its own. From the export on, the
/// conversation here refuses messages, so nothing comes in that would be deleted with it.
export function transfers(host: HostApi): Transfers {
  const sending = new Map<string, Sending>();
  /// The moves this machine took or is taking, by token: how each ended, for `received`.
  const taken = new Map<string, Promise<{ cwd: string } | null>>();

  host.machines.handle({
    call: (from, method, params) => {
      if (method === 'receive') {
        const token = String((params as Offer).token);
        const done = receive(host, from, params as Offer);
        taken.set(token, done.then(result => ({ cwd: result.cwd }), () => null));
        setTimeout(() => taken.delete(token), REMEMBER_MS).unref();
        return done;
      }
      // A sender whose connection broke before `receive` answered asks how it ended.
      if (method === 'received') return taken.get(String(params?.token)) ?? null;
      const out = sending.get(String(params?.token));
      if (!out) throw new Error('没有这次移动');
      if (method === 'records') {
        const part = params.part as 'conversations' | 'turns' | 'items';
        const offset = Number(params.offset) || 0;
        return out.exported[part].slice(offset, offset + PAGE);
      }
      if (method === 'piece') return piece(host, out, params);
      throw new Error(`不支持 moves.${method}`);
    }
  });

  return {
    async transfer(conversation, machine, folder, options) {
      const target = host.machines.find(machine);
      if (!target || target.id === host.info.id) throw new HostError('not_found', '不认识这台主机');
      if (!await host.machines.ready(target.id, READY_MS)) throw new HostError('invalid', spacedName(`${target.name} 现在连不上`));
      const token = randomUUID();
      const exported = await host.exportConversation(conversation.id);
      let received: { cwd: string };
      const folderOfChat = conversation.kind === 'chat' && inside(host.paths.chatRoot, conversation.cwd) ? conversation.cwd : null;
      let files: ListedFile[] = [];
      try {
        // A folder that cannot be listed in full does not go: its files would be deleted here.
        files = folderOfChat ? await filesIn(folderOfChat) : [];
        sending.set(token, { exported, folder: folderOfChat, files });
        const offer: Offer = {
          token, folder, agent: options.agent ?? null, ranOn: conversation.agent, next: options.next ?? null,
          from: { project: host.read.projectName(conversation.cwd), chat: conversation.kind === 'chat' },
          counts: { conversations: exported.conversations.length, turns: exported.turns.length, items: exported.items.length },
          attachments: exported.attachments, files: files.map(({ path, size }) => ({ path, size })), folderName: folderOfChat ? basename(folderOfChat) : null
        };
        received = await host.machines.call<{ cwd: string }>(target.id, 'receive', offer).catch(async (error: unknown) => {
          // The answer may be what was lost: the other machine then has it, and it goes from here.
          const took = await tookIt(host, target.id, token);
          if (!took) throw error;
          return took;
        });
      } catch (error) {
        await host.settleExport(conversation.id, false);
        throw error;
      } finally {
        sending.delete(token);
      }
      await host.settleExport(conversation.id, true);
      host.push({ all: true }, 'transferred', { conversationId: conversation.id, machine: target.id, cwd: received.cwd });
      const left = folderOfChat && !host.read.conversations({ includeArchived: true }).some(entry => entry.cwd === folderOfChat)
        ? await removeListed(folderOfChat, files) : [];
      if (left.length) host.log('transferred.files.left', { conversationId: conversation.id, folder: folderOfChat, files: left.length });
      host.log('transferred', { conversationId: conversation.id, machine: target.name, cwd: received.cwd, items: exported.items.length, attachments: exported.attachments.length, files: files.length });
      return { conversationId: conversation.id, machine: target.id, cwd: received.cwd };
    }
  };
}

/// Takes a conversation another machine offers: its records and files come over, it is written
/// here, and its agent is sent on when the move asked for it.
async function receive(host: HostApi, from: MachineInfo, offer: Offer): Promise<{ conversationId: string; cwd: string }> {
  const path = folderPath(host.paths.home, String(offer.folder ?? ''));
  if (!path) throw new HostError('invalid', '文件夹的名字不对');
  if (inChats(host.paths.chatRoot, path)) throw new HostError('invalid', '那是聊天自己的文件夹，不是项目');
  const available = (await host.agents()).filter(agent => agent.available);
  const agent = available.find(entry => entry.id === (offer.agent ?? offer.ranOn));
  if (!agent) {
    const named = offer.agent ?? offer.ranOn;
    throw new HostError('invalid', `${host.info.name} 没有可用的 ${named}，可用的有：${available.map(entry => entry.id).join('、') || '没有'}`);
  }
  const made = await mkdir(path, { recursive: true });
  let parentMade: string | undefined;
  const pull = async (part: keyof Offer['counts']) => {
    const records: any[] = [];
    for (let offset = 0; offset < offer.counts[part]; offset += PAGE) {
      records.push(...await host.machines.call<unknown[]>(from.id, 'records', { token: offer.token, part, offset }));
    }
    return records;
  };
  let copied: string | null = null;
  try {
    const exported: ConversationExport = {
      conversations: await pull('conversations'), turns: await pull('turns'), items: await pull('items'), attachments: offer.attachments
    };
    if (offer.files.length && offer.folderName) {
      const parent = join(path, MOVED_CHATS);
      parentMade = await mkdir(parent, { recursive: true });
      copied = await freePath(parent, offer.folderName);
      for (const file of offer.files) {
        const target = join(copied, file.path);
        if (!inside(copied, target)) throw new HostError('invalid', `${file.path} 不在聊天文件夹里`);
        await mkdir(dirname(target), { recursive: true });
        await pipeline(pulled(host, from.id, { token: offer.token, file: file.path }), createWriteStream(target));
        // The other machine deletes its copy once this answers: one that changed or broke off on
        // the way fails the move instead.
        const size = (await stat(target)).size;
        if (size !== file.size) throw new HostError('conflict', `${file.path} 传过来的大小不对（${size}，应为 ${file.size}），可能在移动途中被改了`);
      }
    }
    const conversation = await host.receiveConversation(exported, { cwd: path, agent: agent.id, from: { machine: from.id, name: from.name } },
      async ref => pulled(host, from.id, { token: offer.token, attachment: ref.id }));
    host.log('received', { conversationId: conversation.id, from: from.name, cwd: path });
    if (offer.next) {
      const place = offer.from.chat ? '' : ` 的项目 ${offer.from.project}`;
      const text = [`这个对话已从 ${from.name}${place} 移到 ${host.info.name} 的项目 ${path}。`,
        copied ? `聊天文件夹里原有的文件在 ${copied}。` : '', `\n\n${offer.next}`].join('');
      void host.send({ requestId: `moves:${randomUUID()}`, conversationId: conversation.id, delivery: 'queue', text })
        .catch(error => host.log('moved.send.failed', { conversationId: conversation.id, error: errorText(error) }));
    }
    return { conversationId: conversation.id, cwd: path };
  } catch (error) {
    if (copied) await rm(copied, { recursive: true, force: true }).catch(() => undefined);
    // The folders made for it go again, the innermost first; one something else is in stays.
    if (parentMade) await removeEmpty(join(path, MOVED_CHATS), parentMade);
    if (made) await removeEmpty(path, made);
    throw error;
  }
}

/// A piece of an attachment or a chat file of a conversation on its way.
async function piece(host: HostApi, out: Sending, params: Record<string, unknown>): Promise<{ data: string; done: boolean }> {
  let path: string | null = null;
  if (typeof params.attachment === 'string' && out.exported.attachments.some(ref => ref.id === params.attachment)) path = host.attachmentPath(params.attachment);
  if (typeof params.file === 'string' && out.folder && out.files.some(file => file.path === params.file)) path = join(out.folder, params.file);
  if (!path) throw new Error('没有这个文件');
  const offset = Number(params.offset) || 0;
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(PIECE);
    const { bytesRead } = await file.read(buffer, 0, PIECE, offset);
    return { data: buffer.subarray(0, bytesRead).toString('base64'), done: bytesRead < PIECE };
  } finally {
    await file.close();
  }
}

/// The bytes of a file on the other machine, fetched a piece at a time.
function pulled(host: HostApi, machine: string, which: Record<string, string>): Readable {
  return Readable.from((async function* () {
    for (let offset = 0; ;) {
      const next = await host.machines.call<{ data: string; done: boolean }>(machine, 'piece', { ...which, offset });
      const bytes = Buffer.from(next.data, 'base64');
      offset += bytes.length;
      if (bytes.length) yield bytes;
      if (next.done) return;
    }
  })());
}

/// How the move the other machine was offered with `token` ended there, asked once it can be
/// reached again: where the conversation is, or null when it did not take it or cannot be asked.
async function tookIt(host: HostApi, machine: string, token: string): Promise<{ cwd: string } | null> {
  if (!await host.machines.ready(machine, RECONNECT_MS)) return null;
  return host.machines.call<{ cwd: string } | null>(machine, 'received', { token }).catch(() => null);
}

/// Deletes from a chat's folder, which went to another machine, the files that went: one written
/// or changed since it was listed stays, and so does the folder then. Returns what stayed.
async function removeListed(folder: string, listed: ListedFile[]): Promise<string[]> {
  const sent = new Map(listed.map(file => [file.path, file]));
  const now = await filesIn(folder).catch(() => null);
  if (!now) return [folder];
  const left: string[] = [];
  for (const file of now) {
    const was = sent.get(file.path);
    if (was && was.size === file.size && was.mtimeMs === file.mtimeMs) await rm(join(folder, file.path), { force: true });
    else left.push(file.path);
  }
  if (!left.length) await rm(folder, { recursive: true, force: true });
  else await pruneEmpty(folder);
  return left;
}

/// Removes the empty folders under `folder`.
async function pruneEmpty(folder: string): Promise<void> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(folder, entry.name);
    await pruneEmpty(path);
    await rmdir(path).catch(() => undefined);
  }
}

/// Removes `path` and the folders above it up to `top`, the first `mkdir` made, while they are empty.
async function removeEmpty(path: string, top: string): Promise<void> {
  for (let folder = path; inside(top, folder) || folder === top; folder = dirname(folder)) {
    if (await rmdir(folder).then(() => false, () => true)) return;
    if (folder === top) return;
  }
}

/// The files anywhere in a folder, relative to it; Finder's `.DS_Store` left out. A link to a file
/// goes as that file. Anything that cannot be read, or a link to a folder, is an error: what is
/// not listed would be deleted here and not arrive there.
async function filesIn(folder: string, root = folder): Promise<ListedFile[]> {
  const found: ListedFile[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      found.push(...await filesIn(path, root));
      continue;
    }
    if (entry.name === '.DS_Store' || !(entry.isFile() || entry.isSymbolicLink())) continue;
    const info = await stat(path);
    if (!info.isFile()) throw new HostError('unsupported', `${relative(root, path)} 链接到一个文件夹，移不过去`);
    found.push({ path: relative(root, path), size: info.size, mtimeMs: info.mtimeMs });
  }
  return found;
}
