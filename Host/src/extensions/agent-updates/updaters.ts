import type { AgentProgram } from '../../contracts/agents.ts';
import { errorText } from '../../contracts/errors.ts';

const LATEST_KEPT_MS = 30 * 60_000;

export interface AgentVersion {
  id: string;
  name: string;
  version: string | null;
  latest: string | null;
  checked: boolean;
  runnable: boolean;
  /// It can be put on a machine that has none. An agent that needs signing in afterwards cannot, from here.
  installable: boolean;
  state: 'idle' | 'installing' | 'failed';
  error: string | null;
}

export class AgentUpdater {
  readonly id: string;
  #name: string;
  #program: AgentProgram;
  #log: (event: string, details?: Record<string, unknown>) => void;
  #updated: () => void;
  #state: AgentVersion['state'] = 'idle';
  #error: string | null = null;
  #latest: { version: string | null; engines: string | null; checked: boolean; at: number } | null = null;

  constructor(agent: { id: string; name: string; program: AgentProgram }, options: { log: (event: string, details?: Record<string, unknown>) => void; updated: () => void }) {
    this.id = agent.id;
    this.#name = agent.name;
    this.#program = agent.program;
    this.#log = options.log;
    this.#updated = options.updated;
  }

  async status(): Promise<AgentVersion> {
    const [version, latest] = await Promise.all([this.#program.version(), this.#newest()]);
    return {
      id: this.id, name: this.#name, version, latest: latest.version, checked: latest.checked,
      runnable: nodeSatisfies(process.versions.node, latest.engines), installable: this.#program.installable, state: this.#state, error: this.#error
    };
  }

  start(version?: string): void {
    if (this.#state === 'installing') return;
    this.#state = 'installing';
    this.#error = null;
    void this.#install(version).then(
      () => { this.#state = 'idle'; },
      error => {
        this.#state = 'failed';
        this.#error = errorText(error);
        this.#log('install.failed', { agent: this.id, error: this.#error });
      }
    );
  }

  async #install(version: string | undefined): Promise<void> {
    const before = await this.#program.version();
    if (!before && !this.#program.installable) throw new Error(`这台主机没有 ${this.#name}`);
    const newest = await this.#newest(true);
    const target = version ?? newest.version;
    if (!target) throw new Error(`查不到 ${this.#name} 的最新版本`);
    if (!version && !nodeSatisfies(process.versions.node, newest.engines)) throw new Error(`${this.#name} ${target} 要求 Node ${newest.engines}，这台主机是 ${process.versions.node}`);
    await this.#program.install(target);
    const after = await this.#program.version();
    if (after === target) {
      this.#log('installed', { agent: this.id, from: before, to: target });
      this.#updated();
      return;
    }
    if (before && this.#program.restore) {
      this.#log('install.rollback', { agent: this.id, from: before, to: target, found: after });
      await this.#program.restore(before);
      throw new Error(`${this.#name} ${target} 启动不了，已退回 ${before}`);
    }
    throw new Error(`装完后 ${this.#name} 的版本是 ${after ?? '未知'}，不是 ${target}`);
  }

  async #newest(fresh = false): Promise<{ version: string | null; engines: string | null; checked: boolean }> {
    if (!fresh && this.#latest && Date.now() - this.#latest.at < LATEST_KEPT_MS) return this.#latest;
    try {
      const found = await this.#program.newest();
      this.#latest = { version: found.version, engines: found.engines ?? null, checked: true, at: Date.now() };
    } catch (error) {
      this.#log('latest.failed', { agent: this.id, error: errorText(error) });
      this.#latest = { version: null, engines: null, checked: false, at: Date.now() };
    }
    return this.#latest;
  }
}

export function nodeSatisfies(version: string, engines: string | null): boolean {
  const wanted = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(engines?.trim() ?? '');
  if (!wanted) return true;
  const have = version.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    const need = Number(wanted[index + 1] ?? 0);
    if ((have[index] ?? 0) !== need) return (have[index] ?? 0) > need;
  }
  return true;
}
