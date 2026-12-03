import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { redactInlineDiff, redactSecrets } from './env.ts';
import type { ExecutorSpec } from './types.ts';

export const CODEX_REVIEW_ARGS_POSIX = ['exec', '--sandbox', 'read-only', '--ephemeral', '-'] as const;
export const CODEX_REVIEW_ARGS_WINDOWS = ['exec', '--ephemeral', '-'] as const;
export const codexReviewArgs = (platform: string = process.platform): string[] => [...(platform === 'win32' ? CODEX_REVIEW_ARGS_WINDOWS : CODEX_REVIEW_ARGS_POSIX)];

export const PRESETS = {
  claude: { command: 'claude', args: ['-p', '--output-format', 'text', '--dangerously-skip-permissions'], review_args: ['-p', '--output-format', 'text', '--permission-mode', 'plan'], family: 'claude', prompt_mode: 'stdin' },
  codex: { command: 'codex', args: ['exec', '--dangerously-bypass-approvals-and-sandbox', '--ephemeral', '-'], review_args: [...CODEX_REVIEW_ARGS_POSIX], review_diff_mode: 'inline', family: 'openai', prompt_mode: 'stdin' },
  gemini: { command: 'gemini', args: ['--yolo'], review_args: [], review_diff_mode: 'inline', family: 'gemini', prompt_mode: 'stdin' },
  grok: { command: 'grok', args: ['--prompt-file', '{prompt_file}', '--cwd', '{worktree}', '--no-memory', '--no-subagents', '--disable-web-search', '--always-approve'], review_args: ['--prompt-file', '{prompt_file}', '--cwd', '{worktree}', '--no-memory', '--no-subagents', '--disable-web-search', '--tools', 'Read,Grep,Glob', '--disallowed-tools', 'Write,Edit,Bash', '--always-approve'], family: 'grok', prompt_mode: 'file' },
  pi: { command: 'pi', args: ['-p', '--no-session', '--no-mcp', '--no-skills', '--no-approve', '@{prompt_file}'], review_args: ['-p', '--no-session', '--no-mcp', '--no-skills', '--no-approve', '--tools', 'read,grep,find,ls', '@{prompt_file}'], family: 'pi', prompt_mode: 'file' },
} satisfies Record<string, ExecutorSpec>;
const CODEX_PRESET_WINDOWS = { ...PRESETS.codex, review_args: [...CODEX_REVIEW_ARGS_WINDOWS] };

export function executorPreset(executor: string, platform?: string): ExecutorSpec | null {
  const name = executor.toLowerCase();
  if (!Object.hasOwn(PRESETS, name)) return null;
  return name === 'codex' && platform === 'win32' ? CODEX_PRESET_WINDOWS : PRESETS[name as keyof typeof PRESETS];
}

const SPINNER_RE = /^[\s\u2800-\u28ff\u2580-\u259f|/\\.·…*#=<>◐◓◑◒\[\]+-]*$/u;
const PROGRESS_BAR_RE = /^[\s\u2800-\u28ff\u2580-\u259f#=<>.\[\]+-]*\d{1,3}%[\s\u2580-\u259f#=<>.\[\]+-]*$/u;
const WAIT_RE = /^waiting(?:\s+for)?\s+(?:\d+(?:\.\d+)?\s*(?:ms|s|m|h)\s*)+(?:\/\s*\d+(?:\.\d+)?\s*(?:ms|s|m|h))?[.!…]*$/i;
const STATUS_RE = /^(?:reconnecting|retrying|rate[-_ ]limit(?:ed| exceeded| reached)?|back[- ]?off|heart[- ]?beat|keep[- ]?alive)(?=$|[\s:.!…])[\s:.!…]*/i;
const STATUS_DETAIL_RE = /^(?:(?:(?:in |after |attempt |reset in )?\d[\d.:/]*(?:\s*(?:ms|s|m|h))?|alive)\s*)?(?:\([^()]+\))?[.!…]*$/i;
const NON_PROGRESS_TYPES = /^(?:heartbeat|ping|keepalive|usage|available_commands|session|signature)$/i;

function isProgressText(line: string): boolean {
  const text = line.trim().replace(/^[\u2800-\u28ff◐◓◑◒]+\s*/u, '');
  if (SPINNER_RE.test(text) || PROGRESS_BAR_RE.test(text) || WAIT_RE.test(text) || /^skipped\s*\(not-due\)[.!…]*$/i.test(text)) return false;
  const status = STATUS_RE.exec(text);
  return !status || !STATUS_DETAIL_RE.test(text.slice(status[0].length));
}

export function isSubstantiveProgressLine(line: string): boolean {
  const text = stripVTControlCharacters(line).trim();
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const frame = JSON.parse(text) as { type?: unknown; message?: unknown; error?: { message?: unknown } };
      const type = textField(frame.type);
      if (NON_PROGRESS_TYPES.test(type)) return false;
      const message = textField(frame.message) || textField(frame.error?.message);
      if (/^(?:error|status)$/i.test(type) && message) return isProgressText(stripVTControlCharacters(message));
      return true;
    } catch { /* Plain text can also start and end with braces. */ }
  }
  return text.split('\r').some(isProgressText);
}

const QUOTA_RE = /\b429\b|rate[-_ ]?limit|quota exceeded|too many requests|usage limit/i, QUOTA_TAIL_CHARS = 2048;
const DIFF_LINE_RE = /^(?:diff --git\b|index [0-9a-f]{7,}|@@ |\\ No newline at end of file|--- |\+\+\+ |[+-]{3}\s|[+-])/;
const ASSERT_LINE_RE = /^(?:not ok\b|ok \d+\b|#|AssertionError\b|assert(?:ion)?(?:[.:\s]|$)|Expected\b|Received\b|actual:|expected:|operator:|Traceback\b|FAILED\b|pytest\b|vitest\b|jest\b)/i;
const CLI_HEAD_RE = /^(?:fatal|error|exception|api error|http error)\b|^(?:HTTP\/\d+(?:\.\d+)?\s+429\b|HTTP\s+429\b|429\b)|^(?:quota exceeded|too many requests|usage limit(?: reached)?|rate[-_ ]?limit(?: exceeded)?)[.!]?$/i;

function protocolQuota(line: string): boolean {
  if (!line.startsWith('{') || !line.endsWith('}')) return false;
  try {
    const obj = JSON.parse(line) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const rec = obj as Record<string, unknown>, err = rec.error;
    const errObj = err && typeof err === 'object' && !Array.isArray(err) ? err as Record<string, unknown> : null;
    const status = rec.status ?? rec.status_code ?? rec.code ?? errObj?.status ?? errObj?.code ?? errObj?.status_code;
    return Boolean(rec.type === 'error' || rec.is_error === true || err != null || status === 429 || status === '429') && QUOTA_RE.test(line);
  } catch { return false; }
}

export function quotaFromStderrTail(stderr: string): boolean {
  if (!stderr) return false;
  let tail = stderr.length > QUOTA_TAIL_CHARS ? stderr.slice(-QUOTA_TAIL_CHARS) : stderr;
  if (stderr.length > QUOTA_TAIL_CHARS) { const nl = tail.indexOf('\n'); if (nl >= 0) tail = tail.slice(nl + 1); }
  const kept = tail.split(/\r?\n/).filter((raw) => raw && raw[0] !== ' ' && raw[0] !== '\t' && raw.trim() && !DIFF_LINE_RE.test(raw.trim()) && !ASSERT_LINE_RE.test(raw.trim())).map((r) => r.trim());
  for (let i = kept.length - 1; i >= 0; i--) {
    const ln = kept[i]!;
    if (ln.startsWith('{') && ln.endsWith('}')) { if (protocolQuota(ln)) return true; break; }
  }
  return kept.some((ln) => CLI_HEAD_RE.test(ln) && QUOTA_RE.test(ln));
}

// A wrapped quoted value can continue after the inline redactor has masked its first line.
const WRAPPED_REDACTION = /(["'])\[REDACTED_SECRET\](?:\r?\n(?![+-])[ \t]*[A-Za-z0-9._~+/-]+={0,2})+\1(?=[ \t]*(?:[,}\]\r\n]|$))/g;

export function redactRunnerText(text: string): string {
  const joined = redactInlineDiff(text).replace(WRAPPED_REDACTION, '$1[REDACTED_SECRET]$1');
  return redactSecrets(joined).text;
}

// Keep the key for CLI usage detection while excluding opaque signatures from the parse budget.
export const compactRunnerSignatures = (text: string): string =>
  text.replace(/("(?:signature|thinkingSignature)"\s*:\s*)"[A-Za-z0-9+/_=-]{256,}"/g, '$1""');

export const RUNNER_SUMMARY_MAX = 2400, RAW_TAIL_MAX = 1200;
export function tailSummary(text: string, redact: (text: string) => string = redactRunnerText, maxChars: number = RAW_TAIL_MAX): string {
  let slice = text.length > 8192 ? text.slice(-8192) : text;
  if (text.length > 8192) { const nl = slice.indexOf('\n'); slice = nl >= 0 && nl < 4096 ? slice.slice(nl + 1) : text.slice(-4096); }
  const clean = redact(slice).trim();
  return clean.length > maxChars ? clean.slice(-maxChars) : clean;
}

/** 模型正文放宽到 2400 以承接审查阻塞项；原始输出兜底只是诊断噪声，维持 1200。 */
export function runnerResultSummary(cleanAssistantText: string, output: string, stderr: string, exitCode: number | null | undefined): string {
  const fallback = (exitCode !== 0 && stderr.trim()) || output;
  return tailSummary(cleanAssistantText, redactRunnerText, RUNNER_SUMMARY_MAX) || tailSummary(compactRunnerSignatures(fallback)) || (exitCode === 0 ? 'completed' : `exit ${exitCode ?? 'error'}`);
}

export const readPidFile = (file: string): number | null => { try { const n = Number(fs.readFileSync(file, 'utf8').trim()); return Number.isInteger(n) && n > 0 ? n : null; } catch { return null; } };
export const dispatchCommandMark = (dispatchId: string): string => `hufu-dispatch:${dispatchId.replace(/[^A-Za-z0-9._-]/g, '_')}`;

export function readProcessCommand(pid: number): string | null {
  try {
    if (process.platform === 'win32') {
      const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`], { shell: false, windowsHide: true, encoding: 'utf8', timeout: 4000 });
      return run.error || run.status !== 0 ? null : ((run.stdout || '').replace(/\r/g, '').trim() || null);
    }
    if (fs.existsSync(`/proc/${pid}/cmdline`)) return fs.readFileSync(`/proc/${pid}/cmdline`).toString('utf8').replace(/\0/g, ' ').trim() || null;
    const run = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { shell: false, windowsHide: true, encoding: 'utf8', timeout: 4000 });
    return run.error || run.status !== 0 ? null : ((run.stdout || '').trim() || null);
  } catch { return null; }
}

export function hasDispatchMark(command: string, marks: readonly string[]): boolean {
  const norm = (s: string) => s.replace(/\\/g, '/').toLowerCase(), hay = norm(command);
  return marks.map(norm).filter(Boolean).some((m) => hay.includes(m));
}

export const textField = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
export const resolvedThinking = (reqTh: unknown, specTh: unknown, hostTh?: string): string => textField(reqTh) || textField(specTh) || textField(hostTh);

function modelFromArgs(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') break;
    if ((a === '--model' || a === '-m') && args[i + 1]) {
      const next = args[i + 1]!.trim();
      if (next && !next.startsWith('-') && !next.includes('{')) return next;
    }
    const inline = /^--model=(.*)$/.exec(a)?.[1]?.trim() ?? '';
    if (inline && !inline.includes('{')) return inline;
  }
  return '';
}

const hasModelFlag = (args: readonly string[]): boolean => {
  for (const a of args) { if (a === '--') break; if (a === '--model' || a === '-m' || a.startsWith('--model=')) return true; }
  return false;
};

export const launchedModel = (args: readonly string[], raw: readonly string[], specModel: string): string =>
  modelFromArgs(args) || (specModel && raw.some((x) => x.includes('{model}')) ? specModel : '');

export function thinkingFromArgs(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') break;
    if ((a === '--effort' || a === '--reasoning-effort' || a === '--thinking') && args[i + 1]) {
      const next = args[i + 1]!.trim();
      if (next && !next.startsWith('-') && !next.includes('{')) return next;
    }
    const inline = /^--(?:effort|reasoning-effort|thinking)=(.*)$/.exec(a)?.[1]?.trim() ?? '';
    if (inline && !inline.includes('{')) return inline;
    if ((a === '-c' || a === '--config') && args[i + 1]) {
      const m = /^model_reasoning_effort\s*=\s*["']?([^"'\s]+)["']?$/i.exec(args[i + 1]!.trim());
      if (m?.[1] && !m[1].includes('{')) return m[1];
    }
  }
  return '';
}

export function addModelFlag(args: string[], raw: readonly string[], specModel: string): void {
  if (specModel && !raw.some((x) => x.includes('{model}')) && !hasModelFlag(args)) {
    const pos = args.findIndex((a, i) => a === '--' || (a === '-' && i === args.length - 1));
    args.splice(pos >= 0 ? pos : args.length, 0, '--model', specModel);
  }
}

export const diffCap = (spec: ExecutorSpec): number => {
  const raw = Number(spec.review_diff_max_bytes);
  return Number.isFinite(raw) ? Math.min(524_288, Math.max(1024, Math.floor(raw))) : 122_880;
};

export function formatInlinePrompt(prompt: string, stat: string, diff: string, range: string, capBytes: number, redact = redactInlineDiff): string {
  const fence = '```', blocks: string[] = [], safeStat = redact(stat.trim());
  if (safeStat) blocks.push(`### diff --stat\n${fence}text\n${safeStat.slice(0, 4000)}\n${fence}`);
  let safeDiff = redact(diff);
  const buf = Buffer.from(safeDiff, 'utf8');
  if (buf.length > capBytes) {
    let end = Math.min(capBytes, buf.length);
    while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end -= 1;
    safeDiff = `${buf.subarray(0, end).toString('utf8')}\n... [diff truncated at ${capBytes} bytes]`;
  }
  blocks.push(safeDiff.trim() ? `### diff\n${fence}diff\n${safeDiff.trim()}\n${fence}` : `(empty diff for ${range})`);
  return `${redact(prompt).trimEnd()}\n\n## Inline Diff (read-only reference)\n\n${blocks.join('\n\n')}\n`;
}

export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
}

export const readJson = <T>(file: string): T | null => { try { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as T : null; } catch { return null; } };
export const envJson = <T>(key: string): T | undefined => { const raw = process.env[key]; if (!raw) return undefined; try { return JSON.parse(raw) as T; } catch { return undefined; } };

export function parseVerdict(text: string): { verdict: 'pass' | 'fail' | 'ask'; verdict_invalid: boolean } {
  const last = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
  if (!last) return { verdict: 'ask', verdict_invalid: true };
  const m = last.match(/^VERDICT:\s*(PASS|FAIL|ASK)\s*$/i);
  if (m?.[1]) return { verdict: m[1].toLowerCase() as 'pass' | 'fail' | 'ask', verdict_invalid: false };
  try {
    const obj = JSON.parse(last) as { verdict?: unknown };
    if (obj && (obj.verdict === 'pass' || obj.verdict === 'fail' || obj.verdict === 'ask')) return { verdict: obj.verdict, verdict_invalid: false };
  } catch {}
  return { verdict: 'ask', verdict_invalid: true };
}
