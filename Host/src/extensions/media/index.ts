import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { InlineMedia } from '../../contracts/agents.ts';
import type { Extension, HostApi } from '../../contracts/extensions.ts';
import type { Conversation, Item, MediaRef, Turn } from '../../contracts/records.ts';
import { MAX_KEPT_BYTES } from '../../contracts/media-types.ts';
import { mediaSources } from './sources.ts';
import { errorText } from '../../contracts/errors.ts';
import { conversationFile } from '../shared/files.ts';

/// Most copies from one item: an answer listing a folder of pictures does not fill the disk.
const MAX_PER_ITEM = 16;
const MAX_INLINE_BYTES = 32 * 1024 * 1024;
/// When the words to the user of turns that ended earlier are looked at, after the start.
const EARLIER_ALERTS_MS = 30_000;

const INSTRUCTIONS = [
  'This conversation is read in an app that shows media in place. To show the user a picture, video, sound, PDF or any other file, write it as a Markdown image in a paragraph of its own, with an empty line before and after, a caption too in a paragraph of its own:',
  '![short name](path)',
  'The path is absolute, or an https address, never relative: commands often run in a folder inside the working directory, and a relative path is not read from there. Put it in angle brackets when it has spaces: ![short name](</a b/c.png>). Pictures on consecutive lines show side by side. A video shows when it is mp4 or mov: convert WebM with ffmpeg when you can, as browser tests record it. Showing a file this way keeps a copy with the conversation, so do not move it elsewhere first.',
  'Whenever you made or found something for the user to look at or listen to, show it this way instead of giving its path. A plain path or inline code only names a file.'
].join('\n');

/// What agents show in answers and what their tools hand back, for apps to show: agents are told
/// how to show a file, and a copy of each stays with the conversation.
/// `earlierAlertsMs`: when the words to the user of turns that ended earlier are looked at.
export function media(given: { earlierAlertsMs?: number } = {}): Extension {
  return {
    name: 'media',
    description: '告诉 Agent 怎样显示图片、视频、音频与文件，并保留一份副本',
    setup(host) {
      host.hooks.sessionOpen(() => ({ instructions: INSTRUCTIONS }));

      host.on('turnEnded', (conversation, turn) => {
        keepShown(host, conversation, turn).catch(error => host.log('keep.failed', { turnId: turn.id, error: errorText(error) }));
      });

      // Turns that ended before a word to the user kept what it showed: once, a while after the
      // start, while the files may still be there.
      const timer = setTimeout(() => {
        keepEarlierAlerts(host).catch(error => host.log('keep.alerts.failed', { error: errorText(error) }));
      }, given.earlierAlertsMs ?? EARLIER_ALERTS_MS);
      timer.unref();

      host.on('inlineMedia', (item, parts) => {
        keepInline(host, item, parts).catch(error => host.log('keep.inline.failed', { itemId: item.id, error: errorText(error) }));
      });
    }
  };
}

async function keepShown(host: HostApi, conversation: Conversation, turn: Turn): Promise<void> {
  for (const item of host.read.turnItems(turn.id, 'assistant')) {
    const kept = await keepSources(host, conversation, typeof item.data.text === 'string' ? item.data.text : '', item.id);
    if (kept.length) host.media.setItemMedia(item.id, kept);
  }
  // What the turn told the user, shown under it in a turn the user did not start.
  const ended = host.read.turn(turn.id) ?? turn;
  if (ended.alert) host.media.setAlertMedia(ended.id, await keepSources(host, conversation, ended.alert, ended.id));
}

/// Copies of what `text` shows that are files on this machine, by the source that names each.
async function keepSources(host: HostApi, conversation: Conversation, text: string, owner: string): Promise<MediaRef[]> {
  const kept: MediaRef[] = [];
  for (const source of mediaSources(text).slice(0, MAX_PER_ITEM)) {
    const path = await localFile(source, conversation);
    if (!path) continue;
    const attachment = await host.media.keepFile(conversation.id, path).catch(error => {
      host.log('keep.file.failed', { owner, error: errorText(error) });
      return null;
    });
    if (attachment) kept.push({ ...attachment, source });
  }
  return kept;
}

/// The words to the user of turns that ended before their media were kept, looked at once each:
/// what is still there is kept, and a turn whose files are gone keeps none.
async function keepEarlierAlerts(host: HostApi): Promise<void> {
  for (let after: string | null = null; ;) {
    const page = host.read.turns(after, 500);
    if (!page.length) return;
    after = page.at(-1)!.id;
    for (const turn of page) {
      if (!turn.alert || turn.alertMedia || turn.status === 'running') continue;
      const conversation = host.read.conversation(turn.conversationId);
      if (!conversation) continue;
      host.media.setAlertMedia(turn.id, await keepSources(host, conversation, turn.alert, turn.id));
    }
  }
}

async function keepInline(host: HostApi, item: Item, parts: InlineMedia[]): Promise<void> {
  const kept: MediaRef[] = [];
  for (const [index, part] of parts.slice(0, MAX_PER_ITEM).entries()) {
    const bytes = Buffer.from(part.data, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_INLINE_BYTES) continue;
    const name = `${part.mimeType.split('/')[0]}-${index + 1}.${part.mimeType.split('/')[1]?.split('+')[0] ?? 'bin'}`;
    kept.push({ ...await host.media.keepBytes(item.conversationId, name, part.mimeType, bytes), source: null });
  }
  if (kept.length) host.media.setItemMedia(item.id, kept);
}

/// The file a source names on this machine, when it is one that can be copied: a relative path as
/// the apps read it (`conversationFile`).
async function localFile(source: string, conversation: Conversation): Promise<string | null> {
  if (/^(https?|data):/i.test(source)) return null;
  const plain = source.startsWith('file://') ? new URL(source).pathname : source;
  for (const candidate of new Set([plain, decoded(plain)])) {
    const home = candidate === '~' || candidate.startsWith('~/') ? join(homedir(), candidate.slice(1)) : candidate;
    const path = await realpath(await conversationFile(conversation.cwd, conversation.kind, home)).catch(() => null);
    const info = path ? await stat(path).catch(() => null) : null;
    if (path && info?.isFile() && info.size <= MAX_KEPT_BYTES) return path;
  }
  return null;
}

function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

export default media;
