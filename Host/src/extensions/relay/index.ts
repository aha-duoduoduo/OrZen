import { isCompactCommand } from '../../contracts/agents.ts';
import type { Extension, HostApi } from '../../contracts/extensions.ts';
import type { Conversation, Sender, Turn } from '../../contracts/records.ts';
import { archiveHere, registerArchive } from './archive.ts';
import { sharesName } from '../shared/machines.ts';
import { agentChoices, ASK_MS, lookup, lookupProject, Names, projects, standing, within } from './directory.ts';
import { Messaging, type Delivery, type Reply } from './messaging.ts';
import { registerOverview } from './overview.ts';
import { messageNote, noticeNote, party, redirectNote, replyNote, type Relayed } from './parties.ts';
import { registerProposals } from './proposals.ts';
import { registerSettings } from './settings.ts';
import { COORDINATING, Team } from './team.ts';
import { registerWorktrees } from './worktrees.ts';

/// Conversations working together, on any agent, on this machine or another of the owner's, as
/// equals: each stays in its project's list, open to the user as any other. One sends another a
/// message, found by its name or id; the answer comes back as a message, at once when the other
/// answers while it works, else when its turn ends; only `conversation_send` starts another
/// exchange, so the two do not go on by themselves. A project's conversations are its team: each
/// may have a role, one coordinates, they share a task board, and one at a time releases.
/// Files a message or an answer carries, by their paths here; up to 1 GB each.
const FILES = { type: 'array', items: { type: 'string' }, description: 'Paths of files on this machine, up to 1 GB each; the other gets them as attachments, a long text file by its path and first lines.' };

export function relay(): Extension {
  return {
    name: 'relay',
    description: '对话之间互发消息、分工合作：角色、任务板、发布状态；对方可以在另一台主机上',
    settings: [
      { key: 'maxMessages', label: '两个对话之间的消息数上限', type: 'number', default: 100 },
      {
        key: 'coordinatorName', label: '协调对话的名字', type: 'choice', default: 'project-coordinator',
        choices: [{ value: 'project-coordinator', label: '项目名 + 协调' }, { value: 'project', label: '项目名' }]
      }
    ],
    setup(host) {
      const names = new Names(host);
      let team: Team | null = null;
      const messaging = new Messaging(host, {
        names, limit: () => Number(host.settings().maxMessages), assignRole: (conversationId, role) => team!.setStanding(conversationId, role),
        coordinatorOf: cwd => team!.coordinatorOf(cwd), releaseDone: (cwd, release) => team!.board.releaseDone(cwd, release)
      });
      team = new Team(host, names, messaging);
      const own = team;

      const gone = new Set<string>();
      const leave = (conversation: Conversation) => {
        if (!conversation.archivedAt && !conversation.deletedAt) return void gone.delete(conversation.id);
        if (gone.has(conversation.id)) return;
        gone.add(conversation.id);
        messaging.gone(conversation);
      };
      host.on('conversationsChanged', changed => {
        names.observe(changed);
        for (const conversation of changed) {
          own.forget(conversation);
          own.followRename(conversation);
          if (!conversation.parentId) leave(conversation);
        }
      });
      setTimeout(() => {
        try {
          own.nameRoles();
        } catch (error) {
          host.log('roles.name.failed', { error: String(error) });
        }
      }, 0);
      host.on('conversationDeleted', conversation => {
        own.forget(conversation);
        leave({ ...conversation, deletedAt: conversation.deletedAt ?? new Date().toISOString() });
      });
      host.on('turnEnded', (conversation, turn) => {
        messaging.turnEnded(conversation, turn);
        own.archiveIfHandedOver(conversation);
      });

      host.on('turnAbandoned', (conversation, turn) => messaging.answer(conversation, turn));
      host.on('backgroundEnded', conversation => messaging.backgroundEnded(conversation));
      host.on('recovered', () => {
        for (const conversation of host.read.conversations({ includeArchived: true })) {
          messaging.backgroundEnded(conversation);
          messaging.tellLeft(conversation);
        }
      });

      host.hooks.coordinates(conversation => Boolean(standing(conversation)?.coordinator));
      host.hooks.sessionOpen(({ conversation }) => (conversation.parentId ? null : { instructions: guidance(host, conversation, messaging.member(conversation, conversation.cwd)) }));
      host.hooks.turnStart(({ conversation, turn }) => {
        if (isCompactCommand(turn.input.text)) return null;
        const notes = [relayedNote(host, turn), quietNote(turn, messaging.member(conversation, conversation.cwd)), own.turnNote(conversation), messaging.nothingNote(conversation)].filter(Boolean);
        return notes.length ? notes.join('\n\n') : null;
      });

      host.machines.handle({
        call: (from, method, params) => {
          if (method === 'projects') return projects(host, names, null, String(params?.query ?? ''), cwd => own.releaseEntry(cwd));
          if (method === 'find') return params?.wanted !== undefined
            ? lookup(host, names, String(params.wanted ?? ''), cwd => own.coordinatorOf(cwd))
            : lookupProject(host, String(params?.project ?? ''), cwd => own.coordinatorOf(cwd));
          if (method === 'deliver' || method === 'deliverFiles') return messaging.deliver(from, params as Delivery);
          if (method === 'reply' || method === 'replyFiles') return messaging.received(from, params as Reply);
          if (method === 'archive') return archiveHere(host, params);
          if (method === 'piece') return messaging.offers.piece(params);
          throw new Error(`不支持 relay.${method}`);
        }
      });
      host.machines.on('online', machine => messaging.flush(machine.id));

      host.tool({
        name: 'project_conversations',
        alwaysLoad: true,
        description: [
          'Lists the conversations you can reach with conversation_send, on this machine and the user\'s other connected ones: this conversation\'s project first, with each conversation\'s name (and former names), role, agent, model, effort and whether it is running; those unused for three days by name and id only.',
          'Other projects give only their coordinator, how many conversations they have (`count`) and how many run now. `query` finds what is not listed: it gives the conversations, of any project, whose name, role or project has these words.',
          '`machines` names every machine of the user\'s, with whether it is online and how many projects it has (none, or not answering); two with one name have their `id`, to give as `machine`. conversation_send reaches any conversation by name or id, listed or not, and starts one on any machine connected now, in a project or as a plain conversation. `agents`: true gives instead the agents, models and efforts a new conversation can run on here.'
        ].join(' '),
        inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'One name or phrase, not several keywords.' }, agents: { type: 'boolean' } } },
        async call(args, context) {
          if (args.agents === true) return JSON.stringify({ agents: await agentChoices(host) });
          const query = String(args.query ?? '');
          const self = host.read.requireConversation(context.conversationId);
          const idOf = (machine: { id: string; name: string }): { id?: string } => (sharesName(host, machine) ? { id: machine.id } : {});
          const marked = <T extends object>(projects: T[], { id }: { id?: string }) => (id ? projects.map(entry => ({ ...entry, machineId: id })) : projects);
          // Every machine of the user's, so that one with no projects, offline or slow to answer
          // is known to be there: a new conversation can start on any that is connected.
          const others = await Promise.all(host.machines.list().map(async machine => {
            const id = idOf(machine);
            if (!machine.online) return { machine: { name: machine.name, ...id, online: false }, projects: [] };
            const listed = await within(host.machines.call<Record<string, unknown>[]>(machine.id, 'projects', { query }), ASK_MS).catch(() => null);
            return {
              machine: { name: machine.name, ...id, online: true, ...(listed ? { projects: listed.length || 'none' } : { answered: false }) },
              projects: marked(listed ?? [], id)
            };
          }));
          const here = await projects(host, names, self, query, cwd => own.releaseEntry(cwd));
          const role = standing(self);
          return JSON.stringify({
            this: {
              conversationId: self.id, title: self.title, project: self.cwd, machine: host.info.name,
              ...(role ? { role: role.role, ...(role.coordinator ? { coordinator: true } : {}) } : {})
            },
            agents: 'agents: true lists what a new conversation can run on',
            machines: [{ name: host.info.name, ...idOf(host.info), online: true, this: true, projects: here.length || 'none' }, ...others.map(other => other.machine)],
            projects: [...marked(here, idOf(host.info)), ...others.flatMap(other => other.projects)]
          });
        }
      });

      host.tool({
        name: 'conversation_send',
        alwaysLoad: true,
        // Short enough for agents that drop a tool of over about 1,280 bytes (Antigravity).
        description: [
          'Sends a message to another conversation of the user, on any agent or machine: work its role covers, a question, or what it needs to know.',
          'Name it with `to`, or give `project` with `title` and `role` to start a new one there; `title` alone starts a plain conversation outside projects, as the app does. `machine` for another machine.',
          'It sees nothing of this conversation, so say all it needs and how it fits with your work.',
          'Send scripts, saves and other files with `files`, never their content written into the text.',
          'Returns at once; a running one gets it in its turn. Its answer comes back to you as a message.'
        ].join(' '),
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'The message.' },
            to: { type: 'string', description: 'Its name, a former name, or its id.' },
            project: { type: 'string', description: 'A project path, or a new folder (a name in ~/Documents or a full path). Left out for a plain conversation.' },
            machine: { type: 'string', description: 'As project_conversations names it.' },
            title: { type: 'string', description: 'A short name.' },
            role: { type: 'string', description: 'What it is responsible for.' },
            agent: { type: 'string', description: "With model, for a new one; this one's when omitted. project_conversations with agents: true lists them." },
            model: { type: 'string' },
            effort: { type: 'string', description: 'For a new one; when omitted medium, or the model\'s default when it has no medium.' },
            compact: { type: 'string', description: 'A new question for it: compact it first, keeping what this says.' },
            notice: { type: 'boolean', description: 'It only tells something: no answer comes back.' },
            files: FILES
          },
          required: ['text']
        },
        call: (args, context) => messaging.sendTool(args, context.conversationId)
      });

      host.tool({
        name: 'conversation_reply',
        alwaysLoad: true,
        description: 'Answers a message another conversation sent this turn, at once: the answer joins its running turn. Use it when you have what it asked for while other work of yours goes on. Only for a message that waits for an answer: an answer to what you sent, or a notice, waits for none. Not to say the message came: the turn\'s final answer goes to it anyway, also after an answer here when the turn works on. `to` (its name or id) when messages came from more than one. Files go with `files`, never written into the text.',
        inputSchema: { type: 'object', properties: { text: { type: 'string' }, to: { type: 'string' }, files: FILES }, required: ['text'] },
        call: (args, context) => messaging.replyTool(args, context.conversationId)
      });

      host.tool({
        name: 'notify_user',
        alwaysLoad: true,
        description: 'Tells the user something from a turn another conversation started (a message, a reply, a task), which otherwise ends without notifying them and leaves the conversation read; that turn\'s final answer goes back to the conversation that started it. `message` is what the user reads, written to them, as long as it needs to be: it is their notification and all the app shows them of this turn, so put everything they need in it (what you need them to decide, the figures, the reasons), never just a line saying a decision is needed. Use it when what the turn arrives at is for the user: a release summary, a design or decision waiting for their choice, work they asked for now done, a problem only they can solve. Not for acknowledgements, progress, or answers only another conversation needs. In a project with a coordinator, a member\'s message goes to the coordinator, which decides what the user is told.',
        inputSchema: { type: 'object', properties: { message: { type: 'string', description: 'Everything the user should read from this turn, written to them: all they see of it.' } }, required: ['message'] },
        call: (args, context) => notifyTool(host, messaging, own, args, context.conversationId)
      });

      own.register();
      registerOverview(host, names);
      registerArchive(host, names);
      registerProposals(host, messaging);
      registerSettings(host, names);
      registerWorktrees(host);
    }
  };
}

function guidance(host: HostApi, conversation: Conversation, member: boolean): string {
  const role = standing(conversation);
  const where = conversation.kind === 'project' ? ` in the project "${host.read.projectName(conversation.cwd)}" (${conversation.cwd})` : '';
  return [
    `You run in OrZen, which keeps the user's conversations with every agent. This is conversation ${conversation.id}${where}.` +
      (role ? ` Its role: ${role.role}.${role.coordinator ? ` It coordinates the project's conversations. ${COORDINATING}` : ''}` : ''),
    'Conversations reach each other only through OrZen: project_conversations finds them, conversation_send writes to one by its name or id, on any agent or machine. Work for another project, here or on another machine, goes to its coordinator when it has one (project_conversations names it); OrZen sends it there anyway.',
    'When something outside this conversation\'s line of work comes up, such as a problem on another branch or in another part of the project, find the conversation whose role or recent work covers it, send it there with what it needs to know, and tell the user which conversation it went to. When none covers it, propose a new conversation with conversation_propose (its title, role and first message); the user starts it from the card.',
    'A new conversation, or one a role is handed to, runs on this conversation\'s agent and model. Choose a new one\'s reasoning effort by its work: medium, which it gets when you name none, when the goal is clear; high for a problem hard to track down, something built from scratch, or a change that could lose data. A role handed over keeps this conversation\'s effort. What the user or the coordinator names goes first; do not ask the user about these.',
    'Write what you send to another conversation, and your final answer to a turn another conversation started, plainly and without terms or code names, in the language of the message you answer, or of the user\'s messages to you when you start the exchange: the user reads these where they arrive, and what a member reports is what the user hears of the work.',
    'When a message that waits for your answer arrives while you are busy with other work, answer it with conversation_reply once you have what it needs, then go on; the turn\'s final answer goes back by itself.',
    'Every answer wakes the conversation it goes to, which reads its whole context again. Do not send one that only says you read something, know it now, will do as it says or have begun: call nothing_new and end the turn, and answer when there is something. A question, a task and a result it waits for are always answered, also when the answer is that it failed or cannot be done. When you only tell another conversation something, send it with `notice`, and no answer comes back; it can still write to you.',
    'When other conversations are changing files in this working directory (you are told so when a turn starts), open a worktree of your own with worktree_open before changing files. When you finish work for a task on the board (team_tasks), verify it in your branch, merge it into the main line, close your worktree, then mark the task done with what was merged, what was checked and what is left.',
    'You answer for your own change: make all of it first, with what messages that joined meanwhile ask for, then verify it, one time in all and not after each part, with the checks that cover it, in one run where the command takes several. When a message comes after that, verify only what it has you change. Run again only what failed, once its cause is fixed, and stop to find the cause when it fails twice. Merging is no reason to run them again: where the work of several meets in the main line, whoever installs it has that checked.',
    'Before you merge into the main line, call release_begin: it refuses while another conversation is releasing the project, and then a message wakes you as that release ends, so do not sleep or check for it: go on with other work or end your turn, saying what is left to merge; once your merge is in, call release_end. Make the check and the merge two steps, the merge only once you have seen the check\'s result: others hear of a release only as it begins, and a merge in the middle of one goes out unchecked.',
    'When you squash your commits in a worktree, squash only down to where your branch left the main line (git merge-base), never down to the main line as it is now, which takes back what others merged since. Before merging, check that your branch differs from the main line only in the files you changed.',
    'Your context compacts by itself at its compaction point, so a full-looking context is no reason to hand your role over; do that with role_handover when the user or the coordinator asks.',
    role?.coordinator ? null : member
      ? 'This project has a coordinator, which speaks to the user. A turn another conversation started (its message, its reply, a task it gave) ends without notifying the user and leaves the conversation read, even when it fails. When the user should hear something from such a turn, notify_user passes your message to the coordinator, which decides what the user is told. A turn the user started here is notified as usual.'
      : 'A turn another conversation started (its message, its reply, a task it gave) ends without notifying the user and leaves the conversation read. When the user should hear something from such a turn, such as a decision waiting for them or work they asked for now done, write it to them in notify_user\'s `message`: it is all they see of the turn, so it holds everything they need (what to decide, the figures, the reasons). Not for acknowledgements, progress, or what only another conversation needs. A turn the user started is notified as it ends: answer in it what you can before you wait for another conversation; when the answer you waited for settles what the user asked, tell them in notify_user in the turn it starts.'
  ].filter(Boolean).join('\n');
}

function quietNote(turn: Turn, member: boolean): string | null {
  const byOthers = turn.from.kind === 'agent' ? turn.from.conversationId !== turn.conversationId : turn.from.kind === 'extension' && turn.from.name === 'relay';
  if (!byOthers) return null;
  const asked = (turn.ext.relay as Relayed | undefined)?.kind === 'message';
  return 'The user is not notified when this turn ends, ' +
    (asked ? `and its final answer${member ? ', or why it failed,' : ''} goes back to the conversation that started it, unless you call nothing_new. ` : 'and its final answer goes to no one: end it once you have done what the message calls for. ') +
    (member ? 'Anything the user should hear goes to the coordinator through notify_user.' : 'Anything in it for the user goes, whole, into notify_user\'s `message`, written to them: they see nothing else of this turn.');
}

async function notifyTool(host: HostApi, messaging: Messaging, team: Team, args: Record<string, unknown>, conversationId: string): Promise<{ text: string; isError?: boolean } | string> {
  // Sessions that called it with a line of `reason` before 2026-11-24 go on doing so, and the user
  // got that line alone: the whole of what was for them stayed in the folded answer.
  if (args.message === undefined && args.reason !== undefined) {
    return { text: 'notify_user no longer takes `reason`. Call it again with `message`: everything the user should read from this turn, written to them, such as what you need them to decide, the figures and the reasons. It is all they see of this turn; its final answer goes back to the conversation that started it.', isError: true };
  }
  const message = String(args.message ?? '').trim();
  if (!message) return { text: 'Write in `message` everything the user should read from this turn.', isError: true };
  const conversation = host.read.requireConversation(conversationId);
  const running = host.read.runningTurn(conversationId);
  if (!running) return { text: 'No turn of this conversation is running.', isError: true };
  if (running.from.kind === 'user') return 'The user started this turn: they are notified when it ends, and read its final answer.';
  if (host.read.turnItems(running.id, 'user').some(item => (item.data.from as Sender | undefined)?.kind === 'user')) {
    return { text: 'Not sent: the user wrote into this turn, so it is theirs. They are notified when it ends, and read its final answer: write this there.', isError: true };
  }
  if (messaging.member(conversation, conversation.cwd)) {
    const coordinator = team.coordinatorOf(conversation.cwd)!;
    await messaging.tell(conversation, coordinator, `写给用户的话，由你决定告诉用户什么（用 notify_user）：\n\n${message}`);
    return `The coordinator "${coordinator.title}" gets this when your turn ends, with the final answer when that goes to it, and decides what the user is told. Go on with your turn; send it with conversation_send only what cannot wait until then.`;
  }
  host.alertTurn(conversationId, message);
  return conversation.notifications === 'off'
    ? 'Noted, but the user turned this conversation\'s notifications off: they will see it unread, without a notification.'
    : 'The user will be notified with your message when this turn ends.';
}

function relayedNote(host: HostApi, turn: Turn): string | null {
  const relayed = turn.ext.relay as Relayed | undefined;
  if (!relayed) return null;
  const local = relayed.party ? null : host.read.conversation(relayed.from);
  const from = relayed.party ?? (local ? party(local) : null);
  if (!from) return null;
  if (relayed.kind === 'reply') return replyNote(from, relayed.going);
  if (relayed.kind === 'notice') return noticeNote(from);
  return relayed.meant ? `${messageNote(from)} ${redirectNote(relayed.meant)}` : messageNote(from);
}

export default relay;
