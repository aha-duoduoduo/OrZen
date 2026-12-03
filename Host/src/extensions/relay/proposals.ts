import type { HostApi } from '../../contracts/extensions.ts';
import { errorText } from '../../contracts/errors.ts';
import { optional } from '../../contracts/extensions.ts';
import { inherited, type Messaging } from './messaging.ts';

// A new conversation the agent suggests, on a card the user starts it from.

const SHOWN_CHARS = 600;

export function registerProposals(host: HostApi, messaging: Messaging): void {
  host.tool({
    name: 'conversation_propose',
    description: [
      'Proposes a new conversation in this project for work no conversation covers: a card shows the user its title, the role it would take on, where it runs and your first message, and starts it when they choose to.',
      'It runs on this conversation\'s agent and model unless others are given, and with high effort unless another is given. This returns at once; if the user starts it, it gets your message, and its answer comes back to you.'
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'A short name for it.' },
        role: { type: 'string', description: 'What it would be responsible for from now on, in a few words.' },
        text: { type: 'string', description: 'Its first message: all it needs to know to start.' },
        agent: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }
      },
      required: ['title', 'text']
    },
    call: async (args, context) => {
      const self = host.read.requireConversation(context.conversationId);
      if (self.kind !== 'project') return { text: 'Only a project\'s conversations propose new ones; this is a chat.', isError: true };
      const title = String(args.title ?? '').trim();
      const text = String(args.text ?? '').trim();
      if (!title || !text) return { text: 'Give the conversation a title and its first message.', isError: true };
      const role = optional(args.role);
      let settings: Awaited<ReturnType<typeof inherited>>;
      try {
        settings = await inherited(host, self, args);
      } catch (error) {
        return { text: errorText(error), isError: true };
      }
      const agent = (await host.agents()).find(entry => entry.id === settings.agent);
      if (!agent?.available) return { text: `${settings.agent} cannot run here now.`, isError: true };
      const runs = [agent.name, settings.model ?? '默认模型', settings.effort ?? '默认强度'].join(' · ');
      const body = [`运行：${runs}`, `第一条消息：\n${text.length > SHOWN_CHARS ? `${text.slice(0, SHOWN_CHARS)}…` : text}`].join('\n');
      void host.ask(self.id, {
        title: `建议新开对话：${role ?? title}`, body,
        choices: [{ id: 'start', label: '开始', style: 'primary' }, { id: 'skip', label: '不用' }]
      }).then(async answer => {
        if (!answer || !('choice' in answer) || answer.choice !== 'start') return;
        const from = host.read.conversation(self.id) ?? self;
        await messaging.send(from, null, text, { title, role, create: { ...settings, kind: 'project', cwd: self.cwd } });
      }).catch(error => host.notify({ title: `没能开始新对话“${title}”`, body: errorText(error), level: 'error', conversationId: self.id }));
      return 'The proposal is on a card in this conversation. If the user starts it, the new conversation gets your message and its answer comes back to you; do not wait for it.';
    }
  });
}
