import type { SettingSpec } from './extensions.ts';
import type {
  ContextUsage, Failure, ItemKind, ItemStatus, ModelUsage, NativeSessionMetadata, RequestAnswer, RequestData, Turn, TurnStatus
} from './records.ts';

// The contract every agent integration implements. The Host owns conversations; an agent session
// runs turns for one of them and reports what happens in the Host's terms.

export interface AgentModel {
  id: string;
  name: string;
  efforts: string[];
  /// The effort it runs at when none is chosen, when the agent says or its rules do.
  defaultEffort?: string;
  /// The model runs faster on request, for more of the plan's usage: what it costs, in the agent's
  /// words. Absent when it cannot, or only for extra pay.
  fast?: string;
  /// Quick and cheap, for small jobs such as a title.
  light?: boolean;
  /// The one a conversation runs when none is chosen, when the agent says which; else the first.
  default?: boolean;
  /// Another of the list this one stands for now, such as Claude Code's default: the model it runs.
  runs?: string;
  /// How many tokens its context holds, when the agent says.
  contextWindow?: number;
}

/// Its models, those OrZen does not offer too: what a conversation may still run.
export function allModels(status: Pick<AgentStatus, 'models' | 'hiddenModels'>): AgentModel[] {
  return status.hiddenModels?.length ? [...status.models, ...status.hiddenModels] : status.models;
}

/// What an agent can do. Anything not declared counts as unsupported.
export interface AgentCapabilities {
  /// History can be written into a native session (`OpenSessionOptions.history`), so it reads as
  /// the session's own past instead of text ahead of a message.
  history?: boolean;
  /// The native sessions on this machine can be listed and imported. The Host sets it from the
  /// driver's `listSessions` and `readSession`.
  import?: boolean;
  /// This account can expose usage windows, independently of when the numbers arrive.
  usageWindows?: boolean;
  /// A permission or plan declined with words (`{decision: 'deny', message}`) takes the words with
  /// the denial, as what to do instead. Without it, the Host sends them as the next message.
  declineReason?: boolean;
  /// A session can be told where to compact (`OpenSessionOptions.compactAt`), below where the
  /// agent's own settings make it.
  compactAt?: boolean;
  /// How long a session may sit idle before the Host compacts it (`extensions/idle-compaction`),
  /// shortly before the provider lets its prompt cache go, so the next message does not write the
  /// whole context into the cache again.
  idleCompaction?: { afterMs: number };
  /// It names a new session from its first message by itself, with the model its own settings
  /// give that, and reports the name in an `info` event (`title`).
  titles?: boolean;
  /// It says when the agent begins on each message given to it (`messageRead`).
  tellsRead?: boolean;
  /// Which of its models OrZen offers, their names and order are the user's to choose in OrZen
  /// (`core/model-choice.ts`).
  modelChoice?: boolean;
  /// Compacts without notifying the client, so handoff asks `compactionSummary` when older
  /// history does not fit rather than waiting for a compaction item.
  silentCompaction?: boolean;
}

/// A branch of a native session: it keeps the first `keep` of the turns the session ran.
export interface BranchInput {
  nativeId: string;
  /// The conversation that goes on in the branch; the one it comes from, for a fork not there yet.
  conversationId: string;
  cwd: string;
  /// The turns this native session ran, in order, each with the anchor the adapter recorded.
  turns: Turn[];
  keep: number;
}

/// The new native session, and how many of the turns it really keeps: fewer when a turn has no
/// anchor to cut at.
export interface BranchResult {
  nativeId: string;
  kept: number;
}

/// An account's usage windows, as the agent reports them.
export interface UsageLimits {
  /// Whose limits these are: machines signed in to one account report the same ones.
  account?: { id: string; label: string | null } | null;
  plan: string | null;
  windows: UsageWindow[];
  /// Prepaid balances, such as a key on an API gateway; `remaining` is null when the key has no limit,
  /// `used` when the account does not say. `unit` is the currency, as `USD` or `CNY`.
  balances?: UsageBalance[];
  /// What the plan lets be spent past its windows this month (Claude's extra usage), when it is on;
  /// `limit` null has no cap.
  extraUsage?: { used: number; limit: number | null; currency: string } | null;
  /// Credits that go on once the windows are used up (Codex's); `balance` null when not said.
  credits?: { balance: number | null; unlimited: boolean } | null;
  /// Resets the account was given, earliest to use first: each puts the windows it clears back to
  /// empty, with `limits.reset`.
  resets?: UsageReset[];
  /// For an agent whose resets are asked for only when the user asks (`queryResets`, Claude's):
  /// when they last were, null when never.
  resetsQuery?: { checkedAt: string | null };
  /// The account is another machine's, which runs the agent for this one: what this machine used is
  /// only part of it.
  elsewhere?: true;
  /// When the account was asked. A window a reply told of since has a time of its own.
  checkedAt: string;
}

export interface UsageBalance {
  id: string;
  label: string;
  used: number | null;
  remaining: number | null;
  unit: string;
  expiresAt: string | null;
}

export interface LimitsRead {
  fresh?: boolean;
}

/// Which models a window counts when an agent splits its quota into pools (Antigravity's Gemini
/// models vs. its Claude and GPT ones).
export type UsageWindowGroup = 'gemini' | 'non-gemini';

export interface UsageWindow {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  windowMinutes: number | null;
  /// The model whose own window this is (Claude's Fable), beside the account's windows.
  model?: string | null;
  /// Structured model group when the window covers one pool of an agent's models, not matched
  /// against the display `model` label.
  group?: UsageWindowGroup;
  /// When a reply told of it, later than `UsageLimits.checkedAt`.
  checkedAt?: string;
}

/// Whether `model` (null: the agent's default) counts in `window`: by its `group` when split into
/// pools, else by its single-model name (`model`), else every model of the account.
export function windowCoversModel(window: Pick<UsageWindow, 'model' | 'group'>, model: string | null): boolean {
  if (window.group === 'gemini') return !model || /gemini/i.test(model);
  if (window.group === 'non-gemini') return model !== null && model !== '' && !/gemini/i.test(model);
  if (window.model) return model !== null && model.toLowerCase().includes(window.model.toLowerCase());
  return true;
}

export interface UsageReset {
  id: string;
  /// Its name, as the Host words it ("全量重置", "Fable 重置"): what resets there are changes.
  label: string;
  /// How many times it can be used.
  count: number;
  /// The windows it empties, by id.
  clears: string[];
  expiresAt: string | null;
}

/// What using a reset did: emptied the windows, found none to empty, found no reset left, or had
/// been used already by the same attempt.
export type ResetOutcome = 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed';

/// A slash command: typed as `/name` at the start of a message, which the agent runs. `skill`: one
/// of the Skills the agent loads (the user's, the project's or a plugin's), not the agent's own.
export interface AgentCommand {
  name: string;
  description: string;
  skill?: true;
}

/// One answer from a model, outside any conversation and saved nowhere, such as a title.
export interface GenerateInput {
  prompt: string;
  model: string | null;
}

/// A native session the agent keeps on this machine, as a list shows it.
/// Which native sessions to list. `query`, when the agent can match titles itself; the caller
/// filters what comes back too. `archived` lists those the agent keeps archived instead: none for
/// an agent without an archive.
export interface SessionListing {
  limit: number;
  cwd?: string | null;
  query?: string;
  archived?: boolean;
}

export interface NativeSessionSummary {
  nativeId: string;
  title: string;
  cwd: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export type HistoryAttachment = {
  name: string;
  mimeType: string;
  uri?: string | null;
} & ({ bytes: Uint8Array } | { bytes?: never });

export interface HistoryReadOptions {
  cwd?: string;
  /// For repairing earlier imports, preserve the grouping used when their turns were saved.
  legacyGrouping?: boolean;
}

/// One turn read back from a native session's own record.
export interface HistoryTurn {
  text: string;
  attachments?: HistoryAttachment[];
  status: 'completed' | 'interrupted' | 'failed';
  items: { nativeId: string; parentNativeId?: string | null; kind: ItemKind | `x.${string}`; status: ItemStatus; data: Record<string, unknown> }[];
  model: string | null;
  /// The anchor the adapter records for the turn, as it would have live.
  nativeTurnId: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

/// A native session read back whole, to become a conversation that continues it.
export interface NativeHistory extends NativeSessionSummary, NativeSessionMetadata {
  model: string | null;
  turns: HistoryTurn[];
}

/// A permission mode as clients show it: what to call it and what it lets the agent do.
/// The agent option (`AgentDriver.options`) naming the permission mode conversations start in when
/// they are not given one.
export const DEFAULT_PERMISSION_OPTION = 'defaultPermissionMode';
/// The agent option naming where regular conversations compact, for an agent with
/// `capabilities.compactAt`.
export const COMPACT_AT_OPTION = 'compactAt';
/// The agent option naming where a project's coordinator compacts, for an agent with
/// `capabilities.compactAt`.
export const COORDINATOR_COMPACT_OPTION = 'coordinatorCompactAt';

/// A message that is the agent's compaction command, with what to keep.
export function isCompactCommand(text: string): boolean {
  return /^\/compact(\s|$)/.test(text.trim());
}

/// A compaction just finished: the session holds less from here on.
export function compacted(event: AgentEvent): boolean {
  return event.type === 'item' && event.kind === 'compaction' && event.status === 'completed';
}

export interface PermissionMode {
  id: string;
  name: string;
  description: string | null;
}

export interface AgentStatus {
  id: string;
  name: string;
  available: boolean;
  /// Its program is on this machine, or it runs from another one, whether it starts or not (not
  /// signed in). Set by the Host as it lists the agents; the apps show only these.
  installed?: boolean;
  reason: string | null;
  version: string | null;
  models: AgentModel[];
  /// The ones the user left out of `models`. Present, even empty, once a choice is saved.
  hiddenModels?: AgentModel[];
  permissionModes: PermissionMode[];
  capabilities: AgentCapabilities;
  commands: AgentCommand[];
  /// The driver's options with their values on this machine (`AgentDriver.options`).
  options?: (SettingSpec & { value: unknown })[];
  /// Its own sign-in on this machine, for an agent whose sign-in runs out.
  login?: AgentLogin | null;
  /// Its maker's desktop app is on this Mac while the CLI OrZen runs is not, or is not signed in.
  setup?: AgentSetup | null;
}

/// What a terminal needs for an agent whose desktop app is on this Mac without its CLI, by the
/// commands its maker gives.
export interface AgentSetup {
  /// What is missing: the CLI, or its sign-in.
  missing: 'program' | 'signIn';
  install: string;
  /// None for an agent whose adapter cannot tell whether it is signed in.
  signIn: string | null;
}

export interface AgentLogin {
  signedIn: boolean;
  /// The account, as the agent names it.
  account: string | null;
  /// When the sign-in ends and has to be made again; null when it does not.
  expiresAt: string | null;
}

/// Signing an agent in again from an app. `localUrl` opens on this machine and finishes by itself;
/// `url` opens on any device, and its page then shows a code to hand back with `answer`, which
/// settles when the sign-in is made or the code is refused.
export interface LoginFlow {
  url: string;
  localUrl: string | null;
  /// Settles when the sign-in is made, or fails, by either way.
  done: Promise<void>;
  answer(code: string): Promise<void>;
  cancel(): void;
}

export interface StoredAttachment {
  id: string;
  name: string;
  mimeType: string;
  path: string;
}

/// An MCP server for a session. Tools of a trusted server run without asking the user; a call may
/// take up to `timeoutSeconds` where the agent lets it be set, else the agent's own limit.
export type McpServer = ({ type: 'http'; name: string; url: string; headers?: Record<string, string> }
  | { type: 'stdio'; name: string; command: string; args: string[]; env?: Record<string, string> })
  & { trusted?: boolean; timeoutSeconds?: number };

/// The variable an agent's processes carry with the Host's ID of their conversation, so a program
/// they start can be told apart from another conversation's.
export const CONVERSATION_VARIABLE = 'ORZEN_CONVERSATION_ID';

/// How much a model's context holds on this machine, as the agent's own settings make it.
export interface ContextLimit {
  window: number;
  /// Where the agent compacts by itself; null when it does not.
  compactAt: number | null;
}

/// The MCP server of a machine's tools, for a Claude Code running on another machine.
export const REMOTE_TOOLS_SERVER = 'machine';

/// A step of a conversation in no agent's format, to write into a native session.
export type HistoryEntry =
  | { type: 'user'; text: string }
  | { type: 'assistant'; text: string }
  | HistoryToolCall;

/// A call another agent made, with its result. A command is written as the session's own shell
/// tool, anything else under its own name.
export interface HistoryToolCall {
  type: 'tool';
  /// Unique in the conversation; adapters make it what their agent accepts.
  id: string;
  kind: 'command' | 'other';
  name: string;
  input: unknown;
  output: string;
  failed?: boolean;
}

export interface OpenSessionOptions {
  /// The Host's conversation this session is for; its processes carry it as `CONVERSATION_VARIABLE`.
  conversationId: string;
  /// The native session to resume, or null for a new one.
  nativeId: string | null;
  /// What the adapter saved with that native session.
  state: unknown;
  cwd: string;
  model: string | null;
  effort: string | null;
  /// Run at the model's faster speed.
  fast?: boolean;
  permissionMode: string | null;
  /// The context, in tokens, at which the agent compacts the session, for one with
  /// `capabilities.compactAt`; absent or null where its own settings put it.
  compactAt?: number | null;
  /// Extra system instructions from the Host and extensions.
  instructions: string | null;
  mcpServers: McpServer[];
  attachmentDirectory: string;
  /// It works on another machine, through the tools of `REMOTE_TOOLS_SERVER`, not on this one.
  remote?: boolean;
  /// What the session has not seen, to write in before its first turn, when the agent declares
  /// `history`. Written, the adapter sends `historyWritten`; not written, it logs why and opens
  /// the session all the same.
  history?: HistoryEntry[];
  /// Aborted when the user stops the turn it opens for, or it took too long: an agent on another
  /// machine, which may be away, is waited for no more.
  signal?: AbortSignal;
}

export interface AgentTurnInput {
  /// The Host's ID of the user message; agents that accept one use it as their own.
  messageId: string;
  text: string;
  attachments: StoredAttachment[];
  /// Context extensions add before the message, such as what another agent did earlier.
  context: string[];
  /// The user wrote it, not another conversation or the Host.
  fromUser?: boolean;
}

export interface AgentSettings {
  model?: string | null;
  effort?: string | null;
  fast?: boolean;
  permissionMode?: string | null;
}

export interface AgentSession {
  readonly nativeId: string;
  /// Whether this session's agent accepts a message into the running turn.
  readonly canSteer: boolean;
  /// The model the session runs, when the agent says.
  readonly model?: string | null;
  /// Whether the agent has work going on in the background, such as a subagent, or a wake-up it
  /// set for itself, which closing the session would end.
  readonly backgroundWork?: boolean;
  /// That work is nothing but wake-ups: nothing is running that will finish by itself.
  readonly wakeupsOnly?: boolean;
  /// Fails with the code `gone` when the machine running the agent restarted before it had the message.
  /// `signal` aborts as the message is waited for no more: one that did not go must not go later.
  send(input: AgentTurnInput, signal?: AbortSignal): Promise<void>;
  /// Adds a message to the running turn. Only when `canSteer`.
  steer(input: AgentTurnInput, signal?: AbortSignal): Promise<void>;
  interrupt(): Promise<void>;
  /// Applies new settings; `restart` means they take effect with the next session.
  update(settings: AgentSettings): Promise<'applied' | 'restart'>;
  /// A permission mode chosen while a turn runs, which `update` gets once the turn ends: what of
  /// it can change mid-turn changes at once (the Host's own allowing, Claude Code's mode).
  permissionNow?(permissionMode: string | null): void;
  close(): Promise<void>;
}

export interface AgentItemEvent {
  type: 'item';
  nativeId: string;
  parentNativeId?: string | null;
  kind: ItemKind;
  status: ItemStatus;
  /// Fields to set; omitted fields keep their stored value.
  data: Record<string, unknown>;
  /// Pictures and sound a tool handed back, in base64: kept as attachments, not in the record.
  inlineMedia?: InlineMedia[];
}

export interface InlineMedia {
  mimeType: string;
  data: string;
}

export interface AgentDeltaEvent {
  type: 'delta';
  nativeId: string;
  kind: 'assistant' | 'reasoning';
  text: string;
}

export interface AgentRequestEvent {
  type: 'request';
  nativeId: string;
  data: RequestData;
  respond(answer: RequestAnswer): void;
}

export interface AgentRequestCancelledEvent {
  type: 'requestCancelled';
  nativeId: string;
}

export interface AgentTurnEndedEvent {
  type: 'turnEnded';
  status: Extract<TurnStatus, 'completed' | 'interrupted' | 'failed'>;
  failure: Failure | null;
  usage: ModelUsage[] | null;
  durationMs: number | null;
  /// The agent's own ID of the turn or of its last message.
  nativeTurnId?: string | null;
}

export interface AgentInfoEvent {
  type: 'info';
  /// The agent's version, once it reports it.
  version?: string;
  model?: string;
  permissionMode?: string;
  context?: ContextUsage;
  /// What the running turn has used so far, for an agent that tells as it goes: the turn's end says
  /// what it was in all.
  usage?: ModelUsage[];
  /// A line the agent's extensions show about the session, by key; `text` null takes it away.
  status?: { key: string; text: string | null };
  /// Whether the agent has work going on in the background (`AgentSession.backgroundWork`), when
  /// that changes.
  background?: boolean;
  /// With `background`: all it has are wake-ups it set (`AgentSession.wakeupsOnly`).
  wakeupsOnly?: boolean;
  /// The name the agent gave the session itself (`AgentCapabilities.titles`).
  title?: string;
}

/// Where a message given to the session stands: not read while it waits in the agent's queue. One the
/// agent never begins on, whatever ends the turn or the session, goes to it with a later message.
/// Agents that do not say are taken to have read what they were given.
export interface AgentMessageReadEvent {
  type: 'messageRead';
  messageId: string;
  read: boolean;
}

/// State to keep with the native session, handed back in `OpenSessionOptions.state`.
export interface AgentStateEvent {
  type: 'state';
  state: unknown;
}

export interface AgentEndedEvent {
  type: 'ended';
  error: string | null;
  /// The machine running the agent restarted: what went on here was cut as by this Host's own
  /// restart, and is ended and taken up again the same way. No `turnEnded` comes before it.
  restarted?: true;
}

/// The agent began a turn by itself, with no message from the Host, such as when a background task
/// it ran finished. Its turn ends with `turnEnded` like any other.
export interface AgentTurnStartedEvent {
  type: 'turnStarted';
}

/// The history asked for in `OpenSessionOptions.history` is in the native session.
export interface AgentHistoryWrittenEvent {
  type: 'historyWritten';
}

export type AgentEvent =
  | AgentHistoryWrittenEvent
  | AgentTurnStartedEvent
  | AgentItemEvent
  | AgentDeltaEvent
  | AgentRequestEvent
  | AgentRequestCancelledEvent
  | AgentTurnEndedEvent
  | AgentInfoEvent
  | AgentStateEvent
  | AgentMessageReadEvent
  | AgentEndedEvent;

/// Records an adapter's raw protocol traffic, for debugging and for recording test fixtures.
export type AgentTrace = (direction: 'in' | 'out', record: unknown) => void;

/// An MCP server in the terms every agent's own configuration shares. What only one agent has stays
/// in that agent's entry.
export interface NativeServer {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  /// The legacy transport, for an agent that still takes it.
  sse?: boolean;
  toolTimeoutSeconds?: number;
  /// Kept but not started. Only reported: copying a server does not carry it.
  disabled?: boolean;
}

export interface NativeSkillFolders {
  /// Only this agent reads it.
  own: string;
  /// Other agents read it too.
  shared?: string;
}

/// An agent's own user-wide configuration, as a terminal session uses it.
export interface NativeConfig {
  servers(): Promise<Record<string, NativeServer>>;
  /// Adds or replaces one server; the rest of the configuration stays.
  setServer(name: string, server: NativeServer): Promise<void>;
  removeServer(name: string): Promise<void>;
  skillFolders(): Promise<NativeSkillFolders>;
  /// Skills that came with plugins, whose folders belong to the plugin.
  pluginSkills(): Promise<{ folder: string; plugin: string }[]>;
}

/// An agent's program on this machine, as its adapter brings it up to date.
export interface AgentProgram {
  /// It can be put on a machine that has none.
  installable: boolean;
  /// The version here; null when it is not on this machine or does not start.
  version(): Promise<string | null>;
  /// The newest version and what Node it wants. Throws when that cannot be found out.
  newest(): Promise<{ version: string | null; engines?: string | null }>;
  /// Puts that version here.
  install(version: string): Promise<void>;
  /// Puts back the version it had, when it can and the new one does not start.
  restore?(version: string): Promise<void>;
}

export interface AgentDriver {
  readonly id: string;
  readonly name: string;
  readonly capabilities: AgentCapabilities;
  /// How the agent runs on this machine, as the user may set it, such as the name Claude Code gives
  /// its requests. The Host keeps the values and hands them to `configure`, at start and on change.
  readonly options?: SettingSpec[];
  configure?(values: Record<string, unknown>): void;
  status(): Promise<AgentStatus>;
  /// The model its own settings start a new session with, when a session has shown it, for an
  /// agent with `capabilities.modelChoice`.
  ownModel?(): string | null;
  /// Its permission mode that asks before it changes files or runs commands, else one that only
  /// plans; none where it has neither.
  readonly askingMode?: string;
  open(options: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AgentSession>;
  /// The account's usage limits, for agents that can read them. `fresh` reads them now, where the
  /// agent would otherwise answer with a recent read it keeps.
  limits?(options?: LimitsRead): Promise<UsageLimits | null>;
  /// Tells `listener` the limits last read each time a model's reply brought new numbers for some
  /// of them: only those change, and nothing is asked for it.
  onLimits?(listener: (limits: UsageLimits) => void): void;
  /// The global rules file the agent reads on this machine, written or not; null for an agent run
  /// from another machine, which has none here.
  rulesFile?(): Promise<string | null>;
  /// Uses one of the account's resets (`UsageLimits.resets`), for agents that have them.
  resetLimits?(reset: string): Promise<ResetOutcome>;
  /// Asks for the account's resets now, for an agent whose `limits` gives them as last asked.
  queryResets?(): Promise<void>;
  /// Its sign-in on this machine, for agents whose sign-in runs out; `startLogin` makes it again.
  login?(): Promise<AgentLogin | null>;
  startLogin?(): Promise<LoginFlow>;
  /// The commands available in `cwd`, which include the project's own skills.
  commands?(cwd: string): Promise<AgentCommand[]>;
  /// A single answer with no tools and no saved session.
  generate?(input: GenerateInput): Promise<string>;
  /// How much the model's context holds, for a session in `cwd`; null when the agent does not say.
  /// `model` null is the one the agent starts with.
  contextLimit?(model: string | null, cwd: string): Promise<ContextLimit | null>;
  /// The folder of the agent's own user-wide files, for an extension that manages what is in it.
  directory?(): Promise<string>;
  /// Where the agent keeps what it remembers about the project in `cwd`, in files other agents can
  /// read and write too; null when it keeps nothing there.
  memoryFolder?(cwd: string): Promise<string | null>;
  /// Whether its sessions here read and write that memory by themselves, as Claude Code's auto
  /// memory does; otherwise they are told of it as the other agents are. Taken as yes when absent.
  readsMemory?(): boolean;
  /// How its program on this machine is updated; none when another machine runs it.
  readonly program?: AgentProgram;
  /// Whether it is signed in here, or set up to reach a model without one; null when it cannot tell.
  /// Only reads: no sign-in starts.
  signedIn?(): Promise<boolean | null>;
  /// Its program on this machine changed: what is known or kept running of the old one goes, as soon
  /// as that interrupts nothing.
  updated?(): void;
  /// What a native session's last compaction left, or a summary of its context for an agent
  /// whose compactions are not reported (`capabilities.silentCompaction`), in words another agent
  /// can read; null when none can be had. May ask the model, so it can take a while and fail;
  /// `timeoutMs` caps how long the caller can wait.
  compactionSummary?(nativeId: string, cwd: string, options?: { timeoutMs?: number }): Promise<string | null>;
  /// Branches a native session, leaving the original as it was.
  branch?(input: BranchInput): Promise<BranchResult>;
  /// The native sessions this machine has, newest first.
  listSessions?(options: SessionListing): Promise<NativeSessionSummary[]>;
  /// A native session's history, turn by turn.
  readSession?(nativeId: string, options?: HistoryReadOptions): Promise<NativeHistory>;
  /// Reads only launch metadata for a previously imported session.
  sessionMetadata?(nativeId: string): Promise<NativeSessionMetadata | null>;
  /// Whether earlier imports may have omitted prompt attachments.
  historyAttachments?: true;
  /// Deletes a native session for good, with what the agent keeps beside it. One already gone
  /// is deleted. `cwd` is the folder it ran in.
  deleteSession?(nativeId: string, cwd: string): Promise<void>;
  /// Moves a native session to another folder: the agent goes on with it there, and lists it
  /// there. Its ID afterwards, which may be new.
  moveSession?(nativeId: string, from: string, to: string): Promise<string>;
  /// The MCP servers and skills the agent itself loads on this machine, for every session.
  readonly nativeConfig?: NativeConfig;
  /// Stops processes the driver shares between sessions, after the sessions have closed.
  stop?(): Promise<void>;
}
