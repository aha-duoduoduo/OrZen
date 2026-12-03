import { dirname, isAbsolute, resolve } from 'node:path';
import type { HostApi, ToolDefinition } from '../../../contracts/extensions.ts';
import { HostError } from '../../../contracts/errors.ts';
import { clip, references, resolveId } from './catalog.ts';

const MAX_BRIEFS = 18;
const MAX_FOLDERS = 6;

/// Count against the conversation doing the review, including calls spread across turns.
export function briefs(host: HostApi): { tool: ToolDefinition; refresh(id: string): void } {
  const viewed = new Map<string, Set<string>>();
  return {
    refresh: id => { viewed.delete(id); },
    tool: {
      name: 'conversation_organization_briefs',
      description: 'Second pass for uncertain organization cases only: short first and last excerpts and folders of files read or changed. Up to 18 conversations per review.',
      inputSchema: { type: 'object', properties: {
        ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_BRIEFS }
      }, required: ['ids'] },
      async call(args, context) {
        if (!Array.isArray(args.ids) || !args.ids.length || args.ids.length > MAX_BRIEFS || !args.ids.every(id => typeof id === 'string')) {
          throw new HostError('invalid', `每次需要 1 至 ${MAX_BRIEFS} 个对话编号`);
        }
        const refs = references(host.read.conversationIds());
        const ids = new Map((args.ids as string[]).map(ref => [resolveId(ref, refs), ref]));
        const prior = viewed.get(context.conversationId) ?? new Set<string>();
        const following = new Set([...prior, ...ids.keys()]);
        if (following.size > MAX_BRIEFS) throw new HostError('invalid', '这次整理已达到补看摘要的上限。其余不确定的对话请保持原样。');
        if (viewed.size >= 24 && !viewed.has(context.conversationId)) viewed.delete(viewed.keys().next().value!);
        viewed.set(context.conversationId, following);
        return ['ID\tfirst message\tfirst answer\tlast request\tchanged folders\tread folders',
          ...[...ids].map(([id, ref]) => {
            const row = host.read.conversation(id);
            if (!row || row.deletedAt) return ref + '\t[missing]';
            const evidence = host.read.conversationEvidence(id);
            const changed = new Set<string>();
            const read = new Set<string>();
            for (const file of evidence.files) {
              const base = file.cwd && isAbsolute(file.cwd) ? file.cwd : row.cwd;
              (file.changed ? changed : read).add(clip(dirname(resolve(base, file.path)), 260));
            }
            const folders = (paths: Set<string>) => [...paths].slice(0, MAX_FOLDERS).join(' | ');
            return [ref, clip(host.read.firstMessage(id) ?? '', 140), clip(evidence.firstAnswer, 140), clip(evidence.lastMessage, 140),
              folders(changed), folders(read)].join('\t');
          })
        ].join('\n');
      }
    }
  };
}
