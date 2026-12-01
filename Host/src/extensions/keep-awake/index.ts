import { spawn, type ChildProcess } from 'node:child_process';
import type { Extension } from '../../contracts/extensions.ts';

export interface KeepAwakeOptions {
  checkMs?: number;
}

/// On macOS, keeps the system from idle sleep while a turn runs or a task is due soon, through
/// `caffeinate -i` tied to the Host's process. A closed lid on battery still sleeps.
export function keepAwake({ checkMs = 60_000 }: KeepAwakeOptions = {}): Extension {
  const running = new Set<string>();
  let assertion: ChildProcess | null = null;
  let timer: NodeJS.Timeout | null = null;
  const release = () => {
    assertion?.kill();
    assertion = null;
  };
  return {
    name: 'keep-awake',
    description: '对话在运行或定时任务快到时，阻止 Mac 空闲睡眠',
    settings: [{ key: 'lookaheadMinutes', label: '任务提前多少分钟开始保持唤醒', type: 'number', default: 30 }],
    setup(host) {
      // caffeinate is macOS's; elsewhere there is nothing to keep awake.
      if (process.platform !== 'darwin') return;
      const update = () => {
        const due = host.read.nextTaskDue();
        // A task due this soon keeps the Mac awake too, so a resume after a usage limit is not missed.
        const ahead = Number(host.settings().lookaheadMinutes) * 60_000;
        const needed = running.size > 0 || (due !== null && due - Date.now() < ahead);
        if (needed && !assertion) {
          const started = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
          started.on('error', error => host.log('failed', { error: error.message }));
          started.on('exit', () => { if (assertion === started) assertion = null; });
          assertion = started;
        } else if (!needed && assertion) {
          release();
        }
      };
      host.hooks.turnStart(({ turn }) => {
        running.add(turn.id);
        update();
        return null;
      });
      host.on('turnEnded', (_conversation, turn) => {
        running.delete(turn.id);
        update();
      });
      timer = setInterval(update, checkMs);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      release();
    }
  };
}

export default keepAwake;
