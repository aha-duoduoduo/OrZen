import { errorText } from '../../contracts/errors.ts';
import { optional, type HostApi } from '../../contracts/extensions.ts';
import type { MachineInfo } from '../../contracts/machines.ts';
import { find, findAway, type Names, reachable, READY_MS, resolveAway, within } from './directory.ts';
import { chosenMachine, machineName } from '../shared/machines.ts';
import { olderHost } from './files.ts';

/// Archiving waits for the conversation's session to close.
const ARCHIVE_MS = 30_000;

interface Asked { id: string; archived: boolean }
interface Archived { title: string; already: boolean }

export function registerArchive(host: HostApi, names: Names): void {
  host.tool({
    name: 'conversation_archive',
    description: 'Archives a conversation (its name, a former name or its id), on this machine or another connected one, or brings it back with archived false. Only when the user agreed to it.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation: { type: 'string' }, archived: { type: 'boolean' },
        machine: { type: 'string', description: 'As project_conversations names it.' }
      },
      required: ['conversation']
    },
    call: async (args, context) => {
      const self = host.read.requireConversation(context.conversationId);
      const wanted = String(args.conversation ?? '');
      const archived = args.archived !== false;
      const on = chosenMachine(host, optional(args.machine));
      if (on && 'error' in on) return { text: on.error, isError: true };
      if (on?.machine) {
        if (!await host.machines.ready(on.machine.id, READY_MS)) return unreached(on.machine);
        const away = await resolveAway(host, on.machine, { to: wanted, project: null, byId: false, hasFiles: false, backMs: READY_MS });
        return 'error' in away ? unchanged(away.error) : archiveAway(host, on.machine, { id: away.to!, archived }, context.signal);
      }
      // Only a whole name: part of one here may be all of another's on another machine.
      const found = find(host, names, self.cwd, wanted, { exact: true });
      if ('error' in found) {
        if (on || !(found.missing || found.partial)) return { text: found.error, isError: true };
        const away = await findAway(host, wanted);
        if (!('error' in away)) return archiveAway(host, away.machine, { id: away.id, archived }, context.signal);
        return unchanged(found.partial ? `${found.error} ${away.error}` : away.error);
      }
      if (found.conversation.id === self.id) return { text: 'That is this conversation.', isError: true };
      return told(await archiveHere(host, { id: found.conversation.id, archived }), archived);
    }
  });
}

/// Also what another machine asks for, by id.
export async function archiveHere(host: HostApi, { id, archived }: Asked): Promise<Archived> {
  const conversation = reachable(host).find(entry => entry.id === id);
  if (!conversation) throw new Error(`No conversation has the id ${id}.`);
  const already = Boolean(conversation.archivedAt) === archived;
  if (!already) await host.archive(id, archived);
  return { title: conversation.title, already };
}

async function archiveAway(host: HostApi, machine: MachineInfo, asked: Asked, stopped: AbortSignal) {
  if (!await host.machines.ready(machine.id, READY_MS)) return unreached(machine);
  // Given up on, or its turn stopped, it must not reach that machine once it is back.
  const waiting = new AbortController();
  const answer = host.machines.call<Archived>(machine.id, 'archive', asked, AbortSignal.any([waiting.signal, stopped]))
    .then(done => ({ done }), (error: unknown) => ({ error }));
  const result = await within(answer, ARCHIVE_MS).catch(() => null);
  if (!result || ('error' in result && (result.error as { code?: unknown }).code === 'gone')) {
    waiting.abort();
    return { text: `${machine.name} did not answer, so it is not known whether ${asked.id} was changed. Nothing is tried again later.`, isError: true };
  }
  if ('done' in result) return told(result.done, asked.archived, machineName(host, machine));
  if (olderHost(result.error, 'archive')) {
    return unchanged(`The Host on ${machine.name} is older than archiving from another machine: archive it there, or once that Host is updated.`);
  }
  return { text: `${asked.id} on ${machine.name}: ${errorText(result.error)}`, isError: true };
}

function told({ title, already }: Archived, archived: boolean, machine?: string): string {
  const which = `"${title}"${machine ? ` on ${machine}` : ''}`;
  if (already) return `${which} was ${archived ? 'archived already' : 'not archived'}.`;
  return `${which} is ${archived ? 'archived' : 'back from the archive'}.`;
}

function unreached(machine: MachineInfo) {
  return unchanged(`${machine.name} cannot be reached now.`);
}

function unchanged(why: string) {
  return { text: `${why} Nothing was changed.`, isError: true };
}
