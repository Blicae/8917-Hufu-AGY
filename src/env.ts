const HARD_GIT_BLOCK_RE = /^(?:GITLAB_TOKEN|GLAB_TOKEN|GH_TOKEN|GITHUB_TOKEN|CI_JOB_TOKEN|GIT_ASKPASS|GITLAB_PRIVATE_TOKEN|GL_TOKEN|GITHUB_PAT|GH_ENTERPRISE_TOKEN|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_PARAMETERS|GIT_HTTP_EXTRAHEADER)$/i;
const HOST_NEST_RE = /^(?:CLAUDECODE|CLAUDE_CODE_(?!OAUTH_TOKEN$).*|CLAUDE_AGENT_SDK_.*|CODEX_(?!(?:HOME|API_KEY)$).*|ANTIGRAVITY_.*|AGENT_AUTOLOOP_.*|VSCODE_.*|CURSOR_(?!API_KEY$).*|GEMINI_CLI_IDE_.*|OPENCODE_(?:CLIENT|SESSION_ID|SERVER_.*)|HUFU_(?:RUNNER_.*|SPEC_ENV_JSON|SSH_HOSTS_JSON|SHARED_DEP_PATHS_JSON|WORKER|DISABLE_HOOKS))$/i;
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function stripHostEnv(base: NodeJS.ProcessEnv = process.env, stripSshAuth = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || HARD_GIT_BLOCK_RE.test(k) || HOST_NEST_RE.test(k) || (stripSshAuth && /^SSH_AUTH_SOCK$/i.test(k)) || /ASKPASS/i.test(k)) continue;
    env[k] = v;
  }
  return env;
}

export function buildWorkerEnv(base: NodeJS.ProcessEnv = process.env, passthrough?: readonly string[], extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env = stripHostEnv(base, true);
  if (Array.isArray(passthrough)) {
    for (const rawKey of passthrough) {
      const k = rawKey.trim();
      if (SAFE_ENV_KEY_RE.test(k) && !HARD_GIT_BLOCK_RE.test(k) && !HOST_NEST_RE.test(k) && !/ASKPASS|^SSH_AUTH_SOCK$/i.test(k) && base[k] !== undefined) env[k] = base[k]!;
    }
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (SAFE_ENV_KEY_RE.test(k) && !HARD_GIT_BLOCK_RE.test(k) && !HOST_NEST_RE.test(k) && !/ASKPASS|^SSH_AUTH_SOCK$/i.test(k) && typeof v === 'string') env[k] = v;
    }
  }
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'false', ForwardAgent: 'no', GIT_CONFIG_PARAMETERS: "'core.sshCommand=false' 'ssh.forwardAgent=false' 'credential.helper=' 'credential.interactive=never'", GCM_INTERACTIVE: 'never', HUFU_WORKER: '1', HUFU_DISABLE_HOOKS: '1' });
  return env;
}

export function buildRemoteRunnerEnv(base: NodeJS.ProcessEnv = process.env, passthrough?: readonly string[]): NodeJS.ProcessEnv {
  const env = stripHostEnv(base, false);
  if (Array.isArray(passthrough)) {
    for (const rawKey of passthrough) {
      const k = rawKey.trim();
      if (SAFE_ENV_KEY_RE.test(k) && !HARD_GIT_BLOCK_RE.test(k) && !HOST_NEST_RE.test(k) && !/ASKPASS/i.test(k) && base[k] !== undefined) env[k] = base[k]!;
    }
  }
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', HUFU_WORKER: '1', HUFU_DISABLE_HOOKS: '1' });
  return env;
}

const PEM_RE = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g;
const PLAIN_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/g;
const DASH_TOKEN_RE = /(?<![A-Za-z0-9_-])(?:glpat-[A-Za-z0-9\-_]{16,}|gldt-[A-Za-z0-9\-_]{16,}|glrt-[A-Za-z0-9\-_]{16,}|sk-[A-Za-z0-9\-_]{20,}|xox[baprs]-[A-Za-z0-9\-]{16,}|AIza[0-9A-Za-z\-_]{35})(?![A-Za-z0-9_-])/g;
const ciRe = (w: string): string => [...w].map((c) => /[A-Z]/.test(c) ? `[${c}${c.toLowerCase()}]` : c).join('');
const BEARER_CI = ciRe('BEARER'), KV_NAMES_CI = ['TOKEN', 'SECRET', 'PASSWORD', 'API_KEY', 'PRIVATE_KEY', 'CREDENTIAL'].map(ciRe).join('|');
const NO_NEWLINE_RE = /(?:\\ No newline at end of file)/;
const CODE_KW_GUARD = '(?!(?:continue|abstract|debugger|function|interface|namespace|protected|implements|instanceof|arguments|package|private|default|extends|finally)(?=[ \\t]*(?:\\r?\\n|$)))';
const PURE_LINE_TOK = `${CODE_KW_GUARD}(?:[A-Za-z0-9._~/][A-Za-z0-9._~+/-]{7,}|(?<=[ \\t])[A-Za-z0-9._~+/-]{8,})={0,2}(?=[ \\t]*(?:\\r?\\n|$))`;
const KV_LINE_TOK = `${CODE_KW_GUARD}(?:[A-Za-z0-9._~/][^\\s'",}\\]\\\`\\\\=]*|(?<=[ \\t])[^\\s'",}\\]\\\`\\\\=]+)={0,2}(?=[ \\t]*(?:\\r?\\n|$))`;
const WRAP_CONT = `(?:\\\\[ \\t]*(?:\\r?\\n${NO_NEWLINE_RE.source})?\\r?\\n[+\\- ]?[ \\t]*[A-Za-z0-9._~+/-]+={0,2}|(?:\\r?\\n${NO_NEWLINE_RE.source})?\\r?\\n[+\\- ]?[ \\t]*${PURE_LINE_TOK})`;
const BEARER_HEAD = `(?:[ \\t]*\\\\[ \\t]*(?:\\r?\\n${NO_NEWLINE_RE.source})?\\r?\\n[+\\- ]?[ \\t]*|[ \\t]+)`;
const MULTILINE_BEARER_RE = new RegExp(`(?<![A-Za-z0-9_])(?<![^\\r\\n]-)${BEARER_CI}((?:${BEARER_HEAD}[A-Za-z0-9\\-._~+/]{24,}={0,2}|(?:\\r?\\n${NO_NEWLINE_RE.source})?\\r?\\n[+\\- ]?[ \\t]*[A-Za-z0-9\\-._~+/]{24,}={0,2}(?=[ \\t]*(?:\\r?\\n|$)))(?:${WRAP_CONT})*)(?![A-Za-z0-9\\-._~+/=])`, 'g');
const INLINE_BEARER_RE = new RegExp(`(?<![A-Za-z0-9_])(?<![^\\r\\n]-)${BEARER_CI}((?:${BEARER_HEAD}[A-Za-z0-9\\-._~+/]{8,}={0,2}|(?:\\r?\\n${NO_NEWLINE_RE.source})?\\r?\\n[+\\- ]?[ \\t]*${PURE_LINE_TOK})(?:${WRAP_CONT})*)(?![A-Za-z0-9\\-._~+/=])`, 'g');
const Q_LINE_VAL = `"(?:\\\\.|[^"\\\\\\r\\n])*"?|'(?:\\\\.|[^'\\\\\\r\\n])*'?`;
const KV_VAL_CORE = `${Q_LINE_VAL}|(?:\\[REDACTED_SECRET\\][^\\s'",}\\]\\\`\\\\]*|[^\\s'",}\\]\\\`\\\\]+)(?:\\\\(?![ \\t]*\\r?\\n)[^\\s'",}\\]\\\`\\\\]*)*(?:${WRAP_CONT})*`;
const KV_NEXT_LINE = `(?:\\\\[ \\t]*)?(?:\\r?\\n${NO_NEWLINE_RE.source})?\\r?\\n[+\\- ]?[ \\t]*(?:${Q_LINE_VAL}|${KV_LINE_TOK})(?:${WRAP_CONT})*`;
const INLINE_KV_RE = new RegExp(`(?<![A-Za-z0-9_])(["']?[A-Za-z0-9_]*(?:${KV_NAMES_CI})["']?[ \\t]*[:=][ \\t]*)(${KV_VAL_CORE}|${KV_NEXT_LINE})`, 'g');
const SENSITIVE_ARG_NAME = 'password|pass|passwd|pwd|token|secret|api[-_]?key|private[-_]?key|credential|auth(?:[-_]?token)?';
const SENSITIVE_ARG_FLAG_RE = new RegExp(`^--?(?:${SENSITIVE_ARG_NAME})$`, 'i');
const SENSITIVE_ARG_TEXT_RE = new RegExp(`(^|\\s)(--?(?:${SENSITIVE_ARG_NAME})(?:=|\\s+))(?:${Q_LINE_VAL}|[^\\s]+)`, 'gi');

export const redactCommandText = (text: string): string => text.replace(SENSITIVE_ARG_TEXT_RE, '$1$2[REDACTED_SECRET]');

const lineStartChar = (text: string, offset: number): string => offset === 0 ? (text[0] ?? '') : (text[text.lastIndexOf('\n', offset - 1) + 1] ?? '');
const splitOppositeDiff = (val: string, startChar: string): { head: string; tail: string } => {
  const m = startChar === '-' ? /\r?\n\+/.exec(val) : startChar === '+' ? /\r?\n-/.exec(val) : null;
  return m ? { head: val.slice(0, m.index), tail: val.slice(m.index) } : { head: val, tail: '' };
};

export function redactSecrets(text: string): { text: string; redacted: boolean } {
  let redacted = false;
  const mark = () => { redacted = true; return '[REDACTED_SECRET]'; };
  const out = text.replace(PEM_RE, mark).replace(MULTILINE_BEARER_RE, (full, body: string, offset: number, src: string) => {
    const { head, tail } = splitOppositeDiff(body, lineStartChar(src, offset));
    if (!head.trim()) return full;
    redacted = true;
    return `Bearer [REDACTED_SECRET]${tail}`;
  }).replace(PLAIN_TOKEN_RE, mark).replace(DASH_TOKEN_RE, mark);
  return { text: out, redacted };
}

export function redactInlineDiff(text: string): string {
  return text.replace(PEM_RE, '[REDACTED_SECRET]')
    .replace(INLINE_BEARER_RE, (full, body: string, offset: number, src: string) => {
      const { head, tail } = splitOppositeDiff(body, lineStartChar(src, offset));
      return head.trim() ? `Bearer [REDACTED_SECRET]${tail}` : full;
    })
    .replace(INLINE_KV_RE, (full, prefix: string, val: string, offset: number, src: string) => {
      const { head, tail } = splitOppositeDiff(val, lineStartChar(src, offset));
      const trimmed = head.trim();
      if (!trimmed) return full;
      if (trimmed[0] === '"' || trimmed[0] === "'") {
        const closed = trimmed.length >= 2 && trimmed[trimmed.length - 1] === trimmed[0];
        return `${prefix}${trimmed[0]}[REDACTED_SECRET]${closed ? trimmed[0] : ''}${tail}`;
      }
      return `${prefix}[REDACTED_SECRET]${tail}`;
    })
    .replace(PLAIN_TOKEN_RE, '[REDACTED_SECRET]')
    .replace(DASH_TOKEN_RE, '[REDACTED_SECRET]');
}

export function redactCommandArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  let maskNext = false;
  for (const arg of argv) {
    if (maskNext) { out.push('[REDACTED_SECRET]'); maskNext = false; }
    else if (SENSITIVE_ARG_FLAG_RE.test(arg)) { out.push(arg); maskNext = true; }
    else out.push(redactSecrets(redactInlineDiff(arg)).text);
  }
  return out;
}

export const redactTicketForView = <T extends { verify_commands?: string[][] }>(ticket: T): T =>
  ticket.verify_commands?.length ? { ...ticket, verify_commands: ticket.verify_commands.map((argv) => redactCommandArgv(argv)) } : ticket;
export const redactWorkflowForView = <T extends { final_verify_commands?: string[][] } | undefined>(wf: T): T => {
  if (!wf || !('final_verify_commands' in wf)) return wf;
  const { final_verify_commands: _f, ...rest } = wf;
  return rest as T;
};
