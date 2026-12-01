// A Pi extension the Host loads into every Pi session (`pi -e`): the tool to ask the user questions
// with choices, which Pi does not have. It is Claude Code's AskUserQuestion, by name and input.
// The questions go to the Host through Pi's input dialog, which RPC mode forwards as an
// `extension_ui_request`; the Host shows them as its question card.

import { QUESTION_TITLE, QUESTION_TOOL } from './protocol.ts';

interface Api {
  registerTool(tool: Record<string, unknown>): void;
}

interface Context {
  ui: { input(title: string, placeholder?: string, options?: { signal?: AbortSignal }): Promise<string | undefined> };
}

const DESCRIPTION = `Ask the user 1-4 questions, each with 2-4 options, and wait for the answers. Use it when you need the user's decision to go on: a preference, a requirement left unclear, a choice between approaches. The user can always answer in their own words instead of an option. When you recommend an option, put it first and end its label with "(Recommended)".`;

const PARAMETERS = {
  type: 'object',
  properties: {
    questions: {
      type: 'array', minItems: 1, maxItems: 4, description: 'Questions to ask the user (1-4)',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'The complete question, ending with a question mark' },
          header: { type: 'string', description: 'A very short label for it, at most 12 characters' },
          options: {
            type: 'array', minItems: 2, maxItems: 4, description: 'The choices, each distinct',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: 'The choice, in 1-5 words' },
                description: { type: 'string', description: 'What it means or what follows from it' }
              },
              required: ['label', 'description']
            }
          },
          multiSelect: { type: 'boolean', description: 'Whether more than one option can be chosen' }
        },
        required: ['question', 'header', 'options', 'multiSelect']
      }
    }
  },
  required: ['questions']
};

const said = (text: string, isError: boolean) => ({ content: [{ type: 'text', text }], details: undefined, isError });

export default function question(pi: Api): void {
  pi.registerTool({
    name: QUESTION_TOOL,
    label: 'Ask',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    async execute(_id: string, input: { questions: unknown[] }, signal: AbortSignal | undefined, _onUpdate: unknown, context: Context) {
      const value = await context.ui.input(QUESTION_TITLE, JSON.stringify(input.questions), { signal });
      if (value === undefined) return said('The user did not answer.', true);
      const reply = JSON.parse(value) as { answers?: Record<string, string>; message?: string };
      if (!reply.answers) return said(`The user did not choose, and said instead: ${reply.message ?? ''}`, true);
      const answers = Object.entries(reply.answers).map(([asked, answer]) => `"${asked}"="${answer}"`).join(', ');
      return said(`User has answered your questions: ${answers}. You can now continue with the user's answers in mind.`, false);
    }
  });
}
