import type { BranchInput, BranchResult, OpenSessionOptions } from '../../contracts/agents.ts';
import { stopProcess } from '../../contracts/line-process.ts';
import { withTimeout } from '../process.ts';
import { connectAgent, forConversation, type AcpAgentConfig, type AcpConnection, type ClientHandlers } from './session.ts';

const FORK_TIMEOUT_MS = 60_000;
const KEPT_MS = 30_000;
/// "Invalid params": what agy 1.5.29 answers for a message it cannot cut after.
const INVALID_PARAMS = -32602;

export type HeldConnection = AcpConnection & { client: ClientHandlers };

/// Branches of an agent's sessions, by the protocol's `session/fork` and the agent's own way to say
/// after which message (`AcpFlavor.forkAfter`). The process that made one goes on as the session
/// the conversation opens on it: the first session of a process takes agy 1.5 seconds, the next
/// ones 20 milliseconds (1.5.29, 2026-12-14).
export class AcpBranches {
  #config: AcpAgentConfig;
  #options: Parameters<typeof connectAgent>[2];
  #ending = new Map<string, Promise<void>>();
  #kept = new Map<string, { nativeId: string; cwd: string; connection: HeldConnection; timer: NodeJS.Timeout }>();

  constructor(config: AcpAgentConfig, options: Parameters<typeof connectAgent>[2]) {
    this.#config = config;
    this.#options = options;
  }

  async branch({ nativeId, conversationId, cwd, turns, keep }: BranchInput): Promise<BranchResult> {
    const client: ClientHandlers = {
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      sessionUpdate: async () => undefined
    };
    const connected = await connectAgent(forConversation(this.#config, conversationId), cwd, this.#options, () => ({
      requestPermission: params => client.requestPermission(params),
      sessionUpdate: params => client.sessionUpdate(params)
    }));
    try {
      if (!connected.initialized.agentCapabilities?.sessionCapabilities?.fork) throw new Error(`这一版的 ${this.#config.name} 不能分支会话`);
      for (let kept = keep; kept > 0; kept -= 1) {
        const anchor = turns[kept - 1]?.nativeTurnId;
        if (!anchor && kept !== turns.length) continue;
        const forked = await withTimeout(connected.connection.unstable_forkSession({
          sessionId: nativeId, cwd, mcpServers: [], ...(anchor ? { _meta: this.#config.flavor!.forkAfter!(anchor) } : {})
        }), FORK_TIMEOUT_MS, `${this.#config.name} 没有响应`).catch((error: { code?: unknown }) => {
          if (error.code === INVALID_PARAMS) return null;
          throw error;
        });
        if (!forked) continue;
        this.#drop(conversationId);
        const timer = setTimeout(() => this.#drop(conversationId), KEPT_MS).unref();
        this.#kept.set(conversationId, { nativeId: forked.sessionId, cwd, connection: { ...connected, client }, timer });
        return { nativeId: forked.sessionId, kept };
      }
      throw new Error('这个会话没有可以分支的位置');
    } catch (error) {
      void stopProcess(connected.child, { terminate: true, graceMs: 3_000 });
      throw error;
    }
  }

  take({ conversationId, nativeId, cwd, compactAt }: OpenSessionOptions): HeldConnection | null {
    const kept = this.#kept.get(conversationId);
    if (!kept) return null;
    // The held process was started without the compaction threshold env var; start fresh when one is needed.
    const needsCompactEnv = Boolean(compactAt && compactAt > 0 && this.#config.flavor?.compactAt);
    if (needsCompactEnv || kept.nativeId !== nativeId || kept.cwd !== cwd || kept.connection.exit.gone) {
      this.#drop(conversationId);
      return null;
    }
    clearTimeout(kept.timer);
    this.#kept.delete(conversationId);
    return kept.connection;
  }

  /// Ends the process kept with that branch, and waits for one already told to end, so nothing
  /// works on it any more.
  async release(nativeId: string): Promise<void> {
    for (const [id, kept] of [...this.#kept]) if (kept.nativeId === nativeId) this.#drop(id);
    await this.#ending.get(nativeId);
  }

  stop(): void {
    for (const id of [...this.#kept.keys()]) this.#drop(id);
  }

  #drop(conversationId: string): void {
    const kept = this.#kept.get(conversationId);
    if (!kept) return;
    clearTimeout(kept.timer);
    this.#kept.delete(conversationId);
    const ending = stopProcess(kept.connection.child, { terminate: true, graceMs: 3_000 }).finally(() => {
      if (this.#ending.get(kept.nativeId) === ending) this.#ending.delete(kept.nativeId);
    });
    this.#ending.set(kept.nativeId, ending);
  }
}
