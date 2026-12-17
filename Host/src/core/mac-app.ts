import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

export interface CarryingApp {
  replaced(): Promise<boolean>;
  restart(): void;
}

const NODE = /^(.+\.app\/Contents)\/Resources\/Host\/node$/;
const HELPER = 'Library/Helpers/OrZen Host.app/Contents/MacOS/OrZen Host';

/// OrZen Host.app stays the process macOS asks about while only the Host below it is updated. Once
/// the app on disk is another one, macOS refuses that process the folders it has not read yet,
/// asks nothing, and the settings still say allowed, until OrZen Host.app itself starts again
/// (macOS 26.6.2, OrZen 0.1.11 updated to 0.1.13 by Sparkle, 2026-12-13).
export class MacApp implements CarryingApp {
  readonly #helper: string;
  readonly #launcher: number;
  #started: string | null = null;

  static carrying(node = process.execPath, launcher = process.ppid): MacApp | null {
    const contents = process.platform === 'darwin' ? NODE.exec(node)?.[1] : undefined;
    return contents && launcher > 1 ? new MacApp(join(contents, HELPER), launcher) : null;
  }

  private constructor(helper: string, launcher: number) {
    this.#helper = helper;
    this.#launcher = launcher;
  }

  /// By the file's number, which a replacement never shares; the path stays the same. False while
  /// either is not known, as when the app is being put in or was deleted.
  async replaced(): Promise<boolean> {
    this.#started ??= await this.#running();
    const onDisk = await stat(this.#helper, { bigint: true }).then(file => String(file.ino), () => null);
    return this.#started !== null && onDisk !== null && this.#started !== onDisk;
  }

  restart(): void {
    process.kill(this.#launcher, 'SIGTERM');
  }

  async #running(): Promise<string | null> {
    const pid = (await output('/bin/ps', ['-o', 'ppid=', '-p', String(this.#launcher)])).trim();
    const files = pid ? await output('/usr/sbin/lsof', ['-a', '-p', pid, '-d', 'txt', '-Fin']) : '';
    return /^i(\d+)\nn.*\/OrZen Host\.app\/Contents\/MacOS\/OrZen Host$/m.exec(files)?.[1] ?? null;
  }
}

function output(program: string, args: string[]): Promise<string> {
  return new Promise(resolve => execFile(program, args, { timeout: 10_000 }, (_error, stdout) => resolve(stdout)));
}
