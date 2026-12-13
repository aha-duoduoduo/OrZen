import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

/// The Mac app this Host came with (docs/host-in-app.md), as the Host asks of it.
export interface CarryingApp {
  /// Whether the app on disk is no longer the one OrZen Host.app was started from.
  replaced(): Promise<boolean>;
  /// Ends OrZen Host.app with everything below it, this Host included; launchd starts the one on
  /// disk at once.
  restart(): void;
}

/// Where the app keeps Node, which runs this Host, and the program launchd runs.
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

  /// Null for a Host no app carries: one installed from a checkout, or on another system. Its
  /// parent, the launcher, is OrZen Host.app's child.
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

  /// The number of the file OrZen Host.app's process runs. `lsof` names where that file is now: in
  /// Sparkle's folder once the app was updated.
  async #running(): Promise<string | null> {
    const pid = (await output('/bin/ps', ['-o', 'ppid=', '-p', String(this.#launcher)])).trim();
    const files = pid ? await output('/usr/sbin/lsof', ['-a', '-p', pid, '-d', 'txt', '-Fin']) : '';
    return /^i(\d+)\nn.*\/OrZen Host\.app\/Contents\/MacOS\/OrZen Host$/m.exec(files)?.[1] ?? null;
  }
}

function output(program: string, args: string[]): Promise<string> {
  return new Promise(resolve => execFile(program, args, { timeout: 10_000 }, (_error, stdout) => resolve(stdout)));
}
