import type { InitializeResponse, RequestPermissionRequest, RequestPermissionResponse, SessionUpdate } from '@agentclientprotocol/sdk';
import type { PermissionMode } from '../../contracts/agents.ts';
import type { Question } from '../../contracts/records.ts';

export interface FlavorQuestion {
  question: Question;
  answer(label: string): RequestPermissionResponse | null;
}

export interface RemoteLaunchContext {
  servers: string[];
  folder: string;
  command: string;
  args: string[];
  environment: NodeJS.ProcessEnv;
}

export interface RemoteLaunch {
  files?: Record<string, string>;
  args?: string[];
  env?: Record<string, string>;
}

export interface AcpFlavor {
  steersWithPrompt?(initialized: InitializeResponse): boolean;
  modes?: Record<string, Pick<PermissionMode, 'name' | 'description' | 'lent'>>;
  askingMode?: string;
  fullAccess?: { mode: PermissionMode; native: string | null };
  namesSessions?: 'update' | 'list';
  /// It forks a session after the turn a message of its is in, the message named by this `_meta`
  /// of `session/fork`. Such an agent's conversations are branched with it.
  forkAfter?(messageId: string): Record<string, unknown>;
  compactAlone?: boolean;
  /// Its commands and subagents in the background go on after a cancel, with no way to end one or
  /// tell which turn it is from: a stop ends its process, and the next message resumes the session.
  stopEndsProcess?: true;
  /// Environment variable carrying the auto-compaction threshold in tokens, and the first version
  /// that honors it over ACP.
  compactAt?: { env: string; since?: number[] };
  choosesModels?: boolean;
  silentCompaction?: boolean;
  promptBytes?: number;
  httpMcp?: boolean;
  /// The session's `_meta` carrying the conversation's instructions, for an agent that takes them
  /// there instead of in `systemPrompt`; null when it does not.
  instructionsMeta?(initialized: InitializeResponse, instructions: string): Record<string, unknown> | null;
  launchInstructions?: {
    extension: string;
    content(instructions: string): string;
    /// Given the environment it is started with otherwise.
    launch(file: string, env: Record<string, string>): { args?: string[]; env?: Record<string, string> };
  };
  question?(request: RequestPermissionRequest): FlavorQuestion | null;
  asks?(update: SessionUpdate): Question[] | null;
  /// For each session, what turns an update into the form the session maps, or null to drop it.
  /// `replay` is set while reading past turns via `session/load`, where no live request cards show.
  updates?(options?: { replay?: boolean }): (update: SessionUpdate) => SessionUpdate | null;
  failure?(said: string[]): { class: 'auth' | 'usage_limit'; message: string; resetAt?: string | null } | null;
  explain?(error: unknown): { message: string; class: 'auth' } | null;
  /// How it runs for another machine's conversation (`OpenSessionOptions.remote`), given the MCP
  /// servers the session has and the session's folder: `files` written into that folder, `args` and
  /// `env` added, so that it has none of its own file and command tools. In the `edits` modes (null:
  /// none chosen) it changes files in that machine's working directory unasked, where it asks OrZen
  /// for the `machine` tools.
  /// `readsRules` false: it reads no user-wide rules then, and OrZen adds them to the instructions.
  /// `since`: the first version known to keep its tools away so; an older one is not lent.
  remote?: {
    since?: number[];
    launch(context: RemoteLaunchContext): RemoteLaunch | Promise<RemoteLaunch>;
    edits: (string | null)[];
    readsRules: boolean;
  };
  exited?(said: string[]): string | null;
}
