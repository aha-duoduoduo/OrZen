import { opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { HostError } from '../contracts/errors.ts';

/// How long the user has to answer the system's own question before the turn says to.
const ANSWER_MS = 20_000;

/// The folders macOS keeps an app out of until the user allows it, by what the Finder calls them.
const PROTECTED = { Documents: '文稿', Desktop: '桌面', Downloads: '下载' };

interface FolderAccess {
  home?: string;
  platform?: NodeJS.Platform;
  open?: (path: string) => Promise<void>;
  answerMs?: number;
}

/// The protected folders being opened now, by path.
const opening = new Map<string, Promise<void>>();

/// Whether this Host may read the conversation's folder, checked before an agent starts in it: an
/// agent that may not ends by itself, each with words of its own (OpenCode 2.5.1 in ~/Documents:
/// "EPERM: process.cwd failed …, uv_cwd"). A folder that is not there is the agent's to say.
///
/// Measured on macOS 26.6.2, 2026-12-13: making a folder in ~/Documents needs no permission and
/// asks nothing; the first read asks, and does not return until the user answers. Allowing there
/// holds at once. Refused, then allowed in the settings, every process of OrZen Host is still
/// refused, new ones too, until OrZen Host itself has started again.
export async function checkFolderAccess(folder: string, { home = homedir(), platform = process.platform, open = openAndClose, answerMs = ANSWER_MS }: FolderAccess = {}): Promise<void> {
  const name = platform === 'darwin' ? Object.keys(PROTECTED).find(entry => `${folder}${sep}`.startsWith(join(home, entry) + sep)) as keyof typeof PROTECTED | undefined : undefined;
  if (name) {
    const path = join(home, name);
    // One read for all who wait: each unanswered one keeps one of Node's four file threads.
    const read = opening.get(path) ?? open(path).finally(() => opening.delete(path));
    opening.set(path, read);
    let timer: NodeJS.Timeout | undefined;
    const unanswered = new Promise<'unanswered'>(resolve => { timer = setTimeout(() => resolve('unanswered'), answerMs); });
    const outcome = await Promise.race([read.then(() => null, (error: unknown) => error), unanswered]);
    clearTimeout(timer);
    if (outcome === 'unanswered') throw new HostError('forbidden', `主机正在询问是否允许 OrZen Host 访问“${PROTECTED[name]}”文件夹。请在主机的屏幕上点“允许”，然后重试`);
    if (refused(outcome)) {
      throw new HostError('forbidden', `OrZen Host 没有权限读取“${PROTECTED[name]}”文件夹。请在主机的 系统设置 → 隐私与安全性 → 文件与文件夹 里允许，按 README 里的命令重新启动 OrZen Host，然后重试`);
    }
  }
  const error = await open(folder).then(() => null, (error: unknown) => error);
  if (refused(error)) throw new HostError('forbidden', `OrZen Host 没有权限读取这个对话的文件夹：${folder.startsWith(home + sep) ? `~${folder.slice(home.length)}` : folder}`);
}

async function openAndClose(path: string): Promise<void> {
  await (await opendir(path)).close();
}

function refused(error: unknown): boolean {
  return ['EPERM', 'EACCES'].includes((error as { code?: string } | null)?.code ?? '');
}
