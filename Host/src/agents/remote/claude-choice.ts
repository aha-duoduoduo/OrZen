import type {
  AgentCommand, AgentDriver, AgentEvent, AgentLogin, AgentSession, AgentStatus, BranchInput, BranchResult, ContextLimit, GenerateInput,
  LimitsRead, LoginFlow, NativeHistory, NativeSessionSummary, OpenSessionOptions, ResetOutcome, SessionListing, UsageLimits
} from '../../contracts/agents.ts';
import type { SettingSpec } from '../../contracts/extensions.ts';
import type { MachineNetwork } from '../../contracts/machines.ts';
import type { RemoteDriver } from './driver.ts';
import { mergeMemory } from './memory.ts';

/// The option's value for this machine's own Claude Code; any other is a machine's Host id.
export const THIS_MACHINE = 'local';
const MACHINE_OPTION = 'machine';

/// Claude Code as this machine uses it: its own, or another machine's (`RemoteDriver`), as the
/// option `machine` says. A change takes effect at once: sessions
/// open from then on go to the one chosen, those open go on where they are. This machine's own
/// program, sign-in check and native settings stay its own whichever is used, for the first
/// start, updates and the settings that are kept on each machine.
export class ClaudeChoice implements AgentDriver {
  readonly id = 'claude-code';
  readonly name = 'Claude Code';
  readonly askingMode = 'default';
  readonly local: AgentDriver;
  readonly #remote: RemoteDriver;
  /// What is used when nothing was chosen.
  readonly #automatic: string;
  #machines: MachineNetwork | null = null;
  #chosen: string;
  /// By folder, the memory the machine running Claude Code for it kept there, taken over.
  #gathered = new Map<string, Promise<void>>();

  constructor(local: AgentDriver, remote: RemoteDriver, automatic: string) {
    this.local = local;
    this.#remote = remote;
    this.#automatic = automatic;
    this.#chosen = automatic;
  }

  get capabilities() { return this.local.capabilities; }
  get program() { return this.local.program; }
  get nativeConfig() { return this.local.nativeConfig; }

  /// Whether this machine runs its own Claude Code now.
  get usesLocal(): boolean {
    return this.#chosen === THIS_MACHINE;
  }

  /// Which machine, when there is another to choose, then how it runs there: another machine's
  /// options are that machine's.
  get options(): SettingSpec[] {
    const machine = this.#machineOption();
    return [...(machine.choices!.length > 1 ? [machine] : []), ...(this.usesLocal ? this.local.options ?? [] : this.#remote.options)];
  }

  attach(machines: MachineNetwork): void {
    this.#machines = machines;
    this.#remote.attach(machines);
  }

  configure(values: Record<string, unknown>): void {
    const chosen = typeof values[MACHINE_OPTION] === 'string' && values[MACHINE_OPTION] ? values[MACHINE_OPTION] as string : this.#automatic;
    this.#chosen = chosen;
    if (chosen !== THIS_MACHINE) this.#remote.use(chosen);
    this.local.configure?.(values);
  }

  #machineOption(): SettingSpec {
    const machines = (this.#machines?.list() ?? []).filter(machine => machine.id !== this.#machines?.id);
    const automatic = this.#automatic === THIS_MACHINE ? THIS_MACHINE : this.#machines?.find(this.#automatic)?.id ?? this.#automatic;
    const choices = [{ value: THIS_MACHINE, label: '这台主机' }, ...machines.map(machine => ({ value: machine.id, label: machine.name }))];
    // A machine named before it was enrolled, by the name it was given.
    if (!choices.some(choice => choice.value === automatic)) choices.push({ value: automatic, label: automatic });
    return {
      key: MACHINE_OPTION, label: '使用的主机', type: 'choice', default: automatic, choices,
      description: '借用另一台主机时，用那台主机的登录和额度，文件和命令仍在这台主机上'
    };
  }

  #used(): AgentDriver {
    return this.usesLocal ? this.local : this.#remote;
  }

  async status(): Promise<AgentStatus> {
    return this.#used().status();
  }

  open(options: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AgentSession> {
    return this.#used().open(options, listener);
  }

  async login(): Promise<AgentLogin | null> {
    return this.usesLocal ? await this.local.login?.() ?? null : null;
  }

  async startLogin(): Promise<LoginFlow> {
    if (!this.usesLocal || !this.local.startLogin) throw new Error('用的是另一台主机的 Claude Code，在那台主机上登录');
    return this.local.startLogin();
  }

  async signedIn(): Promise<boolean | null> {
    return await this.local.signedIn?.() ?? null;
  }

  updated(): void {
    this.local.updated?.();
  }

  async rulesFile(): Promise<string | null> {
    return this.usesLocal ? await this.local.rulesFile?.() ?? null : null;
  }

  /// The memory stays on this machine, where its own Claude Code keeps it, whether or not that is
  /// installed or used: another machine's works on it through this one's tools, so the project
  /// has one memory whichever runs. What that machine kept for the folder before is merged in
  /// first, once.
  async memoryFolder(cwd: string): Promise<string | null> {
    const folder = await this.local.memoryFolder?.(cwd) ?? null;
    if (folder && !this.usesLocal) await this.#gather(cwd, folder);
    return folder;
  }

  /// Another machine's sessions are told of it: their own memory would be one on that machine.
  readsMemory(): boolean {
    return this.usesLocal;
  }

  async #gather(cwd: string, folder: string): Promise<void> {
    let gathering = this.#gathered.get(cwd);
    if (!gathering) {
      this.#gathered.set(cwd, gathering = (async () => {
        const files = await this.#remote.leftMemory(cwd);
        if (!files) throw new Error('not reached');
        if (!files.length) return;
        await mergeMemory(folder, files);
        await this.#remote.memoryTaken(cwd, files.map(file => file.name));
      })());
      // Asked again next time: that machine was away, or its Host has no such call yet.
      gathering.catch(() => this.#gathered.delete(cwd));
    }
    await gathering.catch(() => undefined);
  }

  limits(options?: LimitsRead): Promise<UsageLimits | null> { return this.#used().limits!(options); }
  /// The used one's alone: sessions of the other may still run, on the other account.
  onLimits(listener: (limits: UsageLimits) => void): void {
    for (const driver of [this.local, this.#remote]) driver.onLimits?.(limits => { if (driver === this.#used()) listener(limits); });
  }
  resetLimits(reset: string): Promise<ResetOutcome> { return this.#used().resetLimits!(reset); }
  queryResets(): Promise<void> { return this.#used().queryResets!(); }
  branch(input: BranchInput): Promise<BranchResult> { return this.#used().branch!(input); }
  listSessions(options: SessionListing): Promise<NativeSessionSummary[]> { return this.#used().listSessions!(options); }
  readSession(nativeId: string): Promise<NativeHistory> { return this.#used().readSession!(nativeId); }
  contextLimit(model: string | null, cwd: string): Promise<ContextLimit | null> { return this.#used().contextLimit!(model, cwd); }
  compactionSummary(nativeId: string, cwd: string): Promise<string | null> { return this.#used().compactionSummary!(nativeId, cwd); }
  deleteSession(nativeId: string, cwd: string): Promise<void> { return this.#used().deleteSession!(nativeId, cwd); }
  moveSession(nativeId: string, from: string, to: string): Promise<string> { return this.#used().moveSession!(nativeId, from, to); }
  commands(cwd: string): Promise<AgentCommand[]> { return this.#used().commands!(cwd); }
  generate(input: GenerateInput): Promise<string> { return this.#used().generate!(input); }

  async stop(): Promise<void> {
    await this.#remote.stop();
  }
}
