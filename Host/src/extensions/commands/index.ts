import type { Extension } from '../../contracts/extensions.ts';
import { HostError } from '../../contracts/errors.ts';

/// A message that starts with `/name` and a space or nothing after it; a path such as `/Users/…`
/// is not a command.
const COMMAND = /^\/([^\s/]+)(?=\s|$)/;

type Used = Record<string, Record<string, number>>;

/// When the user last sent each slash command, by agent, which the phone's command list puts
/// first. A turn the user starts with `/name` counts, from any device; one an agent or an
/// extension sends does not. `commands.recent({agent})` gives `{ used: { name: ms } }`.
export function commands(): Extension {
  return {
    name: 'commands',
    description: '记下用过的斜杠命令，手机的命令列表把最近用过的排在前面',
    setup(host) {
      const used = () => host.state.get<Used>('used') ?? {};

      host.method('recent', params => {
        if (typeof params.agent !== 'string' || !params.agent) throw new HostError('invalid', '缺少参数 agent');
        return { used: used()[params.agent] ?? {} };
      });

      host.hooks.turnStart(({ conversation, turn }) => {
        const name = turn.from.kind === 'user' ? COMMAND.exec(turn.input.text)?.[1] : undefined;
        if (name) {
          const all = used();
          host.state.set('used', { ...all, [conversation.agent]: { ...all[conversation.agent], [name]: Date.now() } });
        }
        return null;
      });
    }
  };
}

export default commands;
