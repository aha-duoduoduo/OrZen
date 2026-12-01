import type { HostApi } from '../../contracts/extensions.ts';
import { errorText } from '../../contracts/errors.ts';
import { existsSync } from 'node:fs';
import { addWorktree, deleteBranch, hasBranch, isClean, isMerged, removeWorktree } from '../shared/worktree.ts';
import { keep, kept } from './directory.ts';

// A conversation's own worktree, opened and closed by the Host, so the project's other
// conversations, and its coordinator before a release, can see where it works and whether its
// branch is merged.

export function registerWorktrees(host: HostApi): void {
  host.tool({
    name: 'worktree_open',
    description: [
      'Gives this conversation a git worktree of its own: a new branch from the commit the repository has checked out, in a folder under .orzen/worktrees in the repository, which git ignores.',
      'Use it before changing files when other conversations are changing files in the same working directory. OrZen records it, so others see where you work and whether your branch is merged.',
      'When the work is verified, merge the branch into the main line from the repository\'s own folder, then call worktree_close.'
    ].join(' '),
    inputSchema: { type: 'object', properties: {} },
    call: async (_args, context) => {
      const self = host.read.requireConversation(context.conversationId);
      const open = kept(self).worktree;
      if (open) return `This conversation already works in ${open.path}, on branch ${open.branch}.`;
      const worktree = await addWorktree(self.cwd);
      keep(host, self.id, { worktree });
      return `Your worktree is ${worktree.path}, on branch ${worktree.branch}, from the commit ${worktree.repository} has checked out. ` +
        `Work, build and commit there, and leave the repository's own folder to the other conversations. When it is verified, merge ${worktree.branch} into the main line from ${worktree.repository}, then call worktree_close.`;
    }
  });

  host.tool({
    name: 'worktree_close',
    description: "Removes this conversation's worktree and its branch, once the branch is merged into the main line and nothing is left uncommitted. With discard, removes them anyway, their changes lost: only when the user agreed to drop that work.",
    inputSchema: { type: 'object', properties: { discard: { type: 'boolean' } } },
    call: async (args, context) => {
      const self = host.read.requireConversation(context.conversationId);
      const worktree = kept(self).worktree;
      if (!worktree) return { text: 'This conversation has no worktree.', isError: true };
      const force = args.discard === true;
      // What an earlier close left: the folder, the branch, or both.
      const folder = existsSync(worktree.path);
      const branch = await hasBranch(worktree);
      if (!force) {
        const clean = folder ? await isClean(worktree.path).catch((error: unknown) => error) : true;
        if (clean !== true) {
          return { text: clean === false ? `${worktree.path} has uncommitted changes: commit and merge them, or discard.` : `Could not read the state of ${worktree.path}: ${errorText(clean)}`, isError: true };
        }
        if (branch && !await isMerged(worktree)) return { text: `Branch ${worktree.branch} is not merged into what ${worktree.repository} has checked out. Merge it first, or discard.`, isError: true };
      }
      // Without discard git itself refuses to remove what has changes; whatever it refuses stays
      // registered, to close again.
      try {
        if (folder) await removeWorktree(worktree, { force });
        if (branch) await deleteBranch(worktree, { force });
      } catch (error) {
        return { text: `git did not remove it, so it stays this conversation's: ${errorText(error)}`, isError: true };
      }
      keep(host, self.id, { worktree: undefined });
      return 'The worktree and its branch are removed.';
    }
  });
}
