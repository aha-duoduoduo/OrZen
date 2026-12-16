import { existsSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { Document, isMap, isSeq, parseDocument, type YAMLMap, type YAMLSeq } from 'yaml';
import type { NativeConfig, NativeServer } from '../../contracts/agents.ts';
import { filled, ownFields, sharedSkillFolder, writeKept } from '../native-config.ts';
import { dshHome } from './deepseek-home.ts';

/// The plugin a server is an entry of (dsh-mcp-client's README, dsh 0.2.1-rc.2).
const CLIENT = '@deepseek-ai/dsh-mcp-client';
/// What the common form covers; the timeout is not, as for the other agents.
const COMMON = ['serverName', 'transport', 'command', 'args', 'env', 'cwd', 'url', 'headers'];
const NAME = /^[A-Za-z0-9_-]{1,32}$/;

interface Found {
  file: string;
  doc: Document;
  /// The `insert` list it is in, and where.
  list: YAMLSeq;
  index: number;
}

/// DeepSeek Harness's servers and skill folders. A server is an entry of its MCP client plugin in a
/// patch's `insert` list: the ACP profile's patch, which also points it at its endpoint, and the
/// home's, applied after it for every profile, where new ones go so that the profile's is not
/// touched. Skills are in its home's `skills/` and the shared folder (dsh-skill-filesystem).
export function deepSeekNativeConfig(environment: () => Promise<NodeJS.ProcessEnv>): NativeConfig {
  const files = async () => {
    const home = dshHome(await environment());
    return [join(home, 'profiles', 'acp', 'cordis.patch.yml'), join(home, 'cordis.patch.yml')];
  };
  const all = async (): Promise<(Found & { entry: Record<string, any> })[]> =>
    (await files()).flatMap(file => clientEntries(file, load(file)));
  const find = async (name: string) => (await all()).findLast(found => found.entry.config?.serverName === name);
  return {
    servers: async () => Object.fromEntries((await all()).map(({ entry }) => [String(entry.config?.serverName), fromEntry(entry)])),
    setServer: async (name, server) => {
      if (!NAME.test(name)) throw new Error('DeepSeek 的 MCP 服务名最多 32 个字母、数字、- 或 _');
      if (server.sse) throw new Error('DeepSeek 不支持 SSE 方式的 MCP');
      const found = await find(name);
      if (found) {
        const entry = found.list.items[found.index] as YAMLMap;
        entry.set('config', found.doc.createNode({ ...ownFields(found.entry.config, COMMON), ...toConfig(name, server) }));
        save(found.file, found.doc);
        return;
      }
      const file = (await files())[1]!;
      const doc = load(file);
      const ids = new Set((await all()).map(({ entry }) => entry.id));
      let id = `mcp-${name}`;
      for (let count = 2; ids.has(id); count += 1) id = `mcp-${name}-${count}`;
      const added = doc.createNode({ id, name: CLIENT, config: toConfig(name, server) });
      const rows = doc.contents as YAMLSeq;
      const list = rows.items.find(row => isMap(row) && isSeq(row.get('insert'))) as YAMLMap | undefined;
      if (list) (list.get('insert') as YAMLSeq).add(added);
      else rows.add(doc.createNode({ insert: [added] }));
      save(file, doc);
    },
    removeServer: async name => {
      const found = await find(name);
      if (!found) return;
      found.list.items.splice(found.index, 1);
      const rows = found.doc.contents as YAMLSeq;
      if (!found.list.items.length) rows.items = rows.items.filter(row => !(isMap(row) && row.get('insert') === found.list));
      save(found.file, found.doc);
    },
    skillFolders: async () => {
      const values = await environment();
      return { own: join(dshHome(values), 'skills'), shared: values.DSH_AGENTS_HOME ? join(values.DSH_AGENTS_HOME, 'skills') : sharedSkillFolder(values) };
    },
    pluginSkills: async () => []
  };
}

/// A patch: a list of rows. A missing file is an empty one.
function load(file: string): Document {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const doc: Document = parseDocument(text.trim() ? text : '[]\n');
  if (doc.errors.length) throw new Error(`DeepSeek 的配置文件读不了：${file}：${doc.errors[0]!.message}`);
  if (doc.contents === null) doc.contents = doc.createNode([]);
  if (!isSeq(doc.contents)) throw new Error(`DeepSeek 的配置文件不是一个列表：${file}`);
  if (!doc.contents.items.length) doc.contents.flow = false;
  return doc;
}

function clientEntries(file: string, doc: Document): (Found & { entry: Record<string, any> })[] {
  return (doc.contents as YAMLSeq).items.flatMap(row => {
    const list = isMap(row) ? row.get('insert') : null;
    if (!isSeq(list)) return [];
    return list.items.flatMap((item, index) => {
      const entry = isMap(item) ? item.toJSON() as Record<string, any> : null;
      return entry?.name === CLIENT && entry.config?.serverName ? [{ file, doc, list, index, entry }] : [];
    });
  });
}

/// Written back with its comments and the rest as they were. What is not a server must read the
/// same after as before: the profile's patch also holds the endpoint it reaches its model at. An
/// empty patch stops it from starting, so one with nothing left is an empty list.
function save(file: string, doc: Document): void {
  const text = doc.toString();
  const before = existsSync(file) ? withoutServers(parseDocument(readFileSync(file, 'utf8')).toJS()) : [];
  if (!isDeepStrictEqual(withoutServers(parseDocument(text).toJS()), before)) throw new Error(`改写会动到 DeepSeek 配置里 MCP 以外的部分，没有写入：${file}`);
  writeKept(file, text);
}

function withoutServers(rows: unknown): unknown {
  return (Array.isArray(rows) ? rows : []).flatMap(row => {
    const insert = (row as { insert?: unknown } | null)?.insert;
    if (!Array.isArray(insert)) return [row];
    const kept = insert.filter(item => (item as { name?: unknown } | null)?.name !== CLIENT);
    return kept.length ? [{ ...row, insert: kept }] : [];
  });
}

function fromEntry(entry: Record<string, any>): NativeServer {
  const config = entry.config ?? {};
  return filled({
    command: config.command, args: config.args, env: config.env, cwd: config.cwd, url: config.url, headers: config.headers,
    toolTimeoutSeconds: typeof config.toolCallTimeoutMs === 'number' ? config.toolCallTimeoutMs / 1000 : undefined,
    disabled: entry.disabled === true || undefined
  }) as NativeServer;
}

function toConfig(name: string, server: NativeServer): Record<string, unknown> {
  const toolCallTimeoutMs = server.toolTimeoutSeconds === undefined ? undefined : server.toolTimeoutSeconds * 1000;
  if (server.url) return filled({ serverName: name, transport: 'streamable-http', url: server.url, headers: server.headers, toolCallTimeoutMs });
  if (!server.command) throw new Error('需要命令或地址');
  return filled({ serverName: name, transport: 'stdio', command: server.command, args: server.args, env: server.env, cwd: server.cwd, toolCallTimeoutMs });
}
