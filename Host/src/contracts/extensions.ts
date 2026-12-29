import type { AgentCapabilities, AgentLogin, AgentProgram, AgentStatus, ContextLimit, GenerateInput, HistoryEntry, InlineMedia, LimitsRead, LoginFlow, McpServer, NativeConfig, NativeSessionSummary, ResetOutcome, SessionListing, UsageLimits } from './agents.ts';
import type {
  AnsweredTo, AttachmentRef, Conversation, ConversationKind, Delivery, Item, ItemStatus, MediaRef, ModelUsage, NativeSessionMetadata, Question, RequestAnswer, RequestChoice, Sender, Task, Thread, Turn, MachineRequest } from './records.ts';
import type { MachineEvent, MachineHandlers, MachineInfo } from './machines.ts';
import type { Readable } from 'node:stream';

export type Log = (event: string, details?: Record<string, unknown>) => void;

export interface HostInfo {
  id: string;
  name: string;
  version: string;
  protocol: number;
  platform: string;
}

export type ConversationOutline = Pick<Conversation, 'id' | 'title' | 'kind' | 'cwd' | 'project' | 'agent' |
  'titleSource' | 'parentId' | 'archivedAt' | 'activityAt' | 'origin' | 'imported'> & { firstMessage: string | null };

export interface ConversationEvidence {
  firstAnswer: string;
  lastMessage: string;
  files: { path: string; cwd: string | null; changed: boolean }[];
}

/// `fromUser`: only what an app sent for the user. An imported session has no app: an agent may have
/// started it.
export interface SearchOnly {
  cwd?: string;
  fromUser?: boolean;
}

export interface HostReader {
  conversation(id: string): Conversation | null;
  requireConversation(id: unknown): Conversation;
  conversations(options?: { includeArchived?: boolean }): Conversation[];
  conversationCatalog(): Iterable<ConversationOutline>;
  conversationIds(): string[];
  /// The ids of the owner's devices this Host lets in.
  devices(): string[];
  firstMessage(conversationId: string): string | null;
  conversationEvidence(conversationId: string): ConversationEvidence;
  turn(id: string): Turn | null;
  thread(id: string): Thread | null;
  latestTurn(conversationId: string): Turn | null;
  runningTurn(conversationId: string): Turn | null;
  item(id: string): Item | null;
  recentItems(conversationId: string, limit: number): Item[];
  itemsAfter(conversationId: string, position: number, limit: number): Item[];
  pendingRequests(conversationId: string): Item[];
  awaitingItems(conversationId: string): Item[];
  children(parentId: string): Conversation[];
  turns(afterId: string | null, limit: number): Turn[];
  conversationTurns(conversationId: string): Turn[];
  turnItems(turnId: string, kind: string): Item[];
  nextTaskDue(): number | null;
  searchStretch(text: string, below: number | null, span: number, only?: SearchOnly): { found: { item: Item; row: number }[]; next: number | null };
  task(id: string): Task | null;
  openTasks(conversationId: string): Task[];
  /// Whether its agent has work in the background, which ends when the conversation is archived.
  backgroundTasks(conversationId: string): boolean;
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
  parentId?: string | null;
  role?: string;
  followsPermission?: boolean;
}

export interface SendInput {
  requestId: string;
  conversationId?: string | null;
  create?: NewConversation | null;
  fork?: { conversationId: string; throughTurnId: string; role?: string } | null;
  /// Answered once its turn is recorded, not once the agent has started: a client shows it at once
  /// and does not put the message back in the composer if starting the agent then fails. A start
  /// that fails shows as its turn's failure.
  answerWhenRecorded?: boolean;
  text: string;
  attachmentIds?: string[];
  delivery?: 'auto' | 'queue' | 'steer';
  meta?: unknown;
  continuesTurn?: string | null;
  context?: string[];
  asAgent?: string | { machine: string; conversationId: string } | null;
  asUser?: Sender | null;
  /// Its turn ends as one another conversation started: not pushed, and the conversation stays
  /// read, unless its agent calls `notify_user` (`Turn.quiet`).
  quiet?: boolean;
  /// Its turn answers its sender alone: quiet even when it fails, the sender hearing of that
  /// (`Turn.answersSender`); a role's work in a project with a coordinator.
  answersSender?: boolean;
}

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
  followUp?: boolean;
  continuesTurn?: string;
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
  conversationId: string;
  signal: AbortSignal;
}

export interface ToolResult {
  text: string;
  isError?: boolean;
}

export const MCP_SERVER_NAME = 'orzen';

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /// In the agent's tools from the start, where it would otherwise find it by searching first
  /// (Claude Code's tool search).
  alwaysLoad?: boolean;
  call(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult | string>;
}

export interface SessionOpenContext {
  conversation: Conversation;
  agent: string;
  thread: Thread | null;
  /// Where the message this session opens for sits: history may be added up to it. Null when the
  /// session cannot take history or opens for no message.
  before: number | null;
  deadline?: number;
}

export interface SessionAdditions {
  mcpServers?: McpServer[];
  instructions?: string;
  history?: { entries: HistoryEntry[]; through: number };
}

export interface TurnAddition {
  text: string;
  attachments?: AttachmentRef[];
}

export interface StopOptions {
  when?: () => boolean;
  turnOnly?: boolean;
}

export interface EndWorkContext {
  conversation: Conversation;
  turns: Turn[];
}

export interface TurnStartContext {
  conversation: Conversation;
  turn: Turn;
  thread: Thread;
  newThread: boolean;
  deadline?: number;
}

export interface MethodContext {
  connectionId: string | null;
  user: Sender;
}

export type MethodHandler = (params: Record<string, unknown>, context: MethodContext) => unknown;

export interface HostEvents {
  turnEnded: [Conversation, Turn];
  turnUsage: [string, string, ModelUsage[]];
  limits: [string, UsageLimits];
  turnAbandoned: [Conversation, Turn];
  requestOpened: [Conversation, Item];
  machineRequestOpened: [MachineRequest];
  machineRequests: [MachineRequest[]];
  noticed: [Conversation, { title: string; body?: string }];
  conversationsChanged: [Conversation[]];
  /// Archived, and what it ran has ended.
  conversationArchived: [Conversation];
  conversationDeleted: [Conversation];
  conversationForked: [Conversation, Conversation];
  conversationMoved: [Conversation, Conversation];
  backgroundInterrupted: [Conversation, Turn, Item[]];
  /// What an agent left running in the background ended without a turn of its own to say so: its
  /// session closed, or it dropped the work.
  backgroundEnded: [Conversation];
  agentTitled: [Conversation, string];
  recovered: [];
  inlineMedia: [Item, InlineMedia[]];
  modelsRenamed: [string, Record<string, string>];
  deviceRevoked: [string];
}

export interface ConversationExport {
  conversations: Conversation[];
  turns: Turn[];
  items: Item[];
  attachments: AttachmentRef[];
}

export interface ExtensionMachines {
  list(): MachineInfo[];
  /// By its id, or by a name only it has.
  find(idOrName: string): MachineInfo | null;
  /// All it may mean: the one with that id, else those called that, else those once called that.
  named(idOrName: string): MachineInfo[];
  ready(id: string, waitMs: number): Promise<boolean>;
  /// One whose `signal` aborts before it reached that machine does not reach it later.
  call<T = any>(id: string, method: string, params?: unknown, signal?: AbortSignal): Promise<T>;
  note(id: string, method: string, params?: unknown): void;
  handle(handlers: MachineHandlers): void;
  on(event: MachineEvent, listener: (machine: MachineInfo) => void): void;
}

/// A session: a conversation's latest of the agent, or one of its records.
export interface SessionOf {
  conversationId?: string;
  threadId?: string;
}

export interface HostApi {
  readonly name: string;
  readonly info: HostInfo;
  readonly log: Log;
  readonly read: HostReader;
  agents(): Promise<AgentStatus[]>;
  /// With `conversationId`, those of the account the conversation's session runs on; with
  /// `threadId`, that session's.
  limits(agent: string, options?: LimitsRead & SessionOf): Promise<UsageLimits | null>;
  resetLimits(agent: string, reset: string, session?: SessionOf): Promise<ResetOutcome>;
  queryResets(agent: string): Promise<void>;
  rulesFile(agent: string): Promise<string | null>;
  sessionInstructions(context: SessionOpenContext): Promise<{ extension: string; text: string }[]>;
  login(agent: string): Promise<AgentLogin | null>;
  startLogin(agent: string): Promise<LoginFlow>;
  nativeConfigs(): Promise<{ agent: string; name: string; config: NativeConfig }[]>;
  agentPrograms(): Promise<{ id: string; name: string; program: AgentProgram }[]>;
  agentCapabilities(agent: string): Promise<AgentCapabilities>;
  agentDirectory(agent: string): Promise<string | null>;
  /// `itself`: whether a session of that agent, the one given when it is, reads it by itself.
  agentMemory(cwd: string, session?: { agent: string; state: unknown }): Promise<{ agent: string; folder: string; itself: boolean } | null>;
  /// One answer from the agent's model, saved nowhere; `unsupported` when the agent cannot.
  generate(agent: string, input: GenerateInput): Promise<string>;
  agentUpdated(agent: string): void;
  contextLimit(agent: string, model: string | null, cwd: string): Promise<ContextLimit | null>;
  compactAt(conversationId: string): number | null;
  /// How long the conversation may sit idle before it is compacted, in milliseconds, for an agent
  /// whose prompt cache lapses after a known time (`AgentCapabilities.idleCompaction`); null otherwise.
  idleCompactAfter(conversationId: string): number | null;
  compact(conversationId: string, options?: { instructions?: string | null; asAgent?: SendInput['asAgent']; meta?: unknown }): Promise<SendResult>;
  /// What a native session's last compaction left, in words any agent can read; null when it has
  /// none. May ask the model, so it can take a while and fail; `timeoutMs` caps how long to wait.
  /// `state` is what the session keeps (`Thread.state`).
  compactionSummary(agent: string, nativeId: string, cwd: string, options?: { timeoutMs?: number; state?: unknown }): Promise<string | null>;
  /// Titles the conversation, unless someone named it and `replacing` was not asked for, as when
  /// the user asks for a new title; returns whether it did.
  setTitle(conversationId: string, title: string, options?: { replacing?: boolean }): boolean;
  renameConversation(conversationId: string, title: string, expected: Pick<Conversation, 'title' | 'titleSource'>): Promise<Conversation>;
  importedMetadata(imported: NonNullable<Conversation['imported']>): Promise<NativeSessionMetadata | null>;
  alertTurn(conversationId: string, reason: string): Turn | null;
  quietTurn(conversationId: string, meta: unknown): Turn | null;
  noAnswer(conversationId: string): Turn | null;
  answeredTo(turnId: string, to: AnsweredTo[]): Turn;
  nativeSessions(agent: string, options: SessionListing): Promise<(NativeSessionSummary & { imported: boolean; repairable?: true })[]>;
  importSession(agent: string, nativeId: string, options: { chatRoots: string[]; chatFolders?: string[]; cwd?: string; archived?: boolean; repair?: boolean; signal?: AbortSignal; existing?: boolean }): Promise<Conversation>;
  send(input: SendInput): Promise<SendResult>;
  createConversation(input: NewConversation, title: string): Promise<Conversation>;
  /// Stops the running turn; a subagent's conversation as a whole, with all it left running, unless
  /// `turnOnly`; answers once all that has ended, and fails when it did not.
  /// `when` is asked under the conversation's lock, as it is about to stop: false leaves it.
  interrupt(conversationId: string, options?: StopOptions): Promise<void>;
  removeQueued(turnId: string): Promise<void>;
  /// Ends what these turns of it, now over, left running, and nothing of its others; fails with
  /// `WorkLeft` when that did not end or cannot be told from theirs.
  endWork(conversationId: string, turns: Turn[], when?: () => boolean): Promise<void>;
  /// Goes back to before a turn, as `conversation.rewind` does, for `by`; `message` is sent next.
  /// `first` runs under the conversation's lock once nothing runs in it, before it goes back; when
  /// it fails, the conversation stays as it was.
  rewind(conversationId: string, turnId: string, by: Sender, options?: { message?: { text: string; attachmentIds?: string[] }; first?: () => Promise<void> }): Promise<{ reverted: string[]; sent: unknown }>;
  move(conversationId: string, cwd: string, expectedCwd?: string): Promise<{ conversation: Conversation; failed: string[] }>;
  delete(conversationId: string): Promise<void>;
  archive(conversationId: string, archived: boolean): Promise<Conversation>;
  /// Changes the agent, model, effort, permissions or speed a conversation runs on, as the apps do (`conversation.update`):
  /// a running turn goes on as it was, the change holding from the next one; another agent starts
  /// from its own defaults unless given others, and gets the history it has not seen.
  setAgentSettings(conversationId: string, settings: { agent?: string; model?: string | null; effort?: string | null; permissionMode?: string | null; fast?: boolean }): Promise<Conversation>;
  attachmentPath(id: string): string | null;
  saveAttachment(file: { name: string; mimeType?: string; body: Readable; size?: number; sha256?: string }): Promise<AttachmentRef>;
  discardAttachment(id: string): Promise<void>;
  /// A top conversation with everything under it, to go to another machine. Fails while any of it
  /// runs, waits for an answer, has messages queued or work in the background, or has scheduled
  /// tasks, which stay with extensions here. Until `settleExport`, messages to it are refused.
  exportConversation(conversationId: string): Promise<ConversationExport>;
  /// Ends an export: `moved`, deletes the conversation here, unless something came in since it was
  /// exported (then it fails and the conversation stays); otherwise it takes messages again.
  settleExport(conversationId: string, moved: boolean): Promise<void>;
  receiveConversation(exported: ConversationExport, options: { cwd: string; agent: string; from: { machine: string; name: string } },
    read: (attachment: AttachmentRef) => Promise<Readable>): Promise<Conversation>;
  resumeQueue(conversationId: string): Promise<void>;
  renameModels(agent: string, names: Record<string, string>): { conversations: number; turns: number };
  setConversationData(conversationId: string, value: unknown): Conversation;
  putItem(item: ExtensionItem): Item;
  readonly machines: ExtensionMachines;
  media: {
    keepFile(conversationId: string, path: string): Promise<AttachmentRef>;
    keepBytes(conversationId: string, name: string, mimeType: string, bytes: Uint8Array): Promise<AttachmentRef>;
    setItemMedia(itemId: string, media: MediaRef[]): Item;
    setAlertMedia(turnId: string, media: MediaRef[]): Turn;
  };
  on<E extends keyof HostEvents>(event: E, listener: (...args: HostEvents[E]) => void): void;
  method(name: string, handler: MethodHandler): void;
  tool(definition: ToolDefinition): void;
  tasks: {
    handle(kind: string, handler: TaskHandler): void;
    schedule(input: ScheduleInput): Task;
    cancel(id: string): void;
  };
  hooks: {
    sessionOpen(hook: (context: SessionOpenContext) => SessionAdditions | null | Promise<SessionAdditions | null>, options?: { last?: boolean }): void;
    turnStart(hook: (context: TurnStartContext) => string | TurnAddition | null | Promise<string | TurnAddition | null>): void;
    /// Ends the work these turns handed to others, as they are stopped or gone back on, and waits for
    /// it; fails with `WorkLeft` when it does not end.
    endWork(hook: (context: EndWorkContext) => Promise<void>): void;
    coordinates(hook: (conversation: Conversation) => boolean): void;
    projectName(hook: (cwd: string) => string | null): void;
  };
  state: {
    get<T>(key: string, owner?: string): T | null;
    set(key: string, value: unknown, owner?: string): void;
  };
  settings(): Record<string, unknown>;
  readonly localAddress: string;
  /// Routes devices are told when pairing, after the Host's own.
  routes(provide: () => string[]): void;
  paths: {
    data: string;
    hostData: string;
    chatRoot: string;
    defaultDirectory: string;
    home: string;
  };
  push(target: PushTarget, event: string, data: unknown): void;
  notify(notice: { title: string; body?: string; level?: 'info' | 'warning' | 'error'; conversationId?: string }): void;
  ask(conversationId: string | null, input: AskInput, options?: { signal?: AbortSignal }): Promise<RequestAnswer | null>;
}

export interface Extension {
  name: string;
  description?: string;
  settings?: SettingSpec[];
  setup(host: HostApi): void | Promise<void>;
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
  choices?: { value: string; label: string }[];
}

export interface ItemDisplay {
  title: string;
  text?: string;
  status?: 'running' | 'done' | 'failed' | 'info';
  detail?: string;
  actions?: { label: string; method: string; params?: Record<string, unknown> }[];
  conversation?: string;
  machine?: string;
}

export type PushTarget = { connectionId: string } | { conversationId: string } | { all: true };

export type AskInput =
  | { title?: string; questions: Question[] }
  | { title: string; confirm: string }
  | { title: string; body?: string; choices: RequestChoice[]; image?: { method: string; params?: Record<string, unknown> }; note?: string; passwordRejected?: boolean };

export function optional(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}
