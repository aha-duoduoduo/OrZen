import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { errorText, HostError } from '../../contracts/errors.ts';
import type { Extension, HostApi, MethodContext } from '../../contracts/extensions.ts';
import { readLines } from '../../contracts/line-process.ts';

export interface VoiceOptions {
  /// How long a plugin may take to finish once the sound has ended, and how long a hold may go
  /// without sound before it counts as dropped (an app that went away mid-hold).
  finishMs?: number;
}

/// A recognition plugin in the folder: a program of its own, or a folder with a program `run`.
interface Plugin {
  name: string;
  program: string;
  cwd: string;
}

/// One hold of an app's voice input, on a plugin started as the press began.
interface Session {
  id: string;
  connectionId: string;
  child: ChildProcessWithoutNullStreams;
  /// The words so far, as the plugin's last line; its last error line.
  text: string;
  error: string;
  /// The app has called it off: nothing more goes to it.
  cancelled: boolean;
  /// Over when the sound has ended and the plugin has not, or when no sound has come for a while.
  timer: NodeJS.Timeout | null;
}

/// Voice input recognized on this machine (docs/voice-plugins.md): an app sends the sound of a
/// hold, 16 kHz mono 16-bit, as it is spoken; a plugin in the folder reads it on its standard input
/// and writes the words so far, a line each, the whole of them each time; its last line before it
/// exits is the final words. Any vendor's service or a local model is a plugin; there is none
/// built in.
export function voice(options: VoiceOptions = {}): Extension {
  const finishMs = options.finishMs ?? 15_000;
  const sessions = new Map<string, Session>();
  return {
    name: 'voice',
    description: '用识别插件把应用发来的声音转成文字',
    setup(host) {
      const folder = host.paths.data;
      host.method('plugins', () => ({ folder, plugins: plugins(folder).map(plugin => plugin.name) }));
      host.method('start', (params, context) => {
        const id = sessionId(params);
        const connectionId = caller(context);
        const all = plugins(folder);
        if (!all.length) throw new HostError('not_found', '这台主机没有识别插件');
        const plugin = all.find(found => found.name === params.plugin) ?? all[0]!;
        sessions.get(id)?.child.kill('SIGKILL');
        const session = start(host, plugin, id, connectionId, finishMs, () => sessions.delete(id));
        sessions.set(id, session);
        return { plugin: plugin.name };
      });
      host.method('audio', params => {
        const session = sessions.get(sessionId(params));
        if (!session || typeof params.data !== 'string') return {};
        session.child.stdin.write(Buffer.from(params.data, 'base64'));
        // Sound still coming: the hold is still on.
        wait(session, finishMs, () => cancel(session));
        return {};
      });
      host.method('end', params => {
        const session = sessions.get(sessionId(params));
        if (!session) return {};
        session.child.stdin.end();
        wait(session, finishMs, () => {
          cancel(session);
          host.push({ connectionId: session.connectionId }, 'failed', { session: session.id, error: '识别插件没有及时结束' });
        });
        return {};
      });
      host.method('cancel', params => {
        const session = sessions.get(sessionId(params));
        if (session) cancel(session);
        return {};
      });
    },
    async stop() {
      for (const session of sessions.values()) cancel(session);
      sessions.clear();
    }
  };
}

/// The plugins in the folder, by name: a program's file name without its extension, or a folder's.
export function plugins(folder: string): Plugin[] {
  let names: string[];
  try {
    names = readdirSync(folder).filter(name => !name.startsWith('.')).sort();
  } catch {
    return [];
  }
  const found: Plugin[] = [];
  for (const name of names) {
    const path = join(folder, name);
    try {
      if (statSync(path).isDirectory()) {
        const program = join(path, 'run');
        if (runnable(program)) found.push({ name, program, cwd: path });
      } else if (runnable(path)) {
        found.push({ name: name.replace(/\.[^.]+$/, ''), program: path, cwd: folder });
      }
    } catch {
      // Removed while it was read.
    }
  }
  return found;
}

function runnable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function start(host: HostApi, plugin: Plugin, id: string, connectionId: string, finishMs: number, ended: () => void): Session {
  const child = spawn(plugin.program, [], { cwd: plugin.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const session: Session = { id, connectionId, child, text: '', error: '', cancelled: false, timer: null };
  const tell = (event: string, data: Record<string, unknown>) => {
    if (!session.cancelled) host.push({ connectionId }, event, { session: id, ...data });
  };
  // Writing after the plugin has ended fails; its exit says how it went.
  child.stdin.on('error', () => undefined);
  readLines(child.stdout, line => {
    session.text = line;
    tell('text', { text: line });
  });
  readLines(child.stderr, line => { session.error = line.trim(); });
  let failedToStart = '';
  child.on('error', error => { failedToStart = errorText(error); });
  child.once('close', code => {
    if (session.timer) clearTimeout(session.timer);
    ended();
    if (code === 0) return tell('done', { text: session.text });
    const reason = session.error || failedToStart || `识别插件“${plugin.name}”出错退出（${code ?? '被终止'}）`;
    host.log('failed', { plugin: plugin.name, code, error: reason.slice(0, 500) });
    tell('failed', { error: reason });
  });
  // Sound is expected soon after the press; none at all, and the app has gone.
  wait(session, finishMs, () => cancel(session));
  return session;
}

function wait(session: Session, ms: number, then: () => void): void {
  if (session.timer) clearTimeout(session.timer);
  session.timer = setTimeout(then, ms);
  session.timer.unref();
}

function cancel(session: Session): void {
  session.cancelled = true;
  if (session.timer) clearTimeout(session.timer);
  session.child.kill('SIGTERM');
  setTimeout(() => session.child.kill('SIGKILL'), 1_000).unref();
}

function sessionId(params: Record<string, unknown>): string {
  if (typeof params.session !== 'string' || !params.session) throw new HostError('invalid', '缺少语音会话');
  return params.session;
}

function caller(context: MethodContext): string {
  if (!context.connectionId) throw new HostError('invalid', '语音输入要从应用的连接发起');
  return context.connectionId;
}

export default voice;
