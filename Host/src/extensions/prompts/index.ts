import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AgentStatus } from '../../contracts/agents.ts';
import type { Extension, HostApi } from '../../contracts/extensions.ts';
import { errorText, HostError } from '../../contracts/errors.ts';
import type { Conversation } from '../../contracts/records.ts';
import { replaceFile } from '../shared/files.ts';
import { PiTemplates } from '../shared/pi-templates.ts';
import { emptyLayers, meet, sameLayers, templatesFor, type ModelTemplate, type PromptLayers } from './layers.ts';
import { alignRules, repeats, ruleItems, withItems } from './rules.ts';

const KEY = 'layers';

export function prompts(): Extension {
  return {
    name: 'prompts',
    description: '分层管理各 Agent 的提示词：全局规则文件、按 Agent 与按模型追加的内容，各台主机一致',
    setup(host) {
      let current: Promise<PromptLayers> = (async () => {
        const saved = host.state.get<PromptLayers>(KEY);
        if (saved) return saved;
        const first = await fromThisMachine(host);
        host.state.set(KEY, first);
        return first;
      })();
      let queue: Promise<unknown> = Promise.resolve();
      const serial = <T>(work: () => Promise<T>): Promise<T> => {
        const next = queue.then(work, work);
        queue = next.catch(() => undefined);
        return next;
      };

      const keep = async (layers: PromptLayers): Promise<boolean> => {
        if (sameLayers(layers, await current)) return false;
        current = Promise.resolve(layers);
        host.state.set(KEY, layers);
        await apply(host, layers);
        return true;
      };
      const meetWith = async (other: PromptLayers): Promise<PromptLayers | null> => {
        const mine = await current;
        const kept = meet(other, mine);
        await keep(kept);
        return sameLayers(kept, other) ? null : kept;
      };
      const send = (machine: string, layers: PromptLayers) =>
        host.machines.call<PromptLayers | null>(machine, 'meet', layers)
          .then(answer => answer ? serial(() => meetWith(answer)) : null)
          .catch(error => host.log('sync.failed', { machine, error: errorText(error) }));
      const change = (edit: (layers: PromptLayers) => void) => serial(async () => {
        const next = structuredClone(await current);
        edit(next);
        next.version = { at: new Date().toISOString(), by: host.info.id };
        await keep(next);
        for (const machine of host.machines.list()) if (machine.online) void send(machine.id, next);
        return next;
      });

      host.machines.handle({
        call: (_from, method, params) => {
          if (method === 'meet') return serial(() => meetWith(params as PromptLayers));
          if (method === 'files') return serial(async () => files(host, await current));
          throw new Error(`不支持 prompts.${method}`);
        }
      });
      host.machines.on('online', machine => void current.then(layers => send(machine.id, layers)));
      void current.then(layers => serial(() => apply(host, layers))).catch(error => host.log('apply.failed', { error: errorText(error) }));

      host.on('modelsRenamed', (agent, names) => {
        void current.then(layers => {
          if (!layers.templates.some(template => template.agent === agent && template.models.some(model => model in names))) return;
          void change(next => {
            for (const template of next.templates) {
              if (template.agent === agent) template.models = template.models.map(model => names[model] ?? model);
            }
          });
        });
      });

      host.hooks.sessionOpen(async ({ conversation, agent }) => {
        const layers = await current;
        await writeRules(host, layers, agent, false).catch(error => host.log('apply.failed', { agent, error: errorText(error) }));
        const text = additions(layers, agent, conversation.model ?? defaultModel(await host.agents(), agent));
        return text ? { instructions: text } : null;
      }, { last: true });

      host.method('get', async () => ({ layers: await current, files: await files(host, await current) }));

      host.method('machines', async () => {
        const mine = await current;
        const others = await Promise.all(host.machines.list().map(async machine => ({
          machine: machine.id, name: machine.name, online: machine.online,
          files: machine.online ? await host.machines.call(machine.id, 'files').catch(() => null) : null
        })));
        return { machines: [{ machine: host.info.id, name: host.info.name, online: true, files: await files(host, mine) }, ...others] };
      });

      host.method('rules', async params => {
        const agent = text(params.agent, 'Agent');
        const layers = await current;
        return { content: await rulesText(host, layers, agent), kept: layers.rules[agent] !== undefined };
      });

      host.method('setRules', async params => {
        const agent = text(params.agent, 'Agent');
        const content = String(params.content ?? '');
        return { layers: await change(next => { next.rules[agent] = content.endsWith('\n') || !content ? content : `${content}\n`; }) };
      });

      host.method('releaseRules', async params => {
        const agent = text(params.agent, 'Agent');
        return { layers: await change(next => { delete next.rules[agent]; }) };
      });

      host.method('copyRules', async params => {
        const from = text(params.from, '来源'), to = text(params.to, '目标');
        const lines = Array.isArray(params.lines) ? params.lines.map(String) : [];
        const source = ruleItems(await rulesText(host, await current, from)).filter(item => lines.includes(item.line));
        if (!source.length) throw new HostError('invalid', '没有要复制的条目');
        const target = await rulesText(host, await current, to);
        return { layers: await change(next => { next.rules[to] = withItems(target, source); }) };
      });

      host.method('compare', async params => {
        const left = text(params.left, 'Agent'), right = text(params.right, 'Agent');
        const layers = await current;
        return { items: alignRules(await rulesText(host, layers, left), await rulesText(host, layers, right)) };
      });

      host.method('setHarness', async params => {
        const agent = text(params.agent, 'Agent');
        const content = String(params.content ?? '').trim();
        return { layers: await change(next => {
          if (content) next.harness[agent] = content;
          else delete next.harness[agent];
        }) };
      });

      host.method('saveTemplate', async params => {
        const agent = typeof params.agent === 'string' ? params.agent : 'pi';
        const name = text(params.name, '模板名').trim();
        const content = text(params.content, '模板内容').trim();
        if (!name || name.length > 60 || /[/\\:\u0000-\u001f]/.test(name) || name.startsWith('.')) {
          throw new HostError('invalid', '模板名不能为空、不超过 60 个字，不能含 / \\ : 或以 . 开头');
        }
        if (!content) throw new HostError('invalid', '模板内容是空的');
        const mode = params.mode === 'replace' ? 'replace' : 'append';
        if (mode === 'replace' && agent !== 'pi') throw new HostError('invalid', '只有 Pi 能按模型替换全局规则');
        const previous = typeof params.previous === 'string' && params.previous ? params.previous : null;
        const models = Array.isArray(params.models) ? [...new Set(params.models.map(String))].sort() : [];
        if (agent === 'pi' && models.some(model => !/^[^/\s]+\/\S+$/.test(model))) throw new HostError('invalid', 'Pi 的模型要写成“提供方/模型”');
        const saved: ModelTemplate = { agent, name, mode, content, models, updatedAt: new Date().toISOString() };
        await change(next => {
          if (previous !== name && next.templates.some(template => template.agent === agent && template.name === name)) {
            throw new HostError('invalid', `已有名为“${name}”的模板`);
          }
          next.templates = next.templates.filter(template => !(template.agent === agent && (template.name === name || template.name === previous)));
          for (const template of next.templates) {
            if (template.agent === agent) template.models = template.models.filter(model => !models.includes(model));
          }
          next.templates.push(saved);
          next.templates.sort((a, b) => `${a.agent}${a.name}`.localeCompare(`${b.agent}${b.name}`));
        });
        return saved;
      });

      host.method('removeTemplate', async params => {
        const agent = typeof params.agent === 'string' ? params.agent : 'pi';
        const name = text(params.name, '模板名');
        if (!(await current).templates.some(template => template.agent === agent && template.name === name)) {
          throw new HostError('not_found', `没有名为“${name}”的模板`);
        }
        await change(next => { next.templates = next.templates.filter(template => !(template.agent === agent && template.name === name)); });
        return null;
      });

      host.method('compose', async params => {
        const agent = text(params.agent, 'Agent');
        const statuses = await host.agents();
        const status = statuses.find(entry => entry.id === agent);
        if (!status) throw new HostError('not_found', '这台主机没有这个 Agent');
        const model = typeof params.model === 'string' && params.model ? params.model : defaultModel(statuses, agent);
        const layers = await current;
        const replacing = agent === 'pi' ? templatesFor(layers, agent, model).find(template => template.mode === 'replace') : undefined;
        const conversation = sample(host, agent, typeof params.conversationId === 'string' ? params.conversationId : null);
        const orzen = conversation
          ? await host.sessionInstructions({ conversation: { ...conversation, agent, model }, agent, thread: null, before: null })
          : [];
        const blocks: Block[] = [
          { id: 'builtin', layer: 'builtin', title: `${status.name} 内置系统提示`, text: null, locked: true },
          replacing
            ? { id: 'rules', layer: 'rules', title: `全局规则文件，换成了模板“${replacing.name}”`, text: replacing.content, locked: false }
            : { id: 'rules', layer: 'rules', title: '全局规则文件', text: await rulesText(host, layers, agent), locked: false },
          ...orzen.map((part, index) => ({ id: `orzen-${index}`, layer: 'orzen' as const, title: part.extension, text: part.text, locked: true })),
          ...(layers.harness[agent] ? [{ id: 'harness', layer: 'harness' as const, title: '你写的', text: layers.harness[agent]!, locked: false }] : []),
          ...templatesFor(layers, agent, model).filter(template => template.mode === 'append')
            .map(template => ({ id: `model-${template.name}`, layer: 'model' as const, title: template.name, text: template.content, locked: false }))
        ];
        const said = blocks.filter((block): block is Block & { text: string } => block.layer !== 'builtin' && !!block.text);
        return { agent, model, conversationId: conversation?.id ?? null, blocks, repeats: repeats(said) };
      });
    }
  };
}

interface Block {
  id: string;
  layer: 'builtin' | 'rules' | 'orzen' | 'harness' | 'model';
  title: string;
  /// Null for the agent's own prompt, which OrZen cannot read.
  text: string | null;
  locked: boolean;
}

export function additions(layers: PromptLayers, agent: string, model: string | null): string {
  const parts = [layers.harness[agent]?.trim() ?? ''];
  if (agent !== 'pi') parts.push(...templatesFor(layers, agent, model).filter(template => template.mode === 'append').map(template => template.content.trim()));
  return parts.filter(Boolean).join('\n\n');
}

async function fromThisMachine(host: HostApi): Promise<PromptLayers> {
  const layers = emptyLayers(host.info.id);
  const folder = await host.agentDirectory('pi').catch(() => null);
  if (!folder) return layers;
  layers.templates = new PiTemplates(folder).list().map(template => ({ agent: 'pi', ...template }));
  return layers;
}

async function apply(host: HostApi, layers: PromptLayers): Promise<void> {
  const statuses = await host.agents();
  for (const status of statuses) if (status.installed) await writeRules(host, layers, status.id);
  if (!statuses.some(status => status.id === 'pi' && status.installed)) return;
  const folder = await host.agentDirectory('pi');
  if (!folder) return;
  const templates = new PiTemplates(folder);
  const wanted = layers.templates.filter(template => template.agent === 'pi');
  const have = templates.list();
  for (const old of have) if (!wanted.some(template => template.name === old.name)) await templates.remove(old.name);
  for (const template of wanted) {
    const had = have.find(entry => entry.name === template.name);
    if (had && had.mode === template.mode && had.content === template.content && had.models.join() === [...template.models].sort().join()) continue;
    await templates.save({ name: template.name, mode: template.mode, content: template.content, models: template.models, ...(had ? { previous: template.name } : {}) });
  }
}

async function writeRules(host: HostApi, layers: PromptLayers, agent: string, replace = true): Promise<void> {
  const content = layers.rules[agent];
  const file = content === undefined ? null : await host.rulesFile(agent);
  if (!file) return;
  const had = await readFile(file, 'utf8').catch(() => null);
  if (had === content || (had !== null && !replace)) return;
  await mkdir(dirname(file), { recursive: true });
  await replaceFile(file, content!);
  host.log('rules.written', { agent, file });
}

async function files(host: HostApi, layers: PromptLayers): Promise<{ agent: string; available: boolean; lines: number | null; kept: boolean }[]> {
  const statuses = await host.agents();
  return Promise.all(statuses.map(async status => {
    const file = await host.rulesFile(status.id);
    const content = file ? await readFile(file, 'utf8').catch(() => null) : null;
    return {
      agent: status.id, available: !!file && !!status.installed,
      lines: content === null ? null : ruleItems(content).length,
      kept: layers.rules[status.id] === undefined || layers.rules[status.id] === content
    };
  }));
}

async function rulesText(host: HostApi, layers: PromptLayers, agent: string): Promise<string> {
  if (layers.rules[agent] !== undefined) return layers.rules[agent]!;
  const file = await host.rulesFile(agent);
  return file ? await readFile(file, 'utf8').catch(() => '') : '';
}

function defaultModel(statuses: AgentStatus[], agent: string): string | null {
  const models = statuses.find(status => status.id === agent)?.models ?? [];
  return (models.find(model => model.default) ?? models[0])?.id ?? null;
}

function sample(host: HostApi, agent: string, id: string | null): Conversation | null {
  if (id) return host.read.conversation(id);
  const tops = host.read.conversations().filter(conversation => !conversation.parentId && !conversation.deletedAt)
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  return tops.find(conversation => conversation.agent === agent && conversation.kind === 'project') ?? tops[0] ?? null;
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) throw new HostError('invalid', `缺少${label}`);
  return value;
}

export default prompts;
