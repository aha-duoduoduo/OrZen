import { mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ClientSideConnection, InitializeResponse, RequestPermissionRequest, RequestPermissionResponse, SessionConfigOption } from '@agentclientprotocol/sdk';
import { errorText } from '../../contracts/errors.ts';
import { stopProcess } from '../../contracts/line-process.ts';
import { withTimeout } from '../process.ts';
import { connectAgent, type AcpAgentConfig } from './session.ts';

const DEFAULT_SUMMARY_TIMEOUT_MS = 30_000;
const INVALID_PARAMS = -32602;

/// Same brief Codex's `summarizeThread` gives: no tool calls, exact details, user's language.
const SUMMARY_PROMPT = [
  'Do not call any tool. Another AI agent takes this conversation over and cannot read your context.',
  'Write what it needs to go on: what the user asked for, decisions made and why, commands run and what they showed,',
  'files changed, and what is unfinished. Keep exact names, paths and values. Write in the language the user writes in.'
].join(' ');

export function summaryFolder(dataDirectory: string, agentId: string): string {
  return join(dataDirectory, 'acp', `${agentId}-summary`);
}

/// Recognizes a summary fork's folder across Host instances on this machine, even after a temporary
/// data directory is gone, so those forks never show up in "Import old sessions".
export function isSummaryFolder(folder: string, agentId: string): boolean {
  return basename(folder) === `${agentId}-summary` && basename(dirname(folder)) === 'acp';
}

/// Forks `nativeId` into a read-only session in an internal Host folder (never under `$TMPDIR`,
/// because agy 1.5.29 skips permission checks there), refuses every tool permission request, and
/// asks it to summarize its context. Leaves the original session untouched. Returns null when the
/// agent or this session (e.g. one that invoked subagents) cannot be forked. Process cleanup runs
/// in the background so a timeout never eats into the taking-over session's opening window.
export async function summarizeSession(
  config: AcpAgentConfig,
  nativeId: string,
  options: Parameters<typeof connectAgent>[2] & {
    dataDirectory: string;
    timeoutMs?: number;
    discard: (connection: ClientSideConnection, initialized: InitializeResponse, sessionId: string) => Promise<void>;
  }
): Promise<string | null> {
  const folder = summaryFolder(options.dataDirectory, config.id);
  mkdirSync(folder, { recursive: true });
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS);
  const timeoutError = () => new Error(`${config.name} 生成摘要超时`);
  const remaining = () => {
    const left = deadline - Date.now();
    if (left <= 0) throw timeoutError();
    return left;
  };
  const said: string[] = [];
  const connecting = connectAgent(config, folder, options, () => ({
    requestPermission: async params => refuse(params),
    sessionUpdate: async ({ update }) => {
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') said.push(update.content.text);
    }
  }));
  let connected: Awaited<typeof connecting>;
  try {
    connected = await withTimeout(connecting, remaining(), `${config.name} 生成摘要超时`);
  } catch (error) {
    void connecting.then(late => stopProcess(late.child, { terminate: true, graceMs: 3_000 }), () => undefined);
    throw error;
  }
  const { child, connection, initialized, exit } = connected;
  let forkedId: string | null = null;
  let timedOut = false;
  try {
    if (!initialized.agentCapabilities?.sessionCapabilities?.fork) return null;
    let forked;
    try {
      forked = await withTimeout(
        connection.unstable_forkSession({ sessionId: nativeId, cwd: folder, mcpServers: [] }),
        remaining(),
        `${config.name} 生成摘要超时`
      );
    } catch (error) {
      if (cannotFork(error)) return null;
      throw error;
    }
    forkedId = forked.sessionId;

    const configOptions = forked.configOptions ?? [];
    // Never run in an auto-accept mode inherited from the source session: force the asking mode so
    // any edit or command asks `requestPermission` above and is refused.
    const askingMode = config.flavor?.askingMode;
    if (askingMode) {
      const modeOption = configOptions.find(option => option.category === 'mode' && option.type === 'select');
      if (modeOption) {
        await withTimeout(connection.setSessionConfigOption({ sessionId: forkedId, configId: modeOption.id, value: askingMode }), remaining(), `${config.name} 生成摘要超时`);
      } else {
        await withTimeout(connection.setSessionMode({ sessionId: forkedId, modeId: askingMode }), remaining(), `${config.name} 生成摘要超时`);
      }
    }
    const low = lowEffort(configOptions);
    if (low) {
      await withTimeout(connection.setSessionConfigOption({ sessionId: forkedId, configId: low.id, value: low.value }), remaining()).catch(() => undefined);
    }

    said.length = 0;
    const response = await withTimeout(
      connection.prompt({ sessionId: forkedId, prompt: [{ type: 'text', text: SUMMARY_PROMPT }] }),
      remaining(),
      `${config.name} 生成摘要超时`
    );
    const failure = config.flavor?.failure?.(said);
    if (failure) throw new Error(failure.message);
    const answer = said.join('').trim();
    if (response.stopReason !== 'end_turn' || !answer) throw new Error(`${config.name} 没有给出摘要`);
    return answer;
  } catch (error) {
    if (Date.now() >= deadline) timedOut = true;
    const explained = config.flavor?.explain?.(error);
    throw explained ? new Error(explained.message) : await exit.failure(error);
  } finally {
    const id = forkedId;
    const closeFirst = Boolean(id && !timedOut);
    void (async () => {
      if (closeFirst) {
        await options.discard(connection, initialized, id!).catch(error => options.log('acp.discard.failed', { agent: config.id, error: errorText(error) }));
      }
      await stopProcess(child, { terminate: true, graceMs: 3_000 });
    })();
  }
}

function refuse(params: RequestPermissionRequest): RequestPermissionResponse {
  const reject = params.options.find(option => option.kind === 'reject_once' || option.kind === 'reject_always');
  return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } };
}

/// Sessions that invoked subagents (agy 1.5.29: -32603 "forking is not supported for conversations
/// that have invoked subagents") or cannot be forked fall back quietly without an error.
function cannotFork(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === INVALID_PARAMS) return true;
  return /subagent|forking is not supported|cannot fork/i.test(errorText(error));
}

function lowEffort(options: SessionConfigOption[]): { id: string; value: string } | null {
  const thought = options.find(option => option.category === 'thought_level' && option.type === 'select');
  if (!thought || thought.type !== 'select') return null;
  const entries = thought.options.flatMap(entry => ('value' in entry ? [entry] : entry.options));
  const chosen = entries.find(entry => entry.value === 'low');
  return chosen ? { id: thought.id, value: chosen.value } : null;
}
