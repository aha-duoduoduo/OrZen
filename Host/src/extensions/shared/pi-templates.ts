import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HostError } from '../../contracts/errors.ts';
import { replaceFile } from './files.ts';

export type TemplateMode = 'append' | 'replace';

export interface PiTemplate {
  name: string;
  mode: TemplateMode;
  content: string;
  /// Pi models (`provider/model`) that use it.
  models: string[];
  updatedAt: string;
}

export interface SaveTemplate {
  name: string;
  mode: TemplateMode;
  content: string;
  models: string[];
  /// The name it had, when renamed.
  previous?: string;
}

/// The extension file in Pi's extensions folder; OrZen owns it.
export const TEMPLATES_EXTENSION = 'orzen-model-prompts.ts';
const SOURCE = new URL('./pi-model-prompts.ts', import.meta.url);

/// Pi's model templates on this machine, in its agent folder (`~/.pi/agent`): a Markdown file a
/// template in `model-prompts/`, its mode in the front matter, and `models.json` naming each
/// model's template. Pi applies them through `pi-model-prompts.ts`, installed into Pi's
/// extensions folder with the first template.
export class PiTemplates {
  readonly folder: string;
  readonly extension: string;

  constructor(agentDirectory: string) {
    this.folder = join(agentDirectory, 'model-prompts');
    this.extension = join(agentDirectory, 'extensions', TEMPLATES_EXTENSION);
  }

  get installed(): boolean {
    return existsSync(this.extension);
  }

  list(): PiTemplate[] {
    const models = this.#models();
    const names = existsSync(this.folder)
      ? readdirSync(this.folder).filter(file => file.endsWith('.md')).map(file => file.slice(0, -3))
      : [];
    return names.map(name => {
      const path = join(this.folder, `${name}.md`);
      const { mode, content } = parse(readFileSync(path, 'utf8'));
      return {
        name, mode, content, updatedAt: statSync(path).mtime.toISOString(),
        models: Object.entries(models).filter(([, template]) => template === name).map(([model]) => model).sort()
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  /// Writes the template and gives it exactly these models: one taken from another template
  /// moves here, one this template had and no longer lists goes back to Pi's own prompt.
  async save(input: SaveTemplate): Promise<PiTemplate> {
    const name = templateName(input.name);
    const previous = input.previous ? templateName(input.previous) : null;
    if (previous !== name && existsSync(this.#path(name))) throw new HostError('invalid', `已有名为“${name}”的模板`);
    if (previous && previous !== name && !existsSync(this.#path(previous))) throw new HostError('not_found', `没有名为“${previous}”的模板`);
    if (!input.content.trim()) throw new HostError('invalid', '模板内容是空的');
    mkdirSync(this.folder, { recursive: true });
    await replaceFile(this.#path(name), `---\nmode: ${input.mode === 'replace' ? 'replace' : 'append'}\n---\n${input.content.trim()}\n`);
    if (previous && previous !== name) rmSync(this.#path(previous), { force: true });
    const models = this.#models();
    for (const [model, template] of Object.entries(models)) if (template === name || template === previous) delete models[model];
    for (const model of input.models) models[modelKey(model)] = name;
    await this.#writeModels(models);
    await this.install();
    return this.list().find(template => template.name === name)!;
  }

  async remove(nameValue: string): Promise<void> {
    const name = templateName(nameValue);
    if (!existsSync(this.#path(name))) throw new HostError('not_found', `没有名为“${name}”的模板`);
    rmSync(this.#path(name));
    await this.#writeModels(Object.fromEntries(Object.entries(this.#models()).filter(([, template]) => template !== name)));
  }

  /// The provider's models under its new name.
  async renameProvider(from: string, to: string): Promise<void> {
    const models = this.#models();
    const renamed = Object.entries(models).map(([model, template]) => [model.startsWith(`${from}/`) ? `${to}/${model.slice(from.length + 1)}` : model, template]);
    if (renamed.some(([model]) => !(model! in models))) await this.#writeModels(Object.fromEntries(renamed));
  }

  /// Puts the extension into Pi's folder, or brings an installed one up to this Host's version.
  /// Pi loads it when a session starts; a running one takes it with `/reload`.
  async install(): Promise<void> {
    const source = readFileSync(SOURCE, 'utf8');
    if (existsSync(this.extension) && readFileSync(this.extension, 'utf8') === source) return;
    mkdirSync(join(this.extension, '..'), { recursive: true });
    await replaceFile(this.extension, source);
  }

  #path(name: string): string {
    return join(this.folder, `${name}.md`);
  }

  #models(): Record<string, string> {
    try {
      const value = JSON.parse(readFileSync(join(this.folder, 'models.json'), 'utf8')) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
      return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    } catch {
      return {};
    }
  }

  async #writeModels(models: Record<string, string>): Promise<void> {
    mkdirSync(this.folder, { recursive: true });
    await replaceFile(join(this.folder, 'models.json'), `${JSON.stringify(Object.fromEntries(Object.entries(models).sort(([a], [b]) => a.localeCompare(b))), null, 2)}\n`);
  }
}

function parse(text: string): { mode: TemplateMode; content: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  return {
    mode: match && /^mode:\s*replace\s*$/m.test(match[1]!) ? 'replace' : 'append',
    content: (match ? text.slice(match[0].length) : text).trim()
  };
}

/// A template's name is its file's: no folders, no hidden files, nothing a file name cannot hold.
function templateName(value: string): string {
  const name = value.trim();
  if (!name || name.length > 60 || /[/\\:\u0000-\u001f]/.test(name) || name.startsWith('.')) {
    throw new HostError('invalid', '模板名不能为空、不超过 60 个字，不能含 / \\ : 或以 . 开头');
  }
  return name;
}

function modelKey(value: string): string {
  const model = value.trim();
  if (!/^[^/\s]+\/\S+$/.test(model)) throw new HostError('invalid', `Pi 的模型写作“提供方/模型”：${value}`);
  return model;
}
