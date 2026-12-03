import type { Extension } from '../../contracts/extensions.ts';
import { HostError } from '../../contracts/errors.ts';
import { registerOrganization } from './organize/index.ts';

const MAX_BYTES = 64 * 1024;

type Values = Record<string, unknown>;

const isObject = (value: unknown): value is Values => !!value && typeof value === 'object' && !Array.isArray(value);

/// Settings the apps share for this machine, such as the default agent and each agent's default
/// model, reasoning effort and permission mode. Each machine keeps its own, since each has its own
/// agents. The Host stores them as the apps write them, so a new setting needs no change here; of
/// them it tells the kernel only the projects' names (`hooks.projectName`), which notifications
/// and agents show.
export function preferences(): Extension {
  return {
    name: 'preferences',
    setup(host) {
      const current = () => host.state.get<Values>('values') ?? {};

      /// Keeps the settings and tells every connection them as they now are (`changed`).
      const keep = (values: Values) => {
        if (Buffer.byteLength(JSON.stringify(values)) > MAX_BYTES) throw new HostError('invalid', '设置太大');
        host.state.set('values', values);
        // Every device shows them at once, as the usage rings' order set on another.
        host.push({ all: true }, 'changed', values);
        return values;
      };
      host.hooks.projectName(cwd => {
        const names = current().projectNames as Values | undefined;
        const name = names?.[cwd];
        return typeof name === 'string' ? name : null;
      });

      registerOrganization(host, () => {
        const names = current().projectNames;
        return isObject(names) ? names : {};
      }, projectNames => { keep({ ...current(), projectNames }); });

      host.method('get', () => current());

      /// Merges `values` into the stored settings; a null value removes that setting.
      host.method('set', params => {
        const values = params.values;
        if (!isObject(values)) throw new HostError('invalid', '设置必须是对象');
        const merged: Values = { ...current(), ...values };
        for (const [key, value] of Object.entries(merged)) if (value === null) delete merged[key];
        return keep(merged);
      });

      /// Changes one setting where `path` leads, against what is stored then, so two devices
      /// changing different ones at the same moment both keep theirs: `value` takes its place (null
      /// removes it, and the objects that leaves empty), or `add` and `remove` put an item in the
      /// list there or take it out.
      host.method('change', params => {
        const path = params.path;
        if (!Array.isArray(path) || path.length === 0 || !path.every(key => typeof key === 'string' && key)) throw new HostError('invalid', '设置的位置必须是名称列表');
        const given = ['value', 'add', 'remove'].filter(key => key in params);
        if (given.length !== 1) throw new HostError('invalid', '只能给 value、add、remove 中的一个');
        const root: Values = structuredClone(current());
        const parents: Values[] = [root];
        for (const key of path.slice(0, -1) as string[]) {
          const parent = parents.at(-1)!;
          if (parent[key] === undefined) parent[key] = {};
          if (!isObject(parent[key])) throw new HostError('invalid', `设置 ${key} 不是对象`);
          parents.push(parent[key] as Values);
        }
        const last = path.at(-1) as string;
        const parent = parents.at(-1)!;
        if (given[0] === 'value') {
          parent[last] = params.value;
        } else {
          const list = parent[last] ?? [];
          if (!Array.isArray(list)) throw new HostError('invalid', `设置 ${last} 不是列表`);
          const item = given[0] === 'add' ? params.add : params.remove;
          const others = list.filter(each => JSON.stringify(each) !== JSON.stringify(item));
          parent[last] = given[0] === 'add' ? [...others, item] : others.length ? others : null;
        }
        // What is left empty goes, from the setting out.
        for (let depth = parents.length - 1, key = last; depth >= 0; key = path[--depth] as string) {
          const value = parents[depth]![key];
          if (value !== null && !(isObject(value) && Object.keys(value).length === 0)) break;
          delete parents[depth]![key];
        }
        return keep(root);
      });
    }
  };
}

export default preferences;
