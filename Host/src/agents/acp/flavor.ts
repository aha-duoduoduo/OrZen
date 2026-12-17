import type { InitializeResponse, RequestPermissionRequest, RequestPermissionResponse, SessionUpdate } from '@agentclientprotocol/sdk';
import type { PermissionMode } from '../../contracts/agents.ts';
import type { Question } from '../../contracts/records.ts';

export interface FlavorQuestion {
  question: Question;
  answer(label: string): RequestPermissionResponse | null;
}

export interface AcpFlavor {
  steersWithPrompt?(initialized: InitializeResponse): boolean;
  modes?: Record<string, Pick<PermissionMode, 'name' | 'description'>>;
  askingMode?: string;
  fullAccess?: { mode: PermissionMode; native: string | null };
  namesSessions?: 'update' | 'list';
  /// It forks a session after the turn a message of its is in, the message named by this `_meta`
  /// of `session/fork`. Such an agent's conversations are branched with it.
  forkAfter?(messageId: string): Record<string, unknown>;
  compactAlone?: boolean;
  choosesModels?: boolean;
  silentCompaction?: boolean;
  httpMcp?: boolean;
  /// The session's `_meta` carrying the conversation's instructions, for an agent that takes them
  /// there instead of in `systemPrompt`; null when it does not.
  instructionsMeta?(initialized: InitializeResponse, instructions: string): Record<string, unknown> | null;
  launchInstructions?: {
    extension: string;
    content(instructions: string): string;
    launch(file: string): { args?: string[]; env?: Record<string, string> };
  };
  question?(request: RequestPermissionRequest): FlavorQuestion | null;
  asks?(update: SessionUpdate): Question[] | null;
  /// For each session, what turns an update into the form the session maps, or null to drop it.
  /// `replay` is set while reading past turns via `session/load`, where no live request cards show.
  updates?(options?: { replay?: boolean }): (update: SessionUpdate) => SessionUpdate | null;
  failure?(said: string[]): { class: 'auth' | 'usage_limit'; message: string; resetAt?: string | null } | null;
  explain?(error: unknown): { message: string; class: 'auth' } | null;
  exited?(said: string[]): string | null;
}
