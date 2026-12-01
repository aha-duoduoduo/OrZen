// OrZen 的翻译插件：Host 的本地扩展，放进 Host 数据目录的 extensions/translate/ 即可加载，
// 不改 Host 本身。App 看到 Host 有 `translate.text` 才显示翻译按钮。长内容由 App 按段拆开，
// 几段一组用 `translate.batch` 同时发出（做法参考 Read Frog：一组最多 4 段、约 1000 字，段之间
// 用单独一行的 %% 分开，拿回来的段数不对就逐段重翻）。
//
// 用用户在 Mac 设置里填的 OpenAI 兼容接口翻译：Chat Completions（POST <地址>/chat/completions）
// 或 Responses（POST <地址>/responses）。思考强度默认关闭（翻译不需要思考，关了快很多）；接口不认
// 这个参数时设成“不指定”，请求里就不带。只发要翻译的文字，不带对话的其他内容。同样的文字只翻译
// 一次：结果按内容存在扩展的状态里，随对话删除；同时进行的同一段文字共用一次请求。
//
// 放在数据目录的扩展不引用 Host 的代码，下面只写出用到的那部分接口。

import { createHash } from 'node:crypto';

interface Host {
  method(name: string, handler: (params: Record<string, unknown>) => unknown): void;
  settings(): Record<string, unknown>;
  state: { get<T>(key: string, owner?: string): T | null; set(key: string, value: unknown, owner?: string): void };
  log(event: string, details?: Record<string, unknown>): void;
}

/// What the App gets back for a failure it can tell apart, as the Host's own errors are.
class PluginError extends Error {
  readonly code: 'invalid' | 'unsupported';
  constructor(code: 'invalid' | 'unsupported', message: string) {
    super(message);
    this.code = code;
  }
}

const INSTRUCTIONS = `把用户发来的内容翻译成简体中文。
- 保持 Markdown 的结构：标题、列表、引用、表格、代码块的位置都不变。
- 代码块、行内代码、命令、文件路径、链接地址、变量名与专有名词保持原样。
- 只输出译文，不加说明，不加引号。已经是中文的部分照抄。`;

/// Several paragraphs in one request: kept apart by a line of their own, in order.
const SEPARATOR = '\n\n%%\n\n';
const BATCH = `
- 输入由几段组成，段与段之间是单独一行的 %%。逐段翻译，段数和顺序不变，译文的段之间同样用单独一行的 %% 分开。`;

const TIMEOUT = 60_000;

export default {
  name: 'translate',
  description: '用你指定的模型，把英文的回答和思考翻译成中文',
  settings: [
    { key: 'format', label: '接口格式', type: 'choice', default: 'chat',
      choices: [{ value: 'chat', label: 'Chat Completions' }, { value: 'responses', label: 'Responses' }] },
    { key: 'baseUrl', label: '接口地址', type: 'text', default: '', description: '例如 https://api.openai.com/v1' },
    { key: 'apiKey', label: '密钥', type: 'secret' },
    { key: 'model', label: '模型', type: 'text', default: '' },
    // Translating needs no thinking: off, the same sentence came back in 1.3 s instead of 2, a
    // seventh of the words. "Low" and "minimal" thought more than not saying at all.
    { key: 'effort', label: '思考强度', type: 'choice', default: 'none', description: '接口不认这项时选“不指定”',
      choices: [{ value: 'none', label: '关闭' }, { value: 'low', label: '低' }, { value: 'medium', label: '中' },
        { value: 'high', label: '高' }, { value: 'auto', label: '不指定' }] }
  ],
  setup(host: Host) {
    const running = new Map<string, Promise<string>>();
    const keyOf = (text: string) => 'zh:' + createHash('sha256').update(text).digest('hex');
    /// One text, the copy kept, or the same text on its way, or asked for now.
    const one = (text: string, owner: string | undefined): Promise<string> => {
      const key = keyOf(text);
      const kept = host.state.get<string>(key, owner);
      if (kept) return Promise.resolve(kept);
      let pending = running.get(key);
      if (!pending) {
        pending = translate(host.settings(), text).finally(() => running.delete(key));
        running.set(key, pending);
      }
      return pending.then(translated => { host.state.set(key, translated, owner); return translated; });
    };
    // `text`: the words to put into Chinese. `conversationId`: what the copy kept is part of, to
    // go when it is deleted.
    host.method('text', async params => {
      const text = typeof params.text === 'string' ? params.text : '';
      if (!text.trim()) throw new PluginError('invalid', '没有要翻译的文字');
      const owner = typeof params.conversationId === 'string' ? params.conversationId : undefined;
      return { text: await one(text, owner) };
    });
    // `texts`: paragraphs, in Chinese in one request and in the same order; those kept are not
    // asked again. A reply with another number of paragraphs is put right paragraph by paragraph.
    host.method('batch', async params => {
      const texts = Array.isArray(params.texts) ? params.texts.map(text => typeof text === 'string' ? text : '') : [];
      if (!texts.some(text => text.trim())) throw new PluginError('invalid', '没有要翻译的文字');
      const owner = typeof params.conversationId === 'string' ? params.conversationId : undefined;
      const results = texts.map(text => text.trim() ? host.state.get<string>(keyOf(text), owner) : text);
      const missing = results.flatMap((result, index) => result === null ? [index] : []);
      let parts: string[] | null = null;
      if (missing.length > 1) {
        const reply = await translate(host.settings(), missing.map(index => texts[index]).join(SEPARATOR), BATCH);
        const split = reply.split(/\n[ \t]*%%[ \t]*\n/).map(part => part.trim());
        if (split.length === missing.length && split.every(Boolean)) parts = split;
      }
      parts ??= await Promise.all(missing.map(index => one(texts[index], owner)));
      missing.forEach((index, at) => {
        results[index] = parts![at];
        host.state.set(keyOf(texts[index]), parts![at], owner);
      });
      return { texts: results };
    });
  }
};

async function translate(settings: Record<string, unknown>, text: string, extra = ''): Promise<string> {
  const base = String(settings.baseUrl ?? '').trim().replace(/\/+$/, '');
  const model = String(settings.model ?? '').trim();
  const key = String(settings.apiKey ?? '').trim();
  if (!base || !model) throw new PluginError('unsupported', '翻译插件还没有设置接口地址和模型');
  const responses = settings.format === 'responses';
  // A full address is taken as it is.
  const url = /\/(chat\/completions|responses)$/.test(base) ? base : base + (responses ? '/responses' : '/chat/completions');
  // How hard the model thinks, in each format's own field; left out when not to be said.
  const effort = String(settings.effort ?? 'none');
  const thinking = effort === 'auto' ? {} : responses ? { reasoning: { effort } } : { reasoning_effort: effort };
  const body = responses
    ? { model, instructions: INSTRUCTIONS + extra, input: text, ...thinking }
    : { model, messages: [{ role: 'system', content: INSTRUCTIONS + extra }, { role: 'user', content: text }], ...thinking };
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT)
    });
  } catch (error) {
    throw new PluginError('invalid', `连不上翻译接口：${error instanceof Error ? error.message : String(error)}`);
  }
  const raw = await response.text();
  if (!response.ok) throw new PluginError('invalid', `翻译接口返回 ${response.status}：${raw.slice(0, 300)}`);
  let data: any;
  try { data = JSON.parse(raw); } catch { throw new PluginError('invalid', '翻译接口返回的不是 JSON'); }
  const result = responses ? outputText(data) : data?.choices?.[0]?.message?.content;
  if (typeof result !== 'string' || !result.trim()) throw new PluginError('invalid', '翻译接口没有返回译文');
  return result.trim();
}

/// The Responses API's text: `output_text` when the server adds it, else the message's parts.
function outputText(data: any): string | undefined {
  if (typeof data?.output_text === 'string') return data.output_text;
  const parts = (data?.output ?? []).flatMap((entry: any) => entry?.type === 'message' ? entry.content ?? [] : []);
  const texts = parts.filter((part: any) => typeof part?.text === 'string').map((part: any) => part.text);
  return texts.length ? texts.join('') : undefined;
}
