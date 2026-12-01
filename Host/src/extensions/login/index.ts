import { platform } from 'node:os';
import type { AgentLogin, AgentStatus, LoginFlow } from '../../contracts/agents.ts';
import type { Extension, HostApi } from '../../contracts/extensions.ts';
import { errorText, HostError } from '../../contracts/errors.ts';

const FIRST_CHECK_MS = 60_000;
const CHECK_EVERY_MS = 6 * 60 * 60_000;
/// How long before a sign-in ends the user is told, and how long “later” puts it off.
const WARN_BEFORE_MS = 3 * 24 * 60 * 60_000;
const LATER_MS = 24 * 60 * 60_000;
const CANCEL = '取消';
const HERE = platform() === 'darwin' ? '这台 Mac 上' : '这台主机上';
const DATE = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

/// Sign-ins that run out, as Claude Code's claude.ai one does some 30 days after it is made. Three
/// days before, and once it has ended, the machine's own request says so (shown over whatever
/// composer the user is at, written into no conversation, the user's choice of 2026-11-18), which
/// reaches the phone, and signs in again from there: a page that finishes by itself on this machine,
/// or one whose code is pasted back from another device. Done, it goes, and the user is told by a
/// notice. `login.start({agent})` does the same from the apps' settings and returns the pages.
export function login({ firstCheckMs = FIRST_CHECK_MS }: { firstCheckMs?: number } = {}): Extension {
  let reminders: Reminders | null = null;
  return {
    name: 'login',
    setup(host) {
      reminders = new Reminders(host);
      const own = reminders;
      host.method('start', params => {
        if (typeof params.agent !== 'string') throw new HostError('invalid', '缺少参数 agent');
        return own.start(params.agent);
      });
      own.schedule(firstCheckMs);
    },
    async stop() {
      reminders?.stop();
    }
  };
}

class Reminders {
  #host: HostApi;
  #timer: NodeJS.Timeout | null = null;
  /// Each agent's card, taken back when another takes its place or the sign-in is made.
  #shown = new Map<string, AbortController>();
  #flows = new Map<string, LoginFlow>();
  #stopped = false;

  constructor(host: HostApi) {
    this.#host = host;
  }

  schedule(delay: number): void {
    this.#timer = setTimeout(() => void this.#check().finally(() => this.schedule(CHECK_EVERY_MS)), delay);
    this.#timer.unref();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    for (const shown of this.#shown.values()) shown.abort();
    for (const flow of this.#flows.values()) flow.cancel();
  }

  async start(agentId: string): Promise<{ url: string; localUrl: string | null }> {
    const agent = (await this.#host.agents()).find(entry => entry.id === agentId);
    if (!agent) throw new HostError('not_found', `没有 ${agentId}`);
    const flow = await this.#begin(agentId);
    void this.#finish(agent, flow);
    return { url: flow.url, localUrl: flow.localUrl };
  }

  async #check(): Promise<void> {
    try {
      for (const agent of await this.#host.agents()) {
        if (this.#shown.has(agent.id) || this.#flows.has(agent.id)) continue;
        const login = await this.#host.login(agent.id).catch(() => null);
        if (!login || !due(login)) continue;
        const later = this.#host.state.get<number>(`later:${agent.id}`);
        if (later && later > Date.now()) continue;
        void this.#remind(agent, login);
      }
    } catch (error) {
      this.#host.log('check.failed', { error: errorText(error) });
    }
  }

  async #remind(agent: AgentStatus, login: AgentLogin): Promise<void> {
    const taken = this.#take(agent.id);
    try {
      const answer = await this.#host.ask(null, {
        title: ending(agent.name, login),
        ...(login.expiresAt ? { body: `到期时间：${DATE.format(new Date(login.expiresAt))}。重新登录后可以再用约一个月。` } : {}),
        choices: [{ id: 'login', label: '重新登录', style: 'primary' }, { id: 'later', label: '明天再提醒' }]
      }, { signal: taken.signal });
      if (!answer || !('choice' in answer)) return;
      if (answer.choice === 'later') this.#host.state.set(`later:${agent.id}`, Date.now() + LATER_MS);
      else await this.#finish(agent, await this.#begin(agent.id));
    } catch (error) {
      this.#host.log('remind.failed', { agent: agent.id, error: errorText(error) });
    } finally {
      if (this.#shown.get(agent.id) === taken) this.#shown.delete(agent.id);
    }
  }

  async #begin(agentId: string): Promise<LoginFlow> {
    // Out of the way before it ends, so it knows another took its place and says nothing.
    const replaced = this.#flows.get(agentId);
    this.#flows.delete(agentId);
    replaced?.cancel();
    const flow = await this.#host.startLogin(agentId);
    this.#flows.set(agentId, flow);
    return flow;
  }

  /// Asks for the code until the sign-in is made, here or on another device, or the user cancels.
  async #finish(agent: AgentStatus, flow: LoginFlow): Promise<void> {
    const taken = this.#take(agent.id);
    let ended = false;
    flow.done.finally(() => { ended = true; }).catch(() => undefined);
    let note = '';
    try {
      for (;;) {
        const asked = this.#host.ask(null, {
          questions: [{ id: 'code', header: '登录', question: note + steps(agent.name, flow), options: [{ label: CANCEL, description: '' }], multiSelect: false, placeholder: '贴授权码' }]
        }, { signal: taken.signal });
        const outcome = await Promise.race([flow.done.then(() => 'done' as const), asked]);
        if (outcome === 'done') break;
        const said = outcome && 'answers' in outcome ? outcome.answers.code?.[0]?.trim() : undefined;
        if (!said || said === CANCEL) {
          flow.cancel();
          return;
        }
        try {
          await flow.answer(said);
          break;
        } catch (error) {
          if (ended) throw error;
          note = `${errorText(error)}。\n\n`;
        }
      }
      this.#host.state.set(`later:${agent.id}`, null);
      const login = await this.#host.login(agent.id).catch(() => null);
      this.#host.notify({ title: `已重新登录 ${agent.name}`, ...(login?.expiresAt ? { body: `下次到期：${DATE.format(new Date(login.expiresAt))}` } : {}) });
    } catch (error) {
      // Not when another sign-in took its place, or the Host stops.
      if (!this.#stopped && this.#flows.get(agent.id) === flow) this.#host.notify({ title: `${agent.name} 没有登录成功`, body: errorText(error), level: 'error' });
    } finally {
      taken.abort();
      if (this.#shown.get(agent.id) === taken) this.#shown.delete(agent.id);
      if (this.#flows.get(agent.id) === flow) this.#flows.delete(agent.id);
    }
  }

  /// The agent's card from now on; the one it had goes.
  #take(agentId: string): AbortController {
    this.#shown.get(agentId)?.abort();
    const taken = new AbortController();
    this.#shown.set(agentId, taken);
    return taken;
  }
}

function due(login: AgentLogin): boolean {
  if (!login.signedIn) return true;
  return login.expiresAt !== null && Date.parse(login.expiresAt) - Date.now() <= WARN_BEFORE_MS;
}

function ending(name: string, login: AgentLogin): string {
  if (!login.signedIn) return `${name} 没有登录`;
  const left = Date.parse(login.expiresAt ?? '') - Date.now();
  if (left <= 0) return `${name} 的登录已经过期`;
  const days = Math.floor(left / (24 * 60 * 60_000));
  return days < 1 ? `${name} 的登录今天到期` : `${name} 的登录 ${days} 天后到期`;
}

/// Its first line says what it is about, which is what stays of the card once it is done.
function steps(name: string, flow: LoginFlow): string {
  const here = flow.localUrl ? `在${HERE}：[打开登录页](${flow.localUrl})，在浏览器里点同意，会自动完成。\n\n` : '';
  return `重新登录 ${name}，任选一种：\n\n${here}在手机或其他设备上：[打开登录页](${flow.url})，同意后复制页面上的授权码，贴回这里。`;
}

export default login;
