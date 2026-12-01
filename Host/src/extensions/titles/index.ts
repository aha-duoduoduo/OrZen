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
/// begins its first turn, a cheap model names it from the message, in the background. A title
/// someone set is not replaced. The setting picks the agent and model for each Harness's
/// conversations; for a Harness left out, a cheap one is chosen. `titles.regenerate({conversationId})`
/// titles again from what the conversation has become, over a title someone set as well.
export function titles(): Extension {
  return {
    name: 'titles',
    description: '用模型给新对话起标题',
    settings: [{ key: 'generators', label: '起标题用的模型', description: '按对话所在的 Harness 分别设置；自动时选择便宜的模型', type: 'models', default: {} }],
    setup(host) {
      host.method('regenerate', async params => {
        const conversation = host.read.requireConversation(params.conversationId);
        const latest = host.read.recentItems(conversation.id, 40).filter(item => item.kind === 'user').at(-1);
        const opening = host.read.itemsAfter(conversation.id, -1, 1)[0];
        const first = typeof opening?.data.text === 'string' ? opening.data.text : '';
        const context = [first, typeof latest?.data.text === 'string' && latest.data.text !== first ? latest.data.text : '', conversation.preview]
          .filter(Boolean).join('\n\n');
        const title = await write(host, conversation, context, true);
        // Asked for, it replaces a title someone set too.
        return { title: host.setTitle(conversation.id, title, { replacing: true }) ? title : conversation.title };
      });

      host.hooks.turnStart(({ conversation, turn }) => {
        if (turn.position === 0 && conversation.titleSource === 'auto' && conversation.origin.kind === 'user') {
          void write(host, conversation, turn.input.text, false)
            .then(title => host.setTitle(conversation.id, title))
            .catch(error => host.log('titles.failed', { conversationId: conversation.id, error: errorText(error) }));
        }
        return null;
      });
    }
  };
}

async function write(host: HostApi, conversation: Conversation, text: string, again: boolean): Promise<string> {
  const chosen = await generator(host, conversation);
  if (!chosen) throw new HostError('unsupported', '没有能生成标题的 Agent');
  const prompt = [
    PROMPT,
    again ? `The current title is ${JSON.stringify(conversation.title)}; keep what is accurate in it.` : '',
    `User message:\n${text.slice(0, MESSAGE_LIMIT)}`
  ].filter(Boolean).join('\n\n');
  return clean(await host.generate(chosen.agent, { prompt, model: chosen.model }));
}

/// The model set for the conversation's Harness, or the first available agent's light model, or
/// its default one.
async function generator(host: HostApi, conversation: Conversation): Promise<Generator | null> {
  const { generators } = host.settings() as { generators: Record<string, Generator> };
  if (generators[conversation.agent]) return generators[conversation.agent]!;
  const available = (await host.agents()).filter(entry => entry.available);
  for (const entry of available) {
    const light = entry.models.find(candidate => candidate.light);
    if (light) return { agent: entry.id, model: light.id };
  }
  return available[0] ? { agent: available[0].id, model: null } : null;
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
