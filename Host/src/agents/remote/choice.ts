import type {
  AgentDriver, AgentEvent, AgentLogin, AgentSession, AgentStatus, LoginFlow, NativeSessionSummary, OpenSessionOptions, SessionListing, UsageLimits
} from '../../contracts/agents.ts';
import type { MachineNetwork } from '../../contracts/machines.ts';
import { sep } from 'node:path';
import { REMOTE_WORKSPACES, type LentHeld, type LentMethod } from '../../contracts/remote-channel.ts';
import type { ConversationCommands } from './commands.ts';
import type { RemoteDriver } from './driver.ts';
import { mergeMemory } from './memory.ts';
import { unlessGivenUp } from '../../contracts/errors.ts';

const SIGNED_IN_FRESH_MS = 30_000;

/// An agent this machine runs itself when it is installed and signed in here, and otherwise borrows
/// from another of the owner's machines that lends it (`RemoteDriver`): nothing to choose, so no
/// setting. A conversation whose session is on another machine stays with it (`OpenSessionOptions.state`).
class Borrowable implements Pick<AgentDriver, Both> {
  readonly local: AgentDriver;
  readonly remote: RemoteDriver;
  #usesLocal = true;
  #localUsable = false;
  /// Whether it is signed in here, asked at most every 30 seconds: some agents start their program to say.
  #signedIn: { at: number; answer: Promise<boolean | null> } | null = null;
  #gathered = new Map<string, Promise<void>>();

  constructor(local: AgentDriver, remote: RemoteDriver) {
    this.local = local;
    this.remote = remote;
  }

  get askingMode() { return this.usesLocal ? this.local.askingMode : this.remote.askingMode ?? this.local.askingMode; }

  /// Where this machine's own runs: another's keeps its folder there.
  get directory() { return this.usesLocal ? this.local.directory?.bind(this.local) : undefined; }

  get usesLocal(): boolean {
    return this.#usesLocal;
  }

  attach(machines: MachineNetwork, commands: ConversationCommands, onChanged?: () => void): void {
    this.remote.attach(machines, commands, onChanged ? () => { if (!this.#localUsable) onChanged(); } : undefined);
  }

  /// This machine's own when it can run here; another machine's when one lends it; otherwise this
  /// one's own all the same, which says what is missing here.
  async status(): Promise<AgentStatus> {
    const own = await this.local.status();
    const usable = own.available && await this.#signedInHere() !== false;
    this.#localUsable = usable;
    if (!usable) {
      const borrowed = await this.remote.status();
      if (this.remote.borrowing) {
        this.#usesLocal = false;
        return borrowed;
      }
    }
    this.#usesLocal = true;
    return own;
  }

  #signedInHere(): Promise<boolean | null> {
    if (!this.#signedIn || Date.now() - this.#signedIn.at > SIGNED_IN_FRESH_MS) {
      this.#signedIn = { at: Date.now(), answer: this.local.signedIn?.().catch(() => null) ?? Promise.resolve(null) };
    }
    return this.#signedIn.answer;
  }

  /// The machine a session is on, or a new one would be; null for this one.
  lenderOf(state: unknown): string | null {
    return this.remote.holds(state) || !this.usesLocal ? this.remote.lenderOf(state) : null;
  }

  #used(): AgentDriver {
    return this.usesLocal ? this.local : this.remote;
  }

  async open(options: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AgentSession> {
    if (this.remote.holds(options.state)) return this.remote.open(options, listener);
    await unlessGivenUp(this.status(), options.signal);
    if (this.usesLocal || !options.nativeId) return this.#used().open(options, listener);
    // This machine's own session, whose agent cannot run here now, goes on there from what the
    // conversation hands it; one borrowed before sessions kept where they were goes on where it is.
    const found = await unlessGivenUp(this.remote.locate(options.nativeId, options.state).catch(() => null), options.signal);
    if (found) {
      const session = await this.remote.open({ ...options, state: found }, listener);
      listener({ type: 'state', state: found });
      return session;
    }
    const { history: _history, ...fresh } = options;
    return this.remote.open({ ...fresh, nativeId: null, state: null }, listener);
  }

  /// One this machine's agent could not go on with, kept here only by a version that did not note
  /// where sessions were, on whichever of the owner's machines has it.
  async sessionElsewhere(nativeId: string, state: unknown): Promise<unknown | null> {
    return this.remote.holds(state) ? null : this.remote.locate(nativeId, state);
  }

  /// One that kept no machine is this machine's own, unless it was borrowed before sessions kept
  /// where they are: given its id, it is this machine's where its agent here has it or none has it,
  /// otherwise the one of the owner's machines that has it; it throws when that cannot be told.
  /// Without its id, where the agent is used.
  async forSession(state: unknown, nativeId?: string): Promise<AgentDriver | null> {
    if (this.remote.holds(state)) return this.remote.forSession(state);
    if (!nativeId) {
      await this.status();
      return null;
    }
    if (!this.local.sessionMetadata) return this.local;
    const here = await this.local.sessionMetadata(nativeId).then(Boolean, () => null);
    if (here) return this.local;
    const found = await this.remote.locate(nativeId, state);
    if (found) return this.remote.forSession(found);
    if (here === null) throw new Error(`说不出这台主机的 ${this.local.name} 有没有这个会话`);
    return this.local;
  }

  /// Asked when it cannot be told where the session is: one that does not have it has nothing to end.
  async endWork(nativeId: string, turns?: string[]): Promise<void | 'away'> {
    const [, there] = await Promise.all([this.local.endWork?.(nativeId, turns), this.remote.has('endWork') ? this.remote.endWork(nativeId, turns) : undefined]);
    return there;
  }

  async login(): Promise<AgentLogin | null> {
    return this.usesLocal ? await this.local.login?.() ?? null : null;
  }

  async startLogin(): Promise<LoginFlow> {
    if (!this.usesLocal || !this.local.startLogin) throw new Error(`用的是 ${this.remote.lender?.name ?? '另一台主机'} 的 ${this.local.name}，在那台主机上登录`);
    return this.local.startLogin();
  }

  async signedIn(): Promise<boolean | null> {
    return await this.local.signedIn?.() ?? null;
  }

  updated(): void {
    this.local.updated?.();
    this.#signedIn = null;
    this.remote.refresh();
  }

  async rulesFile(): Promise<string | null> {
    return this.usesLocal ? await this.local.rulesFile?.() ?? null : null;
  }

  /// The memory stays on this machine, where its own agent keeps it, whether or not that is
  /// installed or used: another machine's works on it through this one's tools, so the project
  /// has one memory whichever runs. What that machine kept for the folder before is merged in
  /// first, once.
  async memoryFolder(cwd: string): Promise<string | null> {
    // Which machine's runs decides whether it reads the memory itself (`readsMemory`), asked next.
    await this.status().catch(() => null);
    const folder = await this.local.memoryFolder?.(cwd) ?? null;
    if (folder && !this.usesLocal) await this.#gather(cwd, folder);
    return folder;
  }

  /// Whether a session with that state, run where it opens (`open`), reads the memory itself.
  readsMemory(state?: unknown): boolean {
    return this.usesLocal && !this.remote.holds(state) ? this.local.readsMemory?.() ?? true : false;
  }

  async #gather(cwd: string, folder: string): Promise<void> {
    let gathering = this.#gathered.get(cwd);
    if (!gathering) {
      this.#gathered.set(cwd, gathering = (async () => {
        const files = await this.remote.leftMemory(cwd);
        if (!files) throw new Error('not reached');
        if (!files.length) return;
        await mergeMemory(folder, files);
        await this.remote.memoryTaken(cwd, files.map(file => file.name));
      })());
      gathering.catch(() => this.#gathered.delete(cwd));
    }
    await gathering.catch(() => undefined);
  }

  onLimits(listener: (limits: UsageLimits) => void): void {
    for (const driver of [this.local, this.remote]) driver.onLimits?.(limits => { if (driver === this.#used()) listener(limits); });
  }

  /// This machine's own sessions: not those it ran for another machine, which are that machine's.
  async listSessions(options: SessionListing): Promise<NativeSessionSummary[]> {
    const sessions = await this.#used().listSessions!(options);
    return this.usesLocal ? sessions.filter(session => !session.cwd?.includes(`${sep}${REMOTE_WORKSPACES}${sep}`)) : sessions;
  }

  async stop(): Promise<void> {
    await Promise.all([this.local.stop?.(), this.remote.stop()]);
  }
}

export type BorrowableAgent = AgentDriver & { readonly local: AgentDriver; readonly remote: RemoteDriver; readonly usesLocal: boolean; attach(machines: MachineNetwork, commands: ConversationCommands, onChanged?: () => void): void; lenderOf(state: unknown): string | null };

/// Whose each member of the agent is: this machine's own agent's ('here'), the one in use, here or
/// lent ('used': where it is lent, there only when the lender's has it, `LENT`), or worked out
/// here from both ('both'). Every member is named, so one added to AgentDriver is decided here.
const ROUTES = {
  id: 'here', name: 'here', capabilities: 'used', options: 'used', configure: 'here', status: 'both', ownModel: 'used', askingMode: 'both',
  lends: 'here', projectRules: 'used', open: 'both', forSession: 'both', sessionElsewhere: 'both', limits: 'used', onLimits: 'both', rulesFile: 'both', resetLimits: 'used', queryResets: 'used',
  login: 'both', startLogin: 'both', commands: 'used', generate: 'used', contextLimit: 'used', directory: 'both', memoryFolder: 'both',
  readsMemory: 'both', program: 'here', signedIn: 'both', updated: 'both', compactionSummary: 'used', branch: 'used', listSessions: 'both',
  readSession: 'used', sessionMetadata: 'used', historyAttachments: 'used', endWork: 'both', deleteSession: 'used', moveSession: 'used', nativeConfig: 'here', stop: 'both'
} as const satisfies { readonly [K in keyof AgentDriver]-?: K extends LentMethod | LentHeld | 'capabilities' ? 'used' | 'both' : 'here' | 'both' };

type Both = { [K in keyof typeof ROUTES]: typeof ROUTES[K] extends 'both' ? K : never }[keyof typeof ROUTES];

/// The agent as callers see it: an optional member is there only when the agent in use has it, as
/// callers ask before they call one (`driver.branch?.(…)`).
export function borrowable(local: AgentDriver, remote: RemoteDriver): BorrowableAgent {
  const agent = new Borrowable(local, remote);
  return new Proxy(agent, {
    get(target, key) {
      const route = typeof key === 'string' && Object.hasOwn(ROUTES, key) ? ROUTES[key as keyof typeof ROUTES] : 'both';
      const source = route === 'here' || (route === 'used' && target.usesLocal) ? target.local
        : route === 'used' ? (key === 'capabilities' || target.remote.has(key as LentMethod | LentHeld) ? target.remote : null)
        : target;
      if (!source) return undefined;
      const value = Reflect.get(source, key, source);
      return typeof value === 'function' ? value.bind(source) : value;
    }
  }) as unknown as BorrowableAgent;
}
