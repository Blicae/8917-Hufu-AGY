import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { redactInlineDiff, redactSecrets } from './env.ts';
import { envJson, parseVerdict, readJson, writeJsonAtomic } from './runner-io.ts';
import { extractCliUsage } from './token-ledger.ts';
import { resolveExecutorFamily, type DispatchObservation, type ExecutorSpec, type SshHostSpec } from './types.ts';

export type SshExecFn = (
  bin: string,
  args: string[],
  opts: { stdinText?: string; timeoutMs?: number },
) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean; errCode?: string }>;

export interface SshRunnerEnv {
  executors?: Record<string, ExecutorSpec>;
  families?: Record<string, string>;
  sshHosts?: Record<string, SshHostSpec>;
}

const VALID_OPS = new Set(['start', 'status', 'cancel', 'inspect', 'merge-base', 'is-ancestor', 'merge-local', 'gc', 'host-probe', 'resolve-ref', 'ensure-worktree']);
/** 两条 git diff 并行，各 15s。SSH 预算盖住查询和回传，并给随后的启动留下余量。 */
const INLINE_DIFF_SSH_TIMEOUT_MS = 26_000;
const REMOTE_BOOT = `python3 -u -c "import json,sys;getattr(sys.stdout,'reconfigure',lambda **k:None)(encoding='utf-8');p=json.loads(sys.stdin.buffer.read().decode('utf-8'));exec(p['script'],{'__name__':'__main__','_P':p})"`;

const PRESETS: Record<string, ExecutorSpec> = {
  claude: { command: 'claude', args: ['-p', '--output-format', 'text', '--dangerously-skip-permissions'], review_args: ['-p', '--output-format', 'text', '--permission-mode', 'plan'], family: 'claude', prompt_mode: 'stdin' },
  codex: { command: 'codex', args: ['exec', '--dangerously-bypass-approvals-and-sandbox', '--ephemeral', '-'], review_args: ['exec', '--sandbox', 'read-only', '--ephemeral', '-'], review_diff_mode: 'inline', family: 'openai', prompt_mode: 'stdin' },
  gemini: { command: 'gemini', args: ['--yolo'], review_args: [], review_diff_mode: 'inline', family: 'gemini', prompt_mode: 'stdin' },
  grok: { command: 'grok', args: ['--prompt-file', '{prompt_file}', '--cwd', '{worktree}', '--no-memory', '--no-subagents', '--disable-web-search', '--always-approve'], review_args: ['--prompt-file', '{prompt_file}', '--cwd', '{worktree}', '--no-memory', '--no-subagents', '--disable-web-search', '--tools', 'Read,Grep,Glob', '--disallowed-tools', 'Write', '--always-approve'], family: 'grok', prompt_mode: 'file' },
  pi: { command: 'pi', args: ['-p', '--no-session', '--no-mcp', '--no-skills', '--no-approve', '@{prompt_file}'], review_args: ['-p', '--no-session', '--no-mcp', '--no-skills', '--no-approve', '--tools', 'read,grep,find,ls', '@{prompt_file}'], family: 'pi', prompt_mode: 'file' },
};

const QUOTA_RE = /\b429\b|rate[-_ ]?limit|quota exceeded|too many requests|usage limit/i;
const QUOTA_TAIL_CHARS = 2048;
const DIFF_LINE_RE = /^(?:diff --git\b|index [0-9a-f]{7,}|@@ |\\ No newline at end of file|--- |\+\+\+ |[+-]{3}\s|[+-])/;
const ASSERT_LINE_RE = /^(?:not ok\b|ok \d+\b|#|AssertionError\b|assert(?:ion)?(?:[.:\s]|$)|Expected\b|Received\b|actual:|expected:|operator:|Traceback\b|FAILED\b|pytest\b|vitest\b|jest\b)/i;
const CLI_HEAD_RE = /^(?:fatal|error|exception|api error|http error)\b|^(?:HTTP\/\d+(?:\.\d+)?\s+429\b|HTTP\s+429\b|429\b)|^(?:quota exceeded|too many requests|usage limit(?: reached)?|rate[-_ ]?limit(?: exceeded)?)[.!]?$/i;

export interface RemoteRawResult {
  hufu_raw_result?: boolean;
  dispatch_id?: string;
  stdout?: string;
  stderr?: string;
  combined?: string;
  head_sha?: string | null;
  cancelled?: boolean;
  timed_out?: boolean;
  still_alive?: boolean;
  spawn_error?: string | null;
  exit_code?: number | null;
  worker_duration_ms?: number;
  timeout_s?: number;
  model_version?: string;
  thinking?: string;
  family?: string;
  role?: string;
  want_head?: string;
  executor?: string;
  run_dir?: string;
  command?: string;
}

let workerSource: string | undefined;
let finalizeSource: string | undefined;

function readFirst(paths: string[]): string | undefined {
  for (const file of paths) {
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
  }
  return undefined;
}

/** 优先同目录（dist 产物旁）的 remote-worker.py，开发态再回退 src。 */
export function loadRemoteWorkerSource(): string {
  if (workerSource !== undefined) return workerSource;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const text = readFirst([
    path.join(here, 'remote-worker.py'),
    path.join(here, '..', 'dist', 'remote-worker.py'),
    path.join(here, '..', 'src', 'remote-worker.py'),
  ]);
  if (text === undefined) throw new Error('missing remote-worker.py');
  workerSource = text;
  return text;
}

function loadFinalizeJs(): string {
  if (finalizeSource !== undefined) return finalizeSource;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const text = readFirst([
    path.join(here, 'ssh-runner.mjs'),
    path.join(here, '..', 'dist', 'ssh-runner.mjs'),
  ]);
  if (text === undefined) throw new Error('missing dist/ssh-runner.mjs (run npm run build)');
  finalizeSource = text;
  return text;
}

function textField(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function resolveSpec(executor: string, hostCfg: SshHostSpec, runnerEnv: SshRunnerEnv): ExecutorSpec | null {
  const hostSpec = hostCfg.executors?.[executor];
  if (hostSpec?.command) return hostSpec;
  const custom = runnerEnv.executors?.[executor];
  if (custom?.command) return custom;
  return PRESETS[executor.toLowerCase()] ?? null;
}

function resolvedThinking(req: Record<string, unknown>, spec: ExecutorSpec, hostThinking?: string): string {
  return textField(req.thinking) || textField(spec.thinking) || textField(hostThinking);
}

function modelFromArgs(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') break;
    if ((a === '--model' || a === '-m') && args[i + 1]) {
      const next = args[i + 1]!.trim();
      if (next && !next.startsWith('-') && !next.includes('{')) return next;
    }
    const eq = /^--model=(.*)$/.exec(a);
    const inline = eq?.[1]?.trim() ?? '';
    if (inline && !inline.includes('{')) return inline;
  }
  return '';
}

function hasModelFlag(args: readonly string[]): boolean {
  for (const a of args) {
    if (a === '--') break;
    if (a === '--model' || a === '-m' || a.startsWith('--model=')) return true;
  }
  return false;
}

function thinkingFromArgs(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') break;
    if ((a === '--effort' || a === '--reasoning-effort' || a === '--thinking') && args[i + 1]) {
      const next = args[i + 1]!.trim();
      if (next && !next.startsWith('-') && !next.includes('{')) return next;
    }
    const eq = /^--(?:effort|reasoning-effort|thinking)=(.*)$/.exec(a);
    const inline = eq?.[1]?.trim() ?? '';
    if (inline && !inline.includes('{')) return inline;
    if ((a === '-c' || a === '--config') && args[i + 1]) {
      const m = /^model_reasoning_effort\s*=\s*["']?([^"'\s]+)["']?$/i.exec(args[i + 1]!.trim());
      if (m?.[1] && !m[1].includes('{')) return m[1];
    }
  }
  return '';
}

function expandArgs(raw: readonly string[], req: Record<string, unknown>, spec: ExecutorSpec, hostThinking?: string): string[] {
  const model = textField(spec.model);
  const thinking = resolvedThinking(req, spec, hostThinking);
  const map: Record<string, string> = {
    '{prompt_file}': '{prompt_file}',
    '{worktree}': String(req.worktree ?? ''),
    '{branch}': String(req.branch ?? ''),
    '{role}': String(req.role ?? 'impl'),
    '{ticket_id}': String(req.ticket_id ?? ''),
    '{dispatch_id}': String(req.dispatch_id ?? ''),
    '{model}': model,
    '{thinking}': thinking,
  };
  const out = raw.map((a) => Object.entries(map).reduce((s, [k, v]) => s.split(k).join(v), a));
  if (model && !raw.some((x) => x.includes('{model}')) && !hasModelFlag(out)) {
    const pos = out.findIndex((a, i) => a === '--' || (a === '-' && i === out.length - 1));
    out.splice(pos >= 0 ? pos : out.length, 0, '--model', model);
  }
  return out;
}

function launchedModel(args: readonly string[], raw: readonly string[], specModel: string): string {
  const flagged = modelFromArgs(args);
  if (flagged) return flagged;
  if (specModel && raw.some((x) => x.includes('{model}'))) return specModel;
  return '';
}

function launchedThinking(args: readonly string[], raw: readonly string[], req: Record<string, unknown>, spec: ExecutorSpec, hostThinking?: string): string {
  const flagged = thinkingFromArgs(args);
  if (flagged) return flagged;
  if (raw.some((x) => x.includes('{thinking}'))) return resolvedThinking(req, spec, hostThinking);
  return textField(req.thinking) || textField(spec.thinking);
}

export function buildLaunch(req: Record<string, unknown>, spec: ExecutorSpec, hostThinking: string | undefined, family: string): Record<string, unknown> {
  const raw = req.role === 'review' && Array.isArray(spec.review_args) ? spec.review_args : (spec.args ?? []);
  const mode = spec.prompt_mode === 'file' ? 'file' : 'stdin';
  const args = expandArgs(raw, req, spec, hostThinking);
  if (mode === 'file' && !raw.some((x) => x.includes('{prompt_file}'))) args.push('{prompt_file}');
  const modelVersion = launchedModel(args, raw, textField(spec.model));
  const thinkingTier = launchedThinking(args, raw, req, spec, hostThinking);
  const timeoutMs = [req.timeout_ms, spec.timeout_ms].find((v) => typeof v === 'number' && Number.isFinite(v));
  const launch: Record<string, unknown> = {
    argv: [spec.command, ...args],
    prompt_mode: mode,
    family,
    ...(typeof timeoutMs === 'number' ? { timeout_ms: timeoutMs } : {}),
  };
  if (modelVersion) launch.model_version = modelVersion;
  if (thinkingTier) launch.thinking = thinkingTier;
  return launch;
}

function isQuotaNoiseLine(raw: string): boolean {
  if (!raw || raw[0] === ' ' || raw[0] === '\t') return true;
  const s = raw.trim();
  return !s || DIFF_LINE_RE.test(s) || ASSERT_LINE_RE.test(s);
}

function protocolQuota(line: string): boolean {
  if (!line.startsWith('{') || !line.endsWith('}')) return false;
  try {
    const obj = JSON.parse(line) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const rec = obj as Record<string, unknown>;
    const err = rec.error;
    const errObj = err && typeof err === 'object' && !Array.isArray(err) ? err as Record<string, unknown> : null;
    const status = rec.status ?? rec.status_code ?? rec.code ?? errObj?.status ?? errObj?.code ?? errObj?.status_code;
    const isErr = rec.type === 'error' || rec.is_error === true || err != null || status === 429 || status === '429';
    return Boolean(isErr) && QUOTA_RE.test(line);
  } catch {
    return false;
  }
}

/** 非 0 退出只看 stderr 末段 2KB：CLI 错误头或协议 JSON 尾，跳过断言与 diff 上下文。 */
export function quotaFromStderrTail(stderr: string): boolean {
  if (!stderr) return false;
  let tail = stderr.length > QUOTA_TAIL_CHARS ? stderr.slice(-QUOTA_TAIL_CHARS) : stderr;
  if (stderr.length > QUOTA_TAIL_CHARS) {
    const nl = tail.indexOf('\n');
    if (nl >= 0) tail = tail.slice(nl + 1);
  }
  const kept: string[] = [];
  for (const raw of tail.split(/\r?\n/)) {
    if (!raw.trim() || isQuotaNoiseLine(raw)) continue;
    kept.push(raw.trim());
  }
  for (let i = kept.length - 1; i >= 0; i--) {
    const ln = kept[i]!;
    if (ln.startsWith('{') && ln.endsWith('}')) {
      if (protocolQuota(ln)) return true;
      break;
    }
  }
  return kept.some((ln) => CLI_HEAD_RE.test(ln) && QUOTA_RE.test(ln));
}

function tailSummary(text: string): string {
  let slice = text.length > 8192 ? text.slice(-8192) : text;
  if (text.length > 8192) {
    const nl = slice.indexOf('\n');
    slice = nl >= 0 && nl < 4096 ? slice.slice(nl + 1) : text.slice(-4096);
  }
  const clean = redactSecrets(redactInlineDiff(slice)).text.trim();
  return clean.length > 1200 ? clean.slice(-1200) : clean;
}

function diffCap(spec: ExecutorSpec): number {
  const raw = Number(spec.review_diff_max_bytes);
  return Number.isFinite(raw) ? Math.min(524_288, Math.max(1024, Math.floor(raw))) : 122_880;
}

/** env.ts 的标记是 [REDACTED_SECRET]；远端 inline 提示沿用既有 [REDACTED] 契约。 */
function remoteDiffText(text: string): string {
  return redactInlineDiff(text).replaceAll('[REDACTED_SECRET]', '[REDACTED]');
}

function clipUtf8(buf: Buffer, capBytes: number): string {
  let end = Math.min(capBytes, buf.length);
  while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

export function buildInlinePrompt(prompt: string, stat: string, diff: string, range: string, capBytes: number): string {
  const fence = '```';
  const blocks: string[] = [];
  const safeStat = remoteDiffText(stat.trim());
  if (safeStat) blocks.push(`### diff --stat\n${fence}text\n${safeStat.slice(0, 4000)}\n${fence}`);
  let safeDiff = remoteDiffText(diff);
  const buf = Buffer.from(safeDiff, 'utf8');
  if (buf.length > capBytes) safeDiff = `${clipUtf8(buf, capBytes)}\n... [diff truncated at ${capBytes} bytes]`;
  blocks.push(safeDiff.trim() ? `### diff\n${fence}diff\n${safeDiff.trim()}\n${fence}` : `(empty diff for ${range})`);
  return `${remoteDiffText(prompt).trimEnd()}\n\n## Inline Diff (read-only reference)\n\n${blocks.join('\n\n')}\n`;
}

/** 把哑 worker 的原始 stdout/stderr 收成派发回执。脱敏、429、Verdict、Token 只走 TS 真源。 */
export function finalizeRawResult(raw: RemoteRawResult): DispatchObservation {
  const did = String(raw.dispatch_id ?? '');
  const summary = tailSummary(raw.combined || '') || (raw.exit_code === 0 ? 'completed' : `exit ${raw.exit_code ?? 'error'}`);
  const extracted = extractCliUsage(raw.combined || '', { cli: textField(raw.executor), family: textField(raw.family) });
  const usage = extracted.usage ?? undefined;
  const base: DispatchObservation = { schema_version: 1, dispatch_id: did, remote: 'dead' };
  let obs: DispatchObservation;
  if (raw.spawn_error) {
    obs = { ...base, kind: 'error', error_code: 'SPAWN_FAIL', summary: `CLI spawn failed: ${raw.command || 'cli'} (${raw.spawn_error})` };
  } else if (raw.cancelled) {
    obs = { ...base, kind: 'error', summary: 'cancelled' };
  } else if (raw.timed_out) {
    obs = { ...base, remote: raw.still_alive ? 'unknown' : 'dead', kind: 'error', error_code: 'INFRA_TIMEOUT', summary: `worker timeout after ${Math.trunc(Number(raw.timeout_s) || 0)}s` };
  } else if (raw.exit_code !== 0) {
    const quota = quotaFromStderrTail(raw.stderr || '');
    obs = { ...base, kind: 'error', exit_code: raw.exit_code, ...(quota ? { error_code: 'QUOTA_FREEZE' as const, retry_after_sec: 120 } : {}), ...(usage ? { usage } : {}), summary };
  } else if (raw.role === 'review') {
    const real = typeof raw.head_sha === 'string' && /^[0-9a-f]{40}$/i.test(raw.head_sha) ? raw.head_sha.toLowerCase() : '';
    const want = typeof raw.want_head === 'string' ? raw.want_head : '';
    if (want && real && want !== real) {
      obs = { ...base, kind: 'error', exit_code: 0, summary: 'worktree HEAD changed during review' };
    } else {
      let parsed = parseVerdict(raw.stdout || '');
      if (parsed.verdict_invalid && extracted.assistant_text) {
        const fromText = parseVerdict(extracted.assistant_text);
        if (!fromText.verdict_invalid) parsed = fromText;
      }
      const passOk = parsed.verdict !== 'pass' || Boolean(real && real === (want || real));
      if (real && passOk) {
        obs = {
          ...base, kind: 'done', exit_code: 0, ...(usage ? { usage } : {}), summary,
          review: {
            family: textField(raw.family),
            head_sha: real,
            verdict: parsed.verdict,
            verdict_invalid: parsed.verdict_invalid,
            summary_path: raw.run_dir ? path.join(raw.run_dir, 'review-summary.md') : '',
          },
        };
      } else {
        obs = { ...base, kind: 'error', exit_code: 0, summary: 'missing 40-char head_sha for review' };
      }
    }
  } else {
    const head = typeof raw.head_sha === 'string' && /^[0-9a-f]{40}$/i.test(raw.head_sha) ? raw.head_sha : '';
    obs = { ...base, kind: 'done', exit_code: 0, ...(head ? { head_sha: head } : {}), ...(usage ? { usage } : {}), summary };
  }
  if (textField(raw.model_version)) obs.model_version = textField(raw.model_version);
  if (textField(raw.thinking)) obs.thinking = textField(raw.thinking);
  if (typeof raw.worker_duration_ms === 'number' && Number.isFinite(raw.worker_duration_ms)) obs.worker_duration_ms = Math.max(0, Math.trunc(raw.worker_duration_ms));
  return obs;
}

export function defaultSshExec(
  bin: string,
  args: string[],
  opts: { stdinText?: string; timeoutMs?: number },
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean; errCode?: string }> {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', done = false;
    const outDec = new StringDecoder('utf8');
    const errDec = new StringDecoder('utf8');
    const finish = (r: { code: number | null; stdout: string; stderr: string; timedOut?: boolean; errCode?: string }) => {
      if (!done) {
        done = true;
        resolve({ ...r, stdout: r.stdout + outDec.end(), stderr: r.stderr + errDec.end() });
      }
    };
    const child = spawn(bin, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = opts.timeoutMs ? setTimeout(() => { try { child.kill(); } catch {} finish({ code: null, stdout, stderr, timedOut: true }); }, opts.timeoutMs) : undefined;
    child.stdout?.on('data', (c) => { stdout += typeof c === 'string' ? c : outDec.write(c); });
    child.stderr?.on('data', (c) => { stderr += typeof c === 'string' ? c : errDec.write(c); });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      finish({ code: null, stdout, stderr: stderr + (err as Error).message, errCode: (err as NodeJS.ErrnoException).code });
    });
    child.on('close', (code) => { if (timer) clearTimeout(timer); finish({ code, stdout, stderr }); });
    if (opts.stdinText !== undefined) child.stdin?.write(opts.stdinText);
    child.stdin?.end();
  });
}

function parseOut<T>(text: string): T | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed) as T; } catch {
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try { return JSON.parse(lines[i]!) as T; } catch {}
    }
    return null;
  }
}

function sshArgsFor(hostCfg: SshHostSpec, sshTarget: string): string[] {
  return [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=10',
    ...(hostCfg.ssh_args ?? []),
    '--',
    sshTarget,
    REMOTE_BOOT,
  ];
}

function deadObs(dispatchId: string, errorCode: 'SPAWN_FAIL' | 'UNSUPPORTED', summary: string): DispatchObservation {
  return { schema_version: 1, dispatch_id: dispatchId, remote: 'dead', kind: 'error', error_code: errorCode, summary };
}

export async function runSshOp(
  op: string,
  req: Record<string, any>,
  runnerEnv: SshRunnerEnv = {},
  execFn: SshExecFn = defaultSshExec,
): Promise<{ code: number; out: unknown }> {
  if (!VALID_OPS.has(op)) return { code: 1, out: { error: `unsupported op: ${op}` } };
  const hostKey = String(req.host ?? '').trim();
  const dispatchId = String(req.dispatch_id ?? '');
  if (!hostKey || hostKey === 'local') {
    return { code: 1, out: deadObs(dispatchId, 'UNSUPPORTED', `ssh-runner requires remote host (got ${hostKey || 'empty'})`) };
  }
  const hosts = runnerEnv.sshHosts;
  if (!hosts || !Object.hasOwn(hosts, hostKey)) {
    return { code: 1, out: deadObs(dispatchId, 'SPAWN_FAIL', `unregistered ssh host: ${hostKey}`) };
  }
  const hostCfg = hosts[hostKey] ?? {};
  const sshTarget = hostCfg.ssh_host || hostKey;
  if (/^-/.test(sshTarget) || /[\r\n\0]/.test(sshTarget)) {
    return { code: 1, out: deadObs(dispatchId, 'SPAWN_FAIL', `invalid ssh target: ${sshTarget}`) };
  }
  let script = '';
  try { script = loadRemoteWorkerSource(); } catch (e) {
    return { code: 1, out: deadObs(dispatchId, 'SPAWN_FAIL', (e as Error).message) };
  }
  let promptText = '';
  let contextText = '';
  if (op === 'start') {
    const pPath = String(req.prompt_path ?? '');
    try { promptText = pPath ? fs.readFileSync(pPath, 'utf8') : ''; } catch (e) {
      const err = deadObs(dispatchId, 'SPAWN_FAIL', `failed to read prompt: ${(e as Error).message}`);
      if (req.receipt_path) writeJsonAtomic(String(req.receipt_path), err);
      return { code: 0, out: err };
    }
    const cPath = String(req.context_path ?? '');
    if (cPath) {
      try { contextText = fs.readFileSync(cPath, 'utf8'); } catch (e) {
        const err = deadObs(dispatchId, 'SPAWN_FAIL', `failed to read context: ${(e as Error).message}`);
        if (req.receipt_path) writeJsonAtomic(String(req.receipt_path), err);
        return { code: 0, out: err };
      }
    }
  }
  const minHostCfg: Record<string, unknown> = {
    ...(hostCfg.runs_dir ? { runs_dir: hostCfg.runs_dir } : {}),
    ...(hostCfg.repo_dir ? { repo_dir: hostCfg.repo_dir } : {}),
    ...(typeof hostCfg.timeout_ms === 'number' ? { timeout_ms: hostCfg.timeout_ms } : {}),
  };
  if (op === 'ensure-worktree' && hostCfg.worktrees_root) minHostCfg.worktrees_root = hostCfg.worktrees_root;
  const call = async (payload: Record<string, unknown>, timeoutMs: number) => execFn('ssh', sshArgsFor(hostCfg, sshTarget), { stdinText: JSON.stringify(payload), timeoutMs });
  let startExecutors: Record<string, ExecutorSpec> | undefined;
  let startFamilies: Record<string, string> | undefined;
  let launch: Record<string, unknown> | undefined;
  let inlineReady = false;
  if (op === 'start') {
    if (hostCfg.thinking) minHostCfg.thinking = hostCfg.thinking;
    if (hostCfg.env_passthrough) minHostCfg.env_passthrough = hostCfg.env_passthrough;
    if (hostCfg.env && Object.keys(hostCfg.env).length) minHostCfg.env = hostCfg.env;
    const exName = String(req.executor ?? '');
    const spec = exName ? resolveSpec(exName, hostCfg, runnerEnv) : null;
    if (exName && spec) startExecutors = { [exName]: spec };
    const family = exName ? resolveExecutorFamily(exName, {
      host: hostKey,
      executors: { ...(runnerEnv.executors ?? {}), ...(spec ? { [exName]: spec } : {}) },
      families: runnerEnv.families,
      sshHosts: runnerEnv.sshHosts,
    }) : '';
    if (exName && family) startFamilies = { [exName]: family };
    if (spec && req.role === 'review' && spec.review_diff_mode === 'inline') {
      // 预取失败时启动请求尚未发出，必须 dead/SPAWN_FAIL。unknown 会让引擎进入 cancel_uncertain。
      const diffRes = await call({ script, op: 'start', phase: 'diff', req, host_cfg: minHostCfg }, INLINE_DIFF_SSH_TIMEOUT_MS);
      const failPrefetch = (summary: string) => {
        const obs = deadObs(dispatchId, 'SPAWN_FAIL', summary);
        if (req.receipt_path) writeJsonAtomic(String(req.receipt_path), obs);
        return { code: 0, out: obs };
      };
      if (diffRes.timedOut || diffRes.code === null || diffRes.code !== 0) {
        const why = diffRes.timedOut
          ? 'inline review diff prefetch timed out before start'
          : `inline review diff prefetch failed before start (${diffRes.errCode ?? diffRes.code ?? 'disconnect'})`;
        return failPrefetch(why);
      }
      const diff = parseOut<Record<string, unknown>>(diffRes.stdout);
      const stat = typeof diff?.stat === 'string' ? diff.stat : null;
      const patch = typeof diff?.diff === 'string' ? diff.diff : null;
      const range = typeof diff?.range === 'string' ? diff.range : '';
      if (diff?.ok === true && stat !== null && patch !== null) {
        promptText = buildInlinePrompt(promptText, stat, patch, range, diffCap(spec));
        inlineReady = true;
      } else if (!diff || Object.hasOwn(diff, 'ok') || diff.error_code) {
        // ok:false、缺字段或无法解析都停在启动前。没有 ok/error_code 的回包不是 diff 结果，留给下面的正式启动。
        return failPrefetch(String(diff?.summary ?? 'inline review git diff failed'));
      }
    }
    if (spec) launch = buildLaunch(req, spec, textField(hostCfg.thinking), family);
  }
  let finalizeJs = '';
  if (op === 'start') {
    try { finalizeJs = loadFinalizeJs(); } catch (e) {
      const err = deadObs(dispatchId, 'SPAWN_FAIL', (e as Error).message);
      if (req.receipt_path) writeJsonAtomic(String(req.receipt_path), err);
      return { code: 0, out: err };
    }
  }
  const payload = {
    script,
    op,
    req,
    host_cfg: minHostCfg,
    ...(op === 'start' ? {
      executors: startExecutors ?? {},
      families: startFamilies ?? {},
      prompt_text: promptText,
      finalize_js: finalizeJs,
      ...(launch ? { launch } : {}),
      ...(inlineReady ? { inline_ready: true } : {}),
      ...(String(req.context_path ?? '') ? { context_text: contextText } : {}),
    } : {}),
  };
  const timeoutMs = op === 'start' ? 40000 : 20000;
  const res = await call(payload, timeoutMs);
  if (res.timedOut || res.code === null || res.code !== 0) {
    const msg = (res.stderr || res.stdout || (res.timedOut ? `ssh ${op} timeout` : `ssh ${op} failed (${res.errCode ?? res.code})`)).trim().slice(0, 500);
    if (op === 'start' || op === 'status') {
      const obs: DispatchObservation = {
        schema_version: 1,
        dispatch_id: dispatchId,
        remote: 'unknown',
        kind: 'error',
        ...(res.errCode === 'ENOENT' ? { error_code: 'SPAWN_FAIL' as const } : {}),
        summary: msg,
      };
      if (op === 'start' && req.receipt_path) writeJsonAtomic(String(req.receipt_path), obs);
      return { code: 0, out: obs };
    }
    if (op === 'cancel') return { code: 0, out: { schema_version: 1, dispatch_id: dispatchId, remote: 'unknown' } };
    return { code: 1, out: { error: msg } };
  }
  const parsed = parseOut<Record<string, unknown>>(res.stdout);
  if (!parsed) {
    if (op === 'start' || op === 'status') {
      return { code: 0, out: { schema_version: 1, dispatch_id: dispatchId, remote: 'unknown', kind: 'error', summary: 'invalid json from ssh runner' } };
    }
    return { code: 1, out: { error: 'invalid json from ssh runner' } };
  }
  const out = parsed.hufu_raw_result === true ? finalizeRawResult(parsed as RemoteRawResult) : parsed;
  if ((op === 'start' || op === 'status') && req.receipt_path) {
    const obs = out as DispatchObservation;
    if (obs.remote === 'dead' || obs.remote === 'unknown' || op === 'start') writeJsonAtomic(String(req.receipt_path), obs);
  } else if (op === 'cancel' && req.receipt_path && parsed.remote === 'dead') {
    const cur = readJson<DispatchObservation>(String(req.receipt_path));
    if (!cur || (cur.remote !== 'dead' && cur.remote !== 'unknown')) {
      writeJsonAtomic(String(req.receipt_path), { schema_version: 1, dispatch_id: dispatchId, remote: 'dead', kind: 'error', summary: 'cancelled' } satisfies DispatchObservation);
    }
  }
  return { code: 0, out };
}

function runFinalizeCli(): boolean {
  const idx = process.argv.indexOf('--finalize-raw');
  if (idx < 0) return false;
  const resultPath = process.argv[idx + 1] ?? '';
  try {
    const raw = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as RemoteRawResult;
    writeJsonAtomic(path.join(path.dirname(resultPath), 'receipt.json'), finalizeRawResult(raw));
    process.exit(0);
  } catch (err) {
    process.stderr.write((err as Error).message || 'finalize failed');
    process.exit(1);
  }
}

if (runFinalizeCli()) {
  // process.exit above; this branch keeps the call from being tree-shaken.
}

const isMain = Boolean(process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase());
if (isMain || process.argv[1]?.endsWith('ssh-runner.mjs') || process.argv[1]?.endsWith('ssh-runner.ts')) {
  const argv = process.argv.slice(2);
  const op = argv[0] ?? '';
  const idx = argv.indexOf('--request');
  const reqFile = idx >= 0 ? (argv[idx + 1] ?? '') : '';
  const req = reqFile ? readJson<Record<string, any>>(reqFile) : null;
  if (!op || !req) {
    process.stderr.write('usage: ssh-runner <op> --request <file>\n');
    process.exitCode = 1;
  } else {
    const envCfg: SshRunnerEnv = {
      executors: envJson<Record<string, ExecutorSpec>>('HUFU_RUNNER_EXECUTORS_JSON'),
      families: envJson<Record<string, string>>('HUFU_RUNNER_FAMILIES_JSON'),
      sshHosts: envJson<Record<string, SshHostSpec>>('HUFU_SSH_HOSTS_JSON'),
    };
    void runSshOp(op, req, envCfg).then(({ code, out }) => {
      process.stdout.write(JSON.stringify(out));
      process.exitCode = code;
    });
  }
}
