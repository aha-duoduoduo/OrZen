import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { Extension } from '../../contracts/extensions.ts';

const run = promisify(execFile);

export interface MachineInfo {
  /// What it is, for the apps to draw it: a Mac by its kind, a Synology NAS, or another server.
  kind: 'macbook' | 'mac-mini' | 'mac-studio' | 'imac' | 'mac-pro' | 'mac' | 'synology' | 'server';
  /// Its model as the machine names it: MacBook Air, SA6400, KVM; null when it does not say.
  model: string | null;
  /// Its system and version: macOS 27.2, DSM 7.2.2, Ubuntu 24.04.4 LTS.
  system: string | null;
}

/// What machine the Host runs on, its model and its system: `machine.info`. Read once, the first
/// time it is asked for.
export function machine(): Extension {
  let info: Promise<MachineInfo> | null = null;
  return {
    name: 'machine',
    description: '告诉 App 这台主机的型号和系统',
    setup(host) {
      host.method('info', async () => {
        info ??= read().catch(error => {
          info = null;
          throw error;
        });
        return info;
      });
    }
  };
}

async function read(): Promise<MachineInfo> {
  if (process.platform === 'darwin') return mac();
  return await synology() ?? linux();
}

async function mac(): Promise<MachineInfo> {
  const [hardware, version] = await Promise.all([
    run('system_profiler', ['SPHardwareDataType', '-json']).then(({ stdout }) => JSON.parse(stdout).SPHardwareDataType?.[0]?.machine_name as string | undefined).catch(() => undefined),
    run('sw_vers', ['-productVersion']).then(({ stdout }) => stdout.trim()).catch(() => '')
  ]);
  const model = hardware ?? null;
  const kinds: [string, MachineInfo['kind']][] = [['MacBook', 'macbook'], ['Mac mini', 'mac-mini'], ['Mac Studio', 'mac-studio'], ['iMac', 'imac'], ['Mac Pro', 'mac-pro']];
  const kind = kinds.find(([name]) => model?.startsWith(name))?.[1] ?? 'mac';
  return { kind, model, system: version ? `macOS ${version}` : 'macOS' };
}

/// DSM keeps its version where no other Linux does, and its model in the kernel's settings.
async function synology(): Promise<MachineInfo | null> {
  const version = await readFile('/etc.defaults/VERSION', 'utf8').catch(() => null);
  if (version === null) return null;
  const fields = values(version);
  const model = await readFile('/proc/sys/kernel/syno_hw_version', 'utf8').then(text => text.trim() || null)
    .catch(async () => values(await readFile('/etc/synoinfo.conf', 'utf8').catch(() => '')).upnpmodelname ?? null);
  return { kind: 'synology', model, system: [fields.os_name ?? 'DSM', fields.productversion].filter(Boolean).join(' ') };
}

async function linux(): Promise<MachineInfo> {
  const release = values(await readFile('/etc/os-release', 'utf8').catch(() => ''));
  const product = await readFile('/sys/devices/virtual/dmi/id/product_name', 'utf8').then(text => text.trim() || null).catch(() => null);
  return { kind: 'server', model: product, system: release.PRETTY_NAME ?? release.NAME ?? process.platform };
}

/// `key="value"` lines, as /etc/os-release and DSM's files are written.
function values(text: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const [, key, value] = /^(\w+)="?(.*?)"?$/.exec(line.trim()) ?? [];
    if (key) found[key] = value ?? '';
  }
  return found;
}

export default machine;
