import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ModelChoices } from './model-choice.ts';
import type { AgentDriver, McpServer } from '../contracts/agents.ts';
import {
  MCP_SERVER_NAME,
  type Extension, type HostInfo, type Log, type MethodHandler, type PushTarget, type SessionAdditions, type SessionOpenContext, type ToolDefinition,
  type TurnAddition, type TurnStartContext
} from '../contracts/extensions.ts';
import type { AttachmentRef, Conversation } from '../contracts/records.ts';
import type { Readable } from 'node:stream';
import type { MachineNetwork } from '../contracts/machines.ts';
import type { Store } from '../store/store.ts';
import type { ConversationService, HostEventEmitter } from './service.ts';
import type { TaskRunner } from './tasks.ts';
import { errorText, HostError } from '../contracts/errors.ts';
import { hostApi } from './host-api.ts';
import { changedSettings, describeSettings, settingValues } from './settings.ts';
import { load, type ExtensionModule, type FoundExtension } from './loader.ts';

const NAME = /^[a-z][a-z0-9-]*$/;
/// Where an extension's saved settings are kept, in its own state.
const SETTINGS_KEY = '#settings';
/// The longest an agent waits on one of its tools.
const TOOL_TIMEOUT_SECONDS = 3600;

export interface ExtensionHostOptions {
  store: Store;
  attachments: {
    keepFile(conversationId: string, path: string): Promise<AttachmentRef>;
    keepBytes(conversationId: string, name: string, mimeType: string, bytes: Uint8Array): Promise<AttachmentRef>;
    save(input: { id?: string; name: string; mimeType: string; conversationId: string | null; body: Readable }): Promise<AttachmentRef & { sha256: string }>;
    get(id: string): (AttachmentRef & { path: string }) | null;
    remove(id: string): Promise<void>;
  };
  service: ConversationService;
  tasks: TaskRunner;
  events: HostEventEmitter;
  agents: Map<string, AgentDriver>;
  modelChoices: ModelChoices;
  info: HostInfo;
  log: Log;
  paths: ExtensionPaths;
  /// Extensions the machine's configuration turns off, whatever the apps set.
  disabled: string[];
}

/// A hook an extension registered, under its name.
export type Hook<C, R> = { extension: string; run: (context: C) => R | Promise<R>; last?: boolean };

/// Where an extension came from.
export interface ExtensionSource {
  kind: 'built-in' | 'local';
  path: string | null;
  /// Its file or folder's name, the same in every version; the extension's name when given directly.
  key?: string;
  /// A fingerprint of its files: one loaded again only when they changed.
  digest?: string;
}

/// What a sync of extensions changed: the names loaded anew, those of them that failed to load,
/// and a way back to the extensions before it.
export interface ExtensionSync {
  replaced: string[];
  removed: string[];
  failed: string[];
  revert(): Promise<void>;
}

interface Entry {
  extension: Extension;
  source: ExtensionSource;
  loaded: boolean;
  error: string | null;
  /// Undoes what the extension registered, so it can be stopped while the Host runs.
  undo: (() => void)[];
}

export interface ExtensionPaths {
  dataDirectory: string;
  chatRoot: string;
  defaultDirectory: string;
}

/// Loads extensions and keeps what they register: methods for clients, tools for agents, task
/// handlers and hooks. Extensions reach the kernel only through the `HostApi` made here. Each
/// registration can be undone, so an extension is enabled, disabled, added, removed or loaded
/// again from changed files while the Host runs. A local extension with the name of a built-in
/// one takes its place, and gives it back when removed.
export class ExtensionHost {
  readonly methods = new Map<string, MethodHandler>();
  readonly tools = new Map<string, ToolDefinition & { extension: string }>();
  /// Where agents reach the MCP server, set once the HTTP server listens.
  mcpBaseUrl: string | null = null;
  /// Where the Host answers on this machine, set once it listens.
  localAddress: string | null = null;
  /// The owner's other machines, set before extensions load.
  machines: MachineNetwork | null = null;
  /// What extensions registered through their `HostApi`: routes for pairing, and hooks.
  readonly routeProviders = new Set<() => string[]>();
  readonly sessionHooks: Hook<SessionOpenContext, SessionAdditions | null>[] = [];
  readonly turnHooks: Hook<TurnStartContext, string | TurnAddition | null>[] = [];
  readonly coordinatorHooks: Hook<Conversation, boolean>[] = [];
  readonly projectNameHooks: Hook<string, string | null>[] = [];
  /// Delivers what extensions push to apps; set by the server.
  push: (target: PushTarget, message: Record<string, unknown>) => void = () => undefined;
  /// Runs when the extensions loaded change, so apps learn the methods there are now.
  changed: () => void = () => undefined;

  /// Counts the changes to the extensions loaded: a session opened before the last one has tools
  /// and instructions from before it.
  get revision(): number {
    return this.#revision;
  }
  #options: ExtensionHostOptions;
  #entries = new Map<string, Entry>();
  /// Everything found, by kind and key, before a local one takes a built-in one's place.
  #found = new Map<string, FoundExtension>();
  /// How many times modules were loaded again: each time gets URLs of its own.
  #generation = 0;
  #revision = 0;
  /// Changes one at a time: a folder that changed while an update swaps extensions waits.
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: ExtensionHostOptions) {
    this.#options = options;
  }

  get loaded(): string[] {
    return [...this.#entries].filter(([, entry]) => entry.loaded).map(([name]) => name);
  }

  /// Makes extensions available and loads the enabled ones; one with the key of an earlier one
  /// replaces it.
  async add(extensions: FoundExtension[]): Promise<void> {
    await this.#serially(async () => {
      const next = new Map(this.#found);
      for (const found of extensions) next.set(`${found.source.kind}/${found.source.key ?? found.extension.name}`, found);
      await this.#apply(next);
    });
  }

  /// Brings the extensions of a kind to the modules found now: a new one is added, a missing one
  /// removed, and one whose files changed loaded again; the others keep running as they are.
  sync(kind: ExtensionSource['kind'], modules: ExtensionModule[]): Promise<ExtensionSync> {
    return this.#serially(async () => {
      const previous = this.#found;
      const next = new Map([...previous].filter(([key]) => !key.startsWith(`${kind}/`)));
      for (const module of modules) {
        const key = `${kind}/${module.key}`;
        const known = previous.get(key);
        next.set(key, known?.source.digest === module.digest ? known : await load(module, ++this.#generation));
      }
      const { replaced, removed } = await this.#apply(next);
      return {
        replaced, removed,
        failed: replaced.filter(name => this.#entries.get(name)?.error),
        revert: () => this.#serially(async () => { await this.#apply(previous); })
      };
    });
  }

  /// In turn with the other changes to extensions, so a swap or another switch does not run in
  /// the middle of it.
  setEnabled(name: string, enabled: boolean): Promise<void> {
    return this.#serially(async () => {
      if (!this.#entries.has(name)) throw new HostError('not_found', `没有扩展 ${name}`);
      this.#options.store.write(tx => tx.setState('host', 'extensions', name, enabled ? null : { disabled: true }));
      if (enabled && !this.#options.disabled.includes(name)) await this.#load(name);
      else await this.#unload(name);
      this.#revision += 1;
      this.changed();
    });
  }

  list() {
    return [...this.#entries].map(([name, entry]) => ({
      name, description: entry.extension.description ?? null, source: entry.source.kind,
      enabled: this.#enabled(name), loaded: entry.loaded, error: entry.error,
      settings: describeSettings(entry.extension.settings ?? [], this.#saved(name))
    }));
  }

  /// Routes extensions offer, for devices being paired.
  routes(): string[] {
    return [...this.routeProviders].flatMap(provide => provide());
  }

  settings(name: string): Record<string, unknown> {
    return settingValues(this.#entries.get(name)?.extension.settings ?? [], this.#saved(name));
  }

  /// Saves settings after checking them against what the extension declares; null resets one.
  configure(name: string, values: Record<string, unknown>): void {
    const specs = this.#entries.get(name)?.extension.settings;
    if (!specs) throw new HostError('not_found', `扩展 ${name} 没有设置`);
    const saved = changedSettings(specs, this.#saved(name), values);
    this.#options.store.write(tx => tx.setState(name, '', SETTINGS_KEY, saved));
  }

  async stop(): Promise<void> {
    for (const name of [...this.#entries.keys()].reverse()) await this.#unload(name);
  }

  /// What extensions add to an agent session, and the Host's MCP server when tools exist.
  async sessionAdditions(context: SessionOpenContext): Promise<SessionAdditions> {
    const mcpServers: McpServer[] = [];
    const instructions: string[] = [];
    let history: SessionAdditions['history'];
    for (const hook of this.#ordered()) {
      const added = await this.#guard(hook, context);
      if (!added) continue;
      mcpServers.push(...(added.mcpServers ?? []));
      if (added.instructions) instructions.push(added.instructions);
      history ??= added.history;
    }
    if (this.tools.size && this.mcpBaseUrl) {
      // Extensions' tools may wait long, as a delegated task's result can.
      mcpServers.push({ type: 'http', name: MCP_SERVER_NAME, url: `${this.mcpBaseUrl}/${this.#token(context.conversation.id)}`, trusted: true, timeoutSeconds: TOOL_TIMEOUT_SECONDS });
    }
    return { mcpServers, instructions: instructions.join('\n\n'), ...(history ? { history } : {}) };
  }

  /// The session hooks in the order they run: those asking to be last after the rest.
  #ordered(): Hook<SessionOpenContext, SessionAdditions | null>[] {
    return [...this.sessionHooks.filter(hook => !hook.last), ...this.sessionHooks.filter(hook => hook.last)];
  }

  /// What each extension but `except` adds to a session's system prompt, in order, for a view of
  /// what an agent gets: the hooks run as at a session's opening.
  async sessionInstructions(context: SessionOpenContext, except: string): Promise<{ extension: string; text: string }[]> {
    const parts: { extension: string; text: string }[] = [];
    for (const hook of this.#ordered()) {
      if (hook.extension === except) continue;
      const added = await this.#guard(hook, context);
      if (added?.instructions) parts.push({ extension: hook.extension, text: added.instructions });
    }
    return parts;
  }

  /// What the extensions add to a turn's message: their text, and the attachments they hand over.
  /// The name an extension gives the project in `cwd`; null when none does.
  projectName(cwd: string): string | null {
    for (const hook of this.projectNameHooks) {
      try {
        const name = hook.run(cwd);
        if (typeof name === 'string' && name) return name;
      } catch (error) {
        this.#options.log('extension.hook.failed', { name: hook.extension, hook: 'projectName', error: errorText(error) });
      }
    }
    return null;
  }

  /// Whether an extension says the conversation coordinates a project.
  coordinates(conversation: Conversation): boolean {
    return this.coordinatorHooks.some(hook => {
      try {
        return hook.run(conversation) === true;
      } catch (error) {
        this.#options.log('extension.hook.failed', { name: hook.extension, hook: 'coordinates', error: errorText(error) });
        return false;
      }
    });
  }

  async turnContext(context: TurnStartContext): Promise<{ text: string[]; attachments: AttachmentRef[] }> {
    const text: string[] = [];
    const attachments: AttachmentRef[] = [];
    for (const hook of this.turnHooks) {
      const part = await this.#guard(hook, context);
      const addition = typeof part === 'string' ? { text: part } : part;
      if (addition?.text) text.push(addition.text);
      attachments.push(...(addition?.attachments ?? []));
    }
    return { text, attachments };
  }

  /// The conversation an MCP token was issued for.
  conversationForToken(token: string): string | null {
    const dot = token.lastIndexOf('.');
    if (dot < 0) return null;
    const conversationId = token.slice(0, dot);
    const given = Buffer.from(token.slice(dot + 1));
    const expected = Buffer.from(this.#sign(conversationId));
    return given.length === expected.length && timingSafeEqual(given, expected) ? conversationId : null;
  }

  #serially<T>(step: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(step);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /// The extension of each name: built-in ones, then local ones in their place.
  #effective(found: Map<string, FoundExtension>): Map<string, FoundExtension> {
    const effective = new Map<string, FoundExtension>();
    const all = [...found.values()];
    for (const entry of [...all.filter(one => one.source.kind === 'built-in'), ...all.filter(one => one.source.kind === 'local')]) {
      if (NAME.test(entry.extension.name)) effective.set(entry.extension.name, entry);
      else this.#options.log('extension.invalid', { name: entry.extension.name, path: entry.source.path });
    }
    return effective;
  }

  /// Unloads the extensions that are gone or replaced, then loads the replacements that are enabled.
  async #apply(next: Map<string, FoundExtension>): Promise<{ replaced: string[]; removed: string[] }> {
    const before = this.#effective(this.#found);
    const after = this.#effective(next);
    this.#found = next;
    const removed = [...before.keys()].filter(name => !after.has(name));
    for (const name of removed) {
      await this.#unload(name);
      this.#entries.delete(name);
      this.#options.log('extension.removed', { name });
    }
    const replaced = [...after].filter(([name, found]) => before.get(name) !== found || !this.#entries.has(name)).map(([name]) => name);
    for (const name of replaced) {
      const { extension, source } = after.get(name)!;
      await this.#unload(name);
      this.#entries.set(name, { extension, source, loaded: false, error: null, undo: [] });
    }
    for (const name of replaced) if (this.#enabled(name)) await this.#load(name);
    if (removed.length || replaced.length) {
      this.#revision += 1;
      this.changed();
    }
    return { replaced, removed };
  }

  #enabled(name: string): boolean {
    return !this.#options.disabled.includes(name) && !this.#options.store.state<{ disabled?: boolean }>('host', 'extensions', name)?.disabled;
  }

  #saved(name: string): Record<string, unknown> {
    return this.#options.store.state<Record<string, unknown>>(name, '', SETTINGS_KEY) ?? {};
  }

  async #load(name: string): Promise<void> {
    const entry = this.#entries.get(name);
    if (!entry || entry.loaded) return;
    try {
      await entry.extension.setup(hostApi(name, this, this.#options, undo => { entry.undo.push(undo); }));
      Object.assign(entry, { loaded: true, error: null });
      this.#options.log('extension.loaded', { name, source: entry.source.kind });
    } catch (error) {
      for (const undo of entry.undo.splice(0).reverse()) undo();
      entry.error = errorText(error);
      this.#options.log('extension.failed', { name, error: entry.error });
    }
  }

  async #unload(name: string): Promise<void> {
    const entry = this.#entries.get(name);
    if (!entry?.loaded) return;
    for (const undo of entry.undo.splice(0).reverse()) undo();
    entry.loaded = false;
    await entry.extension.stop?.().catch(error => this.#options.log('extension.stop.failed', { name, error: String(error) }));
  }

  /// The token in the MCP server's address for a conversation's agent: the conversation, signed
  /// with a key the Host keeps, so an agent that runs on across a restart still reaches the server.
  #token(conversationId: string): string {
    return `${conversationId}.${this.#sign(conversationId)}`;
  }

  #sign(conversationId: string): string {
    return createHmac('sha256', this.#options.store.secret('mcp')).update(conversationId).digest('base64url');
  }

  async #guard<C, R>(hook: Hook<C, R>, context: C): Promise<R | null> {
    try {
      return await hook.run(context);
    } catch (error) {
      this.#options.log('extension.hook.failed', { name: hook.extension, error: errorText(error) });
      return null;
    }
  }
}
