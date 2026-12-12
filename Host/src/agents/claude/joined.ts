import { randomUUID } from 'node:crypto';
import type { HookInput, HookJSONOutput, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ItemKind } from '../../contracts/records.ts';

// Messages that join the running turn. Sent with priority "now", Claude Code ends what it is doing
// for them: text being written is cut off, and tool calls that run or wait their turn are dropped,
// told to the model as "The user doesn't want to take this action right now. STOP what you are doing"
// (2026-12-12: 87 calls, 24 of them so told). With "next" it takes them once the calls of the
// message being written have all ended, so that is how they go while there is a call
// (2.1.337 to 2.1.345 alike).

/// A command that has run this long while a message waits goes on in the background; a shorter one
/// is about to end.
export const COMMAND_BACKGROUND_MS = 10_000;
/// How long a message waits for calls that cannot go to the background, such as another server's
/// tools: as long as a command on another machine runs when Claude gives it no time of its own.
export const CALL_WAIT_MS = 120_000;
const CHECK_MS = 1_000;

/// Put before the output of a command that went to the background for a message, in place of
/// Claude Code's "manually backgrounded by user". Said beside the result instead
/// (`additionalContext`), it had Claude take the message that follows for a part of the tool's
/// output and leave it unanswered (Haiku, 5 times of 8).
const MOVED = '[OrZen moved this command to the background, where it keeps running, so that a message waiting for you need not wait for it to end.]';
const CUT = `[OrZen note: this message waited ${CALL_WAIT_MS / 60_000} minutes for the tool calls just before it, so OrZen cut them short to let it reach you. The user did not refuse them, whatever their results say: a call reported as interrupted had begun and may have done its work or part of it, and a call reported as not wanted never ran. Once you have read the message, check what was done and make the calls that are still needed again.]`;
const WITHDRAWN = '[OrZen: not refused, and not answered. A new message arrived while this waited for the user, so the wait was ended to let the message reach you; nothing was run. Read the message first, then ask or call again if it is still needed.]';

/// A tool call of the main thread without its result yet, and since when.
export interface OpenCall {
  kind: ItemKind;
  since: number;
}

interface Joined {
  message: SDKUserMessage;
  /// When it was sent to Claude Code.
  since: number;
  byUser: boolean;
  /// Kept here while Claude Code compacts.
  held: boolean;
}

interface Claude {
  push(message: SDKUserMessage): void;
  background(toolUseId: string): Promise<boolean>;
  cancel(messageId: string): Promise<boolean>;
  /// Whether Claude has a message, for the Host's record.
  read(messageId: string, read: boolean): void;
}

export class JoinedMessages {
  #claude: Claude;
  #calls: ReadonlyMap<string, OpenCall>;
  /// Those Claude Code has not begun on, by ID.
  #waiting = new Map<string, Joined>();
  /// What ends each wait for the user's answer, with what Claude is told.
  #requests = new Map<string, (told: string) => void>();
  #moved = new Set<string>();
  /// Every message sent here and not begun on, the Host's ID by the ID it went under, also once its
  /// turn is over: Claude Code may yet take it.
  #unread = new Map<string, string>();
  #timer: NodeJS.Timeout | undefined;

  constructor(calls: ReadonlyMap<string, OpenCall>, claude: Claude) {
    this.#calls = calls;
    this.#claude = claude;
  }

  get size(): number { return this.#waiting.size; }

  /// `hold`: Claude Code compacts, which "now" aborts, and it would start over (2026-11-27: 4 of 25
  /// since 11-21, up to 880,000 tokens read again). They go in once it is done.
  add(message: SDKUserMessage, byUser: boolean, hold: boolean): void {
    const joined = { message: byUser ? { ...message, origin: { kind: 'human' as const } } : message, since: Date.now(), byUser, held: hold };
    this.#waiting.set(message.uuid!, joined);
    this.#unread.set(message.uuid!, message.uuid!);
    this.#claude.read(message.uuid!, false);
    if (!hold) this.#give(joined);
  }

  /// Claude Code has begun on it, or, without `begun`, dropped it.
  taken(messageId: string, begun: boolean): void {
    this.#waiting.delete(messageId);
    const told = this.#unread.get(messageId);
    if (!begun || !told) return;
    this.#unread.delete(messageId);
    this.#claude.read(told, true);
  }

  /// The compaction within the turn is done, and the turn goes on from it.
  release(): void {
    for (const joined of this.#held()) this.#give(joined);
  }

  /// Those held go in as what Claude Code takes next, when nothing runs.
  follow(): void {
    for (const joined of this.#held()) this.#claude.push(joined.message);
  }

  /// Another turn, or none: nothing waits any more.
  clear(): void {
    this.#waiting.clear();
    this.#moved.clear();
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /// The turn is stopped. Those Claude Code has not begun on would stay in its queue and run by
  /// themselves; the Host has them as not read, and gives them along with the next message.
  async stop(): Promise<void> {
    const waiting = [...this.#waiting];
    this.clear();
    await Promise.all(waiting.map(([id, joined]) => joined.held || this.#claude.cancel(id).catch(() => false)));
  }

  /// Claude waits for the user, until `settled`.
  asks(requestId: string, withdraw: (told: string) => void): void {
    this.#requests.set(requestId, withdraw);
    this.#check();
  }

  settled(requestId: string): void {
    this.#requests.delete(requestId);
  }

  /// The PostToolUse hook: says why a command went to the background. Claude Code has the hook's
  /// output in the tool's own shape, its text made from that.
  movedOutput(input: HookInput): HookJSONOutput {
    if (input.hook_event_name !== 'PostToolUse' || !this.#moved.delete(input.tool_use_id)) return {};
    const response = input.tool_response as { backgroundTaskId?: string; stdout?: string } | null;
    if (!response?.backgroundTaskId) return {};
    const stdout = [MOVED, response.stdout].filter(Boolean).join('\n');
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { ...response, backgroundedByUser: false, stdout } } };
  }

  #held(): Joined[] {
    const held = [...this.#waiting.values()].filter(joined => joined.held);
    for (const joined of held) joined.held = false;
    return held;
  }

  /// Sent before anything is moved, as Claude Code takes it when the last call's result comes.
  #give(joined: Joined): void {
    joined.since = Date.now();
    this.#claude.push({ ...joined.message, priority: this.#calls.size ? 'next' : 'now' });
    this.#check();
  }

  /// What the messages wait for is moved out of their way, as Ctrl+B in Claude Code's terminal does,
  /// or ended: looked at again each second, as calls that waited their turn begin.
  #check = (): void => {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const given = [...this.#waiting.values()].filter(joined => !joined.held);
    if (!given.length) return;
    const now = Date.now();
    for (const [id, call] of this.#calls) {
      if (this.#moved.has(id)) continue;
      if (call.kind === 'subagent' || (call.kind === 'command' && now - call.since >= COMMAND_BACKGROUND_MS)) this.#move(id, call);
    }
    const late = now - Math.min(...given.map(joined => joined.since)) >= CALL_WAIT_MS;
    // The user writing is not going to answer first; another conversation's message gives them time to.
    const asking = late || given.some(joined => joined.byUser) ? [...this.#requests.values()] : [];
    this.#requests = asking.length ? new Map() : this.#requests;
    for (const withdraw of asking) withdraw(WITHDRAWN);
    if (late && !asking.length && this.#calls.size) void this.#cut(given);
    this.#timer = setTimeout(this.#check, CHECK_MS).unref();
  };

  /// One that has not begun, or whose tool cannot, stays, and is tried again later.
  #move(id: string, call: OpenCall): void {
    this.#moved.add(id);
    void this.#claude.background(id).catch(() => false).then(moved => {
      if (moved) return;
      this.#moved.delete(id);
      call.since = Date.now();
    });
  }

  /// Ends the calls the messages wait for, and says so with the first message. Claude Code passes
  /// over a message whose ID it has had, though it never began on it, so they go under new ones.
  async #cut(given: Joined[]): Promise<void> {
    let first = true;
    for (const joined of given) {
      const before = joined.message.uuid!;
      const again = { ...joined, since: Date.now(), message: { ...joined.message, uuid: randomUUID() } };
      this.#waiting.set(again.message.uuid, again);
      this.#waiting.delete(before);
      if (!await this.#claude.cancel(before).catch(() => false)) {
        this.#waiting.delete(again.message.uuid);
        continue;
      }
      const told = this.#unread.get(before);
      this.#unread.delete(before);
      if (told) this.#unread.set(again.message.uuid, told);
      // Stopped meanwhile.
      if (!this.#waiting.has(again.message.uuid)) continue;
      this.#claude.push(first ? { ...withBlocks(again.message, [text(CUT)]), priority: 'now' } : { ...again.message, priority: 'next' });
      first = false;
    }
  }
}

const text = (value: string) => ({ type: 'text' as const, text: value });

function blocks(message: SDKUserMessage) {
  const { content } = message.message;
  return typeof content === 'string' ? [text(content)] : content;
}

function withBlocks(message: SDKUserMessage, before: ReturnType<typeof blocks>): SDKUserMessage {
  return { ...message, message: { ...message.message, content: [...before, ...blocks(message)] } };
}
