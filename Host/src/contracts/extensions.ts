import type { AgentCapabilities, AgentLogin, AgentProgram, AgentStatus, ContextLimit, GenerateInput, HistoryEntry, InlineMedia, LimitsRead, LoginFlow, McpServer, NativeConfig, NativeSessionSummary, ResetOutcome, SessionListing, UsageLimits } from './agents.ts';
import type {
  AnsweredTo, AttachmentRef, Conversation, ConversationKind, Delivery, Item, ItemStatus, MediaRef, ModelUsage, NativeSessionMetadata, Question, RequestAnswer, RequestChoice, Sender, Task, Thread, Turn, MachineRequest } from './records.ts';
import type { MachineEvent, MachineHandlers, MachineInfo } from './machines.ts';
import type { Readable } from 'node:stream';

// What an extension gets from the Host. Extensions live outside the kernel and reach it only
// through this interface; everything they register is named after them.

export type Log = (event: string, details?: Record<string, unknown>) => void;

export interface HostInfo {
  id: string;
  name: string;
  version: string;
  protocol: number;
  /// What kind of machine it is, as Node names it: an app draws a Mac and a server differently.
  platform: string;
}

export type ConversationOutline = Pick<Conversation, 'id' | 'title' | 'kind' | 'cwd' | 'project' | 'agent' |
  'titleSource' | 'parentId' | 'archivedAt' | 'activityAt' | 'origin' | 'imported'> & { firstMessage: string | null };

export interface ConversationEvidence {
  firstAnswer: string;
  lastMessage: string;
  files: { path: string; cwd: string | null; changed: boolean }[];
}

export interface HostReader {
  conversation(id: string): Conversation | null;
  /// The conversation, or a `not_found` error for the app; takes a method's parameter as it came.
  requireConversation(id: unknown): Conversation;
  conversations(options?: { includeArchived?: boolean }): Conversation[];
  /// Local conversation metadata and the first user message only, including archived conversations.
  conversationCatalog(): Iterable<ConversationOutline>;
  conversationIds(): string[];
  firstMessage(conversationId: string): string | null;
  conversationEvidence(conversationId: string): ConversationEvidence;
  turn(id: string): Turn | null;
  thread(id: string): Thread | null;
  /// The conversation's last turn by position, whatever its status.
  latestTurn(conversationId: string): Turn | null;
  /// The turn running now, not one queued after it; null when none runs.
  runningTurn(conversationId: string): Turn | null;
  item(id: string): Item | null;
  recentItems(conversationId: string, limit: number): Item[];
  /// Items after `position`, oldest first.
  itemsAfter(conversationId: string, position: number, limit: number): Item[];
  pendingRequests(conversationId: string): Item[];
  /// Items still running that wait on something outside the conversation (`data.awaiting`), such
  /// as another conversation's answer: while there are any, it goes on (`continues: reply`).
  awaitingItems(conversationId: string): Item[];
  /// Conversations started under this one.
  children(parentId: string): Conversation[];
  /// Every turn in creation order, a page at a time: those created after `afterId`.
  turns(afterId: string | null, limit: number): Turn[];
  /// One conversation's turns, by position, reverted ones included.
  conversationTurns(conversationId: string): Turn[];
  /// One turn's items of one kind, such as its requests or the extension's own record of it.
  turnItems(turnId: string, kind: string): Item[];
  /// When the earliest scheduled task is due, in milliseconds since the epoch; null when none is.
  nextTaskDue(): number | null;
  /// Messages and answers containing `text`, newest first, in one stretch of `span` rows below
  /// `below` (from the newest when null), optionally in one project; `next` is where the
  /// following stretch starts, null at the oldest. A long search goes a stretch at a time.
  searchStretch(text: string, below: number | null, span: number, cwd?: string): { found: { item: Item; row: number }[]; next: number | null };
  task(id: string): Task | null;
  /// A conversation's tasks still to run, soonest first.
  openTasks(conversationId: string): Task[];
  /// A project's name as the apps show it: the one given to it, which they keep in the shared
  /// preferences, else its folder's.
  projectName(cwd: string): string;
}

export interface NewConversation {
  agent: string;
  kind: ConversationKind;
  /// Required for a project. A chat gets a folder of its own unless one is given.
  cwd?: string | null;
  model?: string | null;
  effort?: string | null;
  fast?: boolean;
  permissionMode?: string | null;
  /// For a conversation an extension starts under another one.
  parentId?: string | null;
  role?: string;
  /// In the parent's permission mode, not `permissionMode` (`Conversation.followsPermission`).
  followsPermission?: boolean;
}

export interface SendInput {
  /// Sending the same request ID again returns the first result.
  requestId: string;
  conversationId?: string | null;
  create?: NewConversation | null;
  /// In a new child of a conversation, with its history up to and including the turn, each native
  /// session branched there, following its permission mode (`Conversation.followsPermission`).
  fork?: { conversationId: string; throughTurnId: string; role?: string } | null;
  /// Answered once its turn is recorded, not once the agent has started: a client shows it at once
  /// and does not put the message back in the composer if starting the agent then fails. A start
  /// that fails shows as its turn's failure.
  answerWhenRecorded?: boolean;
  text: string;
  attachmentIds?: string[];
  delivery?: 'auto' | 'queue' | 'steer';
  /// Kept on the turn under the extension's name.
  meta?: unknown;
  /// The turn this one goes on from, after it was cut.
  continuesTurn?: string | null;
  /// For the agent ahead of a message that joins a running turn, not kept with it; a turn that
  /// starts gets what extensions add from their `turnStart` hooks.
  context?: string[];
  /// Sends on behalf of this conversation's agent, which becomes the message's sender; one on
  /// another machine is named with its Host's id.
  asAgent?: string | { machine: string; conversationId: string } | null;
  /// Sends on behalf of the user who called one of the extension's methods (`MethodContext.user`).
  asUser?: Sender | null;
  /// Its turn ends as one another conversation started: not pushed, and the conversation stays
  /// read, unless its agent calls `notify_user` (`Turn.quiet`).
  quiet?: boolean;
  /// Its turn answers its sender alone: quiet even when it fails, the sender hearing of that
  /// (`Turn.answersSender`); a role's work in a project with a coordinator.
  answersSender?: boolean;
}

/// An item an extension keeps in a conversation. Its kind is `x.<extension>.<kind>`; putting the
/// same key again updates it.
export interface ExtensionItem {
  conversationId: string;
  key: string;
  kind: string;
  status: ItemStatus;
  data: Record<string, unknown>;
  turnId?: string | null;
}

export interface SendResult {
  conversationId: string;
  turnId: string;
  delivery: Delivery;
}

export interface ScheduleInput {
  kind: string;
  key?: string | null;
  conversationId?: string | null;
  /// See `Task.followUp`.
  followUp?: boolean;
  /// See `Task.continuesTurn`.
  continuesTurn?: string;
  /// Milliseconds since the epoch; now when omitted.
  dueAt?: number;
  label?: string | null;
  input?: unknown;
}

export type TaskOutcome =
  | { status: 'done'; result?: unknown }
  | { status: 'failed'; error: string }
  | { status: 'retry'; at: number; error: string }
  | { status: 'sleep'; until: number; checkpoint?: unknown };

/// Runs a task. It may run again after a restart, so it must be safe to repeat.
export type TaskHandler = (task: Task) => Promise<TaskOutcome>;

export interface ToolContext {
  /// The conversation whose agent called the tool.
  conversationId: string;
  signal: AbortSignal;
}

export interface ToolResult {
  text: string;
  isError?: boolean;
}

/// The name agents see for the Host's MCP server, which serves extensions' tools.
export const MCP_SERVER_NAME = 'orzen';

/// A tool agents call through the Host's MCP server.
export interface ToolDefinition {
  name: string;
  description: string;
  /// JSON Schema of the arguments.
  inputSchema: Record<string, unknown>;
  /// In the agent's tools from the start, where it would otherwise find it by searching first
  /// (Claude Code's tool search).
  alwaysLoad?: boolean;
  call(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult | string>;
}

export interface SessionOpenContext {
  conversation: Conversation;
  agent: string;
  /// The native session being resumed, if any.
  thread: Thread | null;
  /// Where the message this session opens for sits: history may be added up to it. Null when the
  /// session cannot take history or opens for no message.
  before: number | null;
  /// When the turn stops waiting to start (ms since epoch); slow work takes only a share of what is left.
  deadline?: number;
}

export interface SessionAdditions {
  mcpServers?: McpServer[];
  instructions?: string;
  /// Written into the native session before it opens; `through` is the last position it covers,
  /// which the session then counts as seen. One extension's, the first to give any.
  history?: { entries: HistoryEntry[]; through: number };
}

/// What a turn-start hook adds to the message: text before it, and earlier attachments to give the
/// agent with it, such as those of messages it has not seen.
export interface TurnAddition {
  text: string;
  attachments?: AttachmentRef[];
}

export interface TurnStartContext {
  conversation: Conversation;
  turn: Turn;
  /// The native session the turn runs in, with the last position it has seen.
  thread: Thread;
  /// The native session was created for this turn.
  newThread: boolean;
  /// When the turn stops waiting to start (ms since epoch); slow work takes only a share of what is left.
  deadline?: number;
}

export interface MethodContext {
  connectionId: string | null;
  /// The user who called, as a message they send through the extension names them.
  user: Sender;
}

export type MethodHandler = (params: Record<string, unknown>, context: MethodContext) => unknown;

export interface HostEvents {
  turnEnded: [Conversation, Turn];
  /// What a running turn has used so far, by its conversation's and its own ID, for the agents that
  /// tell (`AgentInfoEvent.usage`).
  turnUsage: [string, string, ModelUsage[]];
  /// An agent's account limits, as just read or as a model's reply changed them.
  limits: [string, UsageLimits];
  /// A turn a restart cut (`turnEnded` with the failure `host_restart`) that nothing goes on from,
  /// or nothing any more: it stays unfinished, for those who wait for its answer. Each such turn is
  /// told of once, or answered for by the turn that continues it.
  turnAbandoned: [Conversation, Turn];
  requestOpened: [Conversation, Item];
  /// A request of the machine's own (`HostApi.ask` with no conversation) came.
  machineRequestOpened: [MachineRequest];
  /// The machine's own requests as they now are, after one came or went.
  machineRequests: [MachineRequest[]];
  /// An extension's notice about the conversation.
  noticed: [Conversation, { title: string; body?: string }];
  /// Conversations as they are after a change to them, of any kind.
  conversationsChanged: [Conversation[]];
  /// The record as it remains: its ID, working directory and agent, without its content.
  conversationDeleted: [Conversation];
  /// A conversation was forked: the new one, whose copied turns carry `copiedFrom`, and its source.
  /// Extensions with data per turn copy theirs.
  conversationForked: [Conversation, Conversation];
  /// A conversation moved to another folder: as it is now, and as it was.
  conversationMoved: [Conversation, Conversation];
  /// A restart cut work an agent went on with in the background after its turn ended: that turn,
  /// and the items now interrupted. Nothing will report on them.
  backgroundInterrupted: [Conversation, Turn, Item[]];
  /// What an agent left running in the background ended without a turn of its own to say so: its
  /// session closed, or it dropped the work.
  backgroundEnded: [Conversation];
  /// The agent named the conversation's session itself (`AgentCapabilities.titles`).
  agentTitled: [Conversation, string];
  /// The Host is back after a restart, and has ended what the restart cut.
  recovered: [];
  /// Pictures and sound a tool handed back with this item, which is not to keep them.
  inlineMedia: [Item, InlineMedia[]];
  /// An agent's models took new names (a Pi provider renamed): each old id to its new one.
  modelsRenamed: [string, Record<string, string>];
  /// A paired device was removed, by its ID: its connections are closed.
  deviceRevoked: [string];
}

/// A top conversation with everything under it, as it goes to another machine with the same ids.
export interface ConversationExport {
  conversations: Conversation[];
  turns: Turn[];
  items: Item[];
  /// The files its messages and items refer to.
  attachments: AttachmentRef[];
}

/// The owner's other machines, as an extension reaches its own counterpart on them: what it calls
/// there and handles here is under its name.
export interface ExtensionMachines {
  list(): MachineInfo[];
  /// By its Host's id, or by its name, ignoring case.
  find(idOrName: string): MachineInfo | null;
  ready(id: string, waitMs: number): Promise<boolean>;
  call<T = any>(id: string, method: string, params?: unknown): Promise<T>;
  note(id: string, method: string, params?: unknown): void;
  handle(handlers: MachineHandlers): void;
  on(event: MachineEvent, listener: (machine: MachineInfo) => void): void;
}

export interface HostApi {
  readonly name: string;
  readonly info: HostInfo;
  readonly log: Log;
  readonly read: HostReader;
  agents(): Promise<AgentStatus[]>;
  /// The agent's account limits, when its adapter can read them.
  limits(agent: string, options?: LimitsRead): Promise<UsageLimits | null>;
  /// Uses one of the agent's account resets.
  resetLimits(agent: string, reset: string): Promise<ResetOutcome>;
  /// Asks for the agent's account resets now.
  queryResets(agent: string): Promise<void>;
  /// The global rules file the agent reads on this machine; null for one run from elsewhere.
  rulesFile(agent: string): Promise<string | null>;
  /// What the other extensions add to a session's system prompt when it opens, each its own, in
  /// the order the agent gets them.
  sessionInstructions(context: SessionOpenContext): Promise<{ extension: string; text: string }[]>;
  /// The agent's sign-in on this machine, null for one whose sign-in does not run out; `startLogin`
  /// makes it again.
  login(agent: string): Promise<AgentLogin | null>;
  startLogin(agent: string): Promise<LoginFlow>;
  /// The own configuration of each agent installed on this machine that has one to manage.
  nativeConfigs(): Promise<{ agent: string; name: string; config: NativeConfig }[]>;
  /// The programs of the agents whose adapters can update them, discovering any late-loaded ones.
  agentPrograms(): Promise<{ id: string; name: string; program: AgentProgram }[]>;
  /// What `agent`'s driver declares it can do (`AgentDriver.capabilities`); empty when unknown.
  agentCapabilities(agent: string): Promise<AgentCapabilities>;
  /// The folder of the agent's own files, whether or not it is installed; null when no adapter says.
  agentDirectory(agent: string): Promise<string | null>;
  /// The memory an agent here keeps for the project in `cwd` (`AgentDriver.memoryFolder`): the
  /// first agent that keeps one, its folder, which may not exist yet, and whether its sessions here
  /// read it by themselves (`AgentDriver.readsMemory`).
  agentMemory(cwd: string): Promise<{ agent: string; folder: string; itself: boolean } | null>;
  /// One answer from the agent's model, saved nowhere; `unsupported` when the agent cannot.
  generate(agent: string, input: GenerateInput): Promise<string>;
  /// The agent's program on this machine was updated (`AgentDriver.updated`).
  agentUpdated(agent: string): void;
  /// How much the model's context holds and where the agent compacts, for a session in `cwd`; null
  /// when it does not say. May start the agent, so it can take a moment.
  contextLimit(agent: string, model: string | null, cwd: string): Promise<ContextLimit | null>;
  /// Where the conversation's agent compacts, in tokens, when the Host tells it (its own setting, or
  /// a role's); null where the agent's own settings put it.
  compactAt(conversationId: string): number | null;
  /// How long the conversation may sit idle before it is compacted, in milliseconds, for an agent
  /// whose prompt cache lapses after a known time (`AgentCapabilities.idleCompaction`); null otherwise.
  idleCompactAfter(conversationId: string): number | null;
  /// Compacts the conversation's native session, as a turn of its own: the agent's compaction
  /// command with what to keep, queued behind the turn running and ahead of what is sent after it
  /// (sent with `delivery: 'queue'`). Answers once it is queued; the turn's end says how it went.
  /// `unsupported` when the session has nothing to compact yet. `asAgent` is who asked for it;
  /// `meta` is kept on the turn under the extension's name.
  compact(conversationId: string, options?: { instructions?: string | null; asAgent?: SendInput['asAgent']; meta?: unknown }): Promise<SendResult>;
  /// What a native session's last compaction left, in words any agent can read; null when it has
  /// none. May ask the model, so it can take a while and fail; `timeoutMs` caps how long to wait.
  compactionSummary(agent: string, nativeId: string, cwd: string, options?: { timeoutMs?: number }): Promise<string | null>;
  /// Titles the conversation, unless someone named it and `replacing` was not asked for, as when
  /// the user asks for a new title; returns whether it did.
  setTitle(conversationId: string, title: string, options?: { replacing?: boolean }): boolean;
  /// Renames as a user would, if its title has not changed since it was inspected.
  renameConversation(conversationId: string, title: string, expected: Pick<Conversation, 'title' | 'titleSource'>): Promise<Conversation>;
  /// Reads import metadata saved with the conversation, or retrieves it for an old import.
  importedMetadata(imported: NonNullable<Conversation['imported']>): Promise<NativeSessionMetadata | null>;
  /// Has the conversation's running turn tell the user when it ends, for `reason`, though another
  /// conversation started it (`Turn.alert`); returns the turn, or null when none runs.
  alertTurn(conversationId: string, reason: string): Turn | null;
  /// Has the conversation's running turn end quietly (`Turn.quiet`), keeping `meta` on it under the
  /// extension's name in place of what it had; returns the turn, or null when none runs.
  quietTurn(conversationId: string, meta: unknown): Turn | null;
  /// Has the conversation's running turn not answer the message its agent read last when it ends
  /// (`Turn.noAnswer`); returns the turn, or null when none runs.
  noAnswer(conversationId: string): Turn | null;
  /// Keeps on an ended turn whom it answered (`Turn.answeredTo`), for the apps to say.
  answeredTo(turnId: string, to: AnsweredTo[]): Turn;
  /// The agent's native sessions on this machine, each saying whether a conversation already holds it.
  nativeSessions(agent: string, options: SessionListing): Promise<(NativeSessionSummary & { imported: boolean; repairable?: true })[]>;
  /// Makes a native session a conversation that continues it. Sessions in a `chatRoots` folder,
  /// or right in a `chatFolders` one, become chats; one archived where it ran comes in archived.
  importSession(agent: string, nativeId: string, options: { chatRoots: string[]; chatFolders?: string[]; cwd?: string; archived?: boolean; repair?: boolean; signal?: AbortSignal; existing?: boolean }): Promise<Conversation>;
  /// Sends a message as this extension.
  send(input: SendInput): Promise<SendResult>;
  /// A conversation with no message yet, named `title`: a place for what the extension asks.
  createConversation(input: NewConversation, title: string): Promise<Conversation>;
  interrupt(conversationId: string): Promise<void>;
  /// Goes back to before a turn, as `conversation.rewind` does, for `by`; `message` is sent next.
  /// `first` runs under the conversation's lock once nothing runs in it, before it goes back; when
  /// it fails, the conversation stays as it was.
  rewind(conversationId: string, turnId: string, by: Sender, options?: { message?: { text: string; attachmentIds?: string[] }; first?: () => Promise<void> }): Promise<{ reverted: string[]; sent: unknown }>;
  /// Moves a top conversation, not running, to a folder that exists; see `conversation.move`.
  move(conversationId: string, cwd: string, expectedCwd?: string): Promise<{ conversation: Conversation; failed: string[] }>;
  /// Deletes a top conversation with everything under it; see `conversation.delete`.
  delete(conversationId: string): Promise<void>;
  /// Archives a top conversation, or brings it back; see `conversation.update`.
  archive(conversationId: string, archived: boolean): Promise<Conversation>;
  /// Changes the agent, model, effort, permissions or speed a conversation runs on, as the apps do (`conversation.update`):
  /// a running turn goes on as it was, the change holding from the next one; another agent starts
  /// from its own defaults unless given others, and gets the history it has not seen.
  setAgentSettings(conversationId: string, settings: { agent?: string; model?: string | null; effort?: string | null; permissionMode?: string | null; fast?: boolean }): Promise<Conversation>;
  /// Where an attachment's bytes are on this machine.
  attachmentPath(id: string): string | null;
  /// Keeps a file in the attachment store, for a message to carry (`SendInput.attachmentIds`), up
  /// to its limit (1 GB). Given `size` and `sha256`, one that does not match them is not kept.
  saveAttachment(file: { name: string; mimeType?: string; body: Readable; size?: number; sha256?: string }): Promise<AttachmentRef>;
  /// Removes an attachment `saveAttachment` kept that no message carries after all.
  discardAttachment(id: string): Promise<void>;
  /// A top conversation with everything under it, to go to another machine. Fails while any of it
  /// runs, waits for an answer, has messages queued or work in the background, or has scheduled
  /// tasks, which stay with extensions here. Until `settleExport`, messages to it are refused.
  exportConversation(conversationId: string): Promise<ConversationExport>;
  /// Ends an export: `moved`, deletes the conversation here, unless something came in since it was
  /// exported (then it fails and the conversation stays); otherwise it takes messages again.
  settleExport(conversationId: string, moved: boolean): Promise<void>;
  /// Writes what another machine exported, with its ids, working in `cwd` on `agent`. Its
  /// attachments' bytes are read with `read`; each agent starts a native session of its own.
  receiveConversation(exported: ConversationExport, options: { cwd: string; agent: string; from: { machine: string; name: string } },
    read: (attachment: AttachmentRef) => Promise<Readable>): Promise<Conversation>;
  /// Lets a conversation's held queue go on, as `queue.resume` does.
  resumeQueue(conversationId: string): Promise<void>;
  /// Models of `agent` known by other names now, old name to new: the conversations using them and
  /// the turns that ran them are written with the new ones, an open session keeping its own until it
  /// opens again. The usage counted follows (`modelsRenamed`). Returns how many of each.
  renameModels(agent: string, names: Record<string, string>): { conversations: number; turns: number };
  /// Replaces this extension's entry in the conversation's `ext`.
  setConversationData(conversationId: string, value: unknown): Conversation;
  /// Adds or updates one of this extension's items in a conversation.
  putItem(item: ExtensionItem): Item;
  /// The owner's other machines.
  readonly machines: ExtensionMachines;
  /// Copies of what agents show, which stay as they were shown.
  media: {
    keepFile(conversationId: string, path: string): Promise<AttachmentRef>;
    keepBytes(conversationId: string, name: string, mimeType: string, bytes: Uint8Array): Promise<AttachmentRef>;
    setItemMedia(itemId: string, media: MediaRef[]): Item;
    /// What a turn's word to the user (`Turn.alert`) shows, kept.
    setAlertMedia(turnId: string, media: MediaRef[]): Turn;
  };
  on<E extends keyof HostEvents>(event: E, listener: (...args: HostEvents[E]) => void): void;
  /// Registers `<extension>.<name>` for clients.
  method(name: string, handler: MethodHandler): void;
  tool(definition: ToolDefinition): void;
  tasks: {
    /// Handles tasks of kind `<extension>.<kind>`.
    handle(kind: string, handler: TaskHandler): void;
    schedule(input: ScheduleInput): Task;
    cancel(id: string): void;
  };
  hooks: {
    /// `last`: after every other extension's, for what the user writes, which then has the last word.
    sessionOpen(hook: (context: SessionOpenContext) => SessionAdditions | null | Promise<SessionAdditions | null>, options?: { last?: boolean }): void;
    /// Returns context for the agent ahead of the turn's message, or null.
    turnStart(hook: (context: TurnStartContext) => string | TurnAddition | null | Promise<string | TurnAddition | null>): void;
    /// Whether a conversation coordinates a project: it then compacts at its agent's coordinator
    /// point (docs/compaction.md). Asked whenever its compaction point is worked out.
    coordinates(hook: (conversation: Conversation) => boolean): void;
    /// The name a project is given, by its folder; null for none, and its folder's name stands.
    projectName(hook: (cwd: string) => string | null): void;
  };
  state: {
    get<T>(key: string, owner?: string): T | null;
    set(key: string, value: unknown, owner?: string): void;
  };
  /// The extension's settings: saved values over the declared defaults.
  settings(): Record<string, unknown>;
  /// Where this Host answers on this machine, `host:port`.
  readonly localAddress: string;
  /// Routes devices are told when pairing, after the Host's own.
  routes(provide: () => string[]): void;
  paths: {
    /// A folder of the extension's own, created on first use.
    data: string;
    chatRoot: string;
    defaultDirectory: string;
    home: string;
  };
  /// Data for apps, delivered as `{"type": "extension", "name", "event", "data"}`.
  push(target: PushTarget, event: string, data: unknown): void;
  /// A notice every connected app shows; with a conversation, also what the Host reports of it
  /// (`noticed`), which reaches a phone that is not connected.
  notify(notice: { title: string; body?: string; level?: 'info' | 'warning' | 'error'; conversationId?: string }): void;
  /// Asks the user in a conversation; the answer, or null when the request goes away unanswered.
  /// Aborting `signal` takes the request back. With no conversation it is the machine's own: shown
  /// in whatever conversation the user is looking at, written into none.
  ask(conversationId: string | null, input: AskInput, options?: { signal?: AbortSignal }): Promise<RequestAnswer | null>;
}

export interface Extension {
  name: string;
  description?: string;
  /// The settings the user can change, as the apps build a form for them.
  settings?: SettingSpec[];
  /// Only registers what the extension offers; long-lived resources start when first needed.
  setup(host: HostApi): void | Promise<void>;
  /// Releases what the extension started. It may run more than once, or before anything started.
  stop?(): Promise<void>;
}

export interface SettingSpec {
  key: string;
  label: string;
  description?: string;
  /// `secret` values are never sent back to apps. `models` holds a model for each Harness, by its
  /// agent's ID (`claude-code`): `{agent, model}`, `model` null for that agent's
  /// default, picked from the machine's agents. A Harness left out is the extension's to choose for.
  type: 'text' | 'secret' | 'number' | 'boolean' | 'choice' | 'list' | 'json' | 'models';
  default?: unknown;
  /// For `choice`.
  choices?: { value: string; label: string }[];
}

/// How an app shows an extension's item it does not know: put under `display` in the item's data.
export interface ItemDisplay {
  title: string;
  text?: string;
  status?: 'running' | 'done' | 'failed' | 'info';
  /// Shown when the item is expanded.
  detail?: string;
  /// Buttons: the app calls the method with the parameters.
  actions?: { label: string; method: string; params?: Record<string, unknown> }[];
  /// A conversation the item opens when clicked; on another machine, by its Host's id, with `machine`.
  conversation?: string;
  machine?: string;
}

/// Where `host.push` delivers: the connection that called a method, the connections viewing a
/// conversation, or every connection.
export type PushTarget = { connectionId: string } | { conversationId: string } | { all: true };

/// What `host.ask` asks: questions as an agent asks them, a yes-or-no confirmation, or the same
/// card with the extension's own words and buttons.
export type AskInput =
  | { title?: string; questions: Question[] }
  | { title: string; confirm: string }
  | { title: string; body?: string; choices: RequestChoice[]; image?: { method: string; params?: Record<string, unknown> }; note?: string; passwordRejected?: boolean };

/// An argument a tool or a method is given as text, null when it is missing or empty.
export function optional(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}
