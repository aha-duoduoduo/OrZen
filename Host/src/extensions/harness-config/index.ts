import { dirname, join } from 'node:path';
import type { NativeConfig, NativeSkillFolders } from '../../contracts/agents.ts';
import type { Extension } from '../../contracts/extensions.ts';
import { HostError } from '../../contracts/errors.ts';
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
  /// Tells copies apart, across agents and machines, without what they hold going anywhere.
  hash: string;
  detail: string;
  /// `own` is the agent's folder or configuration; `shared` a folder other agents read too;
  /// `plugin` came with a plugin, and cannot be removed from here.
  origin: 'own' | 'shared' | 'plugin';
  plugin?: string;
  /// A link to a folder that is gone.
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

/// The MCP servers and skills of every agent on this machine, in each agent's own configuration, so
/// a terminal session has them too. An app reaches every machine: it reads an item from one agent
/// and writes it to another, here or elsewhere, and nothing here knows of the others.
/// How often it looks for an agent installed, or UCU, since the last time the Host's own were put in.
const LOOK_MS = 60_000;

/// `skills` is where the Host's own skills are, its `skills/` folder unless a test says otherwise.
/// `ucu` finds UCU's program, for a test; else it is the user's UCU, for the machine's own Host alone.
export function harnessConfig({ skills = BUNDLED_SKILLS, ucu, lookMs = LOOK_MS }: { skills?: string; ucu?: () => string | null | Promise<string | null>; lookMs?: number } = {}): Extension {
  let looking: NodeJS.Timeout | null = null;
  return {
    name: 'harness-config',
    description: '查看和修改这台主机上各 Harness 的 MCP 与 Skill',
    setup(host) {
      /// Written as `~` in what travels between machines.
      const home = host.paths.home;
      const agent = async (id: unknown): Promise<Agent> => {
        const found = (await host.nativeConfigs()).find(entry => entry.agent === id);
        if (!found) throw new HostError('not_found', `这台主机上没有 ${String(id)}`);
        return found;
      };
      const serverName = (value: unknown): string => {
        checkServerName(String(value ?? ''));
        return String(value);
      };
      /// Other agents' folders, for an agent leaving the one they share.
      const othersFolders = async (id: string): Promise<NativeSkillFolders[]> =>
        Promise.all((await host.nativeConfigs()).filter(entry => entry.agent !== id).map(entry => entry.config.skillFolders()));

      /// Where the agent reads this skill from, looking in its own folder first.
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

      /// A skill goes into the agent's own folder, so that the choice is for this agent alone.
      const place = async (id: string, name: string, incoming: string, folders: NativeSkillFolders) => {
        if (folders.shared) await leaveShared(folders.shared, name, await othersFolders(id));
        await install(incoming, folders.own, name);
      };

      // One change at a time: moving a shared skill looks at what the others have, and `claude mcp`
      // rewrites a whole file.
      let last: Promise<unknown> = Promise.resolve();
      const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
        const next = last.then(work, work);
        last = next.catch(() => undefined);
        return next;
      };

      // The Host's own skills, and UCU, into every agent here: after each start and so after each
      // update, when an agent or UCU is installed while it runs, and when the Mac's first start has
      // installed UCU. What is listed comes after them.
      const findUcu = ucu ?? (() => inMachineHost(host.paths, 'harness-config') ? ucuProgram(host.paths.home) : null);
      let seen = '';
      let retry = new Set<string>();
      const loggedFailures = new Map<string, string>();
      const seeing = async () => {
        const agents = await host.nativeConfigs();
        const program = await findUcu();
        return { agents, program, sight: JSON.stringify([agents.map(entry => entry.agent).sort(), program]) };
      };
      const putAll = (only?: Set<string>) => inTurn(async () => {
        const { agents, program, sight } = await seeing();
        const targets = only && sight === seen ? agents.filter(entry => only.has(entry.agent)) : agents;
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
      }).catch((error: Error) => host.log('bundledFailed', { message: error.message }));
      let bundled = putAll();
      looking = setInterval(() => {
        void seeing().then(({ sight }) => {
          if (sight !== seen) bundled = putAll();
          else if (retry.size) bundled = putAll(retry);
        }, () => undefined);
      }, lookMs);
      looking.unref();

      host.method('bundle', async () => {
        bundled = putAll();
        await bundled;
        return null;
      });

      host.method('list', async () => {
        await bundled;
        const agents = await host.nativeConfigs();
        // The same folder is read by several agents, and hashing it again would only take time.
        const summaries = new Map<string, Promise<SkillSummary>>();
        const summary = (path: string) => {
          let known = summaries.get(path);
          if (!known) summaries.set(path, known = summarize(path));
          return known;
        };
        const items = await Promise.all(agents.map(async entry => [
          ...await serverItems(entry, home),
          ...await skillItems(entry, summary)
        ]));
        return { agents: agents.map(({ agent: id, name }) => ({ id, name })), items: items.flat() };
      });

      host.method('read', async params => {
        if (params.kind === 'mcp') {
          const name = serverName(params.name);
          const server = (await (await agent(params.agent)).config.servers())[name];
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
          await config.setServer(serverName(params.name), withoutTilde(parseServer(params.value), home));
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
          await config.removeServer(serverName(params.name));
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

      /// A new skill from a git repository, into one agent's folder.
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
    },
    async stop() {
      if (looking) clearInterval(looking);
    }
  };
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
