import { tmpdir } from 'node:os';
import type { AgentCommand, GenerateInput } from '../../contracts/agents.ts';
import type { Log } from '../../contracts/extensions.ts';
import { errorText } from '../../contracts/errors.ts';
import type { CodexAppServer } from './client.ts';
import type { OneShot } from './remote.ts';

const GENERATE_TIMEOUT_MS = 90_000;

/// Commands Codex runs through its own App Server methods rather than as text.
export const BUILT_IN_COMMANDS: AgentCommand[] = [
  { name: 'compact', description: '压缩上下文' },
  { name: 'review', description: '审查改动：不带文字时审查未提交的改动，带上文字时按要求审查' }
];

interface CodexSkill extends AgentCommand {
  path: string;
}

export async function codexSkills(server: CodexAppServer, cwd: string): Promise<CodexSkill[]> {
  const response = await server.request('skills/list', { cwds: [cwd] });
  const skills = (response.data?.[0]?.skills ?? []) as Record<string, any>[];
  return skills.filter(skill => skill.enabled !== false).map(skill => ({
    name: String(skill.name),
    description: String(skill.interface?.shortDescription ?? skill.shortDescription ?? skill.description ?? ''),
    path: String(skill.path)
  }));
}

type Listen = (threadId: string, handler: (method: string, params: Record<string, any>) => void) => () => void;

const SUMMARY_PROMPT = [
  'Do not call any tool. Another AI agent takes this conversation over and cannot read your context.',
  'Write what it needs to go on: what the user asked for, decisions made and why, commands run and what they showed,',
  'files changed, and what is unfinished. Keep exact names, paths and values. Write in the language the user writes in.'
].join(' ');

/// One answer in a thread Codex never saves, read-only and without approvals. `listen` routes the
/// thread's notifications here until the returned function is called.
export async function generateOnce(server: CodexAppServer, input: GenerateInput, listen: Listen, more: OneShot = NONE, log?: Log): Promise<string> {
  const started = await server.request('thread/start', {
    cwd: tmpdir(), ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only', ...(input.model ? { model: input.model } : {}), ...more.thread
  });
  return answerOnce(server, String(started.thread.id), input.prompt, more.turn, listen, GENERATE_TIMEOUT_MS, log);
}

/// A summary of a thread from a copy of it Codex never saves, leaving the thread as it is.
export async function summarizeThread(server: CodexAppServer, threadId: string, cwd: string, listen: Listen, timeoutMs = GENERATE_TIMEOUT_MS, more: OneShot = NONE, log?: Log): Promise<string> {
  const forked = await server.request('thread/fork', { threadId, cwd, ephemeral: true, excludeTurns: true, approvalPolicy: 'never', sandbox: 'read-only', ...more.thread });
  return answerOnce(server, String(forked.thread.id), SUMMARY_PROMPT, { effort: 'low', ...more.turn }, listen, timeoutMs, log);
}

const NONE: OneShot = { thread: {}, turn: {} };

async function answerOnce(server: CodexAppServer, threadId: string, prompt: string, settings: Record<string, unknown>, listen: Listen, timeoutMs = GENERATE_TIMEOUT_MS, log?: Log): Promise<string> {
  let stop = () => {};
  let timer: NodeJS.Timeout | undefined;
  try {
    const answered = new Promise<string>((resolve, reject) => {
      let answer = '';
      timer = setTimeout(() => reject(new Error('Codex 生成超时')), timeoutMs);
      stop = listen(threadId, (method, params) => {
        if (method === 'item/completed' && params.item?.type === 'agentMessage') answer = String(params.item.text ?? '');
        if (method !== 'turn/completed') return;
        clearTimeout(timer);
        const error = params.turn?.error;
        if (error) reject(new Error(String(error.message ?? 'Codex 没有给出回答')));
        else resolve(answer);
      });
    });
    await server.request('turn/start', { threadId, input: [{ type: 'text', text: prompt, text_elements: [] }], ...settings });
    return await answered;
  } finally {
    clearTimeout(timer);
    stop();
    void server.request('thread/unsubscribe', { threadId }).catch(error => {
      log?.('codex.unsubscribe.failed', { threadId, error: errorText(error) });
    });
  }
}
