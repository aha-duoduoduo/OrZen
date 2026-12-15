// The Host's records: what it stores and what clients and extensions read. Every record is kept
// whole as JSON; a few fields are copied into columns for queries.
//
// Some fields have no reader yet. They hold what can only be captured while it happens (which
// device sent a message, which agent version and settings ran a turn, native turn IDs, timings,
// context size), so features added later have history to work with.

export type ConversationKind = 'project' | 'chat';
export type ConversationStatus = 'idle' | 'running' | 'waiting';
export type TurnStatus = 'queued' | 'running' | 'completed' | 'interrupted' | 'failed' | 'cancelled';
export type Delivery = 'started' | 'queued' | 'steered';
/// `reply`: it sent another conversation a message and waits for the answer.
export type Continuation = 'background' | 'wakeup' | 'subagent' | 'reply' | 'queue' | 'follow_up';
/// Which of a conversation's news is pushed to the user: absent, what the user started and what
/// needs them; `needs_you`, only what needs them (a request, a failure, an agent's `notify_user`);
/// `off`, nothing.
export type NotificationSetting = 'needs_you' | 'off';

/// Who sent a message: the user, another conversation's agent, or an extension.
export type Sender =
  /// `client` names the app and device: a paired device by its name, else as the client introduced
  /// itself. `deviceId` is the paired device. `via`: the extension that wrote the words and sent
  /// them on the user's behalf (the task board handing out a task), so they are not shown as typed.
  | { kind: 'user'; client?: string | null; deviceId?: string | null; via?: string }
  /// `machine`: the Host the conversation is on, when it is another machine's.
  | { kind: 'agent'; conversationId: string; machine?: string }
  | { kind: 'extension'; name: string };

/// How a conversation came to be. A child conversation also has `parentId`.
export type Origin =
  | { kind: 'user' }
  | { kind: 'extension'; name: string; role?: string };

/// The entry point and client the native program recorded when it started a session.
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
  /// Whether the title was cut from the first message, written by a model, or set by someone.
  titleSource: 'auto' | 'generated' | 'user';
  kind: ConversationKind;
  cwd: string;
  /// The project it is listed under when that is not `cwd`: the repository whose git worktree
  /// `cwd` is in. Absent for a chat, and for a project conversation in the project's own folder.
  project?: string;
  /// The agent the next turn runs on, with its settings.
  agent: string;
  model: string | null;
  effort: string | null;
  /// Turns run at the model's faster speed, where it has one. Absent is the standard speed.
  fast?: boolean;
  permissionMode: string | null;
  status: ConversationStatus;
  /// How its last turn ended, so a list can show a failure without reading the turns.
  lastTurnStatus?: 'completed' | 'interrupted' | 'failed' | null;
  /// Its last turn was another conversation's doing and told the user nothing: it is not pushed,
  /// and leaves the conversation read if it was. Absent when the turn was the user's.
  lastTurnQuiet?: boolean;
  /// Why its last turn's agent told the user (`notify_user`); absent when it did not.
  lastTurnAlert?: string;
  /// The activity time of the last news that was the user's to read; null when none was yet.
  /// Absent on a conversation older than this, until its next turn starts.
  noticedAt?: string | null;
  /// Absent for the default.
  notifications?: NotificationSetting;
  /// What it goes on with by itself after its last turn completed, so that turn is not where the
  /// work ends: work the agent left running in the background, nothing but a wake-up it set for
  /// itself, a subagent conversation still working on what the agent sent it, the next queued
  /// message, or a follow-up the agent asked for in that turn. Null when it waits for the user; cleared when a turn starts, and when what
  /// it went on with ended without starting one.
  continues?: Continuation | null;
  preview: string;
  queueHeld: boolean;
  pinnedAt: string | null;
  archivedAt: string | null;
  /// The activity time the user has seen up to, on any device.
  readAt: string | null;
  /// Set when the conversation was deleted; what remains tells clients to drop it.
  deletedAt: string | null;
  /// Its permission mode is its parent's, whatever changes that (`Writer.putConversation`), until
  /// one is chosen here or it is given another agent: a side question, whose card has no place to
  /// choose it (the user's choice, 2026-12-14). Each turn starts in it.
  followsPermission?: true;
  /// The conversation and turn this one was branched from, keeping everything up to that turn.
  forkedFrom: { conversationId: string; turnId: string } | null;
  /// Where its agent compacts, set for this conversation, in tokens; 0 where the agent's own
  /// settings put it. Absent: a project's coordinator compacts where the agent's option for
  /// coordinators says, any other conversation where the agent's own settings put it.
  compactAt?: number;
  /// The native session this conversation was imported from, and when. Absent for one started here.
  imported?: { agent: string; nativeId: string; at: string; media?: true; metadata?: NativeSessionMetadata; nativeTitle?: string };
  /// The machine it moved here from (its Host's id and name), the folder it was in there, and when.
  transferred?: { from: string; name: string; cwd: string; at: string };
  context: ContextUsage | null;
  /// What the agent's own extensions show about its session, by key, as Pi's footer would (an
  /// extension being on, say). Absent when there is none; it goes with the session.
  agentStatus?: Record<string, string>;
  /// Data extensions keep on the conversation, under their names.
  ext: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  activityAt: string;
  seq: number;
}

/// A native session of one agent behind a conversation. A conversation has one per agent it ran
/// on, and a new one when an agent could not resume its last.
export interface Thread {
  id: string;
  conversationId: string;
  agent: string;
  /// The agent's own session ID; null for a session a rewind or fork left to start fresh when the
  /// agent next runs.
  nativeId: string | null;
  /// The agent's version and model when the native session last ran, as the agent reported.
  agentVersion: string | null;
  model: string | null;
  /// The position of the last item this native session has seen.
  seenPosition: number;
  /// Messages up to there it never got, by item: their turn ended before the agent began on them.
  unread?: string[];
  /// The native session and turn this one was branched from, when a rewind or fork made it.
  branchedFrom: { threadId: string; turnId: string } | null;
  /// Small state the adapter keeps with its native session, handed back when it resumes.
  state: unknown;
  createdAt: string;
  seq: number;
}

export interface AttachmentRef {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  /// On its way to an agent: another conversation sent it, not the user.
  sent?: true;
}

/// A copy of what an item showed: `source` is how its text named it; a tool's own has none.
export interface MediaRef extends AttachmentRef {
  source: string | null;
}

export interface Attachment extends AttachmentRef {
  conversationId: string | null;
  path: string;
  sha256: string;
  createdAt: string;
  /// When an app last said it is in a draft there, not sent yet (`attachments.hold`).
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
  /// The agent's own error code, kept for classifying better later.
  code?: string | null;
  /// When a usage limit lifts, if the agent said.
  resetAt?: string | null;
}

/// Tokens one model used in one turn. `inputTokens` excludes cached reads and writes;
/// `outputTokens` includes reasoning.
export interface ModelUsage {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number | null;
  costUSD: number | null;
  /// Model requests, when the agent reports them.
  requests: number | null;
}

/// A conversation an answer went to, on another machine (`machine`, its Host's id) or here.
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
  /// Set when the conversation went back to before this turn. Its items stay for reading; agents no
  /// longer see it.
  reverted: { at: string; by: Sender } | null;
  /// For a turn copied into a forked conversation, the turn it copies, whose extension data
  /// (such as file snapshots) stays keyed by the original.
  copiedFrom: { conversationId: string; turnId: string } | null;
  /// The turn this one goes on from, after it was cut: extensions treat the two as one piece of work.
  continuesTurn?: string;
  /// Read from the native session an import came from, rather than run here.
  imported?: true;
  input: TurnInput;
  from: Sender;
  /// What ran the turn: agent, its version, settings, and the Host's version.
  agent: string | null;
  agentVersion: string | null;
  model: string | null;
  effort: string | null;
  /// Ran at the model's faster speed, which uses more of the plan.
  fast?: boolean;
  permissionMode: string | null;
  hostVersion: string | null;
  /// The agent's own ID of the turn or its last message, for rolling back or forking there.
  nativeTurnId: string | null;
  userItemId: string | null;
  failure: Failure | null;
  /// Who stopped the turn, when someone did.
  stoppedBy: Sender | null;
  /// Why the agent told the user of this turn (`notify_user`), when it was started by another
  /// conversation and would have said nothing.
  alert?: string;
  /// Copies of what `alert` shows, kept when the turn ended as an answer's are (`media`); empty
  /// when it shows nothing that could be kept, absent until it was looked at.
  alertMedia?: MediaRef[];
  /// Sent to end quietly, as one another conversation started would: an agent's own schedule.
  quiet?: boolean;
  /// Its agent had nothing to say to the message it read last, which is up to this position in the
  /// conversation: that one is not answered when the turn ends.
  noAnswer?: number;
  /// On a completed turn another conversation wrote to: the conversations it answered, at once or
  /// as it ended, none when it answered no one. Absent on one that ended before 2026-12-13.
  answeredTo?: AnsweredTo[];
  /// Sent by another conversation for its own sake, in a project whose coordinator speaks to the
  /// user: what it comes to, failure included, goes back to that conversation, never to the user.
  answersSender?: boolean;
  /// Begun by the agent at a wake-up it set for itself, with nothing else going on
  /// (`Conversation.continues` was `wakeup`): its own schedule firing.
  wakeup?: true;
  usage: ModelUsage[] | null;
  /// Context window use when the turn ended.
  context: ContextUsage | null;
  durationMs: number | null;
  createdAt: string;
  startedAt: string | null;
  /// When the agent's first output arrived.
  firstOutputAt: string | null;
  completedAt: string | null;
  /// Data extensions attach to the turn, under their names.
  ext: Record<string, unknown>;
  seq: number;
}

/// Kinds of items. Extensions add their own as `x.<extension>.<kind>`.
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
  /// When it stopped running or its request was resolved.
  completedAt: string | null;
  deleted: boolean;
  seq: number;
}

/// A request of the machine's own, that no conversation asked (a system dialog on the Mac no
/// conversation can be told for): shaped as a pending request item, kept in no conversation and
/// nowhere on disk, shown in whatever conversation the user is looking at.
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
  /// What the composer says writing is for, where the asker wants an answer of its own written there.
  placeholder?: string;
}

/// What a permission request asks to do.
export type PermissionAction = 'command' | 'file_change' | 'file_read' | 'tool';

/// The data of a `request` item.
export type RequestData =
  | {
      request: 'permission';
      action: PermissionAction;
      tool: string;
      input: unknown;
      title?: string;
      description?: string;
      canAllowForSession: boolean;
      /// What allowing for the conversation covers, when the agent says: the commands, by how
      /// they start ("mkdir", "npm test").
      sessionRules?: string[];
      toolItemId?: string;
      /// An extension's own buttons, in place of the usual ones, answered with `{ choice }`.
      choices?: RequestChoice[];
      /// Of `choices`, the one that refuses and the one that allows the least, when it has such a
      /// pair (`quickChoices`): a notification's and the Live Activity's allowing and denying
      /// answer by them. Set by the Host as it asks.
      quick?: { allow: string; deny: string };
      /// A picture, fetched when shown and kept nowhere: a method of the extension that answers
      /// `{ png: <base64> }`.
      image?: { method: string; params?: Record<string, unknown> };
      /// The extension's own word beside the card, such as why it asks again.
      note?: string;
      /// The password sent the last time was refused.
      passwordRejected?: boolean;
    }
  /// `asMessage`: the agent asked without waiting (Codex's asynchronous questions). The answer goes
  /// to it as the user's next message, so the question outlives its turn and a restart, and
  /// whatever the user says next answers it.
  | { request: 'question'; questions: Question[]; asMessage?: boolean }
  | { request: 'plan'; plan: string };

/// A button of an extension's request. `password`: it needs the user's password with it.
export interface RequestChoice {
  id: string;
  label: string;
  style?: 'primary' | 'destructive';
  password?: boolean;
}

/// `message` on a refusal tells the agent what to do instead. `permissionMode` on an approved
/// plan is the mode the work goes on in.
export type RequestAnswer =
  | { decision: 'allow' | 'allowForSession' | 'deny'; message?: string; permissionMode?: string }
  | { answers: Record<string, string[]> }
  /// A button of `choices`. `password` goes on to the extension and is not recorded.
  | { choice: string; password?: string };

export type TaskStatus = 'scheduled' | 'running' | 'done' | 'failed' | 'cancelled';

/// Work that must happen, now or at `dueAt`, even across restarts.
export interface Task {
  id: string;
  kind: string;
  /// One task per key: scheduling a key again returns the existing task.
  key: string | null;
  conversationId: string | null;
  /// A message the conversation's agent asked for, to check on its own work later: until it is
  /// sent, the conversation goes on by itself from the turn that asked for it.
  followUp?: boolean;
  /// The turn a restart cut that this task is to go on from: while it is open, whoever waits for
  /// the turn's answer waits for the one that goes on.
  continuesTurn?: string;
  status: TaskStatus;
  dueAt: number;
  label: string | null;
  input: unknown;
  /// Progress a handler saved, handed back when it runs again.
  checkpoint: unknown;
  attempts: number;
  result: unknown;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  seq: number;
}

/// Records changed by one write, published together.
export interface ChangeSet {
  seq: number;
  conversations: Conversation[];
  turns: Turn[];
  items: Item[];
  tasks: Task[];
}
