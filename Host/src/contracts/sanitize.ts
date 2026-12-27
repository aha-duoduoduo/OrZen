import { homedir } from 'node:os';

const SECRET_NAME_RE = /(?:^|[-_])(?:key|token|secret|pwd|pass|passwd|auth|cookie|jwt|bearer|cert|sig)(?:$|[-_])|api[-_]?key|access[-_]?key|private[-_]?key|secret|password|passwd|token|authorization|credential|cookie/i;
const SHORT_SECRET_FLAGS = new Set(['-k', '-p', '-u', '-t', '-H']);
const URL_IN_LINE_RE = /https?:\/\/(?:[^\s"'<>)\]},;]*\[[0-9a-fA-F:.]+\][^\s"'<>)\]},;]*|[^\s"'<>)\]},;]+)/gi;

export function isSecretName(name: string): boolean {
  return SECRET_NAME_RE.test(name.trim());
}

export function isSecretFlag(flag: string): boolean {
  if (SHORT_SECRET_FLAGS.has(flag)) return true;
  const stripped = flag.replace(/^-+/, '');
  return stripped === 'header' || stripped === 'user' || isSecretName(stripped);
}

/// Keeps scheme, host, port and path readable while hiding credentials, query parameter values and fragments.
export function sanitizeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    let out = `${url.protocol}//`;
    if (url.username || url.password) out += '…@';
    out += url.host + url.pathname;
    if (url.search) {
      const keys = [...url.searchParams.keys()];
      if (keys.length) out += '?' + keys.map(key => `${key}=…`).join('&');
    }
    if (url.hash) out += '#…';
    return out;
  } catch {
    const scheme = /^(https?:)\/\//i.exec(raw);
    return scheme ? `${scheme[1]}//…` : '…';
  }
}

/// Formats command arguments for confirmation cards and diagnostics, hiding values of secret-like flags
/// and credentials in URLs while keeping commands and normal options visible.
export function sanitizeArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  let pendingFlag: string | null = null;
  for (const arg of args) {
    if (pendingFlag) {
      const header = pendingFlag === '-H' || pendingFlag === '--header';
      pendingFlag = null;
      if (header) {
        const colon = arg.indexOf(':');
        out.push(colon > 0 ? `${arg.slice(0, colon).trim()}: …` : '…');
      } else {
        out.push('…');
      }
      continue;
    }
    if (/^--?[^=\s]+=/.test(arg)) {
      const eq = arg.indexOf('=');
      const flag = arg.slice(0, eq);
      const value = arg.slice(eq + 1);
      if (flag === '-H' || flag === '--header') {
        const colon = value.indexOf(':');
        out.push(colon > 0 ? `${flag}=${value.slice(0, colon).trim()}: …` : `${flag}=…`);
      } else if (isSecretFlag(flag)) {
        out.push(`${flag}=…`);
      } else {
        out.push(`${flag}=${sanitizeArgValue(value)}`);
      }
      continue;
    }
    if (arg.startsWith('-') && isSecretFlag(arg)) {
      out.push(arg);
      pendingFlag = arg;
      continue;
    }
    out.push(sanitizeArgValue(arg));
  }
  return out;
}

/// Formats an environment entry for a confirmation card: normal values (such as NODE_OPTIONS) stay
/// visible so the user can see what will run, while secret-like names hide their values.
export function sanitizeEnvEntry(key: string, value: string): string {
  if (isSecretName(key)) return `${key}=…`;
  return `${key}=${sanitizeText(value)}`;
}

/// Collects literal secret values from a server configuration so diagnostic lines and RPC errors
/// never leak them even when echoed without recognizable flags.
export function collectServerSecrets(server: {
  url?: string;
  headers?: Record<string, string>;
  args?: readonly string[];
  env?: Record<string, string>;
}): string[] {
  const found = new Set<string>();
  const add = (value: string | undefined | null) => {
    const trimmed = value?.trim();
    if (!trimmed || trimmed.length < 4) return;
    found.add(trimmed);
    const bearer = /^(?:Bearer|Basic)\s+(\S+)$/i.exec(trimmed);
    if (bearer?.[1] && bearer[1].length >= 4) found.add(bearer[1]);
  };
  const addFromUrl = (raw: string) => {
    try {
      const url = new URL(raw);
      if (url.username) add(decodeURIComponent(url.username));
      if (url.password) add(decodeURIComponent(url.password));
      for (const value of url.searchParams.values()) add(value);
      if (url.hash.length > 1) add(url.hash.slice(1));
    } catch {
      // ignore malformed url
    }
  };
  if (server.url) addFromUrl(server.url);
  for (const value of Object.values(server.headers ?? {})) add(value);
  for (const [key, value] of Object.entries(server.env ?? {})) {
    if (isSecretName(key)) add(value);
  }
  const args = server.args ?? [];
  let pendingFlag: string | null = null;
  for (const arg of args) {
    if (pendingFlag) {
      const header = pendingFlag === '-H' || pendingFlag === '--header';
      pendingFlag = null;
      if (header) {
        const colon = arg.indexOf(':');
        add(colon > 0 ? arg.slice(colon + 1) : arg);
      } else {
        add(arg);
      }
      continue;
    }
    if (/^--?[^=\s]+=/.test(arg)) {
      const eq = arg.indexOf('=');
      const flag = arg.slice(0, eq);
      const value = arg.slice(eq + 1);
      if (isSecretFlag(flag)) add(value);
      else if (/^https?:\/\//i.test(value)) addFromUrl(value);
      continue;
    }
    if (arg.startsWith('-') && isSecretFlag(arg)) {
      pendingFlag = arg;
      continue;
    }
    if (/^https?:\/\//i.test(arg)) addFromUrl(arg);
  }
  return [...found].sort((a, b) => b.length - a.length);
}

/// Removes terminal colors, home paths, known secrets, and common credential patterns so a
/// diagnostic line is safe to write to logs, cards, or return to a model.
export function sanitizeDiagnosticLine(raw: string, secrets?: readonly string[]): string | null {
  const line = raw.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').trim();
  if (!line) return null;
  return sanitizeText(line, secrets) || null;
}

/// Strips arbitrary extra fields (such as `data`) from a JSON-RPC error object and sanitizes its message.
export function sanitizeRpcError(error: unknown, fallback: string, secrets?: readonly string[]): { code: number; message: string } {
  const raw = (error && typeof error === 'object' ? error : {}) as { code?: unknown; message?: unknown };
  const code = typeof raw.code === 'number' && Number.isFinite(raw.code) ? raw.code : -32603;
  const safe = typeof raw.message === 'string' ? sanitizeDiagnosticLine(raw.message, secrets) : null;
  return { code, message: safe ? safe.slice(0, 200) : fallback };
}

function sanitizeArgValue(value: string): string {
  if (/^https?:\/\//i.test(value)) return sanitizeUrl(value);
  return sanitizeText(value);
}

function sanitizeText(input: string, secrets?: readonly string[]): string {
  let out = input;
  if (secrets?.length) {
    for (const secret of secrets) {
      if (secret) out = out.replaceAll(secret, '…');
    }
  }
  return out
    .replaceAll(homedir(), '~')
    .replace(URL_IN_LINE_RE, match => sanitizeUrl(match))
    .replace(/\b(Bearer|Basic) \S+/gi, '$1 …')
    .replace(/(\/\/)[^/\s@]+@/g, '$1…@')
    .replace(/(--?(?:[a-z0-9-]*?(?:key|token|secret|pass(?:word)?|passwd|pwd|auth(?:orization)?|bearer|cookie|credential)[a-z0-9-]*)\s+)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi, '$1…')
    .replace(/((?:key|token|secret|password|passwd|auth|cookie)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi, '$1…')
    .replace(/\b(sk|pk|ghp|xox[a-z])[-_][\w-]{8,}/g, '…')
    .replace(/(?<![\w/.-])(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{32,}(?![\w/.-])/gi, '…');
}

// What must not go to another provider with what a conversation hands it: credentials, not the
// conversation.
const CREDENTIALS = [
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk-[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_]{8,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g
];

export function redacted(text: string): string {
  return CREDENTIALS.reduce((current, credential) => current.replace(credential, '[redacted]'), text);
}
