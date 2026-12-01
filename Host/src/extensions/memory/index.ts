import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Extension } from '../../contracts/extensions.ts';

/// As much of the index as an agent is given, as Claude Code gives its own.
const INDEX_LINES = 200;
const INDEX_CHARS = 25_000;

/// One memory for a project, whichever agent works in it: the one an agent here keeps for the
/// folder (Claude Code's auto memory), which conversations on the other agents read and write the
/// same way, its index given to them when their session opens. The agent that keeps it is told
/// nothing when it reads its own here; when another machine runs it for this one, it is told too.
export function memory(): Extension {
  return {
    name: 'memory',
    description: '同一项目里的 Codex、Pi 对话也读写 Claude Code 的项目记忆',
    setup(host) {
      host.hooks.sessionOpen(async ({ conversation }) => {
        const kept = await host.agentMemory(conversation.cwd);
        if (!kept || (kept.agent === conversation.agent && kept.itself)) return null;
        const name = (await host.agents()).find(agent => agent.id === kept.agent)?.name ?? kept.agent;
        const index = await readFile(join(kept.folder, 'MEMORY.md'), 'utf8').catch(() => '');
        const lines = index.trim().split('\n');
        const shown = lines.slice(0, INDEX_LINES).join('\n').slice(0, INDEX_CHARS);
        return {
          instructions: [
            kept.agent === conversation.agent
              ? `This folder has a memory shared by the agents that work in it, in ${kept.folder} on the machine you work on: yours, which other agents here read and write too. Read it and add to it as below.`
              : `This folder has a memory shared by the agents that work in it: ${name}'s memory for it, in ${kept.folder}. Read it and add to it as ${name} does.`,
            '- MEMORY.md in that folder is its index: one line per memory, each linking the memory\'s file. Before relying on a memory, read its file.',
            '- Save what later conversations here should know and cannot read from the code or its documents: the user\'s preferences and corrections, decisions and why they were made, pitfalls, where things outside the project are.',
            '- One memory per file, in the user\'s language: front matter with `name` (a short kebab-case slug, also the file\'s name), `description` (one line) and `metadata.type` (user, feedback, project or reference), then the fact; for feedback and project, a **Why:** line and a **How to apply:** line. Then add its line to MEMORY.md: `- [Title](file.md) — what it is about`.',
            '- Update the memory that already covers something rather than adding another, and delete one that turned out wrong, with its line. Write dates as dates (2026-11-17), not "today".',
            '- Do not save what the repository already records, or what matters only to this conversation.',
            '',
            shown ? `MEMORY.md${lines.length > INDEX_LINES || shown.length < lines.slice(0, INDEX_LINES).join('\n').length ? ' (its beginning)' : ''}:\n${shown}` : 'It has no memories yet.'
          ].join('\n')
        };
      });
    }
  };
}

export default memory;
