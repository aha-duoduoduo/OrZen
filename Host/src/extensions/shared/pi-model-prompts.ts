import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

interface Api {
  on(event: 'before_agent_start', handler: (event: StartEvent, context: Context) => void): void;
}

interface StartEvent {
  systemPromptOptions: {
    sections: Record<string, string>;
    contextFiles: { path: string; content: string }[];
  };
}

interface Context {
  model?: { provider: string; id: string };
}

interface Template {
  mode: 'append' | 'replace';
  content: string;
}

const SECTION = 'model_instructions';

export default function modelPrompts(pi: Api): void {
  const agent = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
  const folder = join(agent, 'model-prompts');
  pi.on('before_agent_start', (event, context) => {
    if (!context.model) return;
    const template = templateFor(folder, `${context.model.provider}/${context.model.id}`);
    if (!template) return;
    const options = event.systemPromptOptions;
    if (template.mode === 'append') {
      options.sections[SECTION] = template.content;
      return;
    }
    const global = options.contextFiles.findIndex(file => dirname(file.path) === agent);
    if (global >= 0) options.contextFiles[global] = { path: options.contextFiles[global]!.path, content: template.content };
    else options.contextFiles.unshift({ path: join(agent, 'AGENTS.md'), content: template.content });
  });
}

function templateFor(folder: string, model: string): Template | null {
  try {
    const name = (JSON.parse(readFileSync(join(folder, 'models.json'), 'utf8')) as Record<string, unknown>)[model];
    if (typeof name !== 'string' || !name) return null;
    const text = readFileSync(join(folder, `${name}.md`), 'utf8');
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
    const mode = match && /^mode:\s*replace\s*$/m.test(match[1]!) ? 'replace' : 'append';
    const content = (match ? text.slice(match[0].length) : text).trim();
    return content ? { mode, content } : null;
  } catch {
    return null;
  }
}
