import type { InitializeResponse, RequestPermissionRequest, RequestPermissionResponse, SessionUpdate } from '@agentclientprotocol/sdk';
import type { PermissionMode } from '../../contracts/agents.ts';
import type { Question } from '../../contracts/records.ts';

/// A question an agent asks through a permission request, and how its answer goes back.
export interface FlavorQuestion {
  question: Question;
  /// The answer by the chosen option's label; null when none of the options was chosen.
  answer(label: string): RequestPermissionResponse | null;
}

/// What one ACP agent does its own way, on top of the protocol. Each is optional; without a
/// flavor the session is plain ACP.
export interface AcpFlavor {
  /// A message sent during a turn is taken into it as one more `session/prompt`; that turn's
  /// prompts all answer when the work they joined is done.
  steersWithPrompt?(initialized: InitializeResponse): boolean;
  /// Its own modes in the user's words, by id.
  modes?: Record<string, Pick<PermissionMode, 'name' | 'description'>>;
  /// Which of them asks first, else only plans (`AgentDriver.askingMode`).
  askingMode?: string;
  /// A mode of OrZen's beside the agent's own, for one that has none that asks nothing (T3 Code's
  /// way): the session runs in `native`, and every tool's permission request is allowed as it
  /// comes; questions still go to the user. `native` null: an agent with no modes, whose session
  /// stays as it is.
  fullAccess?: { mode: PermissionMode; native: string | null };
  /// It names a new session from its first message: in a `session_info_update` as the turn runs
  /// ('update'), or only in what `session/list` says once the turn is done ('list').
  namesSessions?: 'update' | 'list';
  /// It forks a session after the turn a message of its is in, the message named by this `_meta`
  /// of `session/fork`. Such an agent's conversations are branched with it.
  forkAfter?(messageId: string): Record<string, unknown>;
  /// Its `/compact` takes nothing after it: words there reach the model as a message.
  compactAlone?: boolean;
  /// It offers models of many providers: the user chooses in OrZen which ones it lists.
  choosesModels?: boolean;
  /// It compacts without notifying the client: when older history does not fit a handoff, a
  /// read-only fork summarizes the session instead (`AgentCapabilities.silentCompaction`).
  silentCompaction?: boolean;
  /// HTTP MCP servers are passed though the agent does not declare them.
  httpMcp?: boolean;
  /// The session's `_meta` carrying the conversation's instructions, for an agent that takes them
  /// there instead of in `systemPrompt`; null when it does not.
  instructionsMeta?(initialized: InitializeResponse, instructions: string): Record<string, unknown> | null;
  /// For an agent that takes the conversation's instructions only as its process starts, through
  /// a file of its own kind: the file's extension, what it holds, and what the start adds to point
  /// the agent at it.
  launchInstructions?: {
    extension: string;
    content(instructions: string): string;
    launch(file: string): { args?: string[]; env?: Record<string, string> };
  };
  /// A permission request that is a question.
  question?(request: RequestPermissionRequest): FlavorQuestion | null;
  /// Questions an update asks without waiting, as a tool call that ends the turn: the answer goes
  /// to the agent as the user's next message.
  asks?(update: SessionUpdate): Question[] | null;
  /// For each session, what turns an update into the form the session maps, or null to drop it.
  /// `replay` is set while reading past turns via `session/load`, where no live request cards show.
  updates?(options?: { replay?: boolean }): (update: SessionUpdate) => SessionUpdate | null;
  /// A failure the agent said as its answer, from what it answered in the turn; null for none.
  failure?(said: string[]): { class: 'auth' | 'usage_limit'; message: string; resetAt?: string | null } | null;
  /// An error opening a session or running a turn, in words the user can act on; null to keep it.
  explain?(error: unknown): { message: string; class: 'auth' } | null;
  /// What made its process end, from what it wrote to stderr by then, in the user's words; null to
  /// show its own.
  exited?(said: string[]): string | null;
}
