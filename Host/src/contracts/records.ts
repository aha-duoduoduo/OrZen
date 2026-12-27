export type ConversationKind = 'project' | 'chat';
export type ConversationStatus = 'idle' | 'running' | 'waiting';
export type TurnStatus = 'queued' | 'running' | 'completed' | 'interrupted' | 'failed' | 'cancelled';
export type Delivery = 'started' | 'queued' | 'steered';
export type Continuation = 'background' | 'wakeup' | 'subagent' | 'reply' | 'queue' | 'follow_up';
export type NotificationSetting = 'needs_you' | 'off';

export type Sender =
  /// `via`: the extension that sent it for the user, in its own words but for `typed`, the user's.
  | { kind: 'user'; client?: string | null; deviceId?: string | null; via?: string; typed?: string }
  | { kind: 'agent'; conversationId: string; machine?: string }
  | { kind: 'extension'; name: string };

export type Origin =
  | { kind: 'user' }
  | { kind: 'extension'; name: string; role?: string };

export interface NativeSessionSource {
  kind?: string;
  client?: string;
}

export interface NativeSessionMetadata {
  source?: NativeSessionSource;
  /// True when the native program exposes an explicit user title. Absent when it cannot tell.
  named?: boolean;
}

export interface ContextUsage {
  usedTokens: number;
  maxTokens: number;
}

export interface Conversation {
  id: string;
  parentId: string | null;
  origin: Origin;
  title: string;
  titleSource: 'auto' | 'generated' | 'user';
  kind: ConversationKind;
  cwd: string;
  project?: string;
  agent: string;
  model: string | null;
  effort: string | null;
  fast?: boolean;
  permissionMode: string | null;
  status: ConversationStatus;
  lastTurnStatus?: 'completed' | 'interrupted' | 'failed' | null;
  lastTurnQuiet?: boolean;
  lastTurnAlert?: string;
  noticedAt?: string | null;
  notifications?: NotificationSetting;
  continues?: Continuation | null;
  preview: string;
  queueHeld: boolean;
  pinnedAt: string | null;
  archivedAt: string | null;
  readAt: string | null;
  /// Set when the conversation was deleted; what remains tells clients to drop it.
  deletedAt: string | null;
  /// Its permission mode is its parent's, whatever changes that (`Writer.putConversation`), until
  /// one is chosen here or it is given another agent: a side question, whose card has no place to
  /// choose it (the user's choice, 2026-12-14). Each turn starts in it.
  followsPermission?: true;
  forkedFrom: { conversationId: string; turnId: string } | null;
  compactAt?: number;
  imported?: { agent: string; nativeId: string; at: string; media?: true; metadata?: NativeSessionMetadata; nativeTitle?: string };
  transferred?: { from: string; name: string; cwd: string; at: string };
  context: ContextUsage | null;
  agentStatus?: Record<string, string>;
  ext: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  activityAt: string;
  seq: number;
}

export interface Thread {
  id: string;
  conversationId: string;
  agent: string;
  nativeId: string | null;
  agentVersion: string | null;
  model: string | null;
  seenPosition: number;
  /// Messages up to there it never got, by item: their turn ended before the agent began on them.
  unread?: string[];
  branchedFrom: { threadId: string; turnId: string } | null;
  state: unknown;
  createdAt: string;
  seq: number;
}

export interface AttachmentRef {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  sent?: true;
}

export interface MediaRef extends AttachmentRef {
  source: string | null;
}

export interface Attachment extends AttachmentRef {
  conversationId: string | null;
  path: string;
  sha256: string;
  createdAt: string;
  heldAt?: string;
}

export interface TurnInput {
  text: string;
  attachments: AttachmentRef[];
}

/// `model`: the chosen model does not exist or the account cannot use it; another model can go on.
/// `session`: the native session cannot go on, whatever is sent; one started from the conversation's
/// records can. `truncated`: the answer stopped at the output limit, unfinished.
export type FailureClass =
  | 'usage_limit' | 'context_full' | 'auth' | 'model' | 'provider' | 'transport' | 'refused' | 'host_restart' | 'session' | 'truncated' | 'unknown';

export interface Failure {
  class: FailureClass;
  message: string;
  code?: string | null;
  resetAt?: string | null;
}

export interface ModelUsage {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number | null;
  costUSD: number | null;
  requests: number | null;
}

export interface AnsweredTo {
  conversationId: string;
  machine?: string;
}

export interface Turn {
  id: string;
  conversationId: string;
  threadId: string | null;
  position: number;
  status: TurnStatus;
  reverted: { at: string; by: Sender } | null;
  copiedFrom: { conversationId: string; turnId: string } | null;
  continuesTurn?: string;
  /// Read from the native session an import came from, rather than run here.
  imported?: true;
  input: TurnInput;
  from: Sender;
  agent: string | null;
  agentVersion: string | null;
  model: string | null;
  effort: string | null;
  fast?: boolean;
  permissionMode: string | null;
  hostVersion: string | null;
  nativeTurnId: string | null;
  userItemId: string | null;
  failure: Failure | null;
  stoppedBy: Sender | null;
  alert?: string;
  alertMedia?: MediaRef[];
  /// The position of the message the user wrote into the turn after `alert`: what the turn comes
  /// to is its answer to that, and `alert` stays before it.
  alertBefore?: number;
  quiet?: boolean;
  noAnswer?: number;
  /// On a completed turn another conversation wrote to: the conversations it answered, at once or
  /// as it ended, none when it answered no one. Absent on one that ended before 2026-12-13.
  answeredTo?: AnsweredTo[];
  /// Sent by another conversation for its own sake, in a project whose coordinator speaks to the
  /// user: what it comes to, failure included, goes back to that conversation, never to the user.
  answersSender?: boolean;
  wakeup?: true;
  usage: ModelUsage[] | null;
  context: ContextUsage | null;
  durationMs: number | null;
  createdAt: string;
  startedAt: string | null;
  firstOutputAt: string | null;
  completedAt: string | null;
  ext: Record<string, unknown>;
  seq: number;
}

export type ItemKind =
  | 'user' | 'assistant' | 'reasoning' | 'plan' | 'todo'
  | 'command' | 'file_change' | 'search' | 'web' | 'subagent' | 'tool'
  | 'request' | 'compaction' | 'notice' | 'error';

export type ItemStatus =
  | 'running' | 'completed' | 'failed' | 'interrupted'
  | 'pending' | 'answered' | 'cancelled' | 'expired';

export interface Item {
  id: string;
  conversationId: string;
  turnId: string | null;
  parentId: string | null;
  position: number;
  nativeId: string | null;
  kind: string;
  status: ItemStatus;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  deleted: boolean;
  seq: number;
}

export interface MachineRequest {
  id: string;
  kind: 'request';
  status: 'pending';
  data: RequestData;
  createdAt: string;
}

export interface QuestionOption {
  label: string;
  description: string;
}

export interface Question {
  id: string;
  header: string;
  question: string;
  options: QuestionOption[];
  multiSelect: boolean;
  placeholder?: string;
}

export type PermissionAction = 'command' | 'file_change' | 'file_read' | 'tool';

export type RequestData =
  | {
      request: 'permission';
      action: PermissionAction;
      tool: string;
      input: unknown;
      title?: string;
      description?: string;
      canAllowForSession: boolean;
      sessionRules?: string[];
      toolItemId?: string;
      choices?: RequestChoice[];
      quick?: { allow: string; deny: string };
      image?: { method: string; params?: Record<string, unknown> };
      note?: string;
      passwordRejected?: boolean;
    }
  | { request: 'question'; questions: Question[]; asMessage?: boolean }
  | { request: 'plan'; plan: string };

export interface RequestChoice {
  id: string;
  label: string;
  style?: 'primary' | 'destructive';
  password?: boolean;
}

export type RequestAnswer =
  | { decision: 'allow' | 'allowForSession' | 'deny'; message?: string; permissionMode?: string }
  | { answers: Record<string, string[]> }
  | { choice: string; password?: string };

export type TaskStatus = 'scheduled' | 'running' | 'done' | 'failed' | 'cancelled';

/// Work that must happen, now or at `dueAt`, even across restarts.
export interface Task {
  id: string;
  kind: string;
  key: string | null;
  conversationId: string | null;
  followUp?: boolean;
  continuesTurn?: string;
  status: TaskStatus;
  dueAt: number;
  label: string | null;
  input: unknown;
  checkpoint: unknown;
  attempts: number;
  result: unknown;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  seq: number;
}

export interface ChangeSet {
  seq: number;
  conversations: Conversation[];
  turns: Turn[];
  items: Item[];
  tasks: Task[];
}
