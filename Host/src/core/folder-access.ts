import { execFile } from 'node:child_process';
import { opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { HostError } from '../contracts/errors.ts';
import { MacApp, type CarryingApp } from './mac-app.ts';

/// How long the user has to answer the system's own question before the turn says to.
const ANSWER_MS = 20_000;

/// The folders macOS keeps an app out of until the user allows it, by what the Finder calls them.
const PROTECTED = { Documents: '文稿', Desktop: '桌面', Downloads: '下载' };

interface FolderAccess {
  home?: string;
  platform?: NodeJS.Platform;
  open?: (path: string) => Promise<void>;
  answerMs?: number;
  app?: Pick<CarryingApp, 'replaced'> | null;
}

const carrying = MacApp.carrying();
/// The folders inside protected ones being opened now, by path.
const opening = new Map<string, Promise<void>>();

/// Whether this Host may read the conversation's folder, checked before an agent starts in it: an
/// agent that may not ends by itself, each with words of its own (OpenCode 2.5.1 in ~/Documents:
/// "EPERM: process.cwd failed …, uv_cwd"). A folder that is not there is the agent's to say.
///
/// Measured on macOS 26.6.2, 2026-12-13: making a folder in ~/Documents needs no permission and
/// asks nothing, and the folder stays readable though ~/Documents is refused, so the conversation's
/// own folder is what is read. The first read of any other asks, and does not return until the user
/// answers. Allowing there holds at once. Refused, then allowed in the settings, every process of
/// OrZen Host is still refused, new ones too, until OrZen Host itself has started again. What the
/// question and the settings name is the app OrZen Host is in, “OrZen”; installed from a checkout
/// it is in none, and they say “OrZen Host”.
export async function checkFolderAccess(folder: string, { home = homedir(), platform = process.platform, open, answerMs = ANSWER_MS, app = carrying }: FolderAccess = {}): Promise<void> {
  const name = platform === 'darwin' ? Object.keys(PROTECTED).find(entry => `${folder}${sep}`.startsWith(join(home, entry) + sep)) as keyof typeof PROTECTED | undefined : undefined;
  const who = app ? 'OrZen' : 'OrZen Host';
  if (name) {
    const read = opening.get(folder) ?? (open ?? list)(folder).finally(() => opening.delete(folder));
    opening.set(folder, read);
    let timer: NodeJS.Timeout | undefined;
    const unanswered = new Promise<'unanswered'>(resolve => { timer = setTimeout(() => resolve('unanswered'), answerMs); });
    const outcome = await Promise.race([read.then(() => null, (error: unknown) => error), unanswered]);
    clearTimeout(timer);
    if (outcome === 'unanswered') throw new HostError('forbidden', `主机正在询问是否允许 ${who} 访问“${PROTECTED[name]}”文件夹。请在主机的屏幕上点“允许”，然后重试`);
    if (code(outcome) === 'EPERM') {
      if (await app?.replaced()) throw new HostError('forbidden', `OrZen 刚更新，主机会在其他对话结束后自动重新启动，之后才能读取“${PROTECTED[name]}”文件夹。请稍后重试`);
      throw new HostError('forbidden', `${who} 没有权限读取“${PROTECTED[name]}”文件夹。请在主机的 系统设置 → 隐私与安全性 → 文件与文件夹 里允许 ${who}，按 README 里的命令重新启动主机，然后重试`);
    }
    if (code(outcome) !== 'EACCES') return;
  } else {
    const error = await (open ?? openAndClose)(folder).then(() => null, (error: unknown) => error);
    if (!['EPERM', 'EACCES'].includes(code(error))) return;
  }
  throw new HostError('forbidden', `${who} 没有权限读取这个对话的文件夹：${folder.startsWith(home + sep) ? `~${folder.slice(home.length)}` : folder}`);
}

async function openAndClose(path: string): Promise<void> {
  await (await opendir(path)).close();
}

/// Reads a folder macOS may ask about in a program of its own: in this process each unanswered
/// question would keep one of Node's four file threads.
function list(path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('/bin/ls', ['-f', '--', path], { env: { LC_ALL: 'C' }, maxBuffer: Infinity }, (error, _stdout, stderr) => {
      const code = stderr.endsWith(': Operation not permitted\n') ? 'EPERM' : stderr.endsWith(': Permission denied\n') ? 'EACCES' : null;
      if (error && code) reject(Object.assign(new Error(stderr.trim()), { code }));
      else resolve();
    });
  });
}

function code(error: unknown): string {
  return (error as { code?: string } | null)?.code ?? '';
}
