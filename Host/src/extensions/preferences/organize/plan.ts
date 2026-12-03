import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { HostApi, ToolContext, ToolDefinition } from '../../../contracts/extensions.ts';
import type { Conversation } from '../../../contracts/records.ts';
import { errorText, HostError } from '../../../contracts/errors.ts';
import { clip, flatten, references, resolveId, shortId, titleOrigin } from './catalog.ts';

const MAX_ACTIONS = 5_000;
const DRAFT = 'organizationDraft';
const PROGRESS = 'organizationProgress';

interface ProjectRename { path: string; from: string; name: string }
interface Rename { id: string; ref: string; from: string; titleSource: Conversation['titleSource']; name: string }
interface Move { id: string; ref: string; title: string; from: string; to: string }
interface ArchiveGroup { reason: string; entries: { id: string; ref: string; title: string }[] }
interface Plan {
  id: string;
  turn: number;
  projects: ProjectRename[];
  titles: Rename[];
  moves: Move[];
  archives: ArchiveGroup[];
}

type Outcome = { count: number; skipped: { ref: string; reason: string }[]; failed: { ref: string; reason: string }[] };
type Progress = Outcome & { id: string; next: number; done: boolean };

interface ProjectSettings {
  names(): Record<string, unknown>;
  rename(entries: ProjectRename[]): Outcome;
}

const blank = (): Outcome => ({ count: 0, skipped: [], failed: [] });
const textSchema = { type: 'string' };
const array = (properties: Record<string, unknown>) => ({
  type: 'array', items: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
});

function list(params: Record<string, unknown>, key: string): unknown[] {
  if (params[key] === undefined) return [];
  if (!Array.isArray(params[key])) throw new HostError('invalid', key + ' 必须是列表');
  return params[key] as unknown[];
}

function field(value: unknown, key: string): string {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : null;
  if (typeof raw !== 'string' || !raw.trim()) throw new HostError('invalid', '缺少 ' + key);
  return raw.trim();
}

function name(value: unknown): string {
  const text = flatten(field(value, 'name'));
  if (text.length > 120) throw new HostError('invalid', '名称最多 120 个字符');
  return text;
}

function conversation(host: HostApi, id: string): Conversation {
  const row = host.read.requireConversation(id);
  if (row.deletedAt) throw new HostError('not_found', '对话不存在');
  return row;
}

function unique(seen: Set<string>, id: string) {
  if (seen.has(id)) throw new HostError('invalid', '这一类建议中已经有相同的编号或路径');
  seen.add(id);
}

function projectPaths(host: HostApi): Set<string> {
  return new Set(host.read.conversations({ includeArchived: true }).flatMap(row =>
    row.kind === 'project' && !row.parentId ? [row.project || row.cwd] : []));
}

function markdown(text: string): string {
  return flatten(text).replace(/[\\<>&`*_\[\]]/g, '\\$&');
}

function report(plan: Plan): string {
  const count = plan.archives.reduce((total, group) => total + group.entries.length, 0);
  return [
    `# 整理报告 ${plan.id}`, '',
    `## 项目改名（${plan.projects.length}）`,
    ...plan.projects.map((row, index) => `${index + 1}. ${markdown(row.from)} → ${markdown(row.name)}（${markdown(row.path)}）`), '',
    `## 对话改名（${plan.titles.length}）`,
    ...plan.titles.map((row, index) => `${index + 1}. ${row.ref}　${markdown(row.from)} → ${markdown(row.name)}`), '',
    `## 移进项目（${plan.moves.length}）`,
    ...plan.moves.map((row, index) => `${index + 1}. ${row.ref}　${markdown(row.title)} → ${markdown(row.to)}`),
    ...(plan.moves.length ? ['', '移动也会改动原程序的会话记录。Codex 会在新文件夹复制会话并归档旧编号，Claude Code 与 Pi 会搬动会话记录。'] : []), '',
    `## 建议归档（${count}）`,
    ...plan.archives.map((group, index) => `${index + 1}. ${markdown(group.reason)}（${group.entries.length} 个，组内编号见下方）`),
    ...(count ? ['', '<details>', '<summary>归档编号</summary>', '',
      ...plan.archives.map(group => `- ${markdown(group.reason)}：${group.entries.map(entry => entry.ref).join('、')}`), '', '</details>'] : []), '',
    '同意整份报告后开始执行。需要修改时，请指出要去掉的条目或要换成的名称。'
  ].join('\n');
}

export function organizationPlan(host: HostApi, settings: ProjectSettings, group: (id: string, key: string) => string[] | undefined, refresh: (id: string) => void): ToolDefinition {
  const active = new Set<string>();
  const drafting = new Set<string>();

  const propose = async (args: Record<string, unknown>, context: ToolContext) => {
    const id = context.conversationId;
    if (active.has(id) || drafting.has(id)) throw new HostError('busy', '上一项整理操作正在进行');
    const turn = host.read.runningTurn(id);
    if (!turn) throw new HostError('invalid', '需要在对话的一轮中起草报告');
    drafting.add(id);
    try {
      const { plan, rejected } = await draft(host, settings, args, context, turn.position, key => group(id, key));
      if (!plan.projects.length && !plan.titles.length && !plan.moves.length && !plan.archives.length) {
        host.state.set(DRAFT, null, id);
        return '没有可以执行的建议。' + (rejected.length ? '\n' + rejected.join('\n') : '');
      }
      const document = report(plan);
      const dir = join(host.paths.data, 'organization');
      await mkdir(dir, { recursive: true });
      const path = join(dir, plan.id + '.md');
      await writeFile(path, document, { flag: 'wx', mode: 0o600 });
      context.signal.throwIfAborted();
      host.state.set(DRAFT, plan, id);
      host.state.set(PROGRESS, null, id);
      const brief = document.replace(/<details>[\s\S]*?<\/details>\n*/g, '');
      const overview = brief.length <= 12_000 ? brief : brief.split('\n').filter(line => line.startsWith('#')).join('\n');
      return [overview, '', `完整报告：[${plan.id}](<${path}>)`,
        ...(rejected.length ? ['', '以下建议未纳入报告：', ...rejected] : [])].join('\n');
    } finally {
      drafting.delete(id);
    }
  };

  const execute = async (args: Record<string, unknown>, context: ToolContext) => {
    const owner = context.conversationId;
    const plan = host.state.get<Plan>(DRAFT, owner);
    if (!plan || plan.id !== args.reportId) throw new HostError('not_found', '这份整理报告不存在或已被替换');
    if (active.has(owner) || drafting.has(owner)) throw new HostError('busy', '上一项整理操作正在进行');
    const turn = host.read.runningTurn(owner);
    if (!turn || turn.position <= plan.turn || turn.from.kind !== 'user' || turn.from.via) {
      throw new HostError('forbidden', '请等用户在报告之后明确确认');
    }
    active.add(owner);
    try {
      const saved = host.state.get<Progress>(PROGRESS, owner);
      const progress = saved?.id === plan.id ? saved : { ...blank(), id: plan.id, next: 0, done: false };
      if (!progress.done) {
        await apply(host, settings, plan, progress, context);
        refresh(owner);
      }
      return JSON.stringify({ reportId: plan.id, succeeded: progress.count, skipped: progress.skipped, failed: progress.failed });
    } finally {
      active.delete(owner);
    }
  };
  return {
    name: 'conversation_organization',
    description: 'Propose a report of batch renames, moves and archives. Change nothing until the user explicitly approves the current report in a later turn, then execute it by ID.',
    inputSchema: { type: 'object', properties: {
      action: { type: 'string', enum: ['propose', 'execute'] }, reportId: textSchema,
      projects: array({ path: textSchema, name: textSchema }),
      titles: array({ id: textSchema, name: textSchema }),
      moves: array({ id: textSchema, projectPath: textSchema }),
      archives: { type: 'array', items: { type: 'object', properties: {
        reason: textSchema, ids: { type: 'array', items: textSchema }, group: textSchema, exceptIds: { type: 'array', items: textSchema }
      }, required: ['reason'], additionalProperties: false } }
    }, required: ['action'], additionalProperties: false },
    async call(args, context) {
      if (args.action === 'propose') return propose(args, context);
      if (args.action === 'execute') return execute(args, context);
      throw new HostError('invalid', '请选择起草或执行报告');
    }
  };
}

async function draft(host: HostApi, settings: ProjectSettings, args: Record<string, unknown>, context: ToolContext, turn: number, groupIds: (key: string) => string[] | undefined) {
  const projects = list(args, 'projects');
  const titles = list(args, 'titles');
  const moves = list(args, 'moves');
  const archives = list(args, 'archives');
  const refs = references(host.read.conversationIds());
  const groups = archives.map(value => {
    const group = value as Record<string, unknown> | null;
    const ids = list(group ?? {}, 'ids');
    const key = typeof group?.group === 'string' ? group.group : null;
    const memberIds = key ? groupIds(key) : [];
    if (!memberIds) throw new HostError('not_found', '分组已过期，请重新列出对话后核对');
    const except = new Set(list(group ?? {}, 'exceptIds').map(id => resolveId(field({ id }, 'id'), refs)));
    return { reason: clip(field(group, 'reason'), 120), ids: [
      ...memberIds.filter(id => !except.has(id)), ...ids.filter(id => !except.has(resolveId(field({ id }, 'id'), refs)))
    ] };
  });
  if (projects.length + titles.length + moves.length + groups.reduce((total, group) => total + group.ids.length, 0) > MAX_ACTIONS) {
    throw new HostError('invalid', `一份报告最多 ${MAX_ACTIONS} 项，请分轮整理`);
  }

  const paths = projectPaths(host);
  const currentNames = settings.names();
  const plan: Plan = { id: randomUUID().slice(0, 12), turn, projects: [], titles: [], moves: [], archives: [] };
  const rejected: string[] = [];
  const seen = { projects: new Set<string>(), titles: new Set<string>(), moves: new Set<string>(), archives: new Set<string>() };
  const skip = (ref: string, error: unknown) => rejected.push(`${ref}：${errorText(error)}`);
  const destination = (path: string) => {
    if (!paths.has(path)) throw new HostError('not_found', '只能使用项目清单里的完整路径');
    return path;
  };

  for (const entry of projects) {
    const path = field(entry, 'path');
    try {
      destination(path);
      unique(seen.projects, path);
      if (typeof currentNames[path] === 'string') throw new HostError('conflict', '保留用户已设的项目显示名');
      const after = name(entry);
      const before = host.read.projectName(path);
      if (after !== before) plan.projects.push({ path, from: before, name: after });
    } catch (error) {
      skip(path, error);
    }
  }
  for (const entry of titles) {
    context.signal.throwIfAborted();
    const ref = field(entry, 'id');
    try {
      const row = conversation(host, resolveId(ref, refs));
      unique(seen.titles, row.id);
      const metadata = row.imported ? await host.importedMetadata(row.imported) : null;
      if (titleOrigin({ ...row, firstMessage: host.read.firstMessage(row.id) }, metadata) !== 'first-message') {
        throw new HostError('conflict', '保留用户起过的名字、生成的名字和来源不明的标题');
      }
      const after = name(entry);
      if (after !== row.title) plan.titles.push({ id: row.id, ref, from: row.title, titleSource: row.titleSource, name: after });
    } catch (error) {
      skip(ref, error);
    }
  }
  for (const entry of moves) {
    const ref = field(entry, 'id');
    try {
      const row = conversation(host, resolveId(ref, refs));
      unique(seen.moves, row.id);
      if (row.parentId) throw new HostError('invalid', '子代理随上层对话移动');
      const to = destination(field(entry, 'projectPath'));
      if ((row.project || row.cwd) !== to || row.kind === 'chat') {
        plan.moves.push({ id: row.id, ref, title: row.title, from: row.cwd, to });
      }
    } catch (error) {
      skip(ref, error);
    }
  }
  for (const group of groups) {
    const saved: ArchiveGroup = { reason: group.reason, entries: [] };
    for (const entry of group.ids) {
      const ref = field({ id: entry }, 'id');
      try {
        const row = conversation(host, resolveId(ref, refs));
        unique(seen.archives, row.id);
        if (row.id === context.conversationId || row.parentId) throw new HostError('invalid', '不能归档这次整理的对话或子代理');
        if (!row.archivedAt) saved.entries.push({ id: row.id, ref: refs.get(shortId(row.id)) === row.id ? shortId(row.id) : row.id, title: row.title });
      } catch (error) {
        skip(ref, error);
      }
    }
    if (saved.entries.length) plan.archives.push(saved);
  }
  return { plan, rejected };
}

async function apply(host: HostApi, settings: ProjectSettings, plan: Plan, progress: Progress, context: ToolContext) {
  const save = () => host.state.set(PROGRESS, progress, context.conversationId);
  const steps = [
    ...plan.titles.map(row => ({ ref: row.ref, async run() {
      const before = conversation(host, row.id);
      if (before.title === row.name && before.titleSource === 'user') return;
      await host.renameConversation(row.id, row.name, { title: row.from, titleSource: row.titleSource });
    } })),
    ...plan.moves.map(row => ({ ref: row.ref, async run() {
      const before = conversation(host, row.id);
      if (before.cwd === row.to) return;
      const moved = await host.move(row.id, row.to, row.from);
      if (moved.failed.length) throw new HostError('internal', `已移进项目，原生会话未能迁移：${moved.failed.join('、')}`);
    } })),
    ...plan.archives.flatMap(group => group.entries.map(row => ({ ref: row.ref, async run() {
      if (conversation(host, row.id).archivedAt) return;
      await host.archive(row.id, true);
    } })))
  ];
  if (progress.next === 0) {
    context.signal.throwIfAborted();
    const projects = settings.rename(plan.projects);
    progress.count += projects.count;
    progress.skipped.push(...projects.skipped);
    progress.failed.push(...projects.failed);
    progress.next++;
    save();
  }
  for (; progress.next <= steps.length;) {
    context.signal.throwIfAborted();
    const step = steps[progress.next - 1]!;
    try {
      await step.run();
      progress.count++;
    } catch (error) {
      const target = error instanceof HostError && ['busy', 'conflict', 'not_found'].includes(error.code) ? progress.skipped : progress.failed;
      target.push({ ref: step.ref, reason: errorText(error) });
    }
    progress.next++;
    save();
  }
  progress.done = true;
  save();
}

export function renameProjectSettings(current: Record<string, unknown>, projects: ProjectRename[], keep: () => void): Outcome {
  const result = blank();
  const changes: string[] = [];
  for (const entry of projects) {
    const before = current[entry.path];
    if (before === entry.name) {
      result.count++;
    } else if (typeof before === 'string' || basename(entry.path) !== entry.from) {
      result.skipped.push({ ref: entry.path, reason: '项目显示名已变化' });
    } else {
      current[entry.path] = entry.name;
      result.count++;
      changes.push(entry.path);
    }
  }
  if (changes.length) {
    try { keep(); }
    catch (error) {
      result.count -= changes.length;
      result.failed.push(...changes.map(ref => ({ ref, reason: errorText(error) })));
    }
  }
  return result;
}
