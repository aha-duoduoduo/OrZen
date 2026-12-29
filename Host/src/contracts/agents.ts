import type { SettingSpec } from './extensions.ts';
import type {
  ContextUsage, Failure, ItemKind, ItemStatus, ModelUsage, NativeSessionMetadata, RequestAnswer, RequestData, Turn, TurnStatus
} from './records.ts';

export interface AgentModel {
  id: string;
  name: string;
  efforts: string[];
  defaultEffort?: string;
  /// The model runs faster on request, for more of the plan's usage: what it costs, in the agent's
  /// words. Absent when it cannot, or only for extra pay.
  fast?: string;
  light?: boolean;
  default?: boolean;
  runs?: string;
  contextWindow?: number;
}

export function allModels(status: Pick<AgentStatus, 'models' | 'hiddenModels'>): AgentModel[] {
  return status.hiddenModels?.length ? [...status.models, ...status.hiddenModels] : status.models;
}

export interface AgentCapabilities {
  /// History can be written into a native session (`OpenSessionOptions.history`), so it reads as
  /// the session's own past instead of text ahead of a message.
  history?: boolean;
  import?: boolean;
  usageWindows?: boolean;
  declineReason?: boolean;
  compactAt?: boolean;
  /// How long a session may sit idle before the Host compacts it (`extensions/idle-compaction`),
  /// shortly before the provider lets its prompt cache go, so the next message does not write the
  /// whole context into the cache again.
  idleCompaction?: { afterMs: number };
  titles?: boolean;
  tellsRead?: boolean;
  modelChoice?: boolean;
  /// Compacts without notifying the client, so handoff asks `compactionSummary` when older
  /// history does not fit rather than waiting for a compaction item.
  silentCompaction?: boolean;
  /// How many bytes of UTF-8 a turn's prompt holds: what goes beyond is cut from its end.
  promptBytes?: number;
}

export interface BranchInput {
  nativeId: string;
  conversationId: string;
  cwd: string;
  turns: Turn[];
  keep: number;
}

export interface BranchResult {
  nativeId: string;
  kept: number;
  /// What the new session keeps, as `AgentStateEvent.state`: where it is, for one on another machine.
  state?: unknown;
}

export interface UsageLimits {
  account?: { id: string; label: string | null } | null;
  plan: string | null;
  windows: UsageWindow[];
  balances?: UsageBalance[];
  extraUsage?: { used: number; limit: number | null; currency: string } | null;
  credits?: { balance: number | null; unlimited: boolean } | null;
  resets?: UsageReset[];
  /// For an agent whose resets are asked for only when the user asks (`queryResets`, Claude's):
  /// when they last were, null when never.
  resetsQuery?: { checkedAt: string | null };
  elsewhere?: true;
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

export type UsageWindowGroup = 'gemini' | 'non-gemini';

export interface UsageWindow {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  windowMinutes: number | null;
  model?: string | null;
  group?: UsageWindowGroup;
  checkedAt?: string;
}

export function windowCoversModel(window: Pick<UsageWindow, 'model' | 'group'>, model: string | null): boolean {
  if (window.group === 'gemini') return !model || /gemini/i.test(model);
  if (window.group === 'non-gemini') return model !== null && model !== '' && !/gemini/i.test(model);
  if (window.model) return model !== null && model.toLowerCase().includes(window.model.toLowerCase());
  return true;
}

export interface UsageReset {
  id: string;
  label: string;
  count: number;
  clears: string[];
  expiresAt: string | null;
}

export type ResetOutcome = 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed';

export interface AgentCommand {
  name: string;
  description: string;
  skill?: true;
}

export interface SummaryOptions {
  timeoutMs?: number;
  /// For another of the owner's machines (`AgentDriver.lends`): with none of this machine's tools.
  lent?: true;
}

export interface GenerateInput {
  prompt: string;
  model: string | null;
  /// For another of the owner's machines (`AgentDriver.lends`): with none of this machine's tools.
  lent?: true;
}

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
  legacyGrouping?: boolean;
}

export interface HistoryTurn {
  text: string;
  attachments?: HistoryAttachment[];
  status: 'completed' | 'interrupted' | 'failed';
  items: { nativeId: string; parentNativeId?: string | null; kind: ItemKind | `x.${string}`; status: ItemStatus; data: Record<string, unknown> }[];
  model: string | null;
  nativeTurnId: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface NativeHistory extends NativeSessionSummary, NativeSessionMetadata {
  model: string | null;
  turns: HistoryTurn[];
  /// What the session keeps, as `AgentStateEvent.state`: where it is, for one on another machine.
  state?: unknown;
}

export const DEFAULT_PERMISSION_OPTION = 'defaultPermissionMode';
export const COMPACT_AT_OPTION = 'compactAt';
export const COORDINATOR_COMPACT_OPTION = 'coordinatorCompactAt';

export function isCompactCommand(text: string): boolean {
  return /^\/compact(\s|$)/.test(text.trim());
}

export function compacted(event: AgentEvent): boolean {
  return event.type === 'item' && event.kind === 'compaction' && event.status === 'completed';
}

export interface PermissionMode {
  id: string;
  name: string;
  description: string | null;
  /// What it does for another of the owner's machines, where that differs (`AgentDriver.lends`).
  lent?: string;
}

export interface AgentStatus {
  id: string;
  name: string;
  available: boolean;
  installed?: boolean;
  reason: string | null;
  version: string | null;
  models: AgentModel[];
  hiddenModels?: AgentModel[];
  permissionModes: PermissionMode[];
  capabilities: AgentCapabilities;
  commands: AgentCommand[];
  options?: (SettingSpec & { value: unknown })[];
  login?: AgentLogin | null;
  setup?: AgentSetup | null;
  /// Borrowed from another machine: its own name and that machine's, for where the app shows them
  /// apart. `name` has both, as apps before 2026-12-19 show it.
  borrowed?: { name: string; machine: string };
}

export interface AgentSetup {
  missing: 'program' | 'signIn';
  install: string;
  /// None for an agent whose adapter cannot tell whether it is signed in.
  signIn: string | null;
}

export interface AgentLogin {
  signedIn: boolean;
  account: string | null;
  /// When the sign-in ends and has to be made again; null when it does not.
  expiresAt: string | null;
}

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

export type McpServer = ({ type: 'http'; name: string; url: string; headers?: Record<string, string> }
  | { type: 'stdio'; name: string; command: string; args: string[]; env?: Record<string, string> })
  & { trusted?: boolean; timeoutSeconds?: number };

export const CONVERSATION_VARIABLE = 'ORZEN_CONVERSATION_ID';

export interface ContextLimit {
  window: number;
  compactAt: number | null;
}

export const REMOTE_TOOLS_SERVER = 'machine';

export type HistoryEntry =
  | { type: 'user'; text: string }
  | { type: 'assistant'; text: string }
  | HistoryToolCall;

export interface HistoryToolCall {
  type: 'tool';
  id: string;
  kind: 'command' | 'other';
  name: string;
  input: unknown;
  output: string;
  failed?: boolean;
}

export interface OpenSessionOptions {
  conversationId: string;
  nativeId: string | null;
  state: unknown;
  cwd: string;
  model: string | null;
  effort: string | null;
  fast?: boolean;
  permissionMode: string | null;
  compactAt?: number | null;
  instructions: string | null;
  mcpServers: McpServer[];
  attachmentDirectory: string;
  /// Runs for another of the owner's machines (`AgentDriver.lends`): the working directory there,
  /// where the `machine` MCP server's tools work; `cwd` is the folder kept here for it.
  remote?: { cwd: string };
  history?: HistoryEntry[];
  signal?: AbortSignal;
}

export interface AgentTurnInput {
  messageId: string;
  text: string;
  attachments: StoredAttachment[];
  /// Context extensions add before the message, such as what another agent did earlier.
  context: string[];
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
  readonly canSteer: boolean;
  readonly model?: string | null;
  readonly backgroundWork?: boolean;
  readonly wakeupsOnly?: boolean;
  /// Fails with the code `gone` when the machine running the agent restarted before it had the message.
  /// `signal` aborts as the message is waited for no more: one that did not go must not go later.
  send(input: AgentTurnInput, signal?: AbortSignal): Promise<void>;
  steer(input: AgentTurnInput, signal?: AbortSignal): Promise<void>;
  /// Stops the turn and all it started, in the background or detached from its command too, and
  /// answers once that has ended; what an earlier turn left running goes on.
  /// `keepOthers` matters to one that `stopsWhole`: it stops the turn alone, and what that left stays.
  interrupt(keepOthers?: boolean): Promise<void>;
  /// A stop ends all it runs, as it cannot tell what a turn started, nor whether anything still runs.
  readonly stopsWhole?: boolean;
  update(settings: AgentSettings): Promise<'applied' | 'restart'>;
  permissionNow?(permissionMode: string | null): void;
  /// Ends the work in the background that `begun` picks by when it began, and waits for it; the rest
  /// goes on. Only where the agent can end one without the others.
  endBackground?(begun: (at: number) => boolean): Promise<void>;
  close(): Promise<void>;
}

export interface AgentItemEvent {
  type: 'item';
  nativeId: string;
  parentNativeId?: string | null;
  kind: ItemKind;
  status: ItemStatus;
  data: Record<string, unknown>;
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
  nativeTurnId?: string | null;
}

export interface AgentInfoEvent {
  type: 'info';
  version?: string;
  model?: string;
  permissionMode?: string;
  context?: ContextUsage;
  usage?: ModelUsage[];
  status?: { key: string; text: string | null };
  background?: boolean;
  wakeupsOnly?: boolean;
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

export interface AgentStateEvent {
  type: 'state';
  state: unknown;
}

export interface AgentEndedEvent {
  type: 'ended';
  error: string | null;
  restarted?: true;
}

export interface AgentTurnStartedEvent {
  type: 'turnStarted';
}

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

export type AgentTrace = (direction: 'in' | 'out', record: unknown) => void;

export interface NativeServer {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  sse?: boolean;
  toolTimeoutSeconds?: number;
  disabled?: boolean;
}

export interface NativeSkillFolders {
  own: string;
  shared?: string;
}

export interface NativeConfig {
  servers(): Promise<Record<string, NativeServer>>;
  setServer(name: string, server: NativeServer): Promise<void>;
  removeServer(name: string): Promise<void>;
  skillFolders(): Promise<NativeSkillFolders>;
  pluginSkills(): Promise<{ folder: string; plugin: string }[]>;
}

export interface AgentProgram {
  installable: boolean;
  version(): Promise<string | null>;
  /// The newest version and what Node it wants. Throws when that cannot be found out.
  newest(): Promise<{ version: string | null; engines?: string | null }>;
  install(version: string): Promise<void>;
  restore?(version: string): Promise<void>;
}

export interface AgentDriver {
  readonly id: string;
  readonly name: string;
  readonly capabilities: AgentCapabilities;
  readonly options?: SettingSpec[];
  configure?(values: Record<string, unknown>): void;
  status(): Promise<AgentStatus>;
  ownModel?(): string | null;
  readonly askingMode?: string;
  /// Runs sessions for another of the owner's machines (`OpenSessionOptions.remote`): with none of
  /// its own file and command tools, no MCP servers or project instructions of this machine, and
  /// nothing it starts (a subagent) able to reach them either; that machine's tools in their place.
  readonly lends?: boolean;
  /// The project instruction files it reads from its working directory, which that machine reads
  /// for a session it borrows, as the folder is there.
  readonly projectRules?: string[];
  open(options: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AgentSession>;
  /// The agent that has a native session, from what the session keeps (`OpenSessionOptions.state`):
  /// another machine's for one borrowed from it, with only what that machine's agent has. Those of
  /// its methods that take a session's id ask there. Null: this one. Given the session's id, one that
  /// kept no machine is looked for: it throws when where it is cannot be told.
  forSession?(state: unknown, nativeId?: string): Promise<AgentDriver | null>;
  /// What opens a native session the agent could not go on with here on another machine that has
  /// it, as one borrowed before sessions kept where they are; null when none says it has it.
  sessionElsewhere?(nativeId: string, state: unknown): Promise<unknown | null>;
  /// The account's usage limits, for agents that can read them. `fresh` reads them now, where the
  /// agent would otherwise answer with a recent read it keeps.
  limits?(options?: LimitsRead): Promise<UsageLimits | null>;
  onLimits?(listener: (limits: UsageLimits) => void): void;
  rulesFile?(): Promise<string | null>;
  resetLimits?(reset: string): Promise<ResetOutcome>;
  queryResets?(): Promise<void>;
  login?(): Promise<AgentLogin | null>;
  startLogin?(): Promise<LoginFlow>;
  /// `lent`: those a session for another machine has (`AgentDriver.lends`).
  commands?(cwd: string, options?: { lent?: true }): Promise<AgentCommand[]>;
  generate?(input: GenerateInput): Promise<string>;
  contextLimit?(model: string | null, cwd: string): Promise<ContextLimit | null>;
  directory?(): Promise<string>;
  memoryFolder?(cwd: string): Promise<string | null>;
  /// Whether its sessions here read and write that memory by themselves, as Claude Code's auto
  /// memory does; otherwise they are told of it as the other agents are. Taken as yes when absent.
  readsMemory?(state?: unknown): boolean;
  readonly program?: AgentProgram;
  /// Whether it is signed in here, or set up to reach a model without one; null when it cannot tell.
  /// Only reads: no sign-in starts.
  signedIn?(): Promise<boolean | null>;
  updated?(): void;
  /// What a native session's last compaction left, or a summary of its context for an agent
  /// whose compactions are not reported (`capabilities.silentCompaction`), in words another agent
  /// can read; null when none can be had. May ask the model, so it can take a while and fail;
  /// `timeoutMs` caps how long the caller can wait.
  compactionSummary?(nativeId: string, cwd: string, options?: SummaryOptions): Promise<string | null>;
  branch?(input: BranchInput): Promise<BranchResult>;
  listSessions?(options: SessionListing): Promise<NativeSessionSummary[]>;
  readSession?(nativeId: string, options?: HistoryReadOptions): Promise<NativeHistory>;
  /// Of its own sessions, not those it runs for another machine, but for the one of a folder kept
  /// for one (`cwd`).
  sessionMetadata?(nativeId: string, options?: { cwd?: string }): Promise<NativeSessionMetadata | null>;
  historyAttachments?: true;
  /// Ends what a session's turns, or only `turns` of them, left running and closing the session does not end.
  /// 'away': its machine cannot be told; what it runs can change nothing here once its session is closed.
  endWork?(nativeId: string, turns?: string[]): Promise<void | 'away'>;
  /// 'kept': it stays where it is, as whose it is cannot be told there or the agent deletes none.
  deleteSession?(nativeId: string, cwd: string): Promise<void | 'kept'>;
  moveSession?(nativeId: string, from: string, to: string): Promise<string>;
  readonly nativeConfig?: NativeConfig;
  /// Stops processes the driver shares between sessions, after the sessions have closed.
  stop?(): Promise<void>;
}

/// The agent that has a session (`AgentDriver.forSession`).
export async function sessionAgent(driver: AgentDriver, state: unknown, nativeId?: string): Promise<AgentDriver> {
  return (await driver.forSession?.(state, nativeId)) ?? driver;
}
