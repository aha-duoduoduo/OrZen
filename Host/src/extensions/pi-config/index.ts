import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import type { Extension } from '../../contracts/extensions.ts';
import { HostError } from '../../contracts/errors.ts';
import { entryName, replaceFile, replaceFolder } from '../shared/files.ts';
import { stable } from '../shared/json.ts';
import { changed, offeredModels, providerName, summary, type ModelChanges } from './models.ts';
import { readJson, renameInSettings, setDefaultModel } from './settings.ts';
import { PiTemplates, TEMPLATES_EXTENSION } from '../shared/pi-templates.ts';

export type PiItemKind = 'provider' | 'extension';

interface PiItem {
  kind: PiItemKind;
  name: string;
  /// Tells two machines' copies apart, without the keys they hold going anywhere.
  hash: string;
  detail: string;
}

/// An extension's files as they travel: its own path, and its bytes.
interface ExtensionFiles {
  files: { path: string; data: string }[];
}

const EXTENSION_FILE = /\.(ts|js|mjs)$/;
/// Enough for what an extension is, and within a message.
const EXTENSION_LIMIT = 8 * 1024 * 1024;
const SKIPPED = /^(\.DS_Store|node_modules|\.git)$/;

/// What Pi on this machine has of what can differ between machines: its model providers with their
/// keys (`models.json`) and its extensions; its system prompts by model are the prompts
/// extension's, which keeps them in Pi's folder. An app reaches every
/// machine, so it reads an item from one and writes it to another; nothing here knows of the
/// others. Pi reads all of them as a session starts.
export function piConfig(): Extension {
  return {
    name: 'pi-config',
    description: '查看和修改这台主机上 Pi 的模型提供方与模型、默认模型与扩展',
    setup(host) {
      let located: Promise<string | null> | null = null;
      const locate = () => located ??= host.agentDirectory('pi');
      const required = async () => {
        const folder = await locate();
        if (!folder) throw new HostError('unsupported', '这台主机的 Host 没有 Pi');
        return folder;
      };
      // The extension an earlier Host installed follows this one, as a task that runs once the Host
      // has opened to apps: a version tried and given up leaves Pi's folder as it was.
      host.tasks.handle('install', async () => {
        const folder = await locate();
        const templates = folder ? new PiTemplates(folder) : null;
        if (templates?.installed) await templates.install();
        return { status: 'done' };
      });
      host.tasks.schedule({ kind: 'install' });
      const kind = (value: unknown): PiItemKind => {
        if (value === 'provider' || value === 'extension') return value;
        throw new HostError('invalid', '不认识这种配置');
      };

      host.method('list', async () => {
        const folder = await locate();
        return folder ? { installed: existsSync(folder), items: await listItems(folder) } : { installed: false, items: [] };
      });

      host.method('read', async params => {
        const folder = await required();
        const wanted = kind(params.kind);
        const entry = entryName(params.name);
        if (wanted === 'extension') return { value: await readExtension(folder, entry) };
        const value = section(folder)[entry];
        if (value === undefined) throw new HostError('not_found', `没有 ${entry}`);
        return { value };
      });

      host.method('write', async params => {
        const folder = await required();
        const wanted = kind(params.kind);
        const entry = entryName(params.name);
        if (wanted === 'extension') {
          await writeExtension(folder, entry, params.value as ExtensionFiles);
        } else {
          if (!params.value || typeof params.value !== 'object') throw new HostError('invalid', '内容不对');
          await writeSection(folder, entry, params.value);
        }
        host.log('written', { kind: wanted, name: entry });
        host.agentUpdated('pi');
        return null;
      });

      host.method('remove', async params => {
        const folder = await required();
        const wanted = kind(params.kind);
        const entry = entryName(params.name);
        if (wanted === 'extension') await rm(join(folder, 'extensions', entry), { recursive: true, force: true });
        else await writeSection(folder, entry, null);
        host.log('removed', { kind: wanted, name: entry });
        host.agentUpdated('pi');
        return null;
      });

      /// A provider's models in Pi's order, which is the order apps list them in.
      host.method('models', async params => {
        const models = provider(await required(), entryName(params.name)).models;
        return { models: Array.isArray(models) ? models.map(summary) : [] };
      });

      /// What the provider's service has to add, or the one model `id`, each with its entry made.
      host.method('offered', async params => offeredModels(
        provider(await required(), entryName(params.name)), typeof params.id === 'string' && params.id.trim() ? params.id.trim() : undefined
      ));

      /// The provider's models, in this order: each kept as it is, or one of `added` (an entry as
      /// text) put in, with what `changes` changes of it. The rest of the provider stays.
      host.method('setModels', async params => {
        const folder = await required();
        const name = entryName(params.name);
        const current = provider(folder, name);
        const own = new Map((Array.isArray(current.models) ? current.models as Record<string, unknown>[] : []).map(model => [model.id, model]));
        const added = (params.added && typeof params.added === 'object' ? params.added : {}) as Record<string, unknown>;
        const changes = (params.changes && typeof params.changes === 'object' ? params.changes : {}) as Record<string, ModelChanges>;
        if (!Array.isArray(params.models)) throw new HostError('invalid', '缺少模型');
        const models = params.models.map(id => {
          if (typeof id !== 'string') throw new HostError('invalid', '模型不对');
          const text = added[id];
          const model = typeof text === 'string' ? addedModel(id, text) : own.get(id);
          if (!model) throw new HostError('not_found', `${name} 没有 ${id}`);
          return changes[id] ? changed(model, changes[id]) : model;
        });
        await writeSection(folder, name, { ...current, models });
        host.log('models', { name, count: models.length });
        host.agentUpdated('pi');
        return null;
      });

      /// The model Pi starts with, as choosing one in its terminal makes it.
      host.method('setDefault', async params => {
        const folder = await required();
        const [name, ...rest] = text(params.model, '模型').split('/');
        if (!name || !rest.length) throw new HostError('invalid', '模型不对');
        await setDefaultModel(folder, name, rest.join('/'));
        host.log('default', { model: params.model });
        host.agentUpdated('pi');
        return null;
      });

      /// The provider under another name, in its place in the file, and everywhere its models are
      /// named `provider/model`: Pi's settings, the templates, and this Host's conversations, which
      /// would otherwise ask Pi for a model it no longer has.
      host.method('renameProvider', async params => {
        const folder = await required();
        const from = entryName(params.name);
        const to = await providerName(params.to);
        if (to === from) return { conversations: 0 };
        const path = join(folder, FILE);
        const whole = readJson(path);
        const entries = (whole[KEY] ?? {}) as Record<string, Record<string, any>>;
        if (!entries[from]) throw new HostError('not_found', `没有 ${from}`);
        if (entries[to]) throw new HostError('invalid', `已有 ${to}`);
        const renamed = Object.fromEntries(Object.entries(entries).map(([key, value]) => [key === from ? to : key, value]));
        // Each step can run again; the provider itself is renamed last, so one that failed half
        // way is done again by the same rename.
        await renameInSettings(folder, from, to);
        await new PiTemplates(folder).renameProvider(from, to);
        const models = Array.isArray(entries[from]!.models) ? entries[from]!.models as { id: string }[] : [];
        const { conversations } = host.renameModels('pi', Object.fromEntries(models.map(model => [`${from}/${model.id}`, `${to}/${model.id}`])));
        await replaceFile(path, `${JSON.stringify({ ...whole, [KEY]: renamed }, null, 2)}\n`, 0o600);
        host.log('renamed', { from, to, conversations });
        host.agentUpdated('pi');
        return { conversations };
      });
    }
  };
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new HostError('invalid', `缺少${label}`);
  return value;
}

function hash(value: unknown): string {
  return createHash('sha256').update(typeof value === 'string' ? value : stable(value)).digest('hex').slice(0, 16);
}

const FILE = 'models.json';
const KEY = 'providers';

function section(folder: string): Record<string, unknown> {
  return (readJson(join(folder, FILE))[KEY] ?? {}) as Record<string, unknown>;
}

function addedModel(id: string, text: string): Record<string, unknown> {
  try {
    const model = JSON.parse(text) as Record<string, unknown>;
    if (model?.id === id) return model;
  } catch { /* told below */ }
  throw new HostError('invalid', `${id} 的内容不对`);
}

function provider(folder: string, name: string): Record<string, any> {
  const value = section(folder)[name];
  if (!value || typeof value !== 'object') throw new HostError('not_found', `没有 ${name}`);
  return value as Record<string, any>;
}

/// One entry changed, the rest of the file as it was. These files hold keys, so only their owner reads them.
async function writeSection(folder: string, name: string, value: unknown): Promise<void> {
  const path = join(folder, FILE);
  const whole = readJson(path);
  const entries = { ...(whole[KEY] ?? {}) } as Record<string, unknown>;
  if (value === null) delete entries[name];
  else entries[name] = value;
  mkdirSync(folder, { recursive: true });
  await replaceFile(path, `${JSON.stringify({ ...whole, [KEY]: entries }, null, 2)}\n`, 0o600);
}

/// Read off the event loop: an extension's files are read whole for their digest.
async function listItems(folder: string): Promise<PiItem[]> {
  const providers = Object.entries(section(folder)).map(([name, value]) => {
    const count = Array.isArray((value as { models?: unknown }).models) ? (value as { models: unknown[] }).models.length : 0;
    return { kind: 'provider' as const, name, hash: hash(value), detail: `${count} 个模型` };
  });
  return [...providers, ...await extensionItems(folder)];
}

async function extensionItems(folder: string): Promise<PiItem[]> {
  const root = join(folder, 'extensions');
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const items = await Promise.all(entries.map(async (entry): Promise<PiItem | null> => {
    if (entry.name === TEMPLATES_EXTENSION || SKIPPED.test(entry.name)) return null;
    if (entry.isFile() && !EXTENSION_FILE.test(entry.name)) return null;
    if (!entry.isFile() && !entry.isDirectory()) return null;
    const files = await extensionFiles(join(root, entry.name));
    const digest = createHash('sha256');
    let size = 0;
    for (const file of files) {
      const bytes = await readFile(file);
      size += bytes.length;
      digest.update(relative(root, file)).update(bytes);
    }
    return { kind: 'extension', name: entry.name, hash: digest.digest('hex').slice(0, 16), detail: size < 1024 ? `${size} B` : `${Math.round(size / 1024)} KB` };
  }));
  return items.filter(item => item !== null);
}

async function extensionFiles(path: string): Promise<string[]> {
  if (!(await stat(path)).isDirectory()) return [path];
  const entries = await readdir(path, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async entry => {
    if (SKIPPED.test(entry.name)) return [];
    const inside = join(path, entry.name);
    return entry.isDirectory() ? extensionFiles(inside) : entry.isFile() ? [inside] : [];
  }));
  return nested.flat().sort();
}

async function readExtension(folder: string, name: string): Promise<ExtensionFiles> {
  const path = join(folder, 'extensions', name);
  if (!existsSync(path)) throw new HostError('not_found', `没有 ${name}`);
  const list = await extensionFiles(path);
  const sizes = await Promise.all(list.map(async file => (await stat(file)).size));
  if (sizes.reduce((sum, size) => sum + size, 0) > EXTENSION_LIMIT) throw new HostError('invalid', `${name} 太大，不能这样复制`);
  return { files: await Promise.all(list.map(async file => ({ path: relative(path, file), data: (await readFile(file)).toString('base64') }))) };
}

/// Whole or not at all: an extension half written would stop Pi loading it, and the one it
/// replaces stays until the new one is in.
async function writeExtension(folder: string, name: string, value: ExtensionFiles): Promise<void> {
  if (!Array.isArray(value?.files) || !value.files.length) throw new HostError('invalid', '内容不对');
  const root = join(folder, 'extensions');
  const temporary = join(root, `.incoming-${randomBytes(4).toString('hex')}`);
  const single = value.files.length === 1 && value.files[0]!.path === '';
  try {
    await mkdir(root, { recursive: true });
    for (const file of value.files) {
      const path = single ? temporary : join(temporary, file.path);
      if (!single && (relative(temporary, path).startsWith(`..${sep}`) || relative(temporary, path) === '..')) throw new HostError('invalid', '路径不对');
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, Buffer.from(file.data, 'base64'));
    }
    await replaceFolder(temporary, join(root, name));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export default piConfig;
