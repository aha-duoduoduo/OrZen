import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import type { HostApi } from '../../contracts/extensions.ts';
import { HostError } from '../../contracts/errors.ts';
import { OWN_ICON, projectIcons, type IconCandidate } from './icons.ts';
import { keepIcon, OWN_MARK, readIcon } from './own-icon.ts';
import { inside } from './paths.ts';

const ICONS_KEPT_MS = 10 * 60_000;
/// How long an app has to say how it draws a picture.
const CHECK_MS = 10_000;

/// What an app said of a picture: the mark it drew (a PNG), or why it draws none.
type Verdict = { drawn: true; mark: Buffer | null } | { drawn: false; reason: string };

/// A project's own mark: the pictures that may be it (`files.icon`), and the one an agent sets
/// (`set_project_icon`). Making one is the project-icon skill's (`Host/skills/project-icon`).
export function iconMethods(host: HostApi, reachable: () => Promise<string[]>, root: string, checkMs = CHECK_MS): void {
  const icons = new Map<string, { at: number; candidates: IconCandidate[] }>();
  const checks = new Map<string, (verdict: Verdict) => void>();

  /// The apps draw the marks, so one of them says how this picture draws: the first to answer;
  /// null when none does in time.
  const check = (svg: string) => new Promise<Verdict | null>(resolve => {
    const id = randomUUID();
    const timer = setTimeout(() => { checks.delete(id); resolve(null); }, checkMs);
    checks.set(id, verdict => { clearTimeout(timer); checks.delete(id); resolve(verdict); });
    host.push({ all: true }, 'checkIcon', { id, svg: Buffer.from(svg).toString('base64') });
  });

  /// An app's answer to `checkIcon`: `drawn`, with the mark as a base64 PNG, or the reason it is not.
  host.method('iconChecked', params => {
    const answer = checks.get(String(params.id ?? ''));
    if (!answer) return null;
    answer(params.drawn === true
      ? { drawn: true, mark: typeof params.mask === 'string' ? Buffer.from(params.mask, 'base64') : null }
      : { drawn: false, reason: String(params.reason ?? 'it makes no clear mark') });
    return null;
  });

  /// The pictures in a project folder that may be its own mark, best first, for the apps to
  /// draw in one color (`icons.ts`); read with `files.read`. `name`: the one the apps gave
  /// the project, when it has another than its folder's. Kept 10 minutes.
  host.method('icon', async params => {
    if (typeof params.cwd !== 'string' || !params.cwd) throw new HostError('invalid', '缺少参数 cwd');
    const name = typeof params.name === 'string' ? params.name.trim() : '';
    const folders = await reachable();
    const path = await inside(folders, params.cwd);
    const key = `${path}\n${name}`;
    const kept = icons.get(key);
    if (kept && Date.now() - kept.at < ICONS_KEPT_MS) return { candidates: kept.candidates };
    const candidates = await projectIcons(path, folders[0] ?? root, name || undefined);
    const now = Date.now();
    // What is past its time goes as something new comes, so every project ever asked for does not stay.
    for (const [asked, entry] of icons) if (now - entry.at >= ICONS_KEPT_MS) icons.delete(asked);
    icons.set(key, { at: now, candidates });
    return { candidates };
  });

  host.tool({
    name: 'set_project_icon',
    description: [
      "Makes an SVG file the icon OrZen shows for this conversation's project, on every device, in place of the one it shows now.",
      'To make a project an icon, use the project-icon skill, which ends here.',
      'Call it only with the file the user chose. An OrZen app draws it first, as it draws icons: when it cannot, nothing is set and you are told why, to ask the user whether to change it;',
      'when it can, you are told where its drawing is, to look at. It leaves the file itself and the project\'s other pictures as they are.'
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: "The SVG file: a full path, or relative to the project's folder." } },
      required: ['path']
    },
    async call(args, context) {
      const conversation = host.read.requireConversation(context.conversationId);
      if (conversation.kind !== 'project') return { text: 'This conversation is not in a project.', isError: true };
      const path = String(args.path ?? '');
      const folders = await reachable();
      const project = await inside(folders, conversation.cwd);
      const source = await inside(folders, isAbsolute(path) ? path : join(project, path)).catch(() => null);
      if (!source) return { text: `Could not read ${path}.`, isError: true };
      const read = await readIcon(source);
      if ('problem' in read) return { text: read.problem, isError: true };
      const verdict = await check(read.text);
      if (verdict && !verdict.drawn) {
        return { text: `Not set: OrZen cannot show this as the project's icon, because ${verdict.reason}. Tell the user and ask whether to change it, for example to the mark alone without a plate behind it.`, isError: true };
      }
      await keepIcon(project, read.text, verdict?.mark ?? null);
      for (const key of icons.keys()) if (key.startsWith(`${project}\n`)) icons.delete(key);
      host.push({ all: true }, 'iconChanged', { cwd: conversation.cwd });
      const kept = `OrZen now shows this icon for the project; it is kept at ${join(project, OWN_ICON)}.`;
      if (!verdict) return `${kept} No OrZen app was open to check how it draws.`;
      return verdict.mark ? `${kept} This is how it draws, white being the mark: ${join(project, OWN_MARK)}` : kept;
    }
  });
}
