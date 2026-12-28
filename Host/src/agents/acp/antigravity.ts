import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import type { RequestPermissionRequest, SessionUpdate } from '@agentclientprotocol/sdk';
import type { AcpFlavor, FlavorQuestion } from './flavor.ts';
import type { Question } from '../../contracts/records.ts';
import type { AcpAgentConfig } from './session.ts';
import { arch, homedir, platform } from 'node:os';
import type { AgentProgram, LimitsRead } from '../../contracts/agents.ts';
import { atLeast, findProgram, programTools } from '../program.ts';
import { errorText } from '../../contracts/errors.ts';
import type { Log } from '../../contracts/extensions.ts';
import { AntigravityQuota, isAntigravityQuotaFolder } from './antigravity-quota.ts';
import { antigravityNativeConfig } from './antigravity-config.ts';
import { rulesFile } from '../rules-file.ts';

const MANIFESTS = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';

export const antigravityFlavor: AcpFlavor = {
  // 1.5.0 takes a prompt sent during a turn into it; 1.4 queued it.
  steersWithPrompt: initialized => atLeast(initialized.agentInfo?.version, [1, 5, 0]),
  httpMcp: true,
  // Since 1.5.28, by its release notes; nothing in `initialize` says so, and an unknown form of it
  // is ignored, the whole session forked (1.5.29, 2026-12-14). Earlier ones name no messages.
  forkAfter: messageId => ({ jetbrains: { air: { fork: { messageId } } } }),
  // 1.5.18 answered “/compact Keep the code word.” as a message, searching and all (2026-11-27).
  compactAlone: true,
  // 1.5.32 fixed `agy acp` ignoring AGY_CLI_AUTO_COMPACT_OVERRIDE (1.5.18 ignored it; measured
  // auto-compaction triggering at 70,000 and continuing cleanly on 1.6.4, 2026-12-26).
  compactAt: { env: 'AGY_CLI_AUTO_COMPACT_OVERRIDE', since: [1, 5, 32] },
  silentCompaction: true,
  // 1.6.1 cut a prompt past about 200,000 bytes from its end, whatever its tokens, and answered
  // nothing to what was left, five times over (2026-12-21: 199,000 bytes of words and 180,000
  // of Chinese answered, 203,000 and 210,000 did not).
  promptBytes: 200_000,
  modes: {
    default: { name: '逐项确认', description: '修改文件、运行命令前先问你' },
    'accept-edits': { name: '自动接受修改', description: '直接修改工作目录里的文件，运行命令前先问你' },
    auto: { name: '自动判断', description: '修改文件和安全的命令直接执行，不可撤销的操作先问你' },
    plan: { name: '先出计划', description: '先仔细计划再动手' }
  },
  askingMode: 'default',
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
  // subscription"; since, it goes on "to increase your limits. Resets in 33h22m5s."; for Claude
  // and other non-Gemini models, 2026-12-16: "⚠ 5-hour third-party usage limit reached. Switch to
  // Gemini models or wait for your limit to reset. Resets in 4h31m55s.").
  failure: said => {
    const answer = said.join('').trim();
    if (answer === '⚠ Verification Required') {
      return { class: 'auth', message: 'Google 要求验证这个账号：在这台主机的终端运行 agy 发一句话，点开“Verify your account”，在浏览器里按提示验证' };
    }
    const last = answer.split('\n').at(-1)!.trim();
    return /^⚠ .*(?:quota|usage limit) reached/i.test(last)
      ? { class: 'usage_limit', message: 'Antigravity 这个模型的额度用完了', resetAt: resetsIn(last, Date.now()) } : null;
  },
  explain: error => {
    const code = (error as { code?: unknown } | null)?.code;
    return code === -32000 ? { class: 'auth', message: 'Antigravity 没有登录：在这台主机的终端运行 agy，用 Google 账号登录' } : null;
  },
  // A custom agent of its folder (antigravity.google/docs/custom-agents) with none of its default
  // tools, subagents, skills or rules and no MCP server but the session's. Measured with 1.6.0
  // (2026-12-18): it has ask_question, its MCP tools (call_mcp_tool, list_resources, read_resource)
  // and manage_task; the user-wide MCP servers and the folder's AGENTS.md and GEMINI.md are not
  // read, nor are the user-wide rules, even named in `rules`; a session keeps its agent when
  // resumed or forked by a process started without `--agent`; and it asks for every MCP tool call,
  // in each of its modes.
  remote: {
    launch: () => ({
      files: {
        [join('.agents', 'agents', 'orzen-remote.md')]: [
          '---', 'name: orzen-remote', 'description: Works on another machine through the tools of its "machine" MCP server.',
          'mainAgent: true', 'excludeDefaultComponents: true', 'inheritMcp: false', 'tools: [ask_question]', '---',
          'Files and commands are only reachable through the tools of the "machine" MCP server.', ''
        ].join('\n')
      },
      args: ['--agent', 'orzen-remote']
    }),
    edits: ['accept-edits', 'auto'],
    readsRules: false
  }
};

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
  const program = antigravityProgram(command, environment);
  return {
    id: 'antigravity', name: 'Antigravity', command, args: ['acp', '--disable-telemetry'],
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    flavor: antigravityFlavor,
    program,
    limits: (quota => (options?: LimitsRead) => quota.limits(options))(new AntigravityQuota({ command, environment, ...options })),
    signedIn: async version => antigravitySignedIn(command, await environment(), version ?? await program.version()),
    nativeConfig: antigravityNativeConfig(command, environment),
    // Its user-wide rules (antigravity.google/docs/rules): it reads all four, the one already
    // there is the one kept; else its own config folder's, which the Gemini CLI does not read.
    rulesFile: async () => rulesFile(join((await environment()).HOME || homedir(), '.gemini'), ['config/AGENTS.md', 'AGENTS.md', 'config/GEMINI.md', 'GEMINI.md']),
    projectRules: ['AGENTS.md', 'GEMINI.md'],
    ignoreHistoryFolders: [join(options.dataDirectory, 'acp', 'antigravity-quota')],
    isInternalHistoryFolder: isAntigravityQuotaFolder,
    deleteSession: async nativeId => deleteAntigravitySession(command, await environment(), await program.version(), nativeId)
  };
}

/// By `agy conversations clean`, which takes the session's subagents with it (since 1.5.19, by its
/// release notes; `agy acp` offers no `session/delete`, 1.6.4, 2026-12-28). Without an id it cleans
/// by age, count and size instead, so nothing but an id goes there; an older one would take the
/// words for a message. One it does not have is deleted already.
export async function deleteAntigravitySession(command: string, environment: NodeJS.ProcessEnv, version: string | null, nativeId: string): Promise<void> {
  if (!/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(nativeId)) throw new Error('认不出 Antigravity 会话的编号');
  if (!atLeast(version, [1, 5, 19])) throw new Error('这一版的 Antigravity 不能删除会话');
  await new Promise<void>((resolve, reject) => {
    const child = execFile(command, ['conversations', 'clean', '--yes', nativeId], { env: { ...environment, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, timeout: 60_000 }, (error, _stdout, stderr) => {
      if (!error || stderr.includes(`conversation "${nativeId}" not found`)) return resolve();
      reject(new Error(stderr.trim() || errorText(error)));
    });
    child.stdin?.end();
  });
}

/// Whether agy is signed in, as `agy login --status` says: 0 signed in, 1 not (since 1.5.28, by its
/// release notes). It finds the sign-in wherever its version keeps it: 1.5.32 has none in the file
/// or the keychain item earlier ones used (GitHub issue #4, 2026-12-16). An older one has no such
/// command and is looked for where those versions keep it.
export function antigravitySignedIn(command: string, environment: NodeJS.ProcessEnv, version?: string | null): Promise<boolean | null> {
  if (version && !atLeast(version, [1, 5, 28])) return signedInBefore128(environment);
  return new Promise(resolve => {
    const child = execFile(command, ['login', '--status'], { env: { ...environment, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, timeout: 15_000 },
      error => resolve(!error ? true : error.code === 1 ? false : null));
    child.stdin?.end();
  });
}

/// Before 1.5.28: a file under the user's folder, or on a Mac since 1.5.19 the login keychain
/// (service gemini, account antigravity) with no file (2026-12-04). Unknown elsewhere.
async function signedInBefore128(environment: NodeJS.ProcessEnv): Promise<boolean | null> {
  if (await access(join(environment.HOME || homedir(), '.gemini', 'jetski-standalone-oauth-token')).then(() => true, () => false)) return true;
  if (platform() !== 'darwin') return null;
  // Without -w or -g it says only whether the item is there: no secret, no keychain prompt; 44 when
  // it is not (macOS 27.2, 2026-12-04). The same HOME as agy's, whose keychains it searches.
  return new Promise(resolve => execFile('/usr/bin/security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity'],
    { env: environment, timeout: 10_000 }, error => resolve(!error ? true : error.code === 44 ? false : null)));
}

/// Brought up to date by its own `agy update`, from the release Google's installer reads; not put
/// on a machine that has none. Checking its version never triggers its auto-updater.
export function antigravityProgram(command: string, environment: () => Promise<NodeJS.ProcessEnv>): AgentProgram {
  const quiet = programTools({ environment: async () => ({ ...(await environment()), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }) });
  const tools = programTools({ environment });
  return {
    installable: false,
    version: () => quiet.version(command),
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

function askCall(update: { title?: string | null }): boolean {
  return (update as { name?: unknown }).name === 'ask_question' || update.title === 'Run ask_question';
}

/// Its checklist comes only as calls of its `update_steps` tool: the calls carrying steps are the
/// plan, and the rest of that tool's updates, which name the call alone, are dropped. Its question
/// tool's calls, and the question it writes out after one, are dropped too: `asks` shows it.
function updates(options?: { replay?: boolean }): (update: SessionUpdate) => SessionUpdate | null {
  const calls = new Set<string>();
  const asked = new Set<string>();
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
