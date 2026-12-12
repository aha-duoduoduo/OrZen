import { allModels } from '../../contracts/agents.ts';
import type { Extension, HostApi } from '../../contracts/extensions.ts';
import type { Conversation } from '../../contracts/records.ts';
import { errorText, HostError } from '../../contracts/errors.ts';

const MESSAGE_LIMIT = 2_000;
const TITLE_LENGTH = 60;

interface Generator {
  agent: string;
  model: string | null;
}

// Adapted from T3 Code's thread title prompt.
const PROMPT = `Write a title that will help the user recognize this coding conversation weeks later.
Reply with the title only.

Title the subject and the outcome the user wants. Leave out how the agent should do the work:
models, subagents, tools, output formats and monitoring instructions, unless they are the topic.

Rules:
- At most 8 words, or at most 20 characters in Chinese or Japanese.
- A compact noun phrase or a clear action phrase.
- Capture the overall goal when the request lists several steps or symptoms.
- Do not copy and cut the user's message. Do not claim the work is done.
- No quotes, labels or trailing punctuation.
- Write in the language of the user's message.`;

/// Titles conversations with a model, as T3 Code does: when a conversation the user started
/// begins its first turn, it is named from the message, in the background. A title someone set is
/// not replaced. The setting picks the agent and model for each Harness's conversations, another
/// Harness's too. Left to itself, a conversation is titled within its own Harness alone, since the
/// message goes to the model that titles it: by the Harness itself when it names its sessions
/// (`AgentCapabilities.titles`), else, or when that name does not come by the end of the first
/// turn, with its light model, else its default one. When its Harness cannot be used, the title cut
/// from the first message stays. `titles.regenerate({conversationId})` titles again from what the
/// conversation has become, over a title someone set as well.
export function titles(): Extension {
  return {
    name: 'titles',
    description: '用模型给新对话起标题',
    settings: [{ key: 'generators', label: '起标题用的模型', description: '自动时用对话所在 Harness 自己的', type: 'models', default: {} }],
    setup(host) {
      const title = (conversation: Conversation, text: string, again: boolean) => write(host, conversation, text, again)
        .then(written => written !== null && host.setTitle(conversation.id, written))
        .catch(error => host.log('failed', { conversationId: conversation.id, error: errorText(error) }));
      // Still the title cut from the first message, of a conversation the user started.
      const untitled = (conversation: Conversation) => conversation.titleSource === 'auto' && conversation.origin.kind === 'user';

      host.method('regenerate', async params => {
        const conversation = host.read.requireConversation(params.conversationId);
        const latest = host.read.recentItems(conversation.id, 40).filter(item => item.kind === 'user').at(-1);
        const opening = host.read.itemsAfter(conversation.id, -1, 1)[0];
        const first = typeof opening?.data.text === 'string' ? opening.data.text : '';
        const context = [first, typeof latest?.data.text === 'string' && latest.data.text !== first ? latest.data.text : '', conversation.preview]
          .filter(Boolean).join('\n\n');
        const title = await write(host, conversation, context, true);
        if (title === null) {
          const name = (await host.agents()).find(entry => entry.id === conversation.agent)?.name ?? conversation.agent;
          throw new HostError('unsupported', `${name} 现在用不了`);
        }
        // Asked for, it replaces a title someone set too.
        return { title: host.setTitle(conversation.id, title, { replacing: true }) ? title : conversation.title };
      });

      host.hooks.turnStart(({ conversation, turn }) => {
        if (turn.position === 0 && untitled(conversation)) {
          void namesItself(host, conversation).then(itself => itself ? undefined : title(conversation, turn.input.text, false));
        }
        return null;
      });

      host.on('agentTitled', (conversation, named) => {
        if (!untitled(conversation) || chosen(host, conversation)) return;
        host.setTitle(conversation.id, clean(named));
        host.log('named', { conversationId: conversation.id, agent: conversation.agent });
      });

      // The Harness that names its sessions did not name this one in its first turn.
      host.on('turnEnded', (ended, turn) => {
        const conversation = host.read.conversation(ended.id);
        if (turn.position !== 0 || !conversation || !untitled(conversation)) return;
        void namesItself(host, conversation).then(itself => {
          if (!itself) return;
          const opening = host.read.itemsAfter(conversation.id, -1, 1)[0];
          if (typeof opening?.data.text === 'string') return title(conversation, opening.data.text, false);
        });
      });
    }
  };
}

/// The title from the model, or null when the conversation's own Harness cannot be used for it.
async function write(host: HostApi, conversation: Conversation, text: string, again: boolean): Promise<string | null> {
  const picked = await generator(host, conversation);
  if (!picked) {
    host.log('unavailable', { conversationId: conversation.id, agent: conversation.agent });
    return null;
  }
  host.log('asked', { conversationId: conversation.id, agent: picked.agent, model: picked.model });
  const prompt = [
    PROMPT,
    again ? `The current title is ${JSON.stringify(conversation.title)}; keep what is accurate in it.` : '',
    `User message:\n${text.slice(0, MESSAGE_LIMIT)}`
  ].filter(Boolean).join('\n\n');
  return clean(await host.generate(picked.agent, { prompt, model: picked.model }));
}

/// The agent and model the user set for the conversation's Harness, which may be another
/// Harness's; null when left to OrZen.
function chosen(host: HostApi, conversation: Conversation): Generator | null {
  const { generators } = host.settings() as { generators: Record<string, Generator> };
  return generators[conversation.agent] ?? null;
}

/// What titles the conversation: the setting's choice, else its own Harness with its light model,
/// else its default one; null when that Harness is not there, does not start or is not signed in.
async function generator(host: HostApi, conversation: Conversation): Promise<Generator | null> {
  const set = chosen(host, conversation);
  if (set) return set;
  const own = (await host.agents()).find(entry => entry.id === conversation.agent);
  if (!own?.available || own.login?.signedIn === false) return null;
  return { agent: own.id, model: allModels(own).find(model => model.light)?.id ?? null };
}

/// Whether the conversation is left to its Harness, which names its sessions itself.
async function namesItself(host: HostApi, conversation: Conversation): Promise<boolean> {
  if (chosen(host, conversation)) return false;
  return Boolean((await host.agents()).find(entry => entry.id === conversation.agent)?.capabilities.titles);
}

/// The first line, without quotes, labels or a trailing full stop.
function clean(answer: string): string {
  const line = answer.trim().split('\n').find(part => part.trim()) ?? '';
  let title = line.trim().replace(/^(title|标题)\s*[:：]\s*/i, '');
  // Quotes and a full stop can wrap each other, as in “…”。
  for (let pass = 0; pass < 2; pass += 1) {
    title = title.replace(/[。.!！]+$/, '').replace(/^["'“”‘’「『《]+|["'“”‘’」』》]+$/g, '').trim();
  }
  return title.slice(0, TITLE_LENGTH);
}

export default titles;
