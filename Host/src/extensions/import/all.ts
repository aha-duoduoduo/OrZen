import type { HostApi } from '../../contracts/extensions.ts';
import { errorText, HostError } from '../../contracts/errors.ts';

export const EVERY = 1_000_000;
const PUSH_EVERY_MS = 500;

export interface ImportProgress {
  running: boolean;
  agents: string[];
  total: number;
  done: number;
  imported: number;
  failed: { agent: string; nativeId: string; error: string }[];
  unlisted: { agent: string; error: string }[];
  startedAt: string;
  finishedAt: string | null;
}

export interface Pending {
  agent: string;
  nativeId: string;
  archived: boolean;
  cwd?: string;
  repair?: boolean;
}

export interface ImportPlaces { chatRoots: string[]; chatFolders: string[] }

export async function pendingSessions(host: HostApi, agents: string[]): Promise<{ pending: Pending[]; unlisted: ImportProgress['unlisted'] }> {
  const pending: Pending[] = [];
  const unlisted: ImportProgress['unlisted'] = [];
  for (const agent of agents) {
    for (const archived of [false, true]) {
      try {
        const sessions = await host.nativeSessions(agent, { limit: EVERY, archived });
        if (sessions.length >= EVERY) throw new Error('会话列表太长，无法一次读完');
        for (const session of sessions) {
          if (!session.imported) pending.push({ agent, nativeId: session.nativeId, archived });
        }
      } catch (error) {
        // One that keeps no sessions OrZen can read has none; one that failed to list them is unreadable.
        if (!(error instanceof HostError && error.code === 'unsupported')) unlisted.push({ agent, error: errorText(error) });
        break;
      }
    }
  }
  return { pending, unlisted };
}

export interface SelectionProgress extends ImportProgress {
  id: string;
  succeeded: string[];
}

interface StoredProgress extends ImportProgress {
  id?: string;
  succeeded?: string[];
}

/// Each window submits the whole job in one request. The first-start choice and the manual job
/// have separate progress. The queue is saved once, before reading any individual session.
export class ImportJob {
  #host: HostApi;
  #places: () => ImportPlaces;
  #key: 'all' | 'selection';
  #progress: StoredProgress | null;
  #pushedAt = 0;
  #stop = new AbortController();

  constructor(host: HostApi, places: () => ImportPlaces, key: 'all' | 'selection') {
    this.#host = host;
    this.#places = places;
    this.#key = key;
    this.#progress = host.state.get<StoredProgress>(key);
  }

  get progress(): StoredProgress | null { return this.#progress; }

  resume(): void {
    if (this.#progress?.running && !this.#stop.signal.aborted) this.#launch(this.#progress);
  }

  stop(): void { this.#stop.abort(); }

  start(agents: string[], selection?: { id: string; entries: Pending[] }): StoredProgress {
    if (selection && this.#progress?.id === selection.id) return this.#progress;
    if (this.#progress?.running) {
      if (selection) throw new HostError('busy', '还有一批手动导入正在进行');
      return this.#progress;
    }
    this.#host.state.set(this.#key + '.queue', selection?.entries ?? null);
    const progress: StoredProgress = {
      running: true, agents, total: selection?.entries.length ?? 0, done: 0, imported: 0, failed: [], unlisted: [],
      startedAt: new Date().toISOString(), finishedAt: null, ...(selection ? { id: selection.id, succeeded: [] } : {})
    };
    this.#progress = progress;
    this.#save(true);
    this.#launch(progress);
    return progress;
  }

  #launch(progress: StoredProgress): void {
    void this.#run(progress).catch(error => {
      if (this.#stop.signal.aborted) return;
      this.#host.log('import.job.failed', { error: errorText(error) });
      progress.unlisted.push({ agent: '', error: errorText(error) });
      this.#finish(progress);
    });
  }

  async #run(progress: StoredProgress): Promise<void> {
    const signal = this.#stop.signal;
    let queue = this.#host.state.get<Pending[]>(this.#key + '.queue');
    if (!queue) {
      const { pending, unlisted } = await pendingSessions(this.#host, progress.agents);
      signal.throwIfAborted();
      queue = pending;
      progress.total = pending.length;
      progress.unlisted = unlisted;
      this.#host.state.set(this.#key + '.queue', queue);
      this.#save(true);
    }
    const places = this.#places();
    while (progress.done < queue.length) {
      signal.throwIfAborted();
      const { agent, nativeId, archived, cwd, repair } = queue[progress.done]!;
      try {
        await this.#host.importSession(agent, nativeId, { ...places, archived, cwd, repair, signal, existing: true });
        progress.imported += 1;
        progress.succeeded?.push(nativeId);
      } catch (error) {
        signal.throwIfAborted();
        progress.failed.push({ agent, nativeId, error: errorText(error) });
      }
      progress.done += 1;
      this.#save(false);
    }
    signal.throwIfAborted();
    this.#finish(progress);
  }

  #finish(progress: StoredProgress): void {
    progress.running = false;
    progress.finishedAt = new Date().toISOString();
    this.#save(true);
    this.#host.state.set(this.#key + '.queue', null);
  }

  #save(now: boolean): void {
    if (this.#stop.signal.aborted) return;
    if (!now && Date.now() - this.#pushedAt < PUSH_EVERY_MS) return;
    this.#pushedAt = Date.now();
    this.#host.state.set(this.#key, this.#progress);
    if (this.#key === 'all') this.#host.push({ all: true }, 'progress', this.#progress);
  }
}
