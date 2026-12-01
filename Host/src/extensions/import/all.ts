import type { HostApi } from '../../contracts/extensions.ts';
import { errorText } from '../../contracts/errors.ts';

/// Every session an agent keeps: the listings take a count, and none keeps this many.
const EVERY = 1_000_000;
/// Progress reaches the apps at most this often while sessions come in, and once at the end.
const PUSH_EVERY_MS = 500;

export interface ImportProgress {
  running: boolean;
  agents: string[];
  /// Sessions found that no conversation holds yet; 0 while the agents are still listed.
  total: number;
  /// Of those, how many have been tried.
  done: number;
  imported: number;
  failed: { agent: string; nativeId: string; error: string }[];
  /// An agent whose sessions could not be listed, with why.
  unlisted: { agent: string; error: string }[];
  startedAt: string;
  finishedAt: string | null;
}

interface Pending { agent: string; nativeId: string; archived: boolean }

/// Which sessions come in as chats: the import's settings `chatRoots` and `chatFolders`.
export interface ImportPlaces { chatRoots: string[]; chatFolders: string[] }

/// The sessions of these agents no conversation holds yet, archived ones too, and the agents whose
/// sessions could not be listed.
export async function pendingSessions(host: HostApi, agents: string[]): Promise<{ pending: Pending[]; unlisted: { agent: string; error: string }[] }> {
  const pending: Pending[] = [];
  const unlisted: { agent: string; error: string }[] = [];
  for (const agent of agents) {
    try {
      for (const archived of [false, true]) {
        for (const session of await host.nativeSessions(agent, { limit: EVERY, archived })) {
          if (!session.imported) pending.push({ agent, nativeId: session.nativeId, archived });
        }
      }
    } catch (error) {
      unlisted.push({ agent, error: errorText(error) });
    }
  }
  return { pending, unlisted };
}

/// Imports every session the agents keep that is not in yet, archived ones archived, one after
/// another in the Host: the app that asked can go away meanwhile. One import at a time; asked
/// again while it runs, it goes on as it is.
export class ImportAll {
  #host: HostApi;
  #places: () => ImportPlaces;
  #progress: ImportProgress | null = null;
  #pushedAt = 0;

  constructor(host: HostApi, places: () => ImportPlaces) {
    this.#host = host;
    this.#places = places;
  }

  /// The running import, or the last one; null before any.
  get progress(): ImportProgress | null {
    return this.#progress;
  }

  start(agents: string[]): ImportProgress {
    if (this.#progress?.running) return this.#progress;
    const progress: ImportProgress = {
      running: true, agents, total: 0, done: 0, imported: 0, failed: [], unlisted: [], startedAt: new Date().toISOString(), finishedAt: null
    };
    this.#progress = progress;
    void this.#run(progress).catch(error => this.#host.log('import.all.failed', { error: errorText(error) }));
    return progress;
  }

  async #run(progress: ImportProgress): Promise<void> {
    try {
      const { pending, unlisted } = await pendingSessions(this.#host, progress.agents);
      progress.unlisted.push(...unlisted);
      progress.total = pending.length;
      this.#push(true);
      for (const { agent, nativeId, archived } of pending) {
        try {
          await this.#host.importSession(agent, nativeId, { ...this.#places(), archived });
          progress.imported += 1;
        } catch (error) {
          progress.failed.push({ agent, nativeId, error: errorText(error) });
        }
        progress.done += 1;
        this.#push(false);
      }
    } finally {
      progress.running = false;
      progress.finishedAt = new Date().toISOString();
      this.#push(true);
    }
  }

  #push(now: boolean): void {
    if (!now && Date.now() - this.#pushedAt < PUSH_EVERY_MS) return;
    this.#pushedAt = Date.now();
    this.#host.push({ all: true }, 'progress', this.#progress);
  }
}
