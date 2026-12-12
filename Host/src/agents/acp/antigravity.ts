import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RequestPermissionRequest, SessionUpdate } from '@agentclientprotocol/sdk';
import type { AcpFlavor, FlavorQuestion } from './flavor.ts';
import type { Question } from '../../contracts/records.ts';
import type { AcpAgentConfig } from './session.ts';
import { arch, platform } from 'node:os';
import type { AgentProgram, LimitsRead } from '../../contracts/agents.ts';
import { findProgram, programTools } from '../program.ts';
import type { Log } from '../../contracts/extensions.ts';
import { AntigravityQuota, isAntigravityQuotaFolder } from './antigravity-quota.ts';
import { antigravityNativeConfig } from './antigravity-config.ts';
import { rulesFile } from '../rules-file.ts';

/// A file an earlier agy kept its Google sign-in in, under the user's folder. On a Mac, agy 1.5.19
/// keeps it in the login keychain instead (service gemini, account antigravity), and a Mac signed
/// in since has no file (2026-12-04).
const SIGN_IN = join('.gemini', 'jetski-standalone-oauth-token');

/// Where Google's installer reads the newest version for each system.
const MANIFESTS = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';

/// Google's Antigravity CLI, through its ACP server (`agy acp`), the way Google offers it to other
/// clients. What it does its own way (docs/host.md, “Antigravity”): a message sent mid-turn is the
/// next prompt; questions come as permission requests with `interaction_` IDs; its checklist is
/// an `update_steps` tool call; it takes HTTP MCP servers without declaring them, and the
/// conversation's instructions in `_meta.antigravity`.
export const antigravityFlavor: AcpFlavor = {
  // 1.5.0 takes a prompt sent during a turn into it; 1.4 queued it.
  steersWithPrompt: initialized => atLeast(initialized.agentInfo?.version, [1, 5, 0]),
  httpMcp: true,
  // 1.5.18 answered “/compact Keep the code word.” as a message, searching and all (2026-11-27).
  compactAlone: true,
  modes: {
    default: { name: '逐项确认', description: '修改文件、运行命令前先问你', changes: 'ask' },
    'accept-edits': { name: '自动接受修改', description: '直接修改工作目录里的文件，运行命令前先问你' },
    auto: { name: '自动判断', description: '修改文件和安全的命令直接执行，不可撤销的操作先问你' },
    plan: { name: '先出计划', description: '先仔细计划再动手', changes: 'never' }
  },
  // It has no mode that asks nothing: as T3 Code does, the session asks as in its default and OrZen
  // allows what it asks (2026-11-26, the user's question). Its official --dangerously-skip-permissions
  // does the same for the whole process, which a change of mode mid-conversation could not undo;
  // in 1.5.17 both let a subagent's command run at once, its request coming here in the first.
  fullAccess: { mode: { id: 'bypassPermissions', name: '完全放开', description: '不再询问，所有操作直接执行' }, native: 'default' },
  instructionsMeta: (initialized, instructions) => {
    const extension = (initialized.agentCapabilities?._meta as { antigravity?: { systemPrompt?: { append?: unknown } } } | null | undefined)?.antigravity;
    return extension?.systemPrompt?.append === true ? { antigravity: { systemPrompt: { append: instructions } } } : null;
  },
  question,
  asks,
  updates,
  // From Google's servers; not always in the message's language (1.5.19, 2026-12-04: an English
  // title for a Chinese message once, a Chinese one the next time).
  namesSessions: 'update',
  // Google wants the account verified: agy answers with this line alone, and nothing works until
  // it is done (its log has the reason, VALIDATION_REQUIRED, and the page).
  // Its quota for the model ran out: agy says so as the answer's last line, alone or after what it
  // had written by then (1.5.19, 2026-12-04: "⚠ Individual quota reached. Please upgrade your
  // subscription"; since, it goes on "to increase your limits. Resets in 33h22m5s.").
  failure: said => {
    const answer = said.join('').trim();
    if (answer === '⚠ Verification Required') {
      return { class: 'auth', message: 'Google 要求验证这个账号：在这台主机的终端运行 agy 发一句话，点开“Verify your account”，在浏览器里按提示验证' };
    }
    const last = answer.split('\n').at(-1)!.trim();
    return /^⚠ .*quota reached/i.test(last)
      ? { class: 'usage_limit', message: 'Antigravity 这个模型的额度用完了', resetAt: resetsIn(last, Date.now()) } : null;
  },
  explain: error => {
    const code = (error as { code?: unknown } | null)?.code;
    return code === -32000 ? { class: 'auth', message: 'Antigravity 没有登录：在这台主机的终端运行 agy，用 Google 账号登录' } : null;
  }
};

/// When "Resets in 33h22m5s" is, said at `now`; any of days, hours, minutes and seconds may be
/// missing. Null when it says no time.
function resetsIn(text: string, now: number): string | null {
  const [, days, hours, minutes, seconds] = /\bresets in\s+(?:(\d+)d)?\s*(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i.exec(text) ?? [];
  const length = ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes ?? 0)) * 60 + Number(seconds ?? 0);
  return length > 0 ? new Date(now + length * 1000).toISOString() : null;
}

/// Antigravity as an ACP agent when `agy` is installed on this machine; null when it is not, so a
/// machine without it does not list it.
export async function antigravityAgent(
  environment: () => Promise<NodeJS.ProcessEnv>, options: { dataDirectory: string; log: Log }
): Promise<AcpAgentConfig | null> {
  const command = await findProgram('agy', [join(homedir(), '.local', 'bin')], { environment });
  if (!command) return null;
  return {
    id: 'antigravity', name: 'Antigravity', command, args: ['acp', '--disable-telemetry'],
    // OrZen updates it by hand; it would replace itself in the background, several times a week.
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    flavor: antigravityFlavor,
    program: antigravityProgram(command, environment),
    limits: (quota => (options?: LimitsRead) => quota.limits(options))(new AntigravityQuota({ command, environment, ...options })),
    signedIn: async () => antigravitySignedIn(await environment()),
    nativeConfig: antigravityNativeConfig(command, environment),
    // Its user-wide rules (antigravity.google/docs/rules): it reads all four, the one already
    // there is the one kept; else its own config folder's, which the Gemini CLI does not read.
    rulesFile: async () => rulesFile(join((await environment()).HOME || homedir(), '.gemini'), ['config/AGENTS.md', 'AGENTS.md', 'config/GEMINI.md', 'GEMINI.md']),
    ignoreHistoryFolders: [join(options.dataDirectory, 'acp', 'antigravity-quota')],
    isInternalHistoryFolder: isAntigravityQuotaFolder
  };
}

/// Null where neither is found and where else it might keep it is unknown: other systems than a Mac.
export async function antigravitySignedIn(environment: NodeJS.ProcessEnv): Promise<boolean | null> {
  if (await access(join(environment.HOME || homedir(), SIGN_IN)).then(() => true, () => false)) return true;
  if (platform() !== 'darwin') return null;
  // Without -w or -g it says only whether the item is there: no secret, no keychain prompt; 44 when
  // it is not (macOS 27.2, 2026-12-04). The same HOME as agy's, whose keychains it searches.
  return new Promise(resolve => execFile('/usr/bin/security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity'],
    { env: environment, timeout: 10_000 }, error => resolve(!error ? true : error.code === 44 ? false : null)));
}

/// Brought up to date by its own `agy update`, from the release Google's installer reads; not put
/// on a machine that has none.
function antigravityProgram(command: string, environment: () => Promise<NodeJS.ProcessEnv>): AgentProgram {
  const tools = programTools({ environment });
  return {
    installable: false,
    version: () => tools.version(command),
    newest: async () => {
      const system = `${platform()}_${arch() === 'x64' ? 'amd64' : arch()}`;
      const response = await fetch(`${MANIFESTS}/${system}.json`, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`读不到 Antigravity 的最新版本（${response.status}）`);
      const { version } = await response.json() as { version?: string };
      return { version: version ?? null };
    },
    install: () => tools.run(command, ['update'])
  };
}

/// A question: one choice of the options, by their names; nothing written of one's own.
function question(request: RequestPermissionRequest): FlavorQuestion | null {
  if (!request.toolCall.toolCallId.startsWith('interaction_') || !request.options.length) return null;
  const label = (option: RequestPermissionRequest['options'][number]) => option.name.trim() || option.optionId;
  return {
    question: {
      id: request.toolCall.toolCallId, header: '提问', question: request.toolCall.title?.trim() || '选一个', multiSelect: false,
      options: request.options.map(option => ({ label: label(option), description: '' }))
    },
    answer: chosen => {
      const option = request.options.find(candidate => label(candidate) === chosen);
      return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : null;
    }
  };
}

/// 1.5.17 asks by its `ask_question` tool, which ends the turn without an answer: it reads the
/// user's next message as the answer.
function asks(update: SessionUpdate): Question[] | null {
  if (update.sessionUpdate !== 'tool_call' || !askCall(update)) return null;
  const raw = update.rawInput as { questions?: unknown } | null | undefined;
  if (!Array.isArray(raw?.questions)) return null;
  return raw.questions.flatMap((entry, index) => {
    const { question, options, is_multi_select: multi } = (entry ?? {}) as { question?: unknown; options?: unknown; is_multi_select?: unknown };
    if (typeof question !== 'string') return [];
    const labels = Array.isArray(options) ? options.filter((option): option is string => typeof option === 'string') : [];
    return [{ id: `${update.toolCallId}:${index}`, header: '提问', question, multiSelect: multi === true, options: labels.map(label => ({ label, description: '' })) }];
  });
}

/// A question as agy writes it out after asking, for a client without its forms (1.5.17).
function written(question: Question): string {
  return `\n${question.question}\n${question.options.map((option, index) => `- [${index + 1}] ${option.label}\n`).join('')}`;
}

/// A call of its question tool, which it names beside the protocol's fields.
function askCall(update: { title?: string | null }): boolean {
  return (update as { name?: unknown }).name === 'ask_question' || update.title === 'Run ask_question';
}

/// Its checklist comes only as calls of its `update_steps` tool: the calls carrying steps are the
/// plan, and the rest of that tool's updates, which name the call alone, are dropped. Its question
/// tool's calls, and the question it writes out after one, are dropped too: `asks` shows it.
function updates(options?: { replay?: boolean }): (update: SessionUpdate) => SessionUpdate | null {
  const calls = new Set<string>();
  /// Its question tool's calls, whose later updates may name the call alone.
  const asked = new Set<string>();
  /// The question as agy writes it out after asking, which the question card already shows.
  let echo = '';
  return update => {
    if (update.sessionUpdate === 'agent_message_chunk' && echo && update.content.type === 'text') {
      const text = update.content.text;
      if (echo.startsWith(text)) {
        echo = echo.slice(text.length);
        return null;
      }
      const rest = text.startsWith(echo) ? text.slice(echo.length) : text;
      echo = '';
      return rest ? { ...update, content: { ...update.content, text: rest } } : null;
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return update;
    // The question shows as a question, not as the call that asked it, nor as its text after it.
    // While replaying past turns there is no question card, so the text written after it stays.
    if (askCall(update) || asked.has(update.toolCallId)) {
      if (update.sessionUpdate === 'tool_call' && !options?.replay) echo = (asks(update) ?? []).map(written).join('');
      if (update.status === 'completed' || update.status === 'failed') asked.delete(update.toolCallId);
      else asked.add(update.toolCallId);
      return null;
    }
    if (update.title === 'Run update_steps' && (!update.kind || update.kind === 'other')) calls.add(update.toolCallId);
    if (!calls.has(update.toolCallId)) return update;
    if (update.status === 'completed' || update.status === 'failed') calls.delete(update.toolCallId);
    const raw = update.rawInput as { steps?: unknown } | null | undefined;
    if (!Array.isArray(raw?.steps)) return null;
    return {
      sessionUpdate: 'plan',
      entries: raw.steps.flatMap(step => {
        const { title, status } = (step ?? {}) as { title?: unknown; status?: unknown };
        if (typeof title !== 'string') return [];
        const done = status === 'done' || status === 'completed';
        return [{ content: title, priority: 'medium' as const, status: done ? 'completed' as const : status === 'in_progress' ? 'in_progress' as const : 'pending' as const }];
      })
    };
  };
}

function atLeast(version: string | null | undefined, wanted: number[]): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? '')?.slice(1).map(Number);
  if (!parts) return false;
  for (let index = 0; index < 3; index++) if (parts[index] !== wanted[index]) return parts[index]! > wanted[index]!;
  return true;
}

