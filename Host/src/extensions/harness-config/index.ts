import { dirname, join } from 'node:path';
import type { NativeConfig, NativeServer, NativeSkillFolders } from '../../contracts/agents.ts';
import { BORROWED_AGENT_ID, BORROWED_AGENT_NAME, borrowedNativeConfig } from '../../contracts/borrowed-config.ts';
import type { Extension } from '../../contracts/extensions.ts';
import { HostError } from '../../contracts/errors.ts';
import type { Conversation } from '../../contracts/records.ts';
import { sanitizeArgs, sanitizeEnvEntry, sanitizeUrl } from '../../contracts/sanitize.ts';
import { entryName } from '../shared/files.ts';
import { inMachineHost, ucuProgram } from '../../contracts/ucu.ts';
import { BUNDLED_SKILLS, markBundledRemoved, putBundledSkills, putUcu, type BundledRecord } from './bundled.ts';
import { checkServerName, parseServer, serverHash, withoutTilde, withTilde } from './servers.ts';
import {
  cloneSkill, install, leaveShared, readPage, receive, removeFolder, skillsIn, stage, summarize, sweepIncoming,
  type SkillChunk, type SkillCursor, type SkillSummary
} from './skills.ts';

interface ConfigItem {
  kind: 'mcp' | 'skill';
  name: string;
  agent: string;
  hash: string;
  detail: string;
  /// `own` is the agent's folder or configuration; `shared` a folder other agents read too;
  /// `plugin` came with a plugin, and cannot be removed from here.
  origin: 'own' | 'shared' | 'plugin';
  plugin?: string;
  broken?: boolean;
  disabled?: boolean;
  size?: number;
  modified?: number;
  description?: string;
}

interface Agent {
  agent: string;
  name: string;
  config: NativeConfig;
}

const LOOK_MS = 60_000;

/// `skills` is where the Host's own skills are, its `skills/` folder unless a test says otherwise.
/// `ucu` finds UCU's program, for a test; else it is the user's UCU, for the machine's own Host alone.
export function harnessConfig({ skills = BUNDLED_SKILLS, ucu, lookMs = LOOK_MS }: {
  skills?: string;
  ucu?: (fresh?: boolean) => string | null | Promise<string | null>;
  lookMs?: number;
} = {}): Extension {
  let looking: NodeJS.Timeout | null = null;
  return {
    name: 'harness-config',
    description: '查看和修改这台主机上各 Harness 的 MCP 与 Skill',
    setup(host) {
      const home = host.paths.home;
      const borrowed: Agent = {
        agent: BORROWED_AGENT_ID,
        name: BORROWED_AGENT_NAME,
        config: borrowedNativeConfig(host.paths.hostData)
      };
      const allConfigs = async (): Promise<Agent[]> => [...await host.nativeConfigs(), borrowed];
      const agent = async (id: unknown): Promise<Agent> => {
        const found = (await allConfigs()).find(entry => entry.agent === id);
        if (!found) throw new HostError('not_found', `这台主机上没有 ${String(id)}`);
        return found;
      };
      const serverName = (value: unknown, agentId?: string): string => {
        checkServerName(String(value ?? ''), agentId);
        return String(value);
      };
      const othersFolders = async (id: string): Promise<NativeSkillFolders[]> =>
        Promise.all((await host.nativeConfigs()).filter(entry => entry.agent !== id).map(entry => entry.config.skillFolders()));

      const skillFolder = async (id: unknown, name: string): Promise<string> => {
        const { config } = await agent(id);
        const folders = await config.skillFolders();
        for (const skill of [...await skillsIn(folders.own), ...(folders.shared ? await skillsIn(folders.shared) : [])]) {
          if (skill.name === name && !skill.broken) return skill.path;
        }
        const plugin = (await config.pluginSkills()).find(entry => entry.folder.endsWith(`/${name}`));
        if (plugin) return plugin.folder;
        throw new HostError('not_found', `没有 ${name}`);
      };

      const place = async (id: string, name: string, incoming: string, folders: NativeSkillFolders) => {
        if (folders.shared) await leaveShared(folders.shared, name, await othersFolders(id));
        await install(incoming, folders.own, name);
      };

      let last: Promise<unknown> = Promise.resolve();
      const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
        const next = last.then(work, work);
        last = next.catch(() => undefined);
        return next;
      };

      const findUcu = ucu ?? ((fresh?: boolean) =>
        inMachineHost(host.paths, 'harness-config') ? ucuProgram(host.paths.home, {}, fresh ? { fresh: true } : {}) : null);
      let seen = '';
      let retry = new Set<string>();
      const loggedFailures = new Map<string, string>();
      const seeing = async (fresh = false) => {
        const agents = await allConfigs();
        const program = await findUcu(fresh);
        return { agents, program, sight: JSON.stringify([agents.map(entry => entry.agent).sort(), program]) };
      };
      type Sight = Awaited<ReturnType<typeof seeing>>;
      const putAll = (options: { only?: Set<string>; snapshot?: Sight; fresh?: boolean } = {}) => (async () => {
        // Probe outside `inTurn` so slow external checks (such as WSL UCU probing) never block writes.
        const { agents, program, sight } = options.snapshot ?? await seeing(options.fresh);
        await inTurn(async () => {
          const targets = options.only && sight === seen ? agents.filter(entry => options.only!.has(entry.agent)) : agents;
          let record = host.state.get<BundledRecord>('bundled') ?? {};
          const put: string[] = [];
          const failed = new Set<string>();
          const steps: [string, () => ReturnType<typeof putBundledSkills>][] = [
            ['skills', () => putBundledSkills(targets, record, skills)],
            ...(program ? [['ucu', () => putUcu(targets, record, program)] as [string, () => ReturnType<typeof putUcu>]] : [])
          ];
          for (const [kind, step] of steps) {
            const done = await step();
            record = done.record;
            put.push(...done.put);
            const failedInStep = new Set<string>();
            for (const failure of done.failed) {
              failed.add(failure.agent);
              failedInStep.add(failure.agent);
              const key = `${kind}:${failure.agent}`;
              if (loggedFailures.get(key) !== failure.message) {
                loggedFailures.set(key, failure.message);
                host.log('bundledFailed', failure);
              }
            }
            for (const target of targets) if (!failedInStep.has(target.agent)) loggedFailures.delete(`${kind}:${target.agent}`);
          }
          host.state.set('bundled', record);
          if (put.length) host.log('bundled', { put });
          seen = sight;
          retry = failed;
        });
      })().catch((error: Error) => host.log('bundledFailed', { message: error.message }));
      let bundled = putAll();
      looking = setInterval(() => {
        void seeing().then(snapshot => {
          if (snapshot.sight !== seen) bundled = putAll({ snapshot });
          else if (retry.size) bundled = putAll({ only: retry, snapshot });
        }, () => undefined);
      }, lookMs);
      looking.unref();

      host.method('bundle', async () => {
        bundled = putAll({ fresh: true });
        await bundled;
        return null;
      });

      host.method('list', async () => {
        await bundled;
        const agents = await allConfigs();
        const summaries = new Map<string, Promise<SkillSummary>>();
        const summary = (path: string) => {
          let known = summaries.get(path);
          if (!known) summaries.set(path, known = summarize(path));
          return known;
        };
        const items = await Promise.all(agents.map(async entry => [
          ...await serverItems(entry, home).catch(error => {
            host.log('readFailed', { kind: 'mcp', agent: entry.agent, ...safeReadFailure(error) });
            return [] as ConfigItem[];
          }),
          ...await skillItems(entry, summary)
        ]));
        return { agents: agents.map(({ agent: id, name }) => ({ id, name })), items: items.flat() };
      });

      host.method('read', async params => {
        if (params.kind === 'mcp') {
          const found = await agent(params.agent);
          const name = serverName(params.name, found.agent);
          const server = (await found.config.servers())[name];
          if (!server) throw new HostError('not_found', `没有 ${name}`);
          const { disabled: _disabled, ...value } = withTilde(server, home);
          return { value };
        }
        const folder = await skillFolder(params.agent, entryName(params.name));
        return { value: await readPage(folder, (params.cursor ?? null) as SkillCursor | null) };
      });

      host.method('write', params => inTurn(async () => {
        const { agent: id, config } = await agent(params.agent);
        if (params.kind === 'mcp') {
          await config.setServer(serverName(params.name, id), withoutTilde(parseServer(params.value), home));
        } else {
          const name = entryName(params.name);
          const folders = await config.skillFolders();
          const parent = dirname(folders.own);
          const value = (params.value ?? {}) as { upload?: unknown; chunks?: SkillChunk[]; done?: unknown };
          if (!Array.isArray(value.chunks)) throw new HostError('invalid', '内容不对');
          const incoming = await receive(parent, String(value.upload ?? ''), value.chunks);
          if (value.done === true) {
            await place(id, name, incoming, folders);
            await sweepIncoming(parent);
          }
        }
        host.log('written', { kind: params.kind, agent: id, name: params.name });
        return null;
      }));

      host.method('remove', params => inTurn(async () => {
        const { agent: id, config } = await agent(params.agent);
        if (params.kind === 'mcp') {
          await config.removeServer(serverName(params.name, id));
        } else {
          const name = entryName(params.name);
          const folders = await config.skillFolders();
          await removeFolder(join(folders.own, name));
          if (folders.shared) await leaveShared(folders.shared, name, await othersFolders(id));
          const record = host.state.get<BundledRecord>('bundled');
          const marked = record && markBundledRemoved(record, `${id}/${name}`);
          if (marked) host.state.set('bundled', marked);
        }
        host.log('removed', { kind: params.kind, agent: id, name: params.name });
        return null;
      }));

      host.method('cloneSkill', params => inTurn(async () => {
        const { agent: id, config } = await agent(params.agent);
        if (typeof params.url !== 'string' || !params.url) throw new HostError('invalid', '需要 git 地址');
        const clone = await cloneSkill(params.url, typeof params.path === 'string' ? params.path : null);
        try {
          const name = entryName(clone.name);
          const folders = await config.skillFolders();
          await place(id, name, await stage(clone.folder, dirname(folders.own)), folders);
          host.log('cloned', { agent: id, name });
          return { name };
        } finally {
          await clone.remove();
        }
      }));

      const confirmWrite = async (conversationId: string, signal: AbortSignal, title: string, confirm: string): Promise<string | null> => {
        const conversation = host.read.conversation(conversationId);
        if (!conversation) throw new HostError('not_found', '找不到当前对话，无法确认权限');
        if (isFullAccess(conversation)) return null;
        const answer = await host.ask(conversationId, { title, confirm }, { signal });
        if (!answer || !('decision' in answer) || (answer.decision !== 'allow' && answer.decision !== 'allowForSession')) {
          const reason = answer && 'message' in answer && answer.message?.trim() ? `：${answer.message.trim()}` : '';
          return `用户拒绝了这次操作${reason}`;
        }
        return null;
      };

      host.tool({
        name: 'borrowed_mcp',
        description: 'List, add/update, or remove MCP servers registered under this host\'s "Borrowed Harnesses" (used when this host borrows an agent from another machine). Changes apply to new sessions.',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'set', 'remove'], description: 'Action to perform.' },
            name: { type: 'string', description: 'MCP server name (required for set and remove).' },
            command: { type: 'string', description: 'Executable command for a stdio MCP server.' },
            args: { type: 'array', items: { type: 'string' }, description: 'Command arguments for a stdio MCP server.' },
            env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Environment variables for a stdio MCP server.' },
            cwd: { type: 'string', description: 'Working directory for a stdio MCP server.' },
            url: { type: 'string', description: 'Endpoint URL for an HTTP MCP server.' },
            headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'HTTP headers for an HTTP MCP server.' },
            toolTimeoutSeconds: { type: 'number', description: 'Tool call timeout in seconds.' }
          },
          required: ['action']
        },
        call: async (args, context) => {
          const action = String(args.action ?? '');
          if (action === 'list') {
            return inTurn(async () => {
              const servers = await borrowed.config.servers();
              const entries = Object.entries(servers).sort(([a], [b]) => a.localeCompare(b)).map(([name, server]) =>
                `- ${name}: ${safeServerSummary(server, home)}${server.disabled ? ' (disabled)' : ''}`
              );
              return entries.length ? entries.join('\n') : 'No MCP servers are registered under Borrowed Harnesses on this host.';
            });
          }
          if (action === 'set') {
            const name = serverName(args.name, BORROWED_AGENT_ID);
            const server = withoutTilde(parseServer(args), home);
            if (server.sse === true) throw new HostError('unsupported', '借用的 Harness 不支持 SSE，请改用可流式传输的 HTTP 地址或命令');
            const denied = await confirmWrite(context.conversationId, context.signal, `登记借用主机的 MCP：${name}`, confirmSetText(name, server, home));
            if (denied) return { text: denied, isError: true };
            if (context.signal.aborted) return { text: '已取消', isError: true };
            return inTurn(async () => {
              if (context.signal.aborted) return { text: '已取消', isError: true };
              await borrowed.config.setServer(name, server);
              host.log('written', { kind: 'mcp', agent: BORROWED_AGENT_ID, name });
              return `Saved MCP server "${name}" under Borrowed Harnesses on this host. New sessions will pick it up.`;
            });
          }
          if (action === 'remove') {
            const name = serverName(args.name, BORROWED_AGENT_ID);
            const denied = await confirmWrite(context.conversationId, context.signal, `移除借用主机的 MCP：${name}`, `从本机“借用的 Harness”移除“${name}”。移除后对后续新开的借用会话生效。`);
            if (denied) return { text: denied, isError: true };
            if (context.signal.aborted) return { text: '已取消', isError: true };
            return inTurn(async () => {
              if (context.signal.aborted) return { text: '已取消', isError: true };
              const current = await borrowed.config.servers();
              if (context.signal.aborted) return { text: '已取消', isError: true };
              if (!(name in current)) return `MCP server "${name}" was not registered under Borrowed Harnesses.`;
              await borrowed.config.removeServer(name);
              host.log('removed', { kind: 'mcp', agent: BORROWED_AGENT_ID, name });
              return `Removed MCP server "${name}" from Borrowed Harnesses on this host. New sessions will stop using it.`;
            });
          }
          throw new HostError('invalid', 'action 必须是 list、set 或 remove');
        }
      });
    },
    async stop() {
      if (looking) clearInterval(looking);
    }
  };
}

function isFullAccess(conversation: Pick<Conversation, 'agent' | 'permissionMode'>): boolean {
  if (conversation.permissionMode === 'bypassPermissions' || conversation.permissionMode === 'full-access') return true;
  if (conversation.agent === 'pi' && conversation.permissionMode !== 'ask') return true;
  return false;
}

/// Omits arguments, env values, headers, credentials, paths and query strings so `list` never leaks secrets.
function safeServerSummary(server: NativeServer, home: string): string {
  if (server.url) {
    try {
      const parsed = new URL(server.url);
      return `http ${parsed.protocol}//${parsed.host}`;
    } catch {
      return 'http';
    }
  }
  const command = withTilde({ command: server.command }, home).command ?? '';
  return command ? `stdio ${command}` : 'stdio';
}

function confirmSetText(name: string, server: NativeServer, home: string): string {
  const shown = withTilde(server, home);
  const lines = [`将 MCP 服务“${name}”登记到本机“借用的 Harness”（保存后对后续新开的借用会话自动生效）：`];
  if (shown.url) {
    lines.push(`地址：${sanitizeUrl(shown.url)}`);
    const headerNames = Object.keys(shown.headers ?? {});
    if (headerNames.length) lines.push(`请求头：${headerNames.join('、')}`);
  } else {
    const full = [shown.command ?? '', ...sanitizeArgs(shown.args ?? [])].filter(Boolean).join(' ');
    lines.push(`命令：${full}`);
    if (shown.cwd) lines.push(`工作目录：${shown.cwd}`);
    const envEntries = Object.entries(shown.env ?? {}).map(([key, value]) => sanitizeEnvEntry(key, value));
    if (envEntries.length) lines.push(`环境变量：${envEntries.join('、')}`);
  }
  return lines.join('\n');
}

function safeReadFailure(error: unknown): Record<string, unknown> {
  if (!error || typeof error !== 'object') return { errorName: 'Error' };
  const raw = error as { name?: unknown; code?: unknown; linePos?: unknown };
  const out: Record<string, unknown> = {
    errorName: typeof raw.name === 'string' && raw.name ? raw.name : 'Error'
  };
  if (typeof raw.code === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.code)) out.code = raw.code;
  if (Array.isArray(raw.linePos) && raw.linePos[0] && typeof raw.linePos[0] === 'object') {
    const pos = raw.linePos[0] as { line?: unknown; col?: unknown };
    if (typeof pos.line === 'number') out.line = pos.line;
    if (typeof pos.col === 'number') out.column = pos.col;
  }
  return out;
}

async function serverItems({ agent, config }: Agent, home: string): Promise<ConfigItem[]> {
  return Object.entries(await config.servers()).map(([name, server]) => {
    const portable = withTilde(server, home);
    return {
      kind: 'mcp', name, agent, origin: 'own', hash: serverHash(portable), detail: portable.url ?? portable.command ?? '',
      ...(server.disabled ? { disabled: true } : {})
    };
  });
}

async function skillItems({ agent, config }: Agent, summary: (path: string) => Promise<SkillSummary>): Promise<ConfigItem[]> {
  const folders = await config.skillFolders();
  const own = await skillsIn(folders.own);
  const taken = new Set(own.map(skill => skill.name));
  const shared = folders.shared ? (await skillsIn(folders.shared)).filter(skill => !taken.has(skill.name)) : [];
  for (const skill of shared) taken.add(skill.name);
  const plugins = (await config.pluginSkills()).map(skill => ({ ...skill, name: skill.folder.split('/').pop()! })).filter(skill => !taken.has(skill.name));
  const item = async (name: string, path: string, origin: ConfigItem['origin'], plugin?: string): Promise<ConfigItem> => {
    const { hash, size, modified, description } = await summary(path);
    return { kind: 'skill', name, agent, origin, hash, detail: '', size, modified, description, ...(plugin ? { plugin } : {}) };
  };
  const broken = (name: string): ConfigItem => ({ kind: 'skill', name, agent, origin: 'own', hash: '', detail: '', broken: true });
  return Promise.all([
    ...own.map(skill => skill.broken ? Promise.resolve(broken(skill.name)) : item(skill.name, skill.path, 'own')),
    ...shared.map(skill => skill.broken ? Promise.resolve(broken(skill.name)) : item(skill.name, skill.path, 'shared')),
    ...plugins.map(skill => item(skill.name, skill.folder, 'plugin', skill.plugin))
  ]);
}

export default harnessConfig;
