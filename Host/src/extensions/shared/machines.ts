import type { HostApi } from '../../contracts/extensions.ts';
import type { MachineInfo } from '../../contracts/machines.ts';

/// The machine a tool was given by name or id: null when it named none, `machine` null for this one.
/// Two machines may have one name, their system's; then only an id will do.
export function chosenMachine(host: HostApi, wanted: string | null): { machine: MachineInfo | null } | { error: string } | null {
  if (!wanted) return null;
  if (wanted.trim() === host.info.id) return { machine: null };
  const named = host.machines.named(wanted);
  const here = same(host.info.name, wanted) && named[0]?.id !== wanted.trim();
  const others = here ? named.filter(machine => same(machine.name, wanted)) : named;
  if (here && !others.length) return { machine: null };
  if (!here && others.length === 1) return { machine: others[0]! };
  if (others.length) {
    const which = [...(here ? [`${host.info.id} (this machine)`] : []), ...others.map(machine => `${machine.id} (${machine.name}, ${machine.online ? 'online' : 'offline'})`)];
    return { error: `More than one machine is called ${wanted}: ${which.join('; ')}. Give its id as the machine.` };
  }
  const known = host.machines.list().map(machine => machineName(host, machine));
  return { error: `There is no machine named ${wanted}.${known.length ? ` The machines: ${known.join(', ')}.` : ''}` };
}

/// What tells a machine from the others: its name, with its id when another has that name too.
export function machineName(host: HostApi, machine: { id: string; name: string }): string {
  return sharesName(host, machine) ? `${machine.name} (${machine.id})` : machine.name;
}

export function sharesName(host: HostApi, machine: { id: string; name: string }): boolean {
  return [host.info, ...host.machines.list()].some(other => other.id !== machine.id && same(other.name, machine.name));
}

const same = (one: string, other: string) => one.trim().toLowerCase() === other.trim().toLowerCase();
