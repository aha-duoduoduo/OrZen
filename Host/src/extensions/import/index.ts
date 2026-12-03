import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Extension } from '../../contracts/extensions.ts';
import { errorText, HostError } from '../../contracts/errors.ts';
import { EVERY, ImportJob, pendingSessions, type ImportPlaces, type Pending } from './all.ts';

const MAX_LIST = 200;
const MAX_IMPORT = 50;

/// Brings sessions the agents kept before the Host owned conversations into it, by choice: the
/// user lists an agent's sessions and picks which to import. An imported conversation continues
/// the same native session.
export function importer(): Extension {
  let jobs: ImportJob[] = [];
  return {
    name: 'import',
    description: '把各 Agent 原来的会话导入为对话，接着在原会话上继续',
    settings: [{
      key: 'chatRoots', label: '放进“聊天”的文件夹', description: '在这些文件夹里开过的旧会话，导入后放在“聊天”下；其余按文件夹分为项目', type: 'list',
      // Where sessions started without a project are kept: the Codex app's, T3 Code's, and any
      // app's own data (the Claude app's scratch-workspaces among it), which is never a project.
      default: [join(homedir(), 'Documents', 'Codex'), join(homedir(), '.t3', 'scratch'),
        join(homedir(), 'Library', 'Application Support'), join(homedir(), 'Library', 'Caches')]
    }, {
      key: 'chatFolders', label: '不算项目的文件夹', description: '直接在这些文件夹里开过的旧会话，导入后放在“聊天”下；它们里面的文件夹照样按文件夹分为项目', type: 'list',
      // Folders that hold everything rather than one piece of work.
      default: [homedir(), join(homedir(), 'Desktop'), join(homedir(), 'Documents'), join(homedir(), 'Downloads')]
    }],
    async stop() { for (const job of jobs) job.stop(); },
    setup(host) {
      const places = (): ImportPlaces => ({ chatRoots: host.settings().chatRoots as string[], chatFolders: host.settings().chatFolders as string[] });
      const all = new ImportJob(host, places, 'all');
      const selection = new ImportJob(host, places, 'selection');
      jobs = [all, selection];
      host.on('recovered', () => { for (const job of jobs) job.resume(); });
      /// `{agent, cwd?, query?, limit?, archived?}`: the agent's sessions, newest first, with whether
      /// each is already imported and whether its folder still exists; `archived`, those it keeps archived.
      host.method('candidates', async params => {
        const agent = required(params.agent, 'agent');
        const limit = Math.min(Math.max(Math.floor(Number(params.limit)) || 50, 1), MAX_LIST);
        const query = typeof params.query === 'string' ? params.query.trim().toLowerCase() : '';
        const full = params.all === true || Boolean(query);
        const listed = await host.nativeSessions(agent, { limit: full ? EVERY : limit, cwd: typeof params.cwd === 'string' ? params.cwd : null, archived: params.archived === true });
        if (full && listed.length >= EVERY) throw new HostError('invalid', '会话列表太长，无法一次读完');
        const filtered = listed.filter(session => !query || session.title.toLowerCase().includes(query) || session.cwd.toLowerCase().includes(query));
        const sessions = params.all === true ? filtered : filtered.slice(0, limit);
        return {
          sessions: await Promise.all(sessions.map(async session => ({
            ...session, folderExists: Boolean(session.cwd) && (await stat(session.cwd).then(info => info.isDirectory(), () => false))
          })))
        };
      });

      /// `{agent, nativeIds, directories?: Record<nativeId, absolutePath>, archived?}`: imports each, archived when they
      /// were; one that fails does not stop the others.
      host.method('run', async params => {
        const agent = required(params.agent, 'agent');
        const ids = Array.isArray(params.nativeIds) ? params.nativeIds.map(String).slice(0, MAX_IMPORT) : [];
        if (!ids.length) throw new HostError('invalid', '没有选择要导入的会话');
        const directories = directoryMap(params.directories);
        const imported: { nativeId: string; conversationId: string }[] = [];
        const failed: { nativeId: string; error: string }[] = [];
        for (const nativeId of ids) {
          try {
            imported.push({ nativeId, conversationId: (await host.importSession(agent, nativeId, { ...places(), archived: params.archived === true, ...(Object.hasOwn(directories, nativeId) ? { cwd: required(directories[nativeId], 'cwd') } : {}) })).id });
          } catch (error) {
            failed.push({ nativeId, error: errorText(error) });
          }
        }
        return { imported, failed };
      });

      host.method('selected', params => {
        const agent = required(params.agent, 'agent');
        const id = required(params.id, 'id');
        const ids = Array.isArray(params.nativeIds) ? [...new Set(params.nativeIds.map(value => required(value, 'nativeId')))] : [];
        if (!ids.length) throw new HostError('invalid', '没有选择要导入的会话');
        const directories = directoryMap(params.directories);
        const repairs = new Set(Array.isArray(params.repairs) ? params.repairs : []);
        const entries: Pending[] = ids.map(nativeId => ({
          agent, nativeId, archived: params.archived === true, repair: repairs.has(nativeId),
          ...(Object.hasOwn(directories, nativeId) ? { cwd: required(directories[nativeId], 'cwd') } : {})
        }));
        return { progress: selection.start([agent], { id, entries }) };
      });
      host.method('selectedProgress', params => {
        const progress = selection.progress;
        return { progress: progress && (params.id === undefined || params.id === progress.id) ? progress : null };
      });

      /// `{agents}`: imports every session of theirs not in yet, in the background, and answers at
      /// once with its progress; `import.progress` and the `progress` push follow it.
      host.method('all', params => {
        const agents = Array.isArray(params.agents) ? [...new Set(params.agents.map(String).filter(Boolean))] : [];
        if (!agents.length) throw new HostError('invalid', '没有选择要导入的 Agent');
        return { progress: all.start(agents) };
      });

      /// `{agents}`: how many sessions of each are not in yet, archived ones too, as the first start
      /// asks before importing everything; an agent whose sessions cannot be listed counts 0.
      host.method('counts', async params => {
        const agents = Array.isArray(params.agents) ? [...new Set(params.agents.map(String).filter(Boolean))] : [];
        const { pending, unlisted } = await pendingSessions(host, agents);
        return { counts: Object.fromEntries(agents.map(agent => [agent, pending.filter(entry => entry.agent === agent).length])), unlisted };
      });

      /// The running import of everything, or the last one; null before any.
      host.method('progress', () => ({ progress: all.progress }));
    }
  };
}

function required(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value) throw new HostError('invalid', `缺少参数 ${name}`);
  return value;
}

function directoryMap(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new HostError('invalid', 'directories 必须是会话与路径的映射');
  return value as Record<string, unknown>;
}

export default importer;
