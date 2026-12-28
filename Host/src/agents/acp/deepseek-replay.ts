import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { parse } from 'yaml';
import { errorText } from '../../contracts/errors.ts';
import type { HistoryEntry } from '../../contracts/agents.ts';
import { apiName, failedOutput, objectInput } from '../replay.ts';
import { LOG, sessionFolder, zstdFrames, type DshRecord } from './deepseek-history.ts';

/// Who the written replies are by, where DeepSeek Harness asks for the model that wrote them.
const WRITTEN_BY = { kind: 'model', provider: 'orzen-history', model: 'history' };
/// A session's first message must be a system prompt, which DeepSeek Harness replaces with its own
/// in the next turn; a system prompt after other messages makes it refuse the log (0.3.0-rc.4).
const FIRST_SYSTEM = 'You are an AI agent powered by DeepSeek Harness.';

type Event = { type: string; seq: number; time: number; data: Record<string, unknown>; surfaceOp?: 'append'; sourceEventSeqs?: number[] };

/// Writes history into a DeepSeek Harness session log, `session.v4.jsonl.zstd` (0.3.0-rc.4, read
/// 2026-12-21), as it writes turns itself: one more zstd frame of events, each `seq` the one after
/// the last, every user message opening a turn of its own, each reply and tool call a step. The
/// messages the model sees are the ones marked `surfaceOp: "append"`; a replied message names a
/// model, a tool result the call it answers (`sourceEventSeqs`); system messages sit in a step. A
/// new session's header is a frame by itself, in the folder it would make for that working
/// directory. It writes holding the session's write lock, as DeepSeek Harness does, only after a
/// turn that ended, and leaves the log as it was when a write fails. Gives the session's id.
export async function appendToDeepSeek(home: string, nativeId: string | null, cwd: string, entries: HistoryEntry[]): Promise<string> {
  const now = Date.now();
  if (nativeId) {
    const found = await sessionFolder(home, nativeId);
    if (!found?.file) throw new Error('找不到这个 DeepSeek 会话');
    const file = found.file;
    return withLock(join(dirname(file), LOCK), async () => {
      const bytes = await readFile(file);
      const records = settled(bytes, nativeId);
      const turn = records.reduce((last, record) => record.type === 'turn/start' ? Math.max(last, Number(record.data?.turn) || 0) : last, 0);
      await appendWhole(file, bytes.length, frame(events(entries, records.length - 1, turn, false, now)));
      return nativeId;
    });
  }
  const id = randomUUID();
  const folder = join(home, 'sessions', projectKey(cwd), segment(id));
  await mkdir(folder, { recursive: true });
  try {
    return await withLock(join(folder, LOCK), async () => {
      const header = { type: 'session', version: 4, id, createdAt: now, cwd, isSeeded: false, delegationDepth: 0 };
      const written = join(folder, `.${LOG}.orzen`);
      const handle = await open(written, 'wx');
      try {
        await handle.writeFile(Buffer.concat([frame([header]), frame(events(entries, 0, 0, true, now))]));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(written, join(folder, LOG));
      return id;
    });
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

export const LOCK = 'session.lock';

function events(entries: HistoryEntry[], firstSeq: number, lastTurn: number, first: boolean, now: number): Event[] {
  const written: Event[] = [];
  let seq = firstSeq;
  let turn = lastTurn;
  const add = (type: string, data: Record<string, unknown>, extra: Partial<Event> = {}) => {
    written.push({ type, seq, time: now, data, ...extra });
    return seq++;
  };
  let open = false;
  let asked = false;
  let step = 0;
  const end = () => {
    if (open) add('turn/end', { turn, reason: { kind: 'completed' } });
    open = false;
  };
  const begin = () => {
    turn += 1;
    step = 0;
    open = true;
    asked = false;
    add('turn/start', { turn });
  };
  if (first) {
    begin();
    step = 1;
    add('step/start', { turn, step });
    add('system/message', { turn, step, message: { role: 'system', content: [{ type: 'text', text: FIRST_SYSTEM }], source: { kind: 'system-prompt' }, id: randomUUID() } }, { surfaceOp: 'append' });
    add('step/end', { turn, step });
  }
  const reply = (content: unknown[], after?: (step: number) => void) => {
    if (!open) begin();
    step += 1;
    add('step/start', { turn, step });
    add('assistant/message', { turn, step, message: { role: 'assistant', content, source: WRITTEN_BY, id: randomUUID() }, stream: [] }, { surfaceOp: 'append' });
    after?.(step);
    add('step/end', { turn, step });
  };
  for (const entry of entries) {
    if (entry.type === 'user') {
      if (!open || asked) {
        end();
        begin();
      }
      asked = true;
      add('user/message', { content: [{ type: 'text', text: entry.text }], source: { kind: 'user' }, role: 'user', id: randomUUID() }, { surfaceOp: 'append' });
    } else if (entry.type === 'assistant') {
      reply([{ type: 'text', text: entry.text }]);
    } else {
      const callId = `call_${apiName(entry.id)}`;
      const name = entry.kind === 'command' ? 'bash' : apiName(entry.name);
      const args = JSON.stringify(objectInput(entry.input));
      reply([{ type: 'tool-call', id: callId, name, arguments: args }], at => {
        const call = add('tool/call', { turn, step: at, callId, name, arguments: args });
        add('tool/result', {
          turn, step: at,
          message: {
            role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
            content: [{ type: 'text', text: failedOutput(entry.output, entry.failed) }], isError: entry.failed === true, id: randomUUID()
          }
        }, { sourceEventSeqs: [call], surfaceOp: 'append' });
      });
    }
  }
  end();
  return written;
}

const frame = (records: object[]) => zstdCompressSync(Buffer.from(records.map(record => `${JSON.stringify(record)}\n`).join('')));

/// The log's records, when what comes next can follow them: its last write finished, a line at a
/// time with no empty ones, `seq` without gaps, the first message the model sees its system
/// prompt, and no turn, step or compaction left open. DeepSeek Harness finishes an open one itself
/// as it resumes, takes an empty line at the end for one, and refuses to read either once another
/// turn follows, or a system prompt that is not the first (0.3.0-rc.4).
export function settled(bytes: Buffer, id: string): DshRecord[] {
  const frames = zstdFrames(bytes);
  const last = frames.at(-1);
  if (!last || last.byteOffset - bytes.byteOffset + last.length !== bytes.length) throw new Error('DeepSeek 会话的最后一次写入没有完成');
  const text = frames.map(part => zstdDecompressSync(part).toString('utf8')).join('');
  if (!text.endsWith('\n')) throw new Error('DeepSeek 会话的最后一次写入没有完成');
  const lines = text.slice(0, -1).split('\n');
  if (lines.some(line => !line)) throw new Error('DeepSeek 会话里有空行');
  const records = lines.map(line => JSON.parse(line) as DshRecord);
  const [header, ...rest] = records;
  if (header?.type !== 'session' || header.version !== 4 || header.id !== id) throw new Error('DeepSeek 会话的格式变了');
  if (rest.some((record, index) => record.seq !== index)) throw new Error('DeepSeek 会话的记录不连续');
  const open = { turn: false, step: false, compaction: false };
  for (const record of rest) {
    const [kind, phase] = record.type.split('/');
    if ((kind === 'turn' || kind === 'step' || kind === 'compaction') && (phase === 'start' || phase === 'end')) open[kind] = phase === 'start';
  }
  if (open.turn || open.step || open.compaction) throw new Error('DeepSeek 会话的上一轮没有正常结束');
  if (rest.find(record => record.surfaceOp)?.type !== 'system/message') throw new Error('DeepSeek 会话还没有开始');
  return records;
}

/// Adds a frame at the end, as it was read, and takes it back when the write fails.
async function appendWhole(file: string, size: number, bytes: Buffer): Promise<void> {
  const handle = await open(file, 'r+');
  try {
    let done = 0;
    while (done < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, done, bytes.length - done, size + done);
      if (!bytesWritten) throw new Error('DeepSeek 会话写不进去');
      done += bytesWritten;
    }
    await handle.sync();
  } catch (error) {
    try {
      await handle.truncate(size);
      await handle.sync();
    } catch (undone) {
      throw new Error(`DeepSeek 会话写到一半，也没能恢复原来的长度：${errorText(undone)}`);
    }
    throw error;
  } finally {
    await handle.close();
  }
}

/// While DeepSeek Harness has a session open to write, it holds a non-blocking `flock(2)` on its
/// `session.lock` (`dsh-session-persistence-jsonl` 0.3.0-rc.4), which Node cannot take: perl holds
/// it here until the work is done. Refused when another process holds it, or there is no perl.
export async function withLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  const child = spawn('perl', ['-MFcntl=:flock', '-e', 'open(my $f, ">>", $ARGV[0]) or exit 2; flock($f, LOCK_EX | LOCK_NB) or exit 3; $| = 1; print "locked\\n"; <STDIN>;', file], { stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise<number | null>(resolve => {
    child.once('exit', code => resolve(code));
    child.once('error', () => resolve(null));
  });
  const locked = await Promise.race([new Promise<boolean>(resolve => child.stdout.once('data', () => resolve(true))), exited.then(() => false)]);
  if (!locked) throw new Error((await exited) === 3 ? 'DeepSeek 正在用这个会话' : '拿不到 DeepSeek 会话的写锁');
  try {
    return await work();
  } finally {
    child.stdin.end();
    await exited;
  }
}

/// DeepSeek Harness keeps its sessions in its home's `sessions`, compressed, unless its profile
/// says otherwise; a log of another kind there makes it refuse the folder. Throws unless its
/// composed profile (`--dump-config`) keeps them so.
export function sessionStorage(dump: string): void {
  const tree: unknown = parse(dump, { logLevel: 'error' });
  const stores = (Array.isArray(tree) ? tree : []).filter(entry => typeof entry?.name === 'string' && /^@deepseek-ai\/dsh-session-persistence-/.test(entry.name) && entry.disabled !== true);
  const config = stores.length === 1 && stores[0].name === '@deepseek-ai/dsh-session-persistence-jsonl' ? stores[0].config ?? {} : null;
  if (!config || (config.compression ?? 'zstd') !== 'zstd' || (config.root !== undefined && config.root !== "dshHomePath('sessions')")) {
    throw new Error('DeepSeek 的会话不在它默认的位置或格式');
  }
}

/// A session's folder under its working directory's, named as DeepSeek Harness names them
/// (`dsh-session-persistence-jsonl` 0.3.0-rc.4): separators become one `-`, other characters
/// that are not safe in a name `~XXXX`, within `--` and `--`.
export function projectKey(cwd: string): string {
  let readable = '';
  let separator = false;
  for (const char of cwd.split('')) {
    if (char === '/' || char === '\\' || char === ':') {
      if (!separator) readable += '-';
      separator = true;
    } else {
      readable += escaped(char);
      separator = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

export function segment(raw: string): string {
  return raw === '.' ? '~002E' : raw === '..' ? '~002E~002E' : raw.split('').map(escaped).join('');
}

function escaped(char: string): string {
  return char !== '~' && /^[A-Za-z0-9._-]$/.test(char) ? char : `~${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
}
